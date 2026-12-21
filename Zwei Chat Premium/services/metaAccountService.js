// services/metaAccountService.js
// Serviço de Diagnóstico, Monitoramento de Saúde, Registro de Linha e Gestão de PIN 2FA da Conta WABA

const fs = require("fs");
const path = require("path");
const { metaApiClient, validateTwoStepPin } = require("../client/metaApiClient");
const metaConfig = require("../config/metaConfig");
const { cryptoStorageService } = require("./cryptoStorageService");
const { storagePaths } = require("./storagePaths");
const { rateLimiterService } = require("./rateLimiterService");

function writeFileAtomic(targetPath, content) {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${targetPath}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, "utf-8");
    fs.renameSync(tmpPath, targetPath);
  } catch (_renameErr) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_cleanupErr) {}
    fs.writeFileSync(targetPath, content, "utf-8");
  }
}

class MetaAccountService {
  constructor(options = {}) {
    this.apiClient = options.apiClient || metaApiClient;
    this.configManager = options.configManager || metaConfig;
    this.cryptoService = options.cryptoService || cryptoStorageService;
    this.vaultPathProvider =
      typeof options.vaultPathProvider === "function"
        ? options.vaultPathProvider
        : () => storagePaths.getDataPath("meta-pin-vault.json");

    this.accountInfo = {
      isConnected: false,
      hasSavedCredentials: false,
      transientError: false,
      authExpired: false,
      displayPhoneNumber: null,
      verifiedName: null,
      qualityRating: "UNKNOWN", // 'GREEN' | 'YELLOW' | 'RED' | 'UNKNOWN'
      codeVerificationStatus: "UNKNOWN",
      messagingLimitTier: "UNKNOWN", // 'TIER_50' | 'TIER_1K' | 'TIER_10K' | 'TIER_100K' | 'TIER_UNLIMITED'
      phoneStatus: "UNKNOWN", // 'CONNECTED' | 'PENDING' | 'OFFLINE' | 'FLAGGED' | 'RESTRICTED'
      platformType: "UNKNOWN", // 'CLOUD_API' | 'SMB' | 'ON_PREMISE'
      accountMode: "UNKNOWN", // 'LIVE' | 'SANDBOX'
      hasSavedPin: false,
      lastCheckedAt: null,
      errorMessage: null,
    };
  }

  /**
   * Obtém as informações em cache da conta
   * @returns {object}
   */
  getAccountInfo() {
    const pinStatus = this.getSavedPinStatus();
    return {
      ...this.accountInfo,
      hasSavedPin: pinStatus.hasSavedPin,
    };
  }

  /**
   * Retorna a URL oficial segura do WhatsApp Manager para desativar/recuperar 2FA em caso de PIN esquecido
   * @returns {string}
   */
  getWhatsAppManagerRecoveryUrl() {
    const cfg = this.configManager.getConfig();
    const wabaId = String(cfg?.wabaId || "").trim();
    if (/^\d+$/.test(wabaId)) {
      return `https://business.facebook.com/wa/manage/phone-numbers/?waba_id=${encodeURIComponent(wabaId)}`;
    }
    return "https://business.facebook.com/wa/manage/phone-numbers/";
  }

  /**
   * Lê o cofre local criptografado de PINs (por phoneNumberId)
   * @private
   */
  _readPinVault() {
    try {
      const vaultPath = this.vaultPathProvider();
      if (!fs.existsSync(vaultPath)) {
        return { version: 1, entries: {} };
      }
      const parsed = JSON.parse(fs.readFileSync(vaultPath, "utf-8"));
      if (parsed && typeof parsed === "object" && parsed.entries && typeof parsed.entries === "object") {
        return parsed;
      }
    } catch (err) {
      console.warn("[MetaAccountService] Aviso ao ler meta-pin-vault.json:", err.message);
    }
    return { version: 1, entries: {} };
  }

  /**
   * Grava o cofre local criptografado de PINs de forma atômica
   * @private
   */
  _writePinVault(vaultData) {
    try {
      const vaultPath = this.vaultPathProvider();
      writeFileAtomic(vaultPath, JSON.stringify(vaultData, null, 2));
      return true;
    } catch (err) {
      console.warn("[MetaAccountService] Aviso ao gravar meta-pin-vault.json:", err.message);
      return false;
    }
  }

  /**
   * Resolve o phoneNumberId alvo (informado explicitamente ou ativo na configuração)
   * @private
   */
  _resolvePhoneNumberId(phoneNumberId = null) {
    const explicit = String(phoneNumberId || "").trim();
    if (explicit) return explicit;
    return String(this.configManager.getConfig()?.phoneNumberId || "").trim();
  }

