// services/metaProfileService.js
// Serviço de Gestão do Perfil Comercial do WhatsApp Business (Meta Cloud API)

const fs = require("fs");
const metaConfig = require("../config/metaConfig");
const { storagePaths } = require("./storagePaths");
const {
  metaApiClient,
  BUSINESS_PROFILE_LIMITS,
  VALID_BUSINESS_VERTICALS,
  detectImageMimeFromBuffer,
  validateBusinessProfilePayload,
} = require("../client/metaApiClient");

let logger = console;
try {
  logger = require("electron-log");
} catch (_err) {
  logger = console;
}

/**
 * Catálogo de categorias comerciais oficiais aceitas pela Meta (vertical) com rótulos em PT-BR
 */
const BUSINESS_VERTICAL_OPTIONS = Object.freeze([
  { value: "OTHER", label: "Outros" },
  { value: "PROF_SERVICES", label: "Serviços Profissionais" },
  { value: "RETAIL", label: "Compras e Varejo" },
  { value: "RESTAURANT", label: "Restaurante e Alimentação" },
  { value: "BEAUTY", label: "Beleza, Spa e Salão" },
  { value: "HEALTH", label: "Saúde e Medicina" },
  { value: "EDU", label: "Educação" },
  { value: "AUTO", label: "Automotivo" },
  { value: "APPAREL", label: "Vestuário e Moda" },
  { value: "FINANCE", label: "Finanças e Serviços Bancários" },
  { value: "TRAVEL", label: "Viagens e Transporte" },
  { value: "HOTEL", label: "Hotelaria e Hospedagem" },
  { value: "GROCERY", label: "Supermercado e Mercearia" },
  { value: "ENTERTAIN", label: "Entretenimento" },
  { value: "EVENT_PLAN", label: "Organização de Eventos" },
  { value: "NONPROFIT", label: "Organização sem Fins Lucrativos" },
  { value: "GOVT", label: "Serviço Público / Governo" },
  { value: "ALCOHOL", label: "Bebidas Alcoólicas" },
  { value: "OTC_DRUGS", label: "Farmácia / Medicamentos sem Receita" },
  { value: "MATRIMONY_SERVICE", label: "Serviços de Relacionamento / Matrimônio" },
  { value: "ONLINE_GAMBLING", label: "Jogos e Apostas Online" },
  { value: "PHYSICAL_GAMBLING", label: "Jogos e Apostas Presenciais" },
]);

const CACHE_TTL_MS = 60 * 1000; // 1 minuto
const MAX_BASE64_STRING_LENGTH = Math.ceil((BUSINESS_PROFILE_LIMITS.PHOTO_MAX_BYTES * 4) / 3) + 256;
const DEFAULT_PHOTO_VERIFY_DELAYS_MS = [1200, 2500];

class MetaProfileService {
  constructor(apiClient = metaApiClient, configManager = metaConfig, options = {}) {
    this.apiClient = apiClient;
    this.configManager = configManager;
    this.cachedProfile = null;
    this.lastFetchedAt = null;
    this.photoVerifyDelaysMs = Array.isArray(options.photoVerifyDelaysMs)
      ? options.photoVerifyDelaysMs
      : DEFAULT_PHOTO_VERIFY_DELAYS_MS;
    this.accountInfoProvider =
      typeof options.accountInfoProvider === "function" ? options.accountInfoProvider : null;
    this.writeDiagnostics = options.writeDiagnostics !== false;
  }

  /**
   * Obtém metadados atuais da conta (platformType, phoneStatus) sem quebrar em ambiente de teste
   * @private
   */
  _getAccountContext() {
    try {
      if (this.accountInfoProvider) {
        return this.accountInfoProvider() || {};
      }
      const { metaAccountService } = require("./metaAccountService");
      return metaAccountService?.getAccountInfo?.() || {};
    } catch (_err) {
      return {};
    }
  }

