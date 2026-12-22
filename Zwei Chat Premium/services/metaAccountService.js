// services/metaAccountService.js
// Serviço de Diagnóstico, Monitoramento de Saúde, Gestão Multi-Número, OTP, Registro e PIN 2FA da Conta WABA

const fs = require("fs");
const path = require("path");
const {
  metaApiClient,
  validateTwoStepPin,
  normalizePhoneNumber,
  isDeletedPhoneMetaError,
} = require("../client/metaApiClient");
const metaConfig = require("../config/metaConfig");
const { cryptoStorageService } = require("./cryptoStorageService");
const { storagePaths } = require("./storagePaths");
const { rateLimiterService } = require("./rateLimiterService");

const DELETED_PHONE_STATUSES = new Set(["DELETED", "MIGRATED"]);
const BANNED_PHONE_STATUSES = new Set(["BANNED", "RESTRICTED"]);
const DISCONNECTED_PHONE_STATUSES = new Set(["DISCONNECTED", "OFFLINE"]);
const UNVERIFIED_CODE_STATUSES = new Set(["NOT_VERIFIED", "EXPIRED", "UNVERIFIED"]);

/**
 * Classifica o estado operacional real de uma linha na Meta Cloud API
 * @param {string} rawStatus
 * @param {string} rawCodeVerification
 * @returns {"CONNECTED"|"PENDING"|"UNVERIFIED"|"DISCONNECTED"|"DELETED"|"BANNED"}
 */
function classifyPhoneState(rawStatus, rawCodeVerification = "") {
  const status = String(rawStatus || "").trim().toUpperCase();
  const codeStatus = String(rawCodeVerification || "").trim().toUpperCase();

  if (DELETED_PHONE_STATUSES.has(status)) return "DELETED";
  if (BANNED_PHONE_STATUSES.has(status)) return "BANNED";
  if (status === "CONNECTED") return "CONNECTED";
  if (status === "UNVERIFIED") return "UNVERIFIED";
  if (DISCONNECTED_PHONE_STATUSES.has(status)) return "DISCONNECTED";
  if (status === "PENDING") {
    if (UNVERIFIED_CODE_STATUSES.has(codeStatus)) return "UNVERIFIED";
    return "PENDING";
  }
  if (UNVERIFIED_CODE_STATUSES.has(codeStatus)) return "UNVERIFIED";
  return "CONNECTED";
}

/**
 * Monta URLs oficiais e seguras (estritamente https://business.facebook.com/...)
 * para acesso direto às configurações de forma de pagamento / Billing Hub da WABA.
 * Valida businessId e wabaId estritamente como dígitos numéricos para evitar injeção de parâmetros.
 *
 * @param {{ businessId?: string|null, wabaId?: string|null }} [params={}]
 * @returns {{
 *   primaryUrl: string,
 *   paymentSettingsUrl: string,
 *   whatsappManagerUrl: string,
 *   billingHubUrl: string,
 *   businessId: string|null,
 *   wabaId: string|null
 * }}
 */