  /**
   * Salva o PIN no cofre local protegido por DPAPI / AES-256-GCM (nunca em texto puro)
   * @private
   */
  _savePinToVault(phoneNumberId, pin, source = "register") {
    const targetId = this._resolvePhoneNumberId(phoneNumberId);
    if (!targetId || !pin) return { saved: false, updatedAt: null };

    const encryptedPin = this.cryptoService.encrypt(pin);
    if (!encryptedPin) return { saved: false, updatedAt: null };

    const updatedAt = new Date().toISOString();
    const vault = this._readPinVault();
    vault.version = 1;
    vault.entries[targetId] = {
      encryptedPin,
      source,
      updatedAt,
    };

    const ok = this._writePinVault(vault);
    if (ok) {
      this.accountInfo.hasSavedPin = true;
    }
    return { saved: ok, updatedAt };
  }

  /**
   * Informa se existe um PIN salvo no cofre local para o número ativo (sem expor o valor do PIN)
   * @param {string|null} [phoneNumberId=null]
   * @returns {{ hasSavedPin: boolean, updatedAt: string|null, source: string|null }}
   */
  getSavedPinStatus(phoneNumberId = null) {
    const targetId = this._resolvePhoneNumberId(phoneNumberId);
    if (!targetId) {
      return { hasSavedPin: false, updatedAt: null, source: null };
    }
    const vault = this._readPinVault();
    const entry = vault.entries?.[targetId];
    if (!entry || !entry.encryptedPin) {
      return { hasSavedPin: false, updatedAt: null, source: null };
    }
    return {
      hasSavedPin: true,
      updatedAt: entry.updatedAt || null,
      source: entry.source || null,
    };
  }

  /**
   * Descriptografa e retorna o PIN salvo localmente neste computador mediante ação explícita do usuário
   * @param {string|null} [phoneNumberId=null]
   * @returns {{ success: boolean, pin?: string, updatedAt?: string|null, source?: string|null, error?: string }}
   */
  revealSavedPin(phoneNumberId = null) {
    const targetId = this._resolvePhoneNumberId(phoneNumberId);
    if (!targetId) {
      return { success: false, error: "Nenhum número conectado para consultar o cofre local de PIN." };
    }
    const vault = this._readPinVault();
    const entry = vault.entries?.[targetId];
    if (!entry || !entry.encryptedPin) {
      return {
        success: false,
        error: "Nenhum PIN foi salvo neste computador para este número.",
      };
    }

    const res = this.cryptoService.decryptWithStatus(entry.encryptedPin);
    if (res.deferred) {
      return {
        success: false,
        error: "O cofre seguro do sistema ainda está inicializando. Tente novamente em instantes.",
      };
    }
    if (res.failed || !res.value || !/^\d{6}$/.test(res.value)) {
      return {
        success: false,
        error: "Não foi possível descriptografar o PIN salvo neste computador.",
      };
    }

    return {
      success: true,
      pin: res.value,
      updatedAt: entry.updatedAt || null,
      source: entry.source || null,
    };
  }

  /**
   * Remove o PIN salvo no cofre local deste computador para o número informado/ativo
   * @param {string|null} [phoneNumberId=null]
   * @returns {{ success: boolean }}
   */
  clearSavedPin(phoneNumberId = null) {
    const targetId = this._resolvePhoneNumberId(phoneNumberId);
    if (!targetId) return { success: true };

    const vault = this._readPinVault();
    if (vault.entries && targetId in vault.entries) {
      delete vault.entries[targetId];
      this._writePinVault(vault);
    }
    this.accountInfo.hasSavedPin = false;
    return { success: true };
  }

  /**
   * Classifica se uma falha da Meta API é expiração/revogação de token ou falha transitória de rede
   * @private
   */
  _classifyError(response) {
    const metaCode = response?.raw?.error?.code;
    const status = response?.status;
    const errMsg = String(response?.error || "");

    const authExpired =
      metaCode === 190 ||
      status === 401 ||
      /token.*expirou|token.*inválido|OAuthException/i.test(errMsg);

    const transientError =
      !authExpired &&
      (status === 500 ||
        status === 502 ||
        status === 503 ||
        status === 504 ||
        status === 429 ||
        !status ||
        /ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|timeout|network/i.test(
          `${errMsg} ${typeof response?.raw === "string" ? response.raw : ""}`
        ));

    return { authExpired, transientError };
  }