  /**
   * Grava diagnóstico seguro da última falha/aviso de perfil (sem expor tokens ou bytes de imagem)
   * @private
   */
  _recordDiagnostic(report) {
    try {
      const cfg = this.configManager?.getConfig?.() || {};
      const acct = this._getAccountContext();
      const safeReport = {
        timestamp: new Date().toISOString(),
        appId: cfg.appId || "",
        phoneNumberId: cfg.phoneNumberId || "",
        apiVersion: cfg.apiVersion || "",
        phoneStatus: acct.phoneStatus || "UNKNOWN",
        platformType: acct.platformType || "UNKNOWN",
        accountMode: acct.accountMode || "UNKNOWN",
        ...report,
      };
      logger?.warn?.("[MetaProfileService] Diagnóstico de perfil:", JSON.stringify(safeReport));
      if (this.writeDiagnostics) {
        const diagPath = storagePaths.getDiagnosticsPath("last-profile-error.json");
        fs.writeFileSync(diagPath, JSON.stringify(safeReport, null, 2), "utf-8");
      }
    } catch (_err) {
      // Nunca impede o fluxo principal por erro de gravação de log
    }
  }

  /**
   * Enriquece erros genéricos (ex: Meta Error 1) com contexto de conta (Coexistência SMB / PENDING)
   * @private
   */
  _enrichErrorWithAccountContext(baseError, apiRes = {}) {
    const acct = this._getAccountContext();
    const isCode1 = apiRes?.code === 1 && !apiRes?.subcode;
    if (!isCode1) return baseError;

    if (String(acct.platformType || "").toUpperCase() === "SMB") {
      return "Este número está em modo Coexistência (vinculado ao app WhatsApp Business no celular). A Meta bloqueia alterações de perfil via API nesse modo — edite foto, descrição e links diretamente no aplicativo WhatsApp Business do aparelho.";
    }
    if (String(acct.phoneStatus || "").toUpperCase() === "DELETED" || acct.phoneDeleted) {
      return "Este Phone Number ID foi removido/deletado na Meta. Clique em 'Trocar / Gerenciar Números' em Configurações para sincronizar o novo ID recadastrado ou adicionar o número novamente.";
    }
    if (String(acct.phoneState || "").toUpperCase() === "UNVERIFIED") {
      return "Este número ainda precisa ser confirmado por código SMS ou Ligação em 'Trocar / Gerenciar Números' antes de editar o perfil.";
    }
    if (String(acct.phoneStatus || "").toUpperCase() === "PENDING") {
      return "Este número ainda está com status PENDING (pendente de registro) na Meta Cloud API. Clique em 'Ativar Número na Cloud API' acima para concluir o registro com seu PIN de 6 dígitos.";
    }
    return baseError;
  }

  /**
   * Limpa o cache em memória (chamado ao trocar de conta, salvar credenciais ou desconectar)
   */
  clearCache() {
    this.cachedProfile = null;
    this.lastFetchedAt = null;
  }

  /**
   * Retorna o último perfil em cache sem realizar chamadas de rede
   * @returns {object|null}
   */
  getCachedProfile() {
    return this.cachedProfile ? { ...this.cachedProfile } : null;
  }

