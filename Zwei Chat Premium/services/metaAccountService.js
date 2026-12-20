// services/metaAccountService.js
// Serviço de Diagnóstico, Monitoramento de Saúde e Qualidade da Conta WABA

const { metaApiClient } = require("../client/metaApiClient");
const metaConfig = require("../config/metaConfig");
const { rateLimiterService } = require("./rateLimiterService");

class MetaAccountService {
  constructor() {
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
      lastCheckedAt: null,
      errorMessage: null,
    };
  }

  /**
   * Obtém as informações em cache da conta
   * @returns {object}
   */
  getAccountInfo() {
    return { ...this.accountInfo };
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
    const validation = metaConfig.validateCredentials();

    if (!validation.isValid) {
      this.accountInfo = {
        ...this.accountInfo,
        isConnected: false,
        hasSavedCredentials: false,
        transientError: false,
        authExpired: false,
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
      let response = await metaApiClient.getPhoneNumberDetails();

      // Se houve erro transitório de rede no boot (ex: internet subindo), retenta 1 vez automaticamente
      if (!response.success && retryOnNetworkError) {
        const firstCheck = this._classifyError(response);
        if (firstCheck.transientError) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          response = await metaApiClient.getPhoneNumberDetails();
        }
      }

      if (response.success && response.data) {
        const data = response.data;
        const tier = data.messaging_limit_tier || "TIER_1K";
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
   * Testa credenciais provisórias informadas pelo usuário na tela de configuração
   * @param {object} testConfig
   * @returns {Promise<{ success: boolean, data?: object, error?: string }>}
   */
  async testCredentials(testConfig) {
    const originalConfig = metaConfig.getConfig();

    try {
      metaConfig.updateConfig(testConfig);
      const result = await metaApiClient.getPhoneNumberDetails();
      return result;
    } finally {
      // Restaura a configuração original se for apenas um teste isolado
      metaConfig.updateConfig(originalConfig);
    }
  }
}

// Exporta instância singleton
const metaAccountService = new MetaAccountService();
module.exports = {
  MetaAccountService,
  metaAccountService,
};