function buildMetaBillingUrls({ businessId = null, wabaId = null } = {}) {
  const cleanBusinessId = /^\d+$/.test(String(businessId || "").trim())
    ? String(businessId).trim()
    : null;
  const cleanWabaId = /^\d+$/.test(String(wabaId || "").trim())
    ? String(wabaId).trim()
    : null;

  let primaryUrl = "https://business.facebook.com/billing_hub/accounts";
  if (cleanBusinessId && cleanWabaId) {
    primaryUrl =
      `https://business.facebook.com/billing_hub/accounts/details/` +
      `?business_id=${encodeURIComponent(cleanBusinessId)}` +
      `&asset_id=${encodeURIComponent(cleanWabaId)}` +
      `&account_type=whatsapp-business-account`;
  } else if (cleanBusinessId) {
    primaryUrl = `https://business.facebook.com/billing_hub/accounts?business_id=${encodeURIComponent(cleanBusinessId)}`;
  } else if (cleanWabaId) {
    primaryUrl = `https://business.facebook.com/wa/manage/home/?waba_id=${encodeURIComponent(cleanWabaId)}`;
  }

  let paymentSettingsUrl = "https://business.facebook.com/billing_hub/payment_settings";
  if (cleanBusinessId && cleanWabaId) {
    paymentSettingsUrl =
      `https://business.facebook.com/billing_hub/payment_settings/` +
      `?business_id=${encodeURIComponent(cleanBusinessId)}` +
      `&asset_id=${encodeURIComponent(cleanWabaId)}`;
  } else if (cleanBusinessId) {
    paymentSettingsUrl = `https://business.facebook.com/billing_hub/payment_settings/?business_id=${encodeURIComponent(cleanBusinessId)}`;
  }

  let whatsappManagerUrl = "https://business.facebook.com/wa/manage/home/";
  if (cleanBusinessId && cleanWabaId) {
    whatsappManagerUrl =
      `https://business.facebook.com/latest/whatsapp_manager/overview/` +
      `?business_id=${encodeURIComponent(cleanBusinessId)}` +
      `&asset_id=${encodeURIComponent(cleanWabaId)}`;
  } else if (cleanWabaId) {
    whatsappManagerUrl = `https://business.facebook.com/wa/manage/home/?waba_id=${encodeURIComponent(cleanWabaId)}`;
  }

  const billingHubUrl = cleanBusinessId
    ? `https://business.facebook.com/billing_hub/accounts?business_id=${encodeURIComponent(cleanBusinessId)}`
    : "https://business.facebook.com/billing_hub/accounts";

  return {
    primaryUrl,
    paymentSettingsUrl,
    whatsappManagerUrl,
    billingHubUrl,
    businessId: cleanBusinessId,
    wabaId: cleanWabaId,
  };
}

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
      isOperational: false,
      phoneDeleted: false,
      hasSavedCredentials: false,
      transientError: false,
      authExpired: false,
      displayPhoneNumber: null,
      verifiedName: null,
      qualityRating: "UNKNOWN", // 'GREEN' | 'YELLOW' | 'RED' | 'UNKNOWN'
      codeVerificationStatus: "UNKNOWN",
      messagingLimitTier: "UNKNOWN", // 'TIER_50' | 'TIER_1K' | 'TIER_10K' | 'TIER_100K' | 'TIER_UNLIMITED'
      phoneStatus: "UNKNOWN", // 'CONNECTED' | 'PENDING' | 'UNVERIFIED' | 'DISCONNECTED' | 'OFFLINE' | 'DELETED' | 'BANNED' | 'RESTRICTED'
      phoneState: "UNKNOWN", // 'CONNECTED' | 'PENDING' | 'UNVERIFIED' | 'DISCONNECTED' | 'DELETED' | 'BANNED' | 'UNKNOWN'
      platformType: "UNKNOWN", // 'CLOUD_API' | 'SMB' | 'ON_PREMISE'
      accountMode: "UNKNOWN", // 'LIVE' | 'SANDBOX'
      hasSavedPin: false,
      wabaPhoneCount: 0,
      replacementCandidate: null,
      availablePhones: [],
      businessId: null,
      businessName: null,
      wabaCurrency: null,
      paymentStatus: "UNKNOWN", // 'AVAILABLE' | 'MISSING_OR_INVALID' | 'BLOCKED_OTHER' | 'UNKNOWN'
      hasPaymentIssue: false,
      canSendMessage: "UNKNOWN", // 'AVAILABLE' | 'LIMITED' | 'BLOCKED' | 'UNKNOWN'
      paymentErrors: [],
      otherErrors: [],
      healthCheckSupported: false,
      billingUrls: null,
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
      billingUrls: this.accountInfo.billingUrls || this.getBillingUrls(),
    };
  }

  /**
   * Retorna as URLs oficiais e seguras para adicionar ou gerenciar a forma de pagamento na Meta
   * @returns {{ primaryUrl: string, paymentSettingsUrl: string, whatsappManagerUrl: string, billingHubUrl: string, businessId: string|null, wabaId: string|null }}
   */
  getBillingUrls() {
    const cfg = this.configManager.getConfig() || {};
    const businessId = this.accountInfo.businessId || cfg.businessId || null;
    const wabaId = cfg.wabaId || null;
    return buildMetaBillingUrls({ businessId, wabaId });
  }

  /**
   * Consulta a saúde de pagamento da WABA (`health_status` + `owner_business_info`) na Graph API,
   * atualiza `this.accountInfo` e persiste automaticamente o `businessId` descoberto quando disponível.
   * @param {{ persistDiscoveredBusinessId?: boolean }} [options={}]
   */
  async checkBillingHealth(options = {}) {
    const persistDiscoveredBusinessId = options.persistDiscoveredBusinessId !== false;
    const cfg = this.configManager.getConfig() || {};
    const existingBusinessId = /^\d+$/.test(String(this.accountInfo.businessId || cfg.businessId || "").trim())
      ? String(this.accountInfo.businessId || cfg.businessId).trim()
      : null;
    const wabaId = /^\d+$/.test(String(cfg.wabaId || "").trim()) ? String(cfg.wabaId).trim() : null;

    const fallbackUrls = buildMetaBillingUrls({ businessId: existingBusinessId, wabaId });

    if (typeof this.apiClient.getWabaHealthStatus !== "function") {
      this.accountInfo.businessId = existingBusinessId;
      this.accountInfo.billingUrls = fallbackUrls;
      return {
        success: false,
        healthCheckSupported: false,
        paymentStatus: this.accountInfo.paymentStatus || "UNKNOWN",
        hasPaymentIssue: Boolean(this.accountInfo.hasPaymentIssue),
        canSendMessage: this.accountInfo.canSendMessage || "UNKNOWN",
        paymentErrors: this.accountInfo.paymentErrors || [],
        otherErrors: this.accountInfo.otherErrors || [],
        businessId: existingBusinessId,
        businessName: this.accountInfo.businessName || null,
        wabaId,
        wabaCurrency: this.accountInfo.wabaCurrency || null,
        billingUrls: fallbackUrls,
      };
    }

    try {
      const res = await this.apiClient.getWabaHealthStatus(wabaId);
      if (!res || !res.success || !res.paymentHealth) {
        this.accountInfo.businessId = existingBusinessId;
        this.accountInfo.billingUrls = fallbackUrls;
        return {
          success: false,
          healthCheckSupported: false,
          paymentStatus: "UNKNOWN",
          hasPaymentIssue: false,
          canSendMessage: "UNKNOWN",
          paymentErrors: [],
          otherErrors: [],
          businessId: existingBusinessId,
          businessName: this.accountInfo.businessName || null,
          wabaId,
          wabaCurrency: this.accountInfo.wabaCurrency || null,
          billingUrls: fallbackUrls,
          error: res?.error || "Não foi possível consultar o status de pagamento na Meta.",
        };
      }

      const ph = res.paymentHealth;
      const resolvedBusinessId = ph.businessId || existingBusinessId || null;

      // Persiste o Business Portfolio ID recém-descoberto para acelerar futuros deep links
      if (
        persistDiscoveredBusinessId &&
        resolvedBusinessId &&
        resolvedBusinessId !== String(cfg.businessId || "").trim()
      ) {
        try {
          if (typeof this.configManager.saveToEnvFile === "function") {
            this.configManager.saveToEnvFile({ businessId: resolvedBusinessId });
          } else if (typeof this.configManager.updateConfig === "function") {
            this.configManager.updateConfig({ businessId: resolvedBusinessId });
          }
        } catch (saveBizErr) {
          console.warn("[MetaAccountService] Aviso ao persistir businessId:", saveBizErr.message);
        }
      }

      const billingUrls = buildMetaBillingUrls({ businessId: resolvedBusinessId, wabaId });

      this.accountInfo.businessId = resolvedBusinessId;
      this.accountInfo.businessName = ph.businessName || this.accountInfo.businessName || null;
      this.accountInfo.wabaCurrency = ph.currency || this.accountInfo.wabaCurrency || null;
      this.accountInfo.paymentStatus = ph.paymentStatus || "UNKNOWN";
      this.accountInfo.hasPaymentIssue = Boolean(ph.hasPaymentIssue);
      this.accountInfo.canSendMessage = ph.canSendMessage || "UNKNOWN";
      this.accountInfo.paymentErrors = Array.isArray(ph.paymentErrors) ? ph.paymentErrors : [];
      this.accountInfo.otherErrors = Array.isArray(ph.otherErrors) ? ph.otherErrors : [];
      this.accountInfo.healthCheckSupported = true;
      this.accountInfo.billingUrls = billingUrls;

      return {
        success: true,
        healthCheckSupported: true,
        source: res.source || "waba_full",
        paymentStatus: this.accountInfo.paymentStatus,
        hasPaymentIssue: this.accountInfo.hasPaymentIssue,
        canSendMessage: this.accountInfo.canSendMessage,
        paymentErrors: this.accountInfo.paymentErrors,
        otherErrors: this.accountInfo.otherErrors,
        businessId: resolvedBusinessId,
        businessName: this.accountInfo.businessName,
        wabaId,
        wabaCurrency: this.accountInfo.wabaCurrency,
        billingUrls,
      };
    } catch (err) {
      this.accountInfo.businessId = existingBusinessId;
      this.accountInfo.billingUrls = fallbackUrls;
      return {
        success: false,
        healthCheckSupported: false,
        paymentStatus: "UNKNOWN",
        hasPaymentIssue: false,
        canSendMessage: "UNKNOWN",
        paymentErrors: [],
        otherErrors: [],
        businessId: existingBusinessId,
        businessName: this.accountInfo.businessName || null,
        wabaId,
        wabaCurrency: this.accountInfo.wabaCurrency || null,
        billingUrls: fallbackUrls,
        error: err.message || "Falha ao consultar saúde de pagamento na Meta.",
      };
    }
  }

  /**
   * Retorna a URL oficial segura do WhatsApp Manager para último recurso de recuperação 2FA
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
   * Normaliza um objeto de telefone retornado por /{wabaId}/phone_numbers
   * @private
   */
  _normalizeWabaPhone(rawPhone, activePhoneId) {
    const id = String(rawPhone?.id || "").trim();
    const rawStatus = String(rawPhone?.status || "UNKNOWN").toUpperCase();
    const codeVerif = String(rawPhone?.code_verification_status || "UNKNOWN").toUpperCase();
    const phoneState = classifyPhoneState(rawStatus, codeVerif);
    const platformType = String(rawPhone?.platform_type || "CLOUD_API").toUpperCase();
    return {
      id,
      displayPhoneNumber: rawPhone?.display_phone_number || id,
      normalizedDigits: normalizePhoneNumber(rawPhone?.display_phone_number || ""),
      verifiedName: rawPhone?.verified_name || "Sem nome verificado",
      qualityRating: String(rawPhone?.quality_rating || "UNKNOWN").toUpperCase(),
      codeVerificationStatus: codeVerif,
      messagingLimitTier: rawPhone?.messaging_limit_tier || "TIER_1K",
      phoneStatus: rawStatus,
      phoneState,
      platformType,
      accountMode: String(rawPhone?.account_mode || "LIVE").toUpperCase(),
      nameStatus: rawPhone?.name_status || "",
      isActive: Boolean(id && activePhoneId && id === activePhoneId),
      isDeleted: phoneState === "DELETED" || phoneState === "BANNED",
      isOperational: phoneState === "CONNECTED",
      needsOtp: phoneState === "UNVERIFIED",
      needsPinRegistration:
        (phoneState === "PENDING" || phoneState === "DISCONNECTED") && platformType !== "SMB",
    };
  }

  /**
   * Busca candidato de substituição quando o phoneNumberId atual foi deletado/desativado
   * @private
   */
  _findReplacementCandidate(normalizedPhones, currentDisplayPhone = "") {
    const activeCandidates = normalizedPhones.filter((p) => !p.isActive && !p.isDeleted);
    if (activeCandidates.length === 0) return null;

    const activeEntry = normalizedPhones.find((p) => p.isActive);
    const targetDigits =
      normalizePhoneNumber(currentDisplayPhone) || activeEntry?.normalizedDigits || "";
    if (targetDigits) {
      const sameNumber = activeCandidates.find((p) => p.normalizedDigits === targetDigits);
      if (sameNumber) return sameNumber;
    }

    // Prioriza linha CONNECTED, depois PENDING/UNVERIFIED
    return (
      activeCandidates.find((p) => p.phoneState === "CONNECTED") ||
      activeCandidates.find((p) => p.phoneState === "PENDING") ||
      activeCandidates[0]
    );
  }

  /**
   * Lista todos os números cadastrados na WABA atual com ordenação inteligente
   * @returns {Promise<{ success: boolean, phones?: Array<object>, activePhoneId?: string, replacementCandidate?: object|null, error?: string }>}
   */
  async listWabaPhoneNumbers() {
    const validation = this.configManager.validateCredentials();
    const cfg = this.configManager.getConfig();
    if (!cfg.accessToken || !cfg.wabaId) {
      return {
        success: false,
        error: validation.isValid
          ? "WABA ID não configurado para listar os números da conta."
          : `Conta WhatsApp não conectada (${validation.missing.join(", ")}).`,
      };
    }

    if (typeof this.apiClient.getWabaPhoneNumbers !== "function") {
      return { success: false, error: "Listagem de números da WABA indisponível neste cliente." };
    }

    const res = await this.apiClient.getWabaPhoneNumbers(cfg.wabaId);
    if (!res.success) {
      return { success: false, error: res.error || "Falha ao listar números da conta Meta." };
    }

    const activeId = String(cfg.phoneNumberId || "").trim();
    const orderRank = {
      CONNECTED: 1,
      PENDING: 2,
      UNVERIFIED: 3,
      DISCONNECTED: 4,
      BANNED: 5,
      DELETED: 6,
    };

    const phones = (res.phones || [])
      .map((p) => this._normalizeWabaPhone(p, activeId))
      .sort((a, b) => {
        if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
        return (orderRank[a.phoneState] || 9) - (orderRank[b.phoneState] || 9);
      });

    const replacementCandidate = this._findReplacementCandidate(
      phones,
      this.accountInfo.displayPhoneNumber || ""
    );

    this.accountInfo.wabaPhoneCount = phones.filter((p) => !p.isDeleted).length;
    this.accountInfo.availablePhones = phones;
    if (this.accountInfo.phoneDeleted) {
      this.accountInfo.replacementCandidate = replacementCandidate;
    }

    return {
      success: true,
      phones,
      activePhoneId: activeId,
      replacementCandidate,
    };
  }

  /**
   * Alterna o Phone Number ID ativo nesta máquina para outro número da mesma WABA (sem refazer OAuth)
   * @param {string} newPhoneNumberId
   * @returns {Promise<{ success: boolean, data?: object, error?: string }>}
   */
  async switchActivePhoneNumber(newPhoneNumberId) {
    const cleanId = String(newPhoneNumberId || "").trim();
    if (!/^\d+$/.test(cleanId)) {
      return { success: false, error: "Phone Number ID inválido para troca de linha." };
    }

    const cfg = this.configManager.getConfig();
    if (!cfg.accessToken) {
      return { success: false, error: "Token de acesso ausente. Reconecte sua conta Meta." };
    }

    // Persiste o novo phoneNumberId preservando token, WABA e demais configurações
    if (typeof this.configManager.saveToEnvFile === "function") {
      this.configManager.saveToEnvFile({ phoneNumberId: cleanId });
    } else if (typeof this.configManager.updateConfig === "function") {
      this.configManager.updateConfig({ phoneNumberId: cleanId });
    }

    this.accountInfo.phoneDeleted = false;
    this.accountInfo.replacementCandidate = null;

    const refreshed = await this.checkConnectionStatus({ retryOnNetworkError: false });
    return {
      success: Boolean(refreshed.success),
      data: refreshed.data || this.getAccountInfo(),
      error: refreshed.success ? undefined : refreshed.error,
    };
  }

  /**
   * Adiciona ou recadastra um número comercial na WABA atual via Graph API (sem abrir o WhatsApp Manager)
   * @param {{ cc: string, phoneNumber: string, verifiedName: string, autoSwitch?: boolean }} params
   */
  async addPhoneNumberToWaba({ cc, phoneNumber, verifiedName, autoSwitch = true } = {}) {
    const cfg = this.configManager.getConfig();
    if (!cfg.accessToken || !cfg.wabaId) {
      return {
        success: false,
        error: "Conta Meta não conectada ou WABA ID ausente. Conecte sua conta primeiro.",
      };
    }

    const res = await this.apiClient.addPhoneNumberToWaba({
      cc,
      phoneNumber,
      verifiedName,
      wabaId: cfg.wabaId,
    });

    if (!res.success || !res.phoneNumberId) {
      return {
        success: false,
        error: res.error || "Não foi possível cadastrar o número na conta WhatsApp Business.",
        code: res.code || null,
        subcode: res.subcode || null,
      };
    }

    if (autoSwitch) {
      const switched = await this.switchActivePhoneNumber(res.phoneNumberId);
      return {
        success: true,
        phoneNumberId: res.phoneNumberId,
        data: switched.data || this.getAccountInfo(),
      };
    }

    return { success: true, phoneNumberId: res.phoneNumberId };
  }

  /**
   * Solicita envio do código de verificação (SMS ou Ligação) para o número ativo ou especificado
   * @param {{ codeMethod?: "SMS"|"VOICE", language?: string, phoneNumberId?: string|null }} [params={}]
   */
  async requestPhoneVerificationCode({
    codeMethod = "SMS",
    language = "pt_BR",
    phoneNumberId = null,
  } = {}) {
    const validation = this.configManager.validateCredentials();
    if (!validation.isValid) {
      return {
        success: false,
        error: `Conta WhatsApp não conectada (${validation.missing.join(", ")}).`,
      };
    }

    const res = await this.apiClient.requestPhoneVerificationCode({
      codeMethod,
      language,
      phoneNumberId,
    });

    if (!res.success) {
      let reconciliation = null;
      if (res.phoneDeleted) {
        reconciliation = await this.listWabaPhoneNumbers();
      }
      return {
        success: false,
        error: res.error || "Não foi possível enviar o código de verificação.",
        code: res.code || null,
        phoneDeleted: Boolean(res.phoneDeleted),
        replacementCandidate: reconciliation?.replacementCandidate || null,
      };
    }

    return { success: true, data: res.data };
  }

  /**
   * Confirma o código OTP de 6 dígitos recebido via SMS ou Ligação e atualiza status da linha
   * @param {{ code: string, phoneNumberId?: string|null }} params
   */
  async verifyPhoneVerificationCode({ code, phoneNumberId = null } = {}) {
    const validation = this.configManager.validateCredentials();
    if (!validation.isValid) {
      return {
        success: false,
        error: `Conta WhatsApp não conectada (${validation.missing.join(", ")}).`,
      };
    }

    const res = await this.apiClient.verifyPhoneVerificationCode({ code, phoneNumberId });
    if (!res.success) {
      return {
        success: false,
        error: res.error || "Não foi possível validar o código de verificação informado.",
        code: res.code || null,
        phoneDeleted: Boolean(res.phoneDeleted),
      };
    }

    const refreshed = await this.checkConnectionStatus({ retryOnNetworkError: false });
    return {
      success: true,
      data: refreshed.data || this.getAccountInfo(),
    };
  }

  /**
   * Desregistra a sessão ativa da linha na Meta Cloud API (mantendo o número na WABA)
   */
  async deregisterPhoneNumber() {
    const validation = this.configManager.validateCredentials();
    if (!validation.isValid) {
      return {
        success: false,
        error: `Conta WhatsApp não conectada (${validation.missing.join(", ")}).`,
      };
    }

    if (String(this.accountInfo.platformType || "").toUpperCase() === "SMB") {
      return {
        success: false,
        code: "SMB_NOT_ALLOWED",
        error: "Não utilize /deregister em contas em Coexistência (SMB).",
      };
    }

    const res = await this.apiClient.deregisterPhoneNumber();
    if (!res.success) {
      return {
        success: false,
        error: res.error || "Falha ao desregistrar linha na Meta Cloud API.",
        code: res.code || null,
      };
    }

    const refreshed = await this.checkConnectionStatus({ retryOnNetworkError: false });
    return {
      success: true,
      data: refreshed.data || this.getAccountInfo(),
    };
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
   * Executa teste de conectividade, classificação real de status e auto-reconciliação de número deletado na WABA
   * @param {{ retryOnNetworkError?: boolean }} [options={}]
   */
  async checkConnectionStatus(options = {}) {
    const retryOnNetworkError = options.retryOnNetworkError !== false;
    const validation = this.configManager.validateCredentials();

    if (!validation.isValid) {
      this.accountInfo = {
        ...this.accountInfo,
        isConnected: false,
        isOperational: false,
        phoneDeleted: false,
        hasSavedCredentials: false,
        transientError: false,
        authExpired: false,
        hasSavedPin: false,
        phoneStatus: "UNKNOWN",
        phoneState: "UNKNOWN",
        replacementCandidate: null,
        availablePhones: [],
        businessId: null,
        businessName: null,
        wabaCurrency: null,
        paymentStatus: "UNKNOWN",
        hasPaymentIssue: false,
        canSendMessage: "UNKNOWN",
        paymentErrors: [],
        otherErrors: [],
        healthCheckSupported: false,
        billingUrls: null,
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
        const rawStatus = String(data.status || "UNKNOWN").toUpperCase();
        const codeVerif = String(data.code_verification_status || "UNKNOWN").toUpperCase();
        const phoneState = classifyPhoneState(rawStatus, codeVerif);
        const isDeleted = phoneState === "DELETED";

        this.accountInfo = {
          ...this.accountInfo,
          isConnected: true,
          isOperational: phoneState === "CONNECTED",
          phoneDeleted: isDeleted,
          hasSavedCredentials: true,
          transientError: false,
          authExpired: false,
          displayPhoneNumber: data.display_phone_number || null,
          verifiedName: data.verified_name || "Nome não cadastrado",
          qualityRating: data.quality_rating || "UNKNOWN",
          codeVerificationStatus: codeVerif,
          messagingLimitTier: tier,
          phoneStatus: rawStatus,
          phoneState,
          platformType: data.platform_type || "UNKNOWN",
          accountMode: data.account_mode || "UNKNOWN",
          hasSavedPin: pinStatus.hasSavedPin,
          replacementCandidate: null,
          lastCheckedAt: new Date(),
          errorMessage: isDeleted
            ? "Este Phone Number ID aparece como DELETED na Meta. Sincronize com o novo ID da WABA ou cadastre o número novamente."
            : null,
        };

        // Se o número atual foi deletado ou desconectado, busca automaticamente novos IDs na WABA
        if (isDeleted || phoneState === "DISCONNECTED") {
          try {
            const wabaList = await this.listWabaPhoneNumbers();
            if (wabaList.success) {
              this.accountInfo.replacementCandidate = wabaList.replacementCandidate || null;
              this.accountInfo.availablePhones = wabaList.phones || [];
              this.accountInfo.wabaPhoneCount = (wabaList.phones || []).filter((p) => !p.isDeleted).length;
            }
          } catch (_reconcileErr) {}
        }

        // Consulta saúde de pagamento (health_status) e resolve businessId + deep links do Billing Hub
        try {
          await this.checkBillingHealth();
        } catch (_billingErr) {}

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

      // Caso crítico: o Phone Number ID salvo foi DELETADO na Meta (erro #100 subcode 33 / object does not exist),
      // mas o Token + WABA continuam válidos! Mantém usuário autenticado para trocar/recadastrar sem refazer OAuth.
      if (!authExpired && !transientError && isDeletedPhoneMetaError(response)) {
        const wabaList = await this.listWabaPhoneNumbers();
        if (wabaList.success) {
          const deadEntry = (wabaList.phones || []).find((p) => p.isActive);
          this.accountInfo = {
            ...this.accountInfo,
            isConnected: true,
            isOperational: false,
            phoneDeleted: true,
            hasSavedCredentials: true,
            transientError: false,
            authExpired: false,
            displayPhoneNumber:
              deadEntry?.displayPhoneNumber || this.accountInfo.displayPhoneNumber || null,
            verifiedName:
              deadEntry?.verifiedName || this.accountInfo.verifiedName || "Linha deletada na Meta",
            phoneStatus: "DELETED",
            phoneState: "DELETED",
            platformType: "CLOUD_API",
            replacementCandidate: wabaList.replacementCandidate || null,
            availablePhones: wabaList.phones || [],
            wabaPhoneCount: (wabaList.phones || []).filter((p) => !p.isDeleted).length,
            lastCheckedAt: new Date(),
            errorMessage:
              "O Phone Number ID salvo nesta máquina foi deletado na Meta, mas sua conta WABA continua autenticada. Sincronize com o novo ID ou cadastre o número novamente.",
          };

          return {
            success: true,
            hasSavedCredentials: true,
            transientError: false,
            authExpired: false,
            data: this.accountInfo,
          };
        }
      }

      this.accountInfo = {
        ...this.accountInfo,
        isConnected: false,
        isOperational: false,
        phoneDeleted: false,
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
        isOperational: false,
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

    // Garante leitura prévia de platformType e status real
    if (
      !this.accountInfo.platformType ||
      this.accountInfo.platformType === "UNKNOWN" ||
      !this.accountInfo.phoneState ||
      this.accountInfo.phoneState === "UNKNOWN"
    ) {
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

    if (this.accountInfo.phoneDeleted || this.accountInfo.phoneState === "DELETED") {
      const wabaList = await this.listWabaPhoneNumbers();
      return {
        success: false,
        code: "PHONE_DELETED",
        phoneDeleted: true,
        needsReconcileOrReadd: true,
        replacementCandidate: wabaList.replacementCandidate || this.accountInfo.replacementCandidate || null,
        availablePhones: wabaList.phones || this.accountInfo.availablePhones || [],
        error:
          "Este Phone Number ID foi deletado na Meta e não aceita novo registro. Use 'Trocar / Gerenciar Números' para sincronizar com o novo ID recadastrado ou cadastrar o número novamente.",
      };
    }

    if (this.accountInfo.phoneState === "UNVERIFIED") {
      return {
        success: false,
        code: "NEEDS_OTP_VERIFICATION",
        needsOtpVerification: true,
        error:
          "Este número ainda precisa ser verificado por código SMS ou Ligação antes de ativar o PIN na Cloud API.",
      };
    }

    const res = await this.apiClient.registerPhoneNumber(pinCheck.pin);
    if (!res.success) {
      if (res.phoneDeleted) {
        const wabaList = await this.listWabaPhoneNumbers();
        this.accountInfo.phoneDeleted = true;
        this.accountInfo.phoneState = "DELETED";
        this.accountInfo.phoneStatus = "DELETED";
        this.accountInfo.isOperational = false;
        return {
          success: false,
          code: "PHONE_DELETED",
          phoneDeleted: true,
          needsReconcileOrReadd: true,
          replacementCandidate: wabaList.replacementCandidate || null,
          availablePhones: wabaList.phones || [],
          error: res.error,
        };
      }

      if (res.needsOtp || res.code === 133006) {
        return {
          success: false,
          code: "NEEDS_OTP_VERIFICATION",
          needsOtpVerification: true,
          error: res.error,
        };
      }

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

    // Salva o PIN no cofre local criptografado (DPAPI/AES) para consulta futura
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
   * Fluxo API-First para redefinir PIN esquecido e ativar a linha direto no Zwei Chat Premium:
   *   1. Verifica se o número não foi deletado e se o OTP já está confirmado
   *   2. Tenta sobrescrever o PIN direto via POST /{phoneNumberId} ({ pin: newPin })
   *   3. Se a linha estiver PENDING/DISCONNECTED, conclui imediatamente com POST /{phoneNumberId}/register
   *   4. Só sinaliza fallback para WhatsApp Manager se a própria Meta recusar a redefinição via API
   * @param {string} newPin
   */
  async resetAndRegisterPin(newPin) {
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

    // Atualiza estado real da linha na Meta antes de decidir os passos
    await this.checkConnectionStatus({ retryOnNetworkError: false });

    if (String(this.accountInfo.platformType || "").toUpperCase() === "SMB") {
      return {
        success: false,
        code: "SMB_NOT_ALLOWED",
        error:
          "Este número está em modo Coexistência (app WhatsApp Business no celular). O PIN 2FA é gerenciado diretamente no aplicativo do celular.",
      };
    }

    if (this.accountInfo.phoneDeleted || this.accountInfo.phoneState === "DELETED") {
      const wabaList = await this.listWabaPhoneNumbers();
      return {
        success: false,
        code: "PHONE_DELETED",
        phoneDeleted: true,
        needsReconcileOrReadd: true,
        replacementCandidate: wabaList.replacementCandidate || this.accountInfo.replacementCandidate || null,
        availablePhones: wabaList.phones || this.accountInfo.availablePhones || [],
        error:
          "Este Phone Number ID foi deletado na Meta. Sincronize com o novo ID da WABA ou cadastre o número novamente pelo Gerenciador de Números.",
      };
    }

    if (this.accountInfo.phoneState === "UNVERIFIED") {
      return {
        success: false,
        code: "NEEDS_OTP_VERIFICATION",
        needsOtpVerification: true,
        error:
          "Este número ainda precisa ser verificado por código SMS ou Ligação antes de redefinir o PIN e ativar a linha.",
      };
    }

    const wasOperational = this.accountInfo.phoneState === "CONNECTED";

    // Passo 1 (API-First): tenta definir/sobrescrever o PIN direto via POST /{phoneNumberId}
    const setPinRes = await this.apiClient.setTwoStepVerificationPin(pinCheck.pin);

    if (!setPinRes.success) {
      if (setPinRes.phoneDeleted) {
        const wabaList = await this.listWabaPhoneNumbers();
        this.accountInfo.phoneDeleted = true;
        this.accountInfo.phoneState = "DELETED";
        this.accountInfo.phoneStatus = "DELETED";
        this.accountInfo.isOperational = false;
        return {
          success: false,
          code: "PHONE_DELETED",
          phoneDeleted: true,
          needsReconcileOrReadd: true,
          replacementCandidate: wabaList.replacementCandidate || null,
          availablePhones: wabaList.phones || [],
          error: setPinRes.error,
        };
      }

      if (setPinRes.rateLimitedRegistration) {
        return {
          success: false,
          code: setPinRes.code || null,
          rateLimitedRegistration: true,
          requiresWhatsAppManagerFallback: true,
          recoveryUrl: this.getWhatsAppManagerRecoveryUrl(),
          error: setPinRes.error,
        };
      }

      // Se a linha já estava CONNECTED e o POST /{phoneId} falhou, precisa do plano B
      if (wasOperational) {
        return {
          success: false,
          code: setPinRes.code || null,
          subcode: setPinRes.subcode || null,
          fbtraceId: setPinRes.fbtraceId || null,
          pinMismatch: Boolean(setPinRes.pinMismatch || setPinRes.code === 133005),
          requiresWhatsAppManagerFallback: true,
          recoveryUrl: this.getWhatsAppManagerRecoveryUrl(),
          error:
            setPinRes.error ||
            "A Meta não permitiu alterar o PIN diretamente pela API para este número.",
        };
      }
      // Se estava PENDING/DISCONNECTED, ainda tentamos o Passo 2 (/register) uma única vez
      // porque contas sem PIN prévio podem recusar POST /{phoneId} antes do primeiro /register
    }

    // Se a linha já estava CONNECTED e o POST /{phoneId} funcionou, concluído!
    if (wasOperational && setPinRes.success) {
      const vaultRes = this._savePinToVault(null, pinCheck.pin, "change");
      return {
        success: true,
        data: this.getAccountInfo(),
        hasSavedPin: vaultRes.saved,
        updatedAt: vaultRes.updatedAt,
        resetViaApi: true,
      };
    }

    // Passo 2: Conclui o registro da linha PENDING/DISCONNECTED com o novo PIN
    const regRes = await this.apiClient.registerPhoneNumber(pinCheck.pin);
    if (!regRes.success) {
      if (regRes.phoneDeleted) {
        const wabaList = await this.listWabaPhoneNumbers();
        return {
          success: false,
          code: "PHONE_DELETED",
          phoneDeleted: true,
          needsReconcileOrReadd: true,
          replacementCandidate: wabaList.replacementCandidate || null,
          availablePhones: wabaList.phones || [],
          error: regRes.error,
        };
      }

      if (regRes.needsOtp || regRes.code === 133006) {
        return {
          success: false,
          code: "NEEDS_OTP_VERIFICATION",
          needsOtpVerification: true,
          error: regRes.error,
        };
      }

      return {
        success: false,
        code: regRes.code || null,
        subcode: regRes.subcode || null,
        fbtraceId: regRes.fbtraceId || null,
        pinMismatch: Boolean(regRes.pinMismatch || regRes.code === 133005),
        rateLimitedRegistration: Boolean(regRes.rateLimitedRegistration),
        requiresWhatsAppManagerFallback: true,
        recoveryUrl: this.getWhatsAppManagerRecoveryUrl(),
        error:
          regRes.pinMismatch || regRes.code === 133005
            ? "A Meta recusou sobrescrever o PIN existente pela API (erro 133005). Como último recurso, desative a verificação em duas etapas no WhatsApp Manager via confirmação por e-mail e volte para cadastrar o novo PIN."
            : regRes.error || "A Meta recusou redefinir e registrar o PIN diretamente pela API.",
      };
    }

    const vaultRes = this._savePinToVault(null, pinCheck.pin, setPinRes.success ? "reset" : "register");
    const refreshed = await this.checkConnectionStatus({ retryOnNetworkError: false });

    return {
      success: true,
      data: refreshed.data || this.getAccountInfo(),
      hasSavedPin: vaultRes.saved,
      updatedAt: vaultRes.updatedAt,
      resetViaApi: Boolean(setPinRes.success),
    };
  }

  /**
   * Altera ou redefine o PIN de verificação em duas etapas (6 dígitos).
   * Para linhas PENDING/DISCONNECTED, delega ao fluxo API-First resetAndRegisterPin.
   * @param {string} newPin
   */
  async changeTwoStepPin(newPin) {
    return this.resetAndRegisterPin(newPin);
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
  classifyPhoneState,
  buildMetaBillingUrls,
};