  /**
   * Decodifica e valida com segurança um payload de imagem enviado pelo Renderer ou Node
   * @param {object} imagePayload - { base64?: string, bytes?: Buffer|Uint8Array|number[], fileName?: string }
   * @returns {{ valid: boolean, buffer?: Buffer, mimeType?: string, fileName?: string, error?: string }}
   */
  decodeAndValidateImage(imagePayload) {
    if (!imagePayload || typeof imagePayload !== "object") {
      return { valid: false, error: "Dados da foto de perfil não informados." };
    }

    let buffer = null;

    if (Buffer.isBuffer(imagePayload.bytes)) {
      buffer = imagePayload.bytes;
    } else if (imagePayload.bytes instanceof Uint8Array) {
      buffer = Buffer.from(imagePayload.bytes);
    } else if (Array.isArray(imagePayload.bytes)) {
      buffer = Buffer.from(imagePayload.bytes);
    } else if (typeof imagePayload.base64 === "string" && imagePayload.base64.trim().length > 0) {
      const raw = imagePayload.base64.trim();
      const base64Body = raw.includes(",") ? raw.slice(raw.indexOf(",") + 1) : raw;

      if (base64Body.length > MAX_BASE64_STRING_LENGTH) {
        return {
          valid: false,
          error: "A foto de perfil excede o limite máximo de 5 MB permitido pela Meta.",
        };
      }

      try {
        buffer = Buffer.from(base64Body, "base64");
      } catch (_err) {
        return { valid: false, error: "Não foi possível decodificar os dados da imagem selecionada." };
      }
    }

    if (!buffer || buffer.length === 0) {
      return { valid: false, error: "A imagem selecionada está vazia ou corrompida." };
    }

    if (buffer.length > BUSINESS_PROFILE_LIMITS.PHOTO_MAX_BYTES) {
      return {
        valid: false,
        error: "A foto de perfil excede o limite máximo de 5 MB permitido pela Meta.",
      };
    }

    const mimeType = detectImageMimeFromBuffer(buffer);
    if (!mimeType) {
      return {
        valid: false,
        error:
          "Formato de imagem não suportado. Selecione um arquivo JPEG (.jpg/.jpeg) ou PNG (.png) válido.",
      };
    }

    return {
      valid: true,
      buffer,
      mimeType,
      fileName: imagePayload.fileName || (mimeType === "image/png" ? "profile.png" : "profile.jpg"),
    };
  }

  /**
   * Busca o Perfil Comercial atual na Meta Cloud API (com suporte a cache leve)
   * @param {{ forceRefresh?: boolean }} [options={}]
   * @returns {Promise<{ success: boolean, profile?: object, verticals?: Array, limits?: object, fromCache?: boolean, error?: string }>}
   */
  async getProfile(options = {}) {
    const forceRefresh = Boolean(options && options.forceRefresh);
    const validation = this.configManager.validateCredentials();

    if (!validation.isValid) {
      return {
        success: false,
        error: `Conta WhatsApp não conectada (${validation.missing.join(", ")}).`,
      };
    }

    if (
      !forceRefresh &&
      this.cachedProfile &&
      this.lastFetchedAt &&
      Date.now() - this.lastFetchedAt < CACHE_TTL_MS
    ) {
      return {
        success: true,
        profile: { ...this.cachedProfile, websites: [...(this.cachedProfile.websites || [])] },
        verticals: BUSINESS_VERTICAL_OPTIONS,
        limits: BUSINESS_PROFILE_LIMITS,
        fromCache: true,
      };
    }

    try {
      const response = await this.apiClient.getBusinessProfile();
      if (!response.success || !response.profile) {
        return {
          success: false,
          error: response.error || "Não foi possível carregar o perfil comercial na Meta.",
        };
      }

      const p = response.profile;
      const normalized = {
        about: p.about || "",
        address: p.address || "",
        description: p.description || "",
        email: p.email || "",
        vertical: p.vertical || "OTHER",
        websites: Array.isArray(p.websites) ? p.websites.filter(Boolean).slice(0, 2) : [],
        profilePictureUrl: p.profile_picture_url || "",
        fetchedAt: new Date().toISOString(),
      };

      this.cachedProfile = normalized;
      this.lastFetchedAt = Date.now();

      return {
        success: true,
        profile: { ...normalized, websites: [...normalized.websites] },
        verticals: BUSINESS_VERTICAL_OPTIONS,
        limits: BUSINESS_PROFILE_LIMITS,
        fromCache: false,
      };
    } catch (error) {
      return {
        success: false,
        error: error.message || "Erro inesperado ao consultar perfil comercial na Meta.",
      };
    }
  }