  /**
   * Executa teste de conectividade e diagnóstico com a Meta Graph API
   * @param {{ retryOnNetworkError?: boolean }} [options={}]
   * @returns {Promise<{ success: boolean, hasSavedCredentials?: boolean, transientError?: boolean, authExpired?: boolean, data?: object, error?: string }>}
   */
  async checkConnectionStatus(options = {}) {
    const retryOnNetworkError = options.retryOnNetworkError !== false;
    const validation = this.configManager.validateCredentials();

    if (!validation.isValid) {
      this.accountInfo = {
        ...this.accountInfo,
        isConnected: false,
        hasSavedCredentials: false,
        transientError: false,
        authExpired: false,
        hasSavedPin: false,
        errorMessage: `Credenciais incompletas: ${validation.missing.join(", ")}`,
        lastCheckedAt: new Date(),
      };
      return {
        success: false,
        hasSavedCredentials: false,
        transientError: false,
        authExpired: false,
        error: this.accountInfo.errorMessage,
      };
    }

    try {
      let response = await this.apiClient.getPhoneNumberDetails();

      // Se houve erro transitório de rede no boot (ex: internet subindo), retenta 1 vez automaticamente
      if (!response.success && retryOnNetworkError) {
        const firstCheck = this._classifyError(response);
        if (firstCheck.transientError) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          response = await this.apiClient.getPhoneNumberDetails();
        }
      }

      if (response.success && response.data) {
        const data = response.data;
        const tier = data.messaging_limit_tier || "TIER_1K";
        const pinStatus = this.getSavedPinStatus();
        this.accountInfo = {
          isConnected: true,
          hasSavedCredentials: true,
          transientError: false,
          authExpired: false,
          displayPhoneNumber: data.display_phone_number || null,
          verifiedName: data.verified_name || "Nome não cadastrado",
          qualityRating: data.quality_rating || "UNKNOWN",
          codeVerificationStatus: data.code_verification_status || "VERIFIED",
          messagingLimitTier: tier,
          phoneStatus: data.status || "UNKNOWN",
          platformType: data.platform_type || "UNKNOWN",
          accountMode: data.account_mode || "UNKNOWN",
          hasSavedPin: pinStatus.hasSavedPin,
          lastCheckedAt: new Date(),
          errorMessage: null,
        };

        // Sincroniza o tier detectado com o serviço de rate limiting adaptativo
        try {
          rateLimiterService.updateTier(tier);
        } catch (tierErr) {
          console.warn("[MetaAccountService] Falha ao atualizar tier no rate limiter:", tierErr.message);
        }

        return {
          success: true,
          hasSavedCredentials: true,
          transientError: false,
          authExpired: false,
          data: this.accountInfo,
        };
      }

      const { authExpired, transientError } = this._classifyError(response);
      this.accountInfo = {
        ...this.accountInfo,
        isConnected: false,
        hasSavedCredentials: true,
        transientError,
        authExpired,
        errorMessage: response.error || "Falha na comunicação com a Meta",
        lastCheckedAt: new Date(),
      };

      return {
        success: false,
        hasSavedCredentials: true,
        transientError,
        authExpired,
        data: this.accountInfo,
        error: this.accountInfo.errorMessage,
      };
    } catch (error) {
      this.accountInfo = {
        ...this.accountInfo,
        isConnected: false,
        hasSavedCredentials: true,
        transientError: true,
        authExpired: false,
        errorMessage: error.message,
        lastCheckedAt: new Date(),
      };
      return {
        success: false,
        hasSavedCredentials: true,
        transientError: true,
        authExpired: false,
        data: this.accountInfo,
        error: error.message,
      };
    }
  }

  /**
   * Conclui o registro da linha na Meta Cloud API (PENDING -> CONNECTED) definindo/confirmando o PIN de 6 dígitos.
   * Bloqueia automaticamente chamadas em contas SMB (Coexistência com o app WhatsApp Business).
   * @param {string} pin - PIN de 6 dígitos numéricos
   * @returns {Promise<{ success: boolean, data?: object, hasSavedPin?: boolean, error?: string, code?: any, pinMismatch?: boolean, rateLimitedRegistration?: boolean, recoveryUrl?: string }>}
   */
  async registerPhoneNumber(pin) {
    const validation = this.configManager.validateCredentials();
    if (!validation.isValid) {
      return {
        success: false,
        error: `Conta WhatsApp não conectada (${validation.missing.join(", ")}).`,
      };
    }

    const pinCheck = validateTwoStepPin(pin);
    if (!pinCheck.valid) {
      return { success: false, error: pinCheck.error, code: "INVALID_PIN" };
    }

    // Garante leitura prévia de platformType para nunca chamar /register em Coexistência (SMB)
    if (!this.accountInfo.platformType || this.accountInfo.platformType === "UNKNOWN") {
      await this.checkConnectionStatus({ retryOnNetworkError: false });
    }

    if (String(this.accountInfo.platformType || "").toUpperCase() === "SMB") {
      return {
        success: false,
        code: "SMB_NOT_ALLOWED",
        error:
          "Este número está em modo Coexistência (vinculado ao app WhatsApp Business no celular). O endpoint /register não deve ser usado nesse modo para não romper o vínculo com o aparelho.",
      };
    }

    const res = await this.apiClient.registerPhoneNumber(pinCheck.pin);
    if (!res.success) {
      return {
        success: false,
        error: res.error || "Não foi possível concluir o registro do número na Meta Cloud API.",
        code: res.code || null,
        subcode: res.subcode || null,
        fbtraceId: res.fbtraceId || null,
        pinMismatch: Boolean(res.pinMismatch || res.code === 133005),
        rateLimitedRegistration: Boolean(res.rateLimitedRegistration),
        recoveryUrl: this.getWhatsAppManagerRecoveryUrl(),
      };
    }

    // Salva o PIN no cofre local criptografado (DPAPI/AES) para consulta futura se o cliente esquecer
    const vaultRes = this._savePinToVault(null, pinCheck.pin, "register");

    // Reconsulta status para confirmar transição PENDING -> CONNECTED
    const refreshed = await this.checkConnectionStatus({ retryOnNetworkError: false });

    return {
      success: true,
      data: refreshed.data || this.getAccountInfo(),
      hasSavedPin: vaultRes.saved,
      updatedAt: vaultRes.updatedAt,
    };
  }

  /**
   * Altera ou redefine o PIN de verificação em duas etapas (6 dígitos) de uma linha ativa na Meta Cloud API.
   * Na Cloud API, a alteração via POST /{phoneNumberId} substitui o PIN diretamente sem exigir o PIN anterior.
   * @param {string} newPin - Novo PIN de 6 dígitos numéricos
   * @returns {Promise<{ success: boolean, hasSavedPin?: boolean, updatedAt?: string|null, error?: string, code?: any, pinMismatch?: boolean, recoveryUrl?: string }>}
   */
  async changeTwoStepPin(newPin) {
    const validation = this.configManager.validateCredentials();
    if (!validation.isValid) {
      return {
        success: false,
        error: `Conta WhatsApp não conectada (${validation.missing.join(", ")}).`,
      };
    }

    const pinCheck = validateTwoStepPin(newPin);
    if (!pinCheck.valid) {
      return { success: false, error: pinCheck.error, code: "INVALID_PIN" };
    }

    if (
      !this.accountInfo.platformType ||
      this.accountInfo.platformType === "UNKNOWN" ||
      !this.accountInfo.phoneStatus ||
      this.accountInfo.phoneStatus === "UNKNOWN"
    ) {
      await this.checkConnectionStatus({ retryOnNetworkError: false });
    }

    if (String(this.accountInfo.platformType || "").toUpperCase() === "SMB") {
      return {
        success: false,
        code: "SMB_NOT_ALLOWED",
        error:
          "Este número está em modo Coexistência (app WhatsApp Business no celular). Altere o PIN de verificação em duas etapas diretamente nas configurações do aplicativo no celular.",
      };
    }

    if (String(this.accountInfo.phoneStatus || "").toUpperCase() === "PENDING") {
      return {
        success: false,
        code: "PHONE_PENDING",
        error:
          "Este número ainda está com status PENDING (não registrado). Use primeiro a opção 'Ativar Número na Cloud API'. Se você esqueceu o PIN anterior desse número, clique em 'Esqueci meu PIN' para desativar a verificação em duas etapas no WhatsApp Manager antes de registrar o novo PIN.",
        recoveryUrl: this.getWhatsAppManagerRecoveryUrl(),
      };
    }

    const res = await this.apiClient.setTwoStepVerificationPin(pinCheck.pin);
    if (!res.success) {
      return {
        success: false,
        error: res.error || "Não foi possível alterar o PIN de verificação em duas etapas na Meta.",
        code: res.code || null,
        subcode: res.subcode || null,
        fbtraceId: res.fbtraceId || null,
        pinMismatch: Boolean(res.pinMismatch || res.code === 133005),
        recoveryUrl: this.getWhatsAppManagerRecoveryUrl(),
      };
    }

    const vaultRes = this._savePinToVault(null, pinCheck.pin, "change");
    return {
      success: true,
      hasSavedPin: vaultRes.saved,
      updatedAt: vaultRes.updatedAt,
    };
  }

  /**
   * Testa credenciais provisórias informadas pelo usuário na tela de configuração
   * @param {object} testConfig
   * @returns {Promise<{ success: boolean, data?: object, error?: string }>}
   */
  async testCredentials(testConfig) {
    const originalConfig = this.configManager.getConfig();

    try {
      this.configManager.updateConfig(testConfig);
      const result = await this.apiClient.getPhoneNumberDetails();
      return result;
    } finally {
      // Restaura a configuração original se for apenas um teste isolado
      this.configManager.updateConfig(originalConfig);
    }
  }
}

// Exporta instância singleton
const metaAccountService = new MetaAccountService();
module.exports = {
  MetaAccountService,
  metaAccountService,
};
