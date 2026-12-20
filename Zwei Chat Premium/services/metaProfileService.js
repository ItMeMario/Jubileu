// services/metaProfileService.js
// Serviço de Gestão do Perfil Comercial do WhatsApp Business (Meta Cloud API)

const metaConfig = require("../config/metaConfig");
const {
  metaApiClient,
  BUSINESS_PROFILE_LIMITS,
  VALID_BUSINESS_VERTICALS,
  detectImageMimeFromBuffer,
  validateBusinessProfilePayload,
} = require("../client/metaApiClient");

/**
 * Catálogo de categorias comerciais oficiais da Meta (vertical) com rótulos em PT-BR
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
  { value: "NOT_A_BIZ", label: "Não é uma empresa" },
  { value: "UNDEFINED", label: "Não definido" },
]);

const CACHE_TTL_MS = 60 * 1000; // 1 minuto
const MAX_BASE64_STRING_LENGTH = Math.ceil((BUSINESS_PROFILE_LIMITS.PHOTO_MAX_BYTES * 4) / 3) + 256;

class MetaProfileService {
  constructor(apiClient = metaApiClient, configManager = metaConfig) {
    this.apiClient = apiClient;
    this.configManager = configManager;
    this.cachedProfile = null;
    this.lastFetchedAt = null;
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
    const apiPayload = {};
    const previousAbout = this.cachedProfile?.about || "";
    const previousVertical = this.cachedProfile?.vertical || "";

    if (updateData.about !== undefined) {
      const cleanAbout = String(updateData.about ?? "")
        .replace(/\r\n?/g, "\n")
        .trim();

      if (cleanAbout.length > 0) {
        apiPayload.about = cleanAbout;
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
      apiPayload.description = String(updateData.description ?? "")
        .replace(/\r\n?/g, "\n")
        .trim();
    }

    if (updateData.address !== undefined) {
      apiPayload.address = String(updateData.address ?? "")
        .replace(/\r\n?/g, " ")
        .trim();
    }

    if (updateData.email !== undefined) {
      apiPayload.email = String(updateData.email ?? "").trim();
    }

    if (
      updateData.vertical !== undefined &&
      updateData.vertical !== null &&
      String(updateData.vertical).trim() !== ""
    ) {
      const upperVertical = String(updateData.vertical).trim().toUpperCase();
      // Se a conta retornou um valor legado/desconhecido e o usuário não alterou, omite para não quebrar o POST
      if (VALID_BUSINESS_VERTICALS.includes(upperVertical) || upperVertical !== previousVertical) {
        apiPayload.vertical = upperVertical;
      }
    }

    if (updateData.websites !== undefined) {
      if (!Array.isArray(updateData.websites)) {
        return { success: false, stage: "validation", error: "Lista de websites inválida." };
      }
      apiPayload.websites = updateData.websites
        .map((url) => String(url ?? "").trim())
        .filter((url) => url.length > 0);
    }

    // 3. Pré-valida todo o payload (simulando handle se houver foto) antes de subir a imagem para a Meta
    const preValidationPayload = hasPicture
      ? { ...apiPayload, profile_picture_handle: "__pending_upload__" }
      : apiPayload;

    const payloadValidation = validateBusinessProfilePayload(preValidationPayload);
    if (!payloadValidation.valid) {
      return { success: false, stage: "validation", error: payloadValidation.error };
    }

    // 4. Se houver nova foto, executa o Meta Resumable Upload API (2 etapas)
    if (hasPicture && decodedImage) {
      const uploadRes = await this.apiClient.uploadProfilePictureHandle({
        buffer: decodedImage.buffer,
        fileName: decodedImage.fileName,
      });

      if (!uploadRes.success || !uploadRes.handle) {
        return {
          success: false,
          stage: "photo_upload",
          error: uploadRes.error || "Falha ao enviar a nova foto de perfil para a Meta.",
        };
      }

      apiPayload.profile_picture_handle = uploadRes.handle;
    }

    // 5. Envia atualização consolidada do perfil comercial para a Meta
    const updateRes = await this.apiClient.updateBusinessProfile(apiPayload);
    if (!updateRes.success) {
      return {
        success: false,
        stage: "profile_update",
        error: updateRes.error || "Falha ao atualizar o perfil comercial na Meta.",
      };
    }

    // 6. Recarrega perfil oficial para sincronizar cache e nova URL da foto
    this.clearCache();
    const refreshed = await this.getProfile({ forceRefresh: true });

    if (refreshed.success && refreshed.profile) {
      return {
        success: true,
        profile: refreshed.profile,
        photoUpdated: hasPicture,
      };
    }

    return {
      success: true,
      photoUpdated: hasPicture,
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