  /**
   * Atualiza campos de texto e/ou foto do Perfil Comercial na Meta Cloud API.
   * Valida todos os campos e a imagem localmente antes de iniciar qualquer chamada HTTP.
   *
   * Nota (Fase 2 futura): alteração de Nome de Exibição (`new_display_name` + `/register`)
   * seguirá em método dedicado neste serviço quando habilitada.
   *
   * @param {object} updateData
   * @returns {Promise<{ success: boolean, profile?: object, photoUpdated?: boolean, stage?: string, warning?: string, error?: string }>}
   */
  async updateProfile(updateData = {}) {
    const validation = this.configManager.validateCredentials();
    if (!validation.isValid) {
      return {
        success: false,
        error: `Conta WhatsApp não conectada (${validation.missing.join(", ")}).`,
      };
    }

    if (!updateData || typeof updateData !== "object") {
      return { success: false, error: "Dados de atualização do perfil inválidos." };
    }

    const hasPicture = Boolean(updateData.picture);
    let decodedImage = null;

    // 1. Valida imagem localmente antes de qualquer requisição de rede
    if (hasPicture) {
      decodedImage = this.decodeAndValidateImage(updateData.picture);
      if (!decodedImage.valid) {
        return { success: false, stage: "photo_validation", error: decodedImage.error };
      }
    }

    // 2. Monta payload de campos de texto respeitando regras estritas da Meta
    // Quando há snapshot em cache, envia apenas campos realmente alterados para evitar
    // que campos vazios/intocados (ex: address:"", email:"", websites:[]) causem rejeições desnecessárias na Meta.
    const apiPayload = {};
    const snap = this.cachedProfile;
    const previousAbout = snap?.about || "";
    const previousVertical = snap?.vertical || "";
    const previousPictureUrl = snap?.profilePictureUrl || "";

    if (updateData.about !== undefined) {
      const cleanAbout = String(updateData.about ?? "")
        .replace(/\r\n?/g, "\n")
        .trim();

      if (cleanAbout.length > 0) {
        if (!snap || cleanAbout !== previousAbout) {
          apiPayload.about = cleanAbout;
        }
      } else if (previousAbout.length > 0) {
        return {
          success: false,
          stage: "validation",
          error:
            "O campo Recado / Status do Perfil não pode ser deixado vazio (a Meta exige entre 1 e 139 caracteres).",
        };
      }
      // Se já era vazio antes e continua vazio, omite `about` para permitir salvar outros campos/foto
    }

    if (updateData.description !== undefined) {
      const cleanDesc = String(updateData.description ?? "")
        .replace(/\r\n?/g, "\n")
        .trim();
      if (!snap || cleanDesc !== (snap.description || "")) {
        apiPayload.description = cleanDesc;
      }
    }

    if (updateData.address !== undefined) {
      const cleanAddr = String(updateData.address ?? "")
        .replace(/\r\n?/g, " ")
        .trim();
      if (!snap || cleanAddr !== (snap.address || "")) {
        apiPayload.address = cleanAddr;
      }
    }

    if (updateData.email !== undefined) {
      const cleanEmail = String(updateData.email ?? "").trim();
      if (!snap || cleanEmail !== (snap.email || "")) {
        apiPayload.email = cleanEmail;
      }
    }

    if (
      updateData.vertical !== undefined &&
      updateData.vertical !== null &&
      String(updateData.vertical).trim() !== ""
    ) {
      const upperVertical = String(updateData.vertical).trim().toUpperCase();
      // Só envia `vertical` se mudou (ou sem cache), evitando enviar categorias legadas inválidas (ex: UNDEFINED)
      if (
        VALID_BUSINESS_VERTICALS.includes(upperVertical) &&
        (!snap || upperVertical !== previousVertical)
      ) {
        apiPayload.vertical = upperVertical;
      } else if (!VALID_BUSINESS_VERTICALS.includes(upperVertical) && upperVertical !== previousVertical) {
        apiPayload.vertical = upperVertical; // Deixa validateBusinessProfilePayload reportar erro amigável
      }
    }

    if (updateData.websites !== undefined) {
      if (!Array.isArray(updateData.websites)) {
        return { success: false, stage: "validation", error: "Lista de websites inválida." };
      }
      const cleanWebsites = updateData.websites
        .map((url) => String(url ?? "").trim())
        .filter((url) => url.length > 0);
      const prevWebsites = Array.isArray(snap?.websites) ? snap.websites.filter(Boolean) : [];
      const websitesChanged =
        !snap ||
        cleanWebsites.length !== prevWebsites.length ||
        cleanWebsites.some((url, idx) => url !== prevWebsites[idx]);

      if (websitesChanged) {
        apiPayload.websites = cleanWebsites;
      }
    }

    // Se o chamador reenviou explicitamente os mesmos valores sem alterar nada e sem foto
    if (!hasPicture && Object.keys(apiPayload).length === 0) {
      return {
        success: false,
        stage: "validation",
        error: "Nenhuma alteração foi detectada nos campos do perfil para enviar à Meta.",
      };
    }

    // 3. Pré-valida todo o payload (simulando handle se houver foto) antes de subir a imagem para a Meta
    const preValidationPayload = hasPicture
      ? { ...apiPayload, profile_picture_handle: "__pending_upload__" }
      : apiPayload;

    const payloadValidation = validateBusinessProfilePayload(preValidationPayload);
    if (!payloadValidation.valid) {
      return { success: false, stage: "validation", error: payloadValidation.error };
    }

    const textFieldKeys = Object.keys(apiPayload);

    // 4. Se houver nova foto, executa o Meta Resumable Upload API (2 etapas)
    if (hasPicture && decodedImage) {
      const uploadRes = await this.apiClient.uploadProfilePictureHandle({
        buffer: decodedImage.buffer,
        fileName: decodedImage.fileName,
      });

      if (!uploadRes.success || !uploadRes.handle) {
        this._recordDiagnostic({
          stage: "photo_upload",
          sentFields: [...textFieldKeys, "profile_picture_handle"],
          imageBytes: decodedImage.buffer.length,
          imageMime: decodedImage.mimeType,
          status: uploadRes.status || null,
          code: uploadRes.code || null,
          subcode: uploadRes.subcode || null,
          fbtraceId: uploadRes.fbtraceId || null,
          rawError: uploadRes.raw || uploadRes.error,
        });
        return {
          success: false,
          stage: "photo_upload",
          fbtraceId: uploadRes.fbtraceId || null,
          error: this._enrichErrorWithAccountContext(
            uploadRes.error || "Falha ao enviar a nova foto de perfil para a Meta.",
            uploadRes
          ),
        };
      }

      apiPayload.profile_picture_handle = uploadRes.handle;
    }

    // 5. Envia atualização consolidada do perfil comercial para a Meta
    let updateRes = await this.apiClient.updateBusinessProfile(apiPayload);
    let partialWarning = "";

    // Se falhou com Meta Error 1 enviando foto + texto juntos, tenta isolar (texto separado de foto)
    if (
      !updateRes.success &&
      hasPicture &&
      textFieldKeys.length > 0 &&
      (updateRes.code === 1 || (updateRes.status && updateRes.status >= 500))
    ) {
      const textOnlyPayload = {};
      for (const k of textFieldKeys) {
        textOnlyPayload[k] = apiPayload[k];
      }
      const photoOnlyPayload = {
        profile_picture_handle: apiPayload.profile_picture_handle,
      };

      const textRes = await this.apiClient.updateBusinessProfile(textOnlyPayload);
      const photoRes = await this.apiClient.updateBusinessProfile(photoOnlyPayload);

      if (textRes.success && photoRes.success) {
        updateRes = { success: true, data: photoRes.data };
      } else if (textRes.success && !photoRes.success) {
        this._recordDiagnostic({
          stage: "profile_update_photo_split",
          sentFields: ["profile_picture_handle"],
          textSucceeded: true,
          status: photoRes.status || null,
          code: photoRes.code || null,
          subcode: photoRes.subcode || null,
          fbtraceId: photoRes.fbtraceId || null,
          rawError: photoRes.raw || photoRes.error,
        });
        updateRes = photoRes;
        partialWarning = "Os dados de texto foram salvos, mas a foto falhou: ";
      } else if (!textRes.success && photoRes.success) {
        this._recordDiagnostic({
          stage: "profile_update_text_split",
          sentFields: textFieldKeys,
          photoSucceeded: true,
          status: textRes.status || null,
          code: textRes.code || null,
          subcode: textRes.subcode || null,
          fbtraceId: textRes.fbtraceId || null,
          rawError: textRes.raw || textRes.error,
        });
        updateRes = textRes;
        partialWarning = "A foto foi enviada, mas os dados de texto falharam: ";
      }
    }

    if (!updateRes.success) {
      this._recordDiagnostic({
        stage: "profile_update",
        sentFields: Object.keys(apiPayload),
        hasPicture,
        status: updateRes.status || null,
        code: updateRes.code || null,
        subcode: updateRes.subcode || null,
        fbtraceId: updateRes.fbtraceId || null,
        rawError: updateRes.raw || updateRes.error,
      });
      return {
        success: false,
        stage: "profile_update",
        fbtraceId: updateRes.fbtraceId || null,
        error:
          partialWarning +
          this._enrichErrorWithAccountContext(
            updateRes.error || "Falha ao atualizar o perfil comercial na Meta.",
            updateRes
          ),
      };
    }

    // 6. Recarrega perfil oficial para sincronizar cache e verificar se a foto realmente foi aplicada na Meta
    this.clearCache();
    let refreshed = await this.getProfile({ forceRefresh: true });
    let photoVerified = !hasPicture;

    if (hasPicture && refreshed.success && refreshed.profile) {
      const checkPhotoReflected = (profileObj) => {
        const nextUrl = String(profileObj?.profilePictureUrl || "").trim();
        if (!nextUrl) return false;
        if (!previousPictureUrl) return true;
        return nextUrl !== previousPictureUrl;
      };

      photoVerified = checkPhotoReflected(refreshed.profile);

      // A Meta pode levar alguns segundos para propagar a nova foto no endpoint GET
      if (!photoVerified) {
        for (const delayMs of this.photoVerifyDelaysMs) {
          if (delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }
          this.clearCache();
          const retryRefresh = await this.getProfile({ forceRefresh: true });
          if (retryRefresh.success && retryRefresh.profile) {
            refreshed = retryRefresh;
            if (checkPhotoReflected(refreshed.profile)) {
              photoVerified = true;
              break;
            }
          }
        }
      }

      if (!photoVerified) {
        this._recordDiagnostic({
          stage: "photo_verification_unconfirmed",
          sentFields: Object.keys(apiPayload),
          hadPreviousPhoto: Boolean(previousPictureUrl),
          refreshedHasPhoto: Boolean(refreshed.profile?.profilePictureUrl),
        });
      }
    }

    if (refreshed.success && refreshed.profile) {
      const result = {
        success: true,
        profile: refreshed.profile,
        photoUpdated: hasPicture,
        photoVerified,
      };

      if (hasPicture && !photoVerified) {
        const acct = this._getAccountContext();
        if (String(acct.platformType || "").toUpperCase() === "SMB") {
          result.warning =
            "A Meta respondeu OK, mas este número está em Coexistência (app WhatsApp Business no celular), onde a foto de perfil costuma precisar ser alterada diretamente no aparelho.";
        } else {
          result.warning =
            "A Meta aceitou o envio da foto, mas a nova imagem ainda não apareceu no perfil oficial. Aguarde alguns instantes e clique em 'Recarregar da Meta' — se continuar sem foto, verifique o status do número (Conectado vs Pendente) no WhatsApp Manager.";
        }
      }

      return result;
    }

    return {
      success: true,
      photoUpdated: hasPicture,
      photoVerified: false,
      warning:
        "Perfil salvo na Meta com sucesso, mas não foi possível recarregar os dados imediatamente. Clique em 'Recarregar da Meta'.",
    };
  }

  /**
   * Atalho dedicado para atualizar somente a foto de perfil
   * @param {object} imagePayload
   * @returns {Promise<object>}
   */
  async updateProfilePicture(imagePayload) {
    return this.updateProfile({ picture: imagePayload });
  }
}

const metaProfileService = new MetaProfileService();

module.exports = {
  MetaProfileService,
  metaProfileService,
  BUSINESS_VERTICAL_OPTIONS,
};
