// config/metaConfig.js
// Gerenciador e Validador de Configurações da Meta WhatsApp Cloud API
// Com persistência resiliente (descriptografia pós-app.whenReady + backup atômico de sessão)

const path = require("path");
const fs = require("fs");
const dotenv = require("dotenv");
const { cryptoStorageService } = require("../services/cryptoStorageService");
const { storagePaths } = require("../services/storagePaths");

// Carrega .env inicial se existir (pode ocorrer antes de app.whenReady())
const initialEnvPath = storagePaths.getEnvPath();
if (fs.existsSync(initialEnvPath)) {
  dotenv.config({ path: initialEnvPath });
} else {
  dotenv.config();
}

/**
 * Grava um arquivo de forma atômica (.tmp -> rename) garantindo que o diretório pai exista
 * @param {string} targetPath
 * @param {string} content
 */
function writeFileAtomic(targetPath, content) {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const tmpPath = `${targetPath}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, "utf-8");
    fs.renameSync(tmpPath, targetPath);
  } catch (renameErr) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_cleanupErr) {}
    fs.writeFileSync(targetPath, content, "utf-8");
  }
}

class MetaConfigManager {
  constructor() {
    // Guarda temporariamente token criptografado via DPAPI caso carregado antes de app.whenReady()
    this._pendingEncryptedToken = "";
    this.config = this._buildConfigFromEnv(process.env);
    this._applyRawAccessToken(process.env.META_ACCESS_TOKEN || "");
  }

  /**
   * Monta o objeto de configuração a partir de um mapa de variáveis de ambiente
   * @private
   */
  _buildConfigFromEnv(envSource = {}) {
    const resolvedAppId = envSource.META_APP_ID || "1824502742321385";
    const defaultConfigId =
      resolvedAppId === "1824502742321385" ? "4810652555845903" : "";
    const envConfigId = (envSource.META_CONFIG_ID || "").trim();
    const resolvedConfigId =
      resolvedAppId === "1824502742321385" &&
      (!envConfigId || envConfigId === "2064216567567338")
        ? defaultConfigId
        : envSource.META_CONFIG_ID !== undefined
          ? envConfigId
          : defaultConfigId;

    return {
      appId: resolvedAppId,
      configId: resolvedConfigId,
      phoneNumberId: (envSource.META_PHONE_NUMBER_ID || "").trim(),
      wabaId: (envSource.META_WABA_ID || "").trim(),
      businessId: (envSource.META_BUSINESS_ID || "").trim(),
      accessToken: "",
      appSecret: (envSource.META_APP_SECRET || "").trim(),
      verifyToken: (envSource.META_VERIFY_TOKEN || "").trim(),
      apiVersion: (envSource.META_GRAPH_API_VERSION || "v21.0").trim(),
      baseUrl: "https://graph.facebook.com",
      redirectUri:
        envSource.META_REDIRECT_URI ||
        (envSource.FIREBASE_PROJECT_ID
          ? `https://${envSource.FIREBASE_PROJECT_ID}.firebaseapp.com/__/auth/handler`
          : "https://zwei-chat-c9d1f.firebaseapp.com/__/auth/handler"),
      functionsUrl:
        envSource.FIREBASE_FUNCTIONS_URL ||
        "https://us-central1-zwei-chat-c9d1f.cloudfunctions.net/oauthExchange",
      firebaseProjectId: envSource.FIREBASE_PROJECT_ID || "zwei-chat-c9d1f",
    };
  }

  /**
   * Aplica um token bruto (em claro ou criptografado), adiando a descriptografia DPAPI
   * caso o Electron safeStorage ainda não esteja pronto.
   * @private
   */
  _applyRawAccessToken(rawToken) {
    const trimmed = String(rawToken || "").trim();
    if (!trimmed) {
      this.config.accessToken = "";
      this._pendingEncryptedToken = "";
      return;
    }

    const res = cryptoStorageService.decryptWithStatus(trimmed);
    if (res.deferred) {
      // Preserva o ciphertext para descriptografar assim que app.whenReady() disparar
      this._pendingEncryptedToken = trimmed;
      this.config.accessToken = "";
      return;
    }

    if (res.value) {
      this.config.accessToken = res.value;
      this._pendingEncryptedToken = "";
      return;
    }

    this.config.accessToken = "";
    this._pendingEncryptedToken = "";
  }

  /**
   * Tenta descriptografar automaticamente qualquer token DPAPI pendente assim que o safeStorage ficar disponível
   * @private
   */
  _ensureDecrypted() {
    if (
      !this.config.accessToken &&
      this._pendingEncryptedToken &&
      cryptoStorageService.isSafeStorageAvailable()
    ) {
      const res = cryptoStorageService.decryptWithStatus(this._pendingEncryptedToken);
      if (!res.deferred && res.value) {
        this.config.accessToken = res.value;
        this._pendingEncryptedToken = "";
      }
    }
  }

  /**
   * Retorna o caminho do arquivo de backup redundante de sessão no diretório data/ seguro
   * @returns {string}
   */
  getSessionBackupPath() {
    return storagePaths.getDataPath("meta-session.json");
  }

  /**
   * Lê o arquivo de backup de sessão se existir e for válido
   * @private
   * @returns {object|null}
   */
  _readSessionBackup() {
    try {
      const sessionPath = this.getSessionBackupPath();
      if (!fs.existsSync(sessionPath)) return null;
      const parsed = JSON.parse(fs.readFileSync(sessionPath, "utf-8"));
      if (parsed && typeof parsed === "object") {
        return parsed;
      }
    } catch (err) {
      console.warn("⚠️ Aviso ao ler meta-session.json:", err.message);
    }
    return null;
  }

  /**
   * Grava ou limpa o arquivo redundante de sessão (data/meta-session.json)
   * @private
   */
  _writeSessionBackup(encryptedToken, { clear = false } = {}) {
    try {
      const sessionPath = this.getSessionBackupPath();
      if (clear) {
        if (fs.existsSync(sessionPath)) {
          fs.unlinkSync(sessionPath);
        }
        return;
      }

      if (!this.config.phoneNumberId || !encryptedToken) {
        return;
      }

      const payload = {
        version: 1,
        appId: this.config.appId,
        configId: this.config.configId,
        phoneNumberId: this.config.phoneNumberId,
        wabaId: this.config.wabaId,
        businessId: this.config.businessId || "",
        encryptedAccessToken: encryptedToken,
        verifyToken: this.config.verifyToken,
        updatedAt: new Date().toISOString(),
      };

      writeFileAtomic(sessionPath, JSON.stringify(payload, null, 2));
    } catch (err) {
      console.warn("⚠️ Aviso ao gravar backup de sessão (meta-session.json):", err.message);
    }
  }

  /**
   * Recarrega as credenciais do disco (chamado logo após app.whenReady() no Electron).
   * Resolve definitivamente a descriptografia de tokens enc:dpapi: e restaura de meta-session.json
   * se o .env não contiver as credenciais do cliente conectado.
   * @returns {{ loaded: boolean, hasCredentials: boolean, restoredFromBackup: boolean, envPath: string }}
   */
  reloadFromDisk() {
    const envPath = storagePaths.getEnvPath();
    let parsedEnv = {};
    let loaded = false;

    if (fs.existsSync(envPath)) {
      try {
        parsedEnv = dotenv.parse(fs.readFileSync(envPath, "utf-8"));
        for (const [k, v] of Object.entries(parsedEnv)) {
          process.env[k] = v;
        }
        loaded = true;
      } catch (err) {
        console.warn("⚠️ Aviso ao reler arquivo .env:", err.message);
      }
    }

    const mergedEnv = { ...process.env, ...parsedEnv };
    this.config = this._buildConfigFromEnv(mergedEnv);
    this._applyRawAccessToken(mergedEnv.META_ACCESS_TOKEN || "");
    this._ensureDecrypted();

    // Fallback resiliente: se o .env estiver sem Phone ID ou Token (ex: após env:prod ou nova instalação),
    // tenta restaurar a sessão persistida em data/meta-session.json para o mesmo META_APP_ID
    let restoredFromBackup = false;
    const hasTokenInMemoryOrPending = Boolean(
      this.config.accessToken || this._pendingEncryptedToken
    );

    if (!this.config.phoneNumberId || !hasTokenInMemoryOrPending) {
      const backup = this._readSessionBackup();
      const appIdMatches =
        backup &&
        (!backup.appId || !this.config.appId || String(backup.appId) === String(this.config.appId));

      if (appIdMatches && backup.phoneNumberId && backup.encryptedAccessToken) {
        if (!this.config.phoneNumberId) {
          this.config.phoneNumberId = String(backup.phoneNumberId).trim();
          process.env.META_PHONE_NUMBER_ID = this.config.phoneNumberId;
        }
        if (!this.config.wabaId && backup.wabaId) {
          this.config.wabaId = String(backup.wabaId).trim();
          process.env.META_WABA_ID = this.config.wabaId;
        }
        if (!this.config.businessId && backup.businessId) {
          this.config.businessId = String(backup.businessId).trim();
          process.env.META_BUSINESS_ID = this.config.businessId;
        }
        if (!hasTokenInMemoryOrPending) {
          this._applyRawAccessToken(backup.encryptedAccessToken);
          this._ensureDecrypted();
          process.env.META_ACCESS_TOKEN = backup.encryptedAccessToken;
        }
        if (!this.config.verifyToken && backup.verifyToken) {
          this.config.verifyToken = String(backup.verifyToken).trim();
          process.env.META_VERIFY_TOKEN = this.config.verifyToken;
        }

        restoredFromBackup = Boolean(this.config.phoneNumberId && this.config.accessToken);
        loaded = loaded || restoredFromBackup;
      }
    }

    return {
      loaded,
      hasCredentials: this.validateCredentials().isValid,
      restoredFromBackup,
      envPath,
    };
  }

  /**
   * Obtém a configuração atual
   * @param {object} [options={}] - Opções de visualização ({ safeForClient: boolean })
   * @returns {object} Configurações ativas
   */
  getConfig(options = {}) {
    this._ensureDecrypted();
    const configCopy = { ...this.config };
    if (options.safeForClient || options.maskSecrets) {
      delete configCopy.appSecret;
    }
    return configCopy;
  }

  /**
   * Atualiza as configurações em tempo de execução
   * @param {object} newConfig - Novas credenciais parciais ou totais
   */
  updateConfig(newConfig) {
    if (!newConfig || typeof newConfig !== "object") return;

    if (newConfig.appId !== undefined) this.config.appId = String(newConfig.appId).trim();
    if (newConfig.configId !== undefined) this.config.configId = String(newConfig.configId).trim();
    if (newConfig.phoneNumberId !== undefined) this.config.phoneNumberId = String(newConfig.phoneNumberId).trim();
    if (newConfig.wabaId !== undefined) this.config.wabaId = String(newConfig.wabaId).trim();
    if (newConfig.businessId !== undefined) this.config.businessId = String(newConfig.businessId).trim();
    if (newConfig.accessToken !== undefined) {
      // Garante que o token armazenado em memória esteja sempre descriptografado quando possível
      this._applyRawAccessToken(newConfig.accessToken);
    }
    if (newConfig.appSecret !== undefined) this.config.appSecret = String(newConfig.appSecret).trim();
    if (newConfig.verifyToken !== undefined) this.config.verifyToken = String(newConfig.verifyToken).trim();
    if (newConfig.redirectUri !== undefined) this.config.redirectUri = String(newConfig.redirectUri).trim();
    if (newConfig.apiVersion !== undefined) this.config.apiVersion = String(newConfig.apiVersion).trim();
    if (newConfig.functionsUrl !== undefined) this.config.functionsUrl = String(newConfig.functionsUrl).trim();
    if (newConfig.firebaseProjectId !== undefined) this.config.firebaseProjectId = String(newConfig.firebaseProjectId).trim();
  }

  /**
   * Salva as configurações permanentemente no arquivo .env e no backup de sessão
   * criptografando credenciais sensíveis com escrita atômica.
   * @param {object} [newConfig={}] - Novas configurações a persistir
   * @param {{ allowClearToken?: boolean }} [options={}]
   * @returns {boolean} true se gravou com sucesso
   */
  saveToEnvFile(newConfig = {}, options = {}) {
    this._ensureDecrypted();
    const allowClearToken = Boolean(options && options.allowClearToken);

    // Se o usuário estiver atualizando campos sem passar accessToken explicitamente
    // e houver um token DPAPI pendente, preserva-o para não apagá-lo por engano
    const preservedPendingToken =
      !allowClearToken && newConfig.accessToken === undefined ? this._pendingEncryptedToken : "";

    this.updateConfig(newConfig);

    const envPath = storagePaths.getEnvPath();
    let envContent = "";
    if (fs.existsSync(envPath)) {
      envContent = fs.readFileSync(envPath, "utf-8");
    }

    // Criptografa o token de acesso sensível antes de gravar no disco
    let encryptedToken = "";
    if (this.config.accessToken) {
      encryptedToken = cryptoStorageService.encrypt(this.config.accessToken);
      this._pendingEncryptedToken = "";
    } else if (!allowClearToken && preservedPendingToken) {
      encryptedToken = preservedPendingToken;
      this._pendingEncryptedToken = preservedPendingToken;
    }

    const mapping = {
      META_APP_ID: this.config.appId,
      META_CONFIG_ID: this.config.configId,
      META_PHONE_NUMBER_ID: this.config.phoneNumberId,
      META_WABA_ID: this.config.wabaId,
      META_BUSINESS_ID: this.config.businessId,
      META_ACCESS_TOKEN: encryptedToken,
      META_VERIFY_TOKEN: this.config.verifyToken,
      META_REDIRECT_URI: this.config.redirectUri,
      META_GRAPH_API_VERSION: this.config.apiVersion,
      FIREBASE_FUNCTIONS_URL: this.config.functionsUrl,
      FIREBASE_PROJECT_ID: this.config.firebaseProjectId,
    };

    // Apenas persiste META_APP_SECRET se expressamente definido em ambiente dev
    if (this.config.appSecret) {
      mapping.META_APP_SECRET = this.config.appSecret;
    }

    let lines = envContent ? envContent.split(/\r?\n/) : [];
    const keysHandled = new Set();

    lines = lines.map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) return line;

      const equalIndex = line.indexOf("=");
      if (equalIndex === -1) return line;

      const key = line.slice(0, equalIndex).trim();
      if (key in mapping) {
        keysHandled.add(key);
        process.env[key] = mapping[key] || "";
        return `${key}=${mapping[key] || ""}`;
      }
      return line;
    });

    // Adiciona chaves que ainda não existiam no .env
    for (const [key, value] of Object.entries(mapping)) {
      if (!keysHandled.has(key) && value) {
        lines.push(`${key}=${value}`);
        process.env[key] = value;
      }
    }

    writeFileAtomic(envPath, lines.join("\n"));
    this._writeSessionBackup(encryptedToken, { clear: allowClearToken });
    return true;
  }

  /**
   * Limpa as credenciais do cliente (Desconectar explicitamente) e persiste no .env e no backup de sessão
   */
  clearCredentials() {
    this.config.phoneNumberId = "";
    this.config.wabaId = "";
    this.config.businessId = "";
    this.config.accessToken = "";
    this._pendingEncryptedToken = "";

    return this.saveToEnvFile(
      {
        phoneNumberId: "",
        wabaId: "",
        businessId: "",
        accessToken: "",
      },
      { allowClearToken: true }
    );
  }

  /**
   * Valida se as credenciais mínimas para envio de mensagens estão presentes
   * @returns {{ isValid: boolean, missing: string[], pendingDecryption?: boolean }}
   */
  validateCredentials() {
    this._ensureDecrypted();
    const missing = [];

    if (!this.config.phoneNumberId) missing.push("META_PHONE_NUMBER_ID");
    if (!this.config.accessToken) missing.push("META_ACCESS_TOKEN");

    return {
      isValid: missing.length === 0,
      missing,
      pendingDecryption: Boolean(!this.config.accessToken && this._pendingEncryptedToken),
    };
  }

  /**
   * Retorna a URL base formatada da Graph API com a versão configurada
   * @returns {string}
   */
  getApiBaseUrl() {
    return `${this.config.baseUrl}/${this.config.apiVersion}`;
  }

  /**
   * Retorna a URL do endpoint de mensagens para o Phone Number ID ativo
   * @returns {string}
   */
  getMessagesEndpoint() {
    return `${this.getApiBaseUrl()}/${this.config.phoneNumberId}/messages`;
  }
}

// Exporta instância singleton
const metaConfig = new MetaConfigManager();
metaConfig.MetaConfigManager = MetaConfigManager;
module.exports = metaConfig;
