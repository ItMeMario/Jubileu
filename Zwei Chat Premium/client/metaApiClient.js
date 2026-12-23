// client/metaApiClient.js
// Cliente HTTP Oficial para a Meta WhatsApp Cloud API (Graph API v21.0+)

const axios = require("axios");
const metaConfig = require("../config/metaConfig");
const { rateLimiterService } = require("../services/rateLimiterService");

/**
 * Normaliza número de telefone removendo caracteres especiais e garantindo formato E.164 sem o '+'
 * @param {string} phone
 * @returns {string} Ex: 5511999998888
 */
function normalizePhoneNumber(phone) {
  if (!phone) return "";
  let clean = String(phone).replace(/\D/g, "");
  // Se vier no formato internacional com +, o replace já removeu o +
  return clean;
}

/**
 * Verifica se o texto contém ao menos uma URL HTTP/HTTPS válida para pré-visualização da Meta
 * @param {string} text
 * @returns {boolean}
 */
function containsHttpUrl(text) {
  if (!text || typeof text !== "string") return false;
  return /https?:\/\/[^\s<>()]+/i.test(text);
}

/**
 * Garante protocolo https:// em links colados sem esquema (ex: chat.whatsapp.com/ABC -> https://chat.whatsapp.com/ABC).
 * Preserva integralmente links que já possuem http:// ou https:// (incluindo query params).
 * @param {string} link
 * @returns {string}
 */
function ensureUrlProtocol(link) {
  if (!link || typeof link !== "string") return "";
  const trimmed = link.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^(?:www\.|chat\.whatsapp\.com\/|wa\.me\/)/i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

/**
 * Normaliza no corpo da mensagem URLs de convite do WhatsApp (chat.whatsapp.com/... ou wa.me/...)
 * coladas sem protocolo https:// para que a Meta Cloud API consiga gerar o card de pré-visualização.
 * @param {string} text
 * @returns {string}
 */
function normalizeTextLinksForPreview(text) {
  if (!text || typeof text !== "string") return "";
  return text.replace(
    /(https?:\/\/)?\b((?:chat\.whatsapp\.com|wa\.me)\/[^\s<)]+)/gi,
    (match, proto, domainPath) => (proto ? match : `https://${domainPath}`)
  );
}

/**
 * Resolve o valor booleano final de preview_url para a Meta Cloud API.
 * - true / false explícitos são respeitados.
 * - "auto" / undefined / null ativa automaticamente quando o texto contém URL http(s)://.
 * @param {string} text
 * @param {boolean|"auto"|null|undefined} [previewUrlOption="auto"]
 * @returns {boolean}
 */
function shouldEnablePreviewUrl(text, previewUrlOption = "auto") {
  if (previewUrlOption === true) return true;
  if (previewUrlOption === false) return false;
  return containsHttpUrl(text);
}

/**
 * Mapeia e traduz códigos de erro frequentes da Meta Graph API para mensagens amigáveis
 * @param {object} errorResponse
 * @returns {string} Mensagem detalhada em português
 */
function parseMetaErrorMessage(errorResponse) {
  const metaError = errorResponse?.data?.error || {};
  const code = metaError.code;
  const subcode = metaError.error_subcode;
  const fbtraceId = metaError.fbtrace_id || "";
  const message = metaError.message || "Erro desconhecido na Meta API";
  // Detalhe legível retornado pela Meta (ex: "Formato do cabeçalho incorreto")
  const userDetail =
    [metaError.error_user_title, metaError.error_user_msg].filter(Boolean).join(": ") ||
    metaError.error_data?.details ||
    "";

  // Erros específicos de foto de perfil comercial da Meta
  if (subcode === 3441012) {
    return "Formato de imagem não suportado pela Meta para foto de perfil. Utilize uma imagem JPEG (.jpg) ou PNG (.png) válida.";
  }
  if (subcode === 3441013) {
    return "Resolução da foto de perfil muito baixa. A Meta exige imagem quadrada de no mínimo 192×192 px (recomendado 640×640 px).";
  }

  // Erros específicos de Message Templates da Meta
  if (subcode === 2388040 || code === 2388040) {
    return "Já existe um template cadastrado com este nome na sua conta do WhatsApp Business.";
  }
  if (subcode === 2388044 || code === 2388044) {
    return "Formato de componente do template inválido. Verifique cabeçalho, corpo ou botões.";
  }
  if (subcode === 2388045 || code === 2388045) {
    return "O corpo (body) do template é obrigatório e não pode estar vazio.";
  }
  if (subcode === 2388046 || code === 2388046) {
    return "O nome do template deve conter apenas letras minúsculas, números e sublinhados (_).";
  }
  if (subcode === 2388070 || code === 2388070) {
    return "Limite de criação de templates atingido para esta conta (máx. 100 por hora). Aguarde antes de tentar novamente.";
  }
  if (subcode === 2388091 || code === 2388091) {
    return "O número máximo de edições para este template foi atingido no período permitido pela Meta.";
  }

  // Erros comuns em Resumable Upload / App ID divergente do Token
  if (
    /application.*does not match|validating application|invalid app id|app id/i.test(
      `${message} ${userDetail}`
    )
  ) {
    return "O Meta App ID configurado não corresponde ao aplicativo que emitiu o Token de Acesso. Verifique o campo 'Meta App ID' em Opções Avançadas & Suporte Técnico.";
  }

  // Erros de certificado / registro de telefone na Cloud API
  if (subcode === 2388001) {
    return "Não foi possível gerar o certificado de registro para este número. Verifique se o número foi removido de outros aplicativos WhatsApp ou provedores antes de registrar na Cloud API.";
  }

  // Bloqueio explícito de /register para contas em Coexistência (SMB)
  if (
    code === 100 &&
    /register.*smb|smb.*register|not available for smb/i.test(`${message} ${userDetail}`)
  ) {
    return "Este número está em modo Coexistência (vinculado ao app WhatsApp Business no celular) e não utiliza o registro /register da Cloud API.";
  }

  // Número deletado ou objeto inexistente na Meta
  if (
    (code === 100 && subcode === 33) ||
    /has been deleted|was deleted|phone number.*deleted|object with id.*does not exist/i.test(
      `${message} ${userDetail}`
    )
  ) {
    return "Este Phone Number ID foi removido/deletado na Meta. Use 'Trocar / Gerenciar Números' em Configurações para sincronizar o novo ID recadastrado ou cadastrar o número novamente.";
  }

  switch (code) {
    case 1:
      if (userDetail) {
        return `[Meta Error 1${subcode ? `:${subcode}` : ""}] ${userDetail}`;
      }
      return `[Meta Error 1] A Meta retornou erro interno/desconhecido ao salvar${fbtraceId ? ` (fbtrace_id: ${fbtraceId})` : ""}. Verifique se o número está registrado na Cloud API (não pendente nem gerenciado pelo app WhatsApp Business em Coexistência) e com conta/pagamento ativos no WhatsApp Manager.`;
    case 131009:
      return userDetail
        ? `Um ou mais valores informados para o perfil comercial são inválidos: ${userDetail}`
        : `Um ou mais valores informados são inválidos (${message}). Verifique os campos preenchidos.`;
    case 133000:
      return "A desvinculação anterior deste número ainda está sendo concluída pela Meta. Aguarde de 5 a 15 minutos e tente novamente sem repetir em sequência.";
    case 133004:
      return "A Meta ainda não liberou o certificado de registro deste número. Verifique se o número está livre de outros apps WhatsApp e tente novamente em alguns minutos.";
    case 133005:
      return "PIN de verificação em duas etapas incorreto. Este número já possui outro PIN cadastrado na Meta — informe o PIN anterior ou use a aba 'Esqueci / Redefinir PIN' para redefinir direto pela API.";
    case 133006:
      return "Este número precisa ser verificado novamente por código SMS ou Ligação antes de concluir o registro na Cloud API.";
    case 133008:
    case 133009:
      return "Muitas tentativas de PIN ou tentativas muito rápidas. Aguarde alguns minutos antes de tentar novamente para evitar bloqueio de segurança na Meta.";
    case 133010:
      return "Número de telefone ainda não registrado na Meta Cloud API. Clique em 'Ativar Número na Cloud API' em Configurações para concluir o registro com seu PIN de 6 dígitos.";
    case 133015:
      return "Aguarde alguns minutos antes de tentar registrar este número novamente (intervalo de segurança da Meta).";
    case 133016:
      return "Limite temporário de tentativas de registro/desregistro atingido na Meta para este número. Aguarde o período de segurança da Meta antes de tentar novamente.";
    case 136024:
      return "Código de verificação (SMS/Ligação) inválido ou expirado. Solicite um novo código e tente novamente.";
    case 136025:
      return "O código de verificação informado não confere com o enviado por SMS/Ligação. Verifique os 6 dígitos e tente novamente.";
    case 131047:
      return "Janela de atendimento de 24 horas expirada. Para iniciar uma conversa com este usuário, utilize um Message Template aprovado pela Meta.";
    case 131026:
      return "Número de telefone destinatário inválido ou não cadastrado no WhatsApp.";
    case 130429:
      return "Limite de taxa de envio de mensagens atingido (Rate limit). Reduza o volume de disparos simultâneos.";
    case 131042:
      return "Forma de pagamento pendente ou problema de cobrança na Meta. Acesse Configurações > 'Forma de Pagamento' no Zwei Chat Premium para adicionar ou corrigir seu cartão.";
    case 141006:
      return "Nenhuma forma de pagamento válida está vinculada à sua Conta do WhatsApp Business na Meta. Acesse Configurações > 'Forma de Pagamento' no Zwei Chat Premium para configurar seu cartão.";
    case 132000:
      return "O template de mensagem informado não existe ou não foi aprovado para o idioma solicitado.";
    case 132001:
      return "A quantidade ou ordem dos parâmetros fornecidos para o template não corresponde ao cadastrado na Meta.";
    case 100:
      return userDetail
        ? `Parâmetro inválido na requisição da Meta: ${userDetail}`
        : `Parâmetro inválido na requisição da Meta (${message}). Verifique a formatação dos campos enviados.`;
    case 190:
      return "Token de Acesso da Meta expirou ou é inválido. Reconecte sua conta ou gere um novo System User Token permanente no Gerenciador de Negócios.";
    default:
      return `[Meta Error ${code}${subcode ? `:${subcode}` : ""}] ${userDetail || message}`;
  }
}

/**
 * Identifica se uma resposta de erro da Meta indica que o phone_number_id foi deletado ou não existe mais
 * @param {object} apiRes
 * @returns {boolean}
 */
function isDeletedPhoneMetaError(apiRes = {}) {
  if (!apiRes || apiRes.success) return false;
  const rawErr = apiRes.raw?.error || {};
  const code = apiRes.code ?? rawErr.code;
  const subcode = apiRes.subcode ?? rawErr.error_subcode;
  if (code === 100 && subcode === 33) return true;
  const combined = `${apiRes.error || ""} ${rawErr.message || ""} ${rawErr.error_user_msg || ""} ${rawErr.error_data?.details || ""}`;
  return /has been deleted|was deleted|phone number.*deleted|object with id.*does not exist|foi removido\/deletado/i.test(
    combined
  );
}

/**
 * Códigos oficiais da Meta que sinalizam pendência ou falha na forma de pagamento da WABA
 */
const PAYMENT_HEALTH_ERROR_CODES = Object.freeze([141006, 131042]);

/**
 * Normaliza e classifica o objeto `health_status` (e metadados como `owner_business_info`)
 * retornado pela Graph API para detectar pendência de forma de pagamento e extrair `business_id`.
 *
 * @param {object} rawData - Resposta de GET /{wabaId}?fields=health_status,owner_business_info,... ou /{phoneId}?fields=health_status
 * @returns {{
 *   paymentStatus: "AVAILABLE"|"MISSING_OR_INVALID"|"BLOCKED_OTHER"|"UNKNOWN",
 *   hasPaymentIssue: boolean,
 *   canSendMessage: "AVAILABLE"|"LIMITED"|"BLOCKED"|"UNKNOWN",
 *   paymentErrors: Array<{ entityType: string, entityId: string, code: number|null, description: string, possibleSolution: string }>,
 *   otherErrors: Array<{ entityType: string, entityId: string, code: number|null, description: string, possibleSolution: string }>,
 *   businessId: string|null,
 *   businessName: string|null,
 *   currency: string|null,
 *   accountReviewStatus: string|null
 * }}
 */
function extractPaymentHealth(rawData = {}) {
  const safeData = rawData && typeof rawData === "object" ? rawData : {};
  const health = safeData.health_status && typeof safeData.health_status === "object"
    ? safeData.health_status
    : null;

  const ownerInfo =
    safeData.owner_business_info && typeof safeData.owner_business_info === "object"
      ? safeData.owner_business_info
      : null;

  let businessId =
    ownerInfo?.id && /^\d+$/.test(String(ownerInfo.id).trim())
      ? String(ownerInfo.id).trim()
      : null;
  const businessName = ownerInfo?.name ? String(ownerInfo.name).trim() : null;
  const currency = safeData.currency ? String(safeData.currency).trim() : null;
  const accountReviewStatus = safeData.account_review_status
    ? String(safeData.account_review_status).trim().toUpperCase()
    : null;

  const rawCanSend = String(health?.can_send_message || "").trim().toUpperCase();
  const canSendMessage = ["AVAILABLE", "LIMITED", "BLOCKED"].includes(rawCanSend)
    ? rawCanSend
    : "UNKNOWN";

  const entities = Array.isArray(health?.entities) ? health.entities : [];
  const paymentErrors = [];
  const otherErrors = [];

  for (const entity of entities) {
    if (!entity || typeof entity !== "object") continue;
    const entityType = String(entity.entity_type || "UNKNOWN").trim().toUpperCase();
    const entityId = entity.id ? String(entity.id).trim() : "";

    if (!businessId && entityType === "BUSINESS" && /^\d+$/.test(entityId)) {
      businessId = entityId;
    }

    const errors = Array.isArray(entity.errors) ? entity.errors : [];
    for (const err of errors) {
      if (!err || typeof err !== "object") continue;
      const numericCode =
        err.error_code !== undefined && err.error_code !== null && !Number.isNaN(Number(err.error_code))
          ? Number(err.error_code)
          : null;
      const description = String(err.error_description || err.message || "").trim();
      const possibleSolution = String(err.possible_solution || "").trim();

      const normalizedErr = {
        entityType,
        entityId,
        code: numericCode,
        description,
        possibleSolution,
      };

      const isKnownPaymentCode =
        numericCode !== null && PAYMENT_HEALTH_ERROR_CODES.includes(numericCode);
      const mentionsPayment =
        /payment\s*method|payment\s*account|billing|forma\s*de\s*pagamento|m[eé]todo\s*de\s*pagamento|cobran[cç]a/i.test(
          `${description} ${possibleSolution}`
        );

      if (isKnownPaymentCode || mentionsPayment) {
        paymentErrors.push(normalizedErr);
      } else {
        otherErrors.push(normalizedErr);
      }
    }
  }

  const hasPaymentIssue = paymentErrors.length > 0;
  let paymentStatus = "UNKNOWN";

  if (hasPaymentIssue) {
    paymentStatus = "MISSING_OR_INVALID";
  } else if (canSendMessage === "AVAILABLE") {
    paymentStatus = "AVAILABLE";
  } else if (canSendMessage === "BLOCKED" || canSendMessage === "LIMITED") {
    paymentStatus = "BLOCKED_OTHER";
  }

  return {
    paymentStatus,
    hasPaymentIssue,
    canSendMessage,
    paymentErrors,
    otherErrors,
    businessId,
    businessName,
    currency,
    accountReviewStatus,
  };
}

/**
 * Valida o formato de um PIN de verificação em duas etapas da Meta Cloud API (6 dígitos exatos, como string)
 * @param {string} pin
 * @returns {{ valid: boolean, pin?: string, error?: string }}
 */
function validateTwoStepPin(pin) {
  if (typeof pin !== "string") {
    return {
      valid: false,
      error: "Informe o PIN de verificação em duas etapas como 6 dígitos numéricos (ex: 482910).",
    };
  }
  const clean = pin.trim();
  if (!/^\d{6}$/.test(clean)) {
    return {
      valid: false,
      error: "O PIN de verificação em duas etapas deve conter exatamente 6 dígitos numéricos (0 a 9).",
    };
  }
  return { valid: true, pin: clean };
}

/**
 * Limites oficiais da Meta WhatsApp Cloud API para o Perfil Comercial
 */
const BUSINESS_PROFILE_LIMITS = Object.freeze({
  ABOUT_MIN: 1,
  ABOUT_MAX: 139,
  DESCRIPTION_MAX: 512,
  ADDRESS_MAX: 256,
  EMAIL_MAX: 128,
  WEBSITES_MAX_COUNT: 2,
  WEBSITE_MAX_LENGTH: 256,
  PHOTO_MAX_BYTES: 5 * 1024 * 1024, // 5 MB
});

/**
 * Campos suportados no endpoint GET /{phoneNumberId}/whatsapp_business_profile
 */
const BUSINESS_PROFILE_FIELDS =
  "about,address,description,email,profile_picture_url,websites,vertical";

/**
 * Valores oficiais aceitos pela Meta para o campo `vertical` (categoria comercial) no POST whatsapp_business_profile.
 * Nota: `UNDEFINED` e `NOT_A_BIZ` são recusados pela Graph API v21+ com erro #100 e portanto não devem ser enviados.
 */
const VALID_BUSINESS_VERTICALS = Object.freeze([
  "OTHER",
  "AUTO",
  "BEAUTY",
  "APPAREL",
  "EDU",
  "ENTERTAIN",
  "EVENT_PLAN",
  "FINANCE",
  "GROCERY",
  "GOVT",
  "HOTEL",
  "HEALTH",
  "NONPROFIT",
  "PROF_SERVICES",
  "RETAIL",
  "TRAVEL",
  "RESTAURANT",
  "ALCOHOL",
  "ONLINE_GAMBLING",
  "PHYSICAL_GAMBLING",
  "OTC_DRUGS",
  "MATRIMONY_SERVICE",
]);

/**
 * Detecta o tipo MIME real de uma imagem (JPEG ou PNG) pela assinatura binária (magic bytes)
 * @param {Buffer|Uint8Array} inputBuffer
 * @returns {"image/jpeg"|"image/png"|null}
 */
function detectImageMimeFromBuffer(inputBuffer) {
  if (!inputBuffer) return null;
  const buf = Buffer.isBuffer(inputBuffer)
    ? inputBuffer
    : inputBuffer instanceof Uint8Array
      ? Buffer.from(inputBuffer)
      : null;

  if (!buf || buf.length < 8) return null;

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }

  return null;
}

/**
 * Valida e normaliza o payload para atualização do WhatsApp Business Profile
 * @param {object} profileData
 * @returns {{ valid: boolean, payload?: object, error?: string }}
 */
function validateBusinessProfilePayload(profileData) {
  if (!profileData || typeof profileData !== "object") {
    return { valid: false, error: "Dados do perfil comercial são obrigatórios." };
  }

  const payload = {
    messaging_product: "whatsapp",
  };

  // Recado / Status fixo do perfil (1 a 139 chars; a Meta recusa string vazia quando enviado)
  if (profileData.about !== undefined) {
    const about = String(profileData.about ?? "")
      .replace(/\r\n?/g, "\n")
      .trim();

    if (about.length < BUSINESS_PROFILE_LIMITS.ABOUT_MIN) {
      return {
        valid: false,
        error:
          "O campo Recado / Status do Perfil deve conter entre 1 e 139 caracteres (a Meta não permite deixá-lo vazio).",
      };
    }

    if (about.length > BUSINESS_PROFILE_LIMITS.ABOUT_MAX) {
      return {
        valid: false,
        error: `O campo Recado / Status do Perfil não pode exceder ${BUSINESS_PROFILE_LIMITS.ABOUT_MAX} caracteres (atual: ${about.length}).`,
      };
    }

    payload.about = about;
  }

  // Descrição comercial (até 512 chars)
  if (profileData.description !== undefined) {
    const description = String(profileData.description ?? "")
      .replace(/\r\n?/g, "\n")
      .trim();

    if (description.length > BUSINESS_PROFILE_LIMITS.DESCRIPTION_MAX) {
      return {
        valid: false,
        error: `A descrição da empresa não pode exceder ${BUSINESS_PROFILE_LIMITS.DESCRIPTION_MAX} caracteres (atual: ${description.length}).`,
      };
    }

    payload.description = description;
  }

  // Endereço físico (até 256 chars)
  if (profileData.address !== undefined) {
    const address = String(profileData.address ?? "")
      .replace(/\r\n?/g, " ")
      .trim();

    if (address.length > BUSINESS_PROFILE_LIMITS.ADDRESS_MAX) {
      return {
        valid: false,
        error: `O endereço comercial não pode exceder ${BUSINESS_PROFILE_LIMITS.ADDRESS_MAX} caracteres (atual: ${address.length}).`,
      };
    }

    payload.address = address;
  }

  // E-mail comercial (até 128 chars; formato válido se preenchido)
  if (profileData.email !== undefined) {
    const email = String(profileData.email ?? "").trim();

    if (email.length > BUSINESS_PROFILE_LIMITS.EMAIL_MAX) {
      return {
        valid: false,
        error: `O e-mail comercial não pode exceder ${BUSINESS_PROFILE_LIMITS.EMAIL_MAX} caracteres.`,
      };
    }

    if (email.length > 0 && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      return {
        valid: false,
        error: "O e-mail comercial informado não possui um formato válido (ex: contato@empresa.com.br).",
      };
    }

    payload.email = email;
  }

  // Categoria comercial (vertical)
  if (
    profileData.vertical !== undefined &&
    profileData.vertical !== null &&
    String(profileData.vertical).trim() !== ""
  ) {
    const vertical = String(profileData.vertical).trim().toUpperCase();
    if (!VALID_BUSINESS_VERTICALS.includes(vertical)) {
      return {
        valid: false,
        error: `Categoria comercial inválida: '${vertical}'. Selecione uma categoria oficial da Meta.`,
      };
    }
    payload.vertical = vertical;
  }

  // Websites (máximo 2 URLs iniciando com http:// ou https://)
  if (profileData.websites !== undefined) {
    if (!Array.isArray(profileData.websites)) {
      return {
        valid: false,
        error: "O campo websites deve ser uma lista de URLs.",
      };
    }

    const cleanWebsites = profileData.websites
      .map((site) => String(site ?? "").trim())
      .filter((site) => site.length > 0);

    if (cleanWebsites.length > BUSINESS_PROFILE_LIMITS.WEBSITES_MAX_COUNT) {
      return {
        valid: false,
        error: `A Meta permite no máximo ${BUSINESS_PROFILE_LIMITS.WEBSITES_MAX_COUNT} websites no perfil comercial.`,
      };
    }

    for (const urlStr of cleanWebsites) {
      if (urlStr.length > BUSINESS_PROFILE_LIMITS.WEBSITE_MAX_LENGTH) {
        return {
          valid: false,
          error: `A URL '${urlStr.slice(0, 40)}...' excede o limite de ${BUSINESS_PROFILE_LIMITS.WEBSITE_MAX_LENGTH} caracteres.`,
        };
      }

      if (!/^https?:\/\/.+/i.test(urlStr)) {
        return {
          valid: false,
          error: `Website inválido: '${urlStr}'. Inclua o protocolo completo (ex: https://suaempresa.com.br).`,
        };
      }

      try {
        const parsed = new URL(urlStr);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          return {
            valid: false,
            error: `Website inválido: '${urlStr}'. Apenas protocolos http:// ou https:// são aceitos.`,
          };
        }
      } catch (_err) {
        return {
          valid: false,
          error: `Website inválido: '${urlStr}'. Verifique a sintaxe do endereço informado.`,
        };
      }
    }

    payload.websites = cleanWebsites;
  }

  // Handle da foto de perfil gerado via Resumable Upload API
  if (
    profileData.profile_picture_handle !== undefined &&
    profileData.profile_picture_handle !== null &&
    String(profileData.profile_picture_handle).trim() !== ""
  ) {
    payload.profile_picture_handle = String(profileData.profile_picture_handle).trim();
  }

  if (Object.keys(payload).length <= 1) {
    return {
      valid: false,
      error: "Nenhum campo do perfil foi informado para atualização.",
    };
  }

  return { valid: true, payload };
}

/**
 * Normaliza um texto de template para as regras da Meta, preservando a formatação do WhatsApp
 * (*negrito*, _itálico_, ~tachado~, ```mono```) e emojis.
 * - Remove caracteres invisíveis comuns em textos copiados (zero-width, BOM, marcas de direção)
 * - Converte espaços não separáveis e tabs em espaço comum
 * - Remove espaços no fim de cada linha (linhas "em branco" com espaços viram vazias)
 * - Limita a 1 linha em branco seguida (Meta recusa mais de 2 quebras consecutivas)
 * - Limita a 4 espaços consecutivos (regra da Meta)
 * @param {string} text
 * @param {{ allowNewlines?: boolean }} [opts]
 * @returns {string}
 */
function normalizeTemplateText(text, { allowNewlines = true } = {}) {
  let clean = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u200B\u200E\u200F\u2060\uFEFF]/g, "") // Mantém U+200D (usado em emojis compostos)
    .replace(/[\u00A0\u202F\t]/g, " ");

  if (!allowNewlines) {
    clean = clean.replace(/\n+/g, " ");
  }

  clean = clean
    .split("\n")
    .map((line) => line.replace(/ +$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/ {5,}/g, "    ");

  return clean.trim();
}

/**
 * Constrói um corpo multipart/form-data binário (zero dependências externas) para upload na Media API da Meta.
 * @param {Record<string, string>} fields
 * @param {{ name: string, fileName: string, mimeType: string, buffer: Buffer }} fileField
 * @returns {{ body: Buffer, contentType: string }}
 */
function buildMultipartPayload(fields = {}, fileField = null) {
  const boundary = `----ZweiChatBoundary${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`;
  const chunks = [];

  for (const [key, value] of Object.entries(fields || {})) {
    if (value === undefined || value === null) continue;
    const safeKey = String(key).replace(/[\r\n"]/g, "");
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${safeKey}"\r\n\r\n${String(value)}\r\n`,
        "utf8"
      )
    );
  }

  if (fileField && Buffer.isBuffer(fileField.buffer)) {
    const safeName = String(fileField.name || "file").replace(/[\r\n"]/g, "");
    const safeFileName = String(fileField.fileName || "image.jpg").replace(/[\r\n"]/g, "");
    const safeMime = String(fileField.mimeType || "application/octet-stream").replace(/[\r\n]/g, "");
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"; filename="${safeFileName}"\r\nContent-Type: ${safeMime}\r\n\r\n`,
        "utf8"
      )
    );
    chunks.push(fileField.buffer);
    chunks.push(Buffer.from("\r\n", "utf8"));
  }

  chunks.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));

  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

/**
 * Retorna uma cópia dos componentes com os textos e botões normalizados para a Meta
 * @param {Array<object>} components
 * @returns {Array<object>}
 */
function sanitizeTemplateComponents(components) {
  if (!Array.isArray(components)) return components;

  return components.map((comp) => {
    if (!comp || typeof comp !== "object") return comp;
    const type = String(comp.type || "").toUpperCase();

    if (type === "BODY" && typeof comp.text === "string") {
      const text = normalizeTemplateText(comp.text, { allowNewlines: true });
      const varCount = new Set(text.match(/\{\{\d+\}\}/g) || []).size;
      const next = { ...comp, type: "BODY", text };
      // A Meta exige valores de exemplo quando o corpo possui variáveis {{n}}
      if (varCount > 0 && !comp.example) {
        next.example = { body_text: [Array.from({ length: varCount }, (_, i) => `exemplo${i + 1}`)] };
      }
      return next;
    }

    if (type === "HEADER") {
      const format = String(comp.format || (typeof comp.text === "string" ? "TEXT" : "")).toUpperCase();
      if (format === "TEXT" && typeof comp.text === "string") {
        const text = normalizeTemplateText(comp.text, { allowNewlines: false });
        const next = { ...comp, type: "HEADER", format: "TEXT", text };
        if (/\{\{1\}\}/.test(text) && !comp.example) {
          next.example = { header_text: ["exemplo"] };
        }
        return next;
      }
      if (["IMAGE", "VIDEO", "DOCUMENT"].includes(format)) {
        const next = { type: "HEADER", format };
        if (
          comp.example &&
          Array.isArray(comp.example.header_handle) &&
          comp.example.header_handle.length > 0
        ) {
          next.example = {
            header_handle: comp.example.header_handle
              .map((h) => String(h || "").trim())
              .filter(Boolean),
          };
        }
        return next;
      }
      return comp;
    }

    if (type === "FOOTER" && typeof comp.text === "string") {
      const text = normalizeTemplateText(comp.text, { allowNewlines: false });
      return { ...comp, type: "FOOTER", text };
    }

    if (type === "BUTTONS" && Array.isArray(comp.buttons)) {
      const sanitizedButtons = comp.buttons.map((btn) => {
        if (!btn || typeof btn !== "object") return btn;
        const btnType = String(btn.type || "QUICK_REPLY").trim().toUpperCase();
        const btnText = normalizeTemplateText(btn.text || btn.title || "", { allowNewlines: false }).slice(0, 25);

        if (btnType === "URL") {
          const normalizedUrl = ensureUrlProtocol(String(btn.url || "").trim());
          const isDynamic = /\{\{1\}\}/.test(normalizedUrl);
          const cleanBtn = {
            type: "URL",
            text: btnText || "Acessar Link",
            url: normalizedUrl,
          };

          if (isDynamic) {
            let exampleList = [];
            if (Array.isArray(btn.example) && btn.example.length > 0 && String(btn.example[0]).trim()) {
              exampleList = [String(btn.example[0]).trim()];
            } else {
              const rawSuffix = String(btn.exampleSuffix || "").trim();
              const defaultSuffix = /chat\.whatsapp\.com/i.test(normalizedUrl)
                ? "Htnzdt4oF4hFrGzpBD3xqS"
                : "exemplo";
              const chosenSuffix = rawSuffix || defaultSuffix;
              exampleList = [
                /^https?:\/\//i.test(chosenSuffix)
                  ? chosenSuffix
                  : normalizedUrl.replace("{{1}}", chosenSuffix),
              ];
            }
            cleanBtn.example = exampleList;
          }

          return cleanBtn;
        }

        if (btnType === "PHONE_NUMBER") {
          return {
            type: "PHONE_NUMBER",
            text: btnText || "Ligar Agora",
            phone_number: String(btn.phone_number || "").trim(),
          };
        }

        return {
          type: "QUICK_REPLY",
          text: btnText || "Opção",
        };
      });

      return {
        type: "BUTTONS",
        buttons: sanitizedButtons,
      };
    }

    return comp;
  });
}

/**
 * Valida as regras de conteúdo dos componentes (cabeçalho, corpo, rodapé, botões)
 * @param {Array<object>} components
 * @returns {{ valid: boolean, error?: string }}
 */
function validateTemplateComponents(components) {
  const find = (t) => components.find((c) => c && String(c.type || "").toUpperCase() === t);
  const header = find("HEADER");
  const body = find("BODY");
  const footer = find("FOOTER");
  const buttonsComp = find("BUTTONS");

  if (header) {
    const headerFormat = String(header.format || "").toUpperCase();
    if (headerFormat === "TEXT") {
      const headerText = String(header.text || "");
      if (headerText.length > 60) {
        return { valid: false, error: "O cabeçalho (Header) não pode exceder 60 caracteres." };
      }
      if (/[*_~`]/.test(headerText) || /\p{Extended_Pictographic}/u.test(headerText)) {
        return {
          valid: false,
          error:
            "A Meta não permite emojis nem formatação (*negrito*, _itálico_, ~tachado~) no CABEÇALHO. Use a formatação apenas no Corpo da mensagem.",
        };
      }
    } else if (headerFormat === "IMAGE") {
      const handles = header.example?.header_handle;
      if (!Array.isArray(handles) || !handles[0] || !String(handles[0]).trim()) {
        return {
          valid: false,
          error:
            "Cabeçalhos com Imagem exigem uma imagem de exemplo para aprovação da Meta. Selecione um arquivo (JPG/PNG) ou puxe a foto de um grupo WhatsApp.",
        };
      }
    }
  }

  if (body) {
    const bodyText = String(body.text || "");
    if (bodyText.length > 1024) {
      return { valid: false, error: `O corpo (Body) excede o limite de 1024 caracteres da Meta (${bodyText.length}).` };
    }
    if (/^\{\{\d+\}\}/.test(bodyText) || /\{\{\d+\}\}$/.test(bodyText)) {
      return { valid: false, error: "A Meta não permite que o corpo comece ou termine com uma variável {{n}}." };
    }
  }

  if (footer && String(footer.text || "").length > 60) {
    return { valid: false, error: "O rodapé (Footer) não pode exceder 60 caracteres." };
  }

  if (buttonsComp && Array.isArray(buttonsComp.buttons)) {
    for (let i = 0; i < buttonsComp.buttons.length; i++) {
      const btn = buttonsComp.buttons[i];
      if (!btn || typeof btn !== "object") continue;
      const btnType = String(btn.type || "").toUpperCase();
      const btnText = String(btn.text || "").trim();

      if (!btnText) {
        return { valid: false, error: `O texto do botão #${i + 1} é obrigatório.` };
      }
      if (btnText.length > 25) {
        return { valid: false, error: `O texto do botão "${btnText}" excede o limite de 25 caracteres da Meta.` };
      }

      if (btnType === "URL") {
        const urlStr = String(btn.url || "").trim();
        if (!/^https?:\/\/.+/i.test(urlStr)) {
          return {
            valid: false,
            error: `A URL do botão "${btnText}" deve começar com http:// ou https:// (ex: https://chat.whatsapp.com/{{1}}).`,
          };
        }

        const varMatches = urlStr.match(/\{\{\d+\}\}/g) || [];
        if (varMatches.length > 1 || (varMatches.length === 1 && varMatches[0] !== "{{1}}")) {
          return {
            valid: false,
            error: `A Meta permite apenas uma variável {{1}} no final da URL do botão "${btnText}".`,
          };
        }
        if (varMatches.length === 1 && !urlStr.endsWith("{{1}}")) {
          return {
            valid: false,
            error: `Na Meta Cloud API, a variável {{1}} do botão URL "${btnText}" deve ficar no final do endereço (ex: https://chat.whatsapp.com/{{1}}).`,
          };
        }
      }
    }
  }

  return { valid: true };
}

/**
 * Valida a estrutura e regras de conformidade de um Message Template antes do envio à Meta Graph API
 * @param {object} params
 * @param {string} params.name - Nome do template
 * @param {string} params.category - Categoria ('MARKETING' | 'UTILITY' | 'AUTHENTICATION')
 * @param {string} params.language - Código do idioma (ex: 'pt_BR')
 * @param {Array<object>} params.components - Componentes do template
 * @returns {{ valid: boolean, error?: string }}
 */
function validateTemplateDefinition({ name, category, language, components }) {
  if (!name || typeof name !== "string") {
    return { valid: false, error: "Nome do template é obrigatório." };
  }

  const cleanName = name.trim();
  if (!/^[a-z0-9_]+$/.test(cleanName)) {
    return {
      valid: false,
      error: "O nome do template deve conter apenas letras minúsculas (a-z), números (0-9) e sublinhados (_), sem espaços ou caracteres especiais.",
    };
  }

  if (cleanName.length > 512) {
    return { valid: false, error: "O nome do template não pode exceder 512 caracteres." };
  }

  const validCategories = ["MARKETING", "UTILITY", "AUTHENTICATION"];
  const upperCategory = String(category || "").trim().toUpperCase();
  if (!validCategories.includes(upperCategory)) {
    return {
      valid: false,
      error: `Categoria inválida: '${category}'. Escolha entre: ${validCategories.join(", ")}.`,
    };
  }

  if (!language || typeof language !== "string" || !language.trim()) {
    return { valid: false, error: "Código de idioma é obrigatório (ex: pt_BR, en_US)." };
  }

  if (!Array.isArray(components) || components.length === 0) {
    return { valid: false, error: "O template deve conter ao menos um componente (BODY)." };
  }

  const bodyComponent = components.find((c) => c && String(c.type || "").toUpperCase() === "BODY");
  if (!bodyComponent || !bodyComponent.text || !String(bodyComponent.text).trim()) {
    return { valid: false, error: "O componente de corpo (BODY) é obrigatório e deve conter texto." };
  }

  // Validação de variáveis sequenciais {{1}}, {{2}}, etc.
  const bodyText = String(bodyComponent.text);
  const matches = bodyText.match(/\{\{(\d+)\}\}/g) || [];
  if (matches.length > 0) {
    const indices = matches.map((m) => parseInt(m.replace(/[{}]/g, ""), 10));
    const uniqueIndices = [...new Set(indices)].sort((a, b) => a - b);

    if (uniqueIndices[0] !== 1) {
      return {
        valid: false,
        error: `As variáveis do template devem iniciar em {{1}}. Primeira variável encontrada: {{${uniqueIndices[0]}}}.`,
      };
    }

    for (let i = 0; i < uniqueIndices.length; i++) {
      if (uniqueIndices[i] !== i + 1) {
        return {
          valid: false,
          error: `As variáveis do template devem ser estritamente sequenciais. Falta {{${i + 1}}} antes de {{${uniqueIndices[i]}}}.`,
        };
      }
    }
  }

  return validateTemplateComponents(components);
}

class MetaApiClient {
  constructor() {
    this.config = metaConfig;
  }

  /**
   * Cria os headers de autenticação padrão para as requisições
   * @private
   */
  _getAuthHeaders(includeJsonContentType = true) {
    const config = this.config.getConfig();
    const headers = {
      Authorization: `Bearer ${config.accessToken}`,
    };
    if (includeJsonContentType) {
      headers["Content-Type"] = "application/json";
    }
    return headers;
  }

  /**
   * Identifica se um erro HTTP/Meta é transitório e elegível a retry seguro em endpoints idempotentes
   * @private
   */
  _isTransientMetaError(metaError = {}, httpStatus = 0) {
    const code = metaError?.code;
    const subcode = metaError?.error_subcode;
    if (metaError?.is_transient === true) return true;
    if (code === 2) return true;
    // Meta Error 1 sem subcode específico (ex: sem 3441012/3441013) costuma ser erro transitório interno da Graph API
    if (code === 1 && !subcode) return true;
    if (httpStatus === 500 || httpStatus === 502 || httpStatus === 503 || httpStatus === 504) {
      // Não retenta 500 se houver subcode definitivo de validação
      return !subcode || code === 1 || code === 2;
    }
    return false;
  }

  /**
   * Executa uma chamada HTTP genérica para a Meta Graph API com tratamento de erros robusto.
   * Inclui retry automático com backoff exponencial para erros de Rate Limit (130429) e erros transitórios opcionais.
   * @private
   * @param {string} method - Método HTTP (GET, POST, etc.)
   * @param {string} url - URL completa da Graph API
   * @param {object|null} data - Payload da requisição
   * @param {object} customHeaders - Headers adicionais
   * @param {number} [_retryCount=0] - Contador interno de retries (não usar externamente)
   * @param {object} [options={}] - Opções extras ({ retryTransient?: boolean, transientRetryDelaysMs?: number[] })
   */
  async _request(method, url, data = null, customHeaders = {}, _retryCount = 0, options = {}) {
    const validation = this.config.validateCredentials();
    if (!validation.isValid) {
      throw new Error(`Configurações ausentes: ${validation.missing.join(", ")}`);
    }

    const hasBody = data !== null && data !== undefined;
    const requestConfig = {
      method,
      url,
      headers: {
        ...this._getAuthHeaders(hasBody),
        ...customHeaders,
      },
      timeout: 30000, // 30s timeout
    };
    if (hasBody) {
      requestConfig.data = data;
    }

    try {
      const response = await axios(requestConfig);

      // 🛡️ Sucesso: reseta o backoff do Rate Limiter (sequência de erros interrompida)
      rateLimiterService.resetBackoff();

      return {
        success: true,
        data: response.data,
        messageId: response.data?.messages?.[0]?.id || null,
      };
    } catch (error) {
      const metaError = error.response?.data?.error || {};
      const errorCode = metaError.code;
      const errorSubcode = metaError.error_subcode;
      const httpStatus = error.response?.status || 500;

      // 🛡️ PROTEÇÃO CONTRA RATE LIMIT (Vulnerabilidade #5)
      // Erro 130429: Rate Limit Hit — ativa backoff exponencial e retenta automaticamente
      if (errorCode === 130429 && _retryCount < 3) {
        const backoff = rateLimiterService.handleRateLimitHit();

        if (backoff.shouldRetry) {
          console.warn(
            `⏳ [RATE LIMIT] Erro 130429 detectado (tentativa ${backoff.attempt}/${3}). ` +
            `Aguardando ${(backoff.delayMs / 1000).toFixed(1)}s antes de retentar...`
          );

          await new Promise((resolve) => setTimeout(resolve, backoff.delayMs));
          return this._request(method, url, data, customHeaders, _retryCount + 1, options);
        }
      }

      // Retry curto para erros transitórios da Graph API (ex: Meta Error 1 sem subcode / Error 2 / HTTP 5xx)
      if (options.retryTransient && this._isTransientMetaError(metaError, httpStatus)) {
        const retryDelays = Array.isArray(options.transientRetryDelaysMs)
          ? options.transientRetryDelaysMs
          : [1000, 2000];
        if (_retryCount < retryDelays.length) {
          const delayMs = retryDelays[_retryCount];
          if (delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }
          return this._request(method, url, data, customHeaders, _retryCount + 1, options);
        }
      }

      const friendlyMessage = parseMetaErrorMessage(error.response);
      const rawError = error.response?.data || error.message;

      return {
        success: false,
        error: friendlyMessage,
        raw: rawError,
        status: httpStatus,
        code: errorCode || null,
        subcode: errorSubcode || null,
        fbtraceId: metaError.fbtrace_id || null,
        isTransient: Boolean(metaError.is_transient),
        rateLimited: errorCode === 130429,
        retryAttempts: _retryCount,
      };
    }
  }

  /**
   * Envia uma mensagem de texto simples (dentro da janela de 24h)
   * @param {string} to - Número do destinatário
   * @param {string} text - Conteúdo do texto
   * @param {boolean|"auto"} [previewUrl="auto"] - "auto" habilita prévia automaticamente se houver URL http(s)://; true/false força o valor
   */
  async sendTextMessage(to, text, previewUrl = "auto") {
    const rawBody = String(text || "");
    const normalizedBody = previewUrl === false ? rawBody : normalizeTextLinksForPreview(rawBody);
    const enablePreview = shouldEnablePreviewUrl(normalizedBody, previewUrl);

    const endpoint = this.config.getMessagesEndpoint();
    const payload = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: normalizePhoneNumber(to),
      type: "text",
      text: {
        preview_url: enablePreview,
        body: normalizedBody,
      },
    };

    return this._request("POST", endpoint, payload);
  }

  /**
   * Envia uma mensagem interativa com Botões de Resposta Rápida (Quick Reply)
   * A Meta suporta de 1 até 3 botões por mensagem.
   * @param {string} to - Destinatário
   * @param {string} bodyText - Texto principal da mensagem
   * @param {Array<{ id: string, title: string }>} buttons - Lista de até 3 botões (título máx 20 caracteres)
   * @param {string|null} header - Cabeçalho opcional (texto)
   * @param {string|null} footer - Rodapé opcional (texto menor)
   */
  async sendInteractiveButtons(to, bodyText, buttons = [], header = null, footer = null) {
    if (!Array.isArray(buttons) || buttons.length === 0) {
      throw new Error("É necessário fornecer ao menos 1 botão para mensagem interativa.");
    }

    if (buttons.length > 3) {
      throw new Error("A Meta permite no máximo 3 botões por mensagem interativa.");
    }

    const formattedButtons = buttons.map((btn, index) => ({
      type: "reply",
      reply: {
        id: String(btn.id || `btn_${index}`),
        title: String(btn.title || "").substring(0, 20), // Limite estrito da Meta: 20 caracteres
      },
    }));

    const interactiveObject = {
      type: "button",
      body: { text: String(bodyText || "") },
      action: { buttons: formattedButtons },
    };

    if (header) {
      interactiveObject.header = { type: "text", text: String(header) };
    }

    if (footer) {
      interactiveObject.footer = { text: String(footer) };
    }

    const endpoint = this.config.getMessagesEndpoint();
    const payload = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: normalizePhoneNumber(to),
      type: "interactive",
      interactive: interactiveObject,
    };

    return this._request("POST", endpoint, payload);
  }

  /**
   * Envia uma mensagem interativa com Menu de Lista (List Message)
   * A Meta suporta até 10 opções no total divididas em seções.
   * @param {string} to - Destinatário
   * @param {string} bodyText - Texto principal da mensagem
   * @param {string} buttonTitle - Texto do botão que abre a lista (ex: "Ver Opções")
   * @param {Array<{ title: string, rows: Array<{ id: string, title: string, description?: string }> }>} sections - Seções da lista
   * @param {string|null} header - Cabeçalho opcional
   * @param {string|null} footer - Rodapé opcional
   */
  async sendInteractiveList(to, bodyText, buttonTitle = "Selecionar", sections = [], header = null, footer = null) {
    if (!Array.isArray(sections) || sections.length === 0) {
      throw new Error("É necessário fornecer ao menos uma seção para o menu de lista.");
    }

    const formattedSections = sections.map((sec, secIdx) => ({
      title: String(sec.title || `Seção ${secIdx + 1}`).substring(0, 24),
      rows: (sec.rows || []).map((row, rowIdx) => ({
        id: String(row.id || `row_${secIdx}_${rowIdx}`),
        title: String(row.title || "").substring(0, 24), // Máximo 24 caracteres
        description: row.description ? String(row.description).substring(0, 72) : undefined, // Máximo 72 caracteres
      })),
    }));

    const interactiveObject = {
      type: "list",
      body: { text: String(bodyText || "") },
      action: {
        button: String(buttonTitle || "Opções").substring(0, 20),
        sections: formattedSections,
      },
    };

    if (header) {
      interactiveObject.header = { type: "text", text: String(header) };
    }

    if (footer) {
      interactiveObject.footer = { text: String(footer) };
    }

    const endpoint = this.config.getMessagesEndpoint();
    const payload = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: normalizePhoneNumber(to),
      type: "interactive",
      interactive: interactiveObject,
    };

    return this._request("POST", endpoint, payload);
  }

  /**
   * Envia mensagem de mídia (imagem, documento, áudio ou vídeo) por URL pública ou Media ID
   * @param {string} to - Destinatário
   * @param {"image"|"document"|"audio"|"video"} type - Tipo de mídia
   * @param {string} mediaUrlOrId - URL pública ou ID da mídia previamente enviada à Meta
   * @param {string|null} caption - Legenda opcional (suportado em imagem, documento, vídeo)
   * @param {string|null} filename - Nome do arquivo (específico para documento)
   */
  async sendMediaMessage(to, type, mediaUrlOrId, caption = null, filename = null) {
    const validTypes = ["image", "document", "audio", "video"];
    if (!validTypes.includes(type)) {
      throw new Error(`Tipo de mídia inválido: ${type}. Esperado: ${validTypes.join(", ")}`);
    }

    const isUrl = String(mediaUrlOrId).startsWith("http://") || String(mediaUrlOrId).startsWith("https://");
    const mediaObject = isUrl ? { link: mediaUrlOrId } : { id: mediaUrlOrId };

    if (caption && (type === "image" || type === "document" || type === "video")) {
      mediaObject.caption = String(caption);
    }

    if (filename && type === "document") {
      mediaObject.filename = String(filename);
    }

    const endpoint = this.config.getMessagesEndpoint();
    const payload = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: normalizePhoneNumber(to),
      type: type,
      [type]: mediaObject,
    };

    return this._request("POST", endpoint, payload);
  }

  /**
   * Envia uma mensagem baseada em Template oficial aprovado pela Meta
   * (Obrigatório para iniciar conversas fora da janela de 24h ou em campanhas de disparo)
   * @param {string} to - Destinatário
   * @param {string} templateName - Nome do template conforme cadastrado na Meta
   * @param {string} languageCode - Código do idioma (padrão: pt_BR)
   * @param {Array<object>} components - Componentes e parâmetros dinâmicos do template (header, body, buttons)
   */
  async sendTemplateMessage(to, templateName, languageCode = "pt_BR", components = []) {
    const endpoint = this.config.getMessagesEndpoint();
    const payload = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: normalizePhoneNumber(to),
      type: "template",
      template: {
        name: templateName,
        language: {
          code: languageCode,
        },
        components: components,
      },
    };

    return this._request("POST", endpoint, payload);
  }

  /**
   * Marca uma mensagem como lida (envia o tique azul de confirmação de leitura oficial)
   * @param {string} messageId - ID da mensagem da Meta (wamid...)
   */
  async markMessageAsRead(messageId) {
    const endpoint = this.config.getMessagesEndpoint();
    const payload = {
      messaging_product: "whatsapp",
      status: "read",
      message_id: messageId,
    };

    return this._request("POST", endpoint, payload);
  }

  /**
   * Obtém detalhes e saúde do número de telefone configurado (Status, Quality Rating, Plataforma, Nome Verificado)
   */
  async getPhoneNumberDetails() {
    const config = this.config.getConfig();
    const baseFields =
      "display_phone_number,verified_name,quality_rating,code_verification_status,messaging_limit_tier";
    const extendedFields = `${baseFields},status,platform_type,account_mode`;
    const extendedUrl = `${this.config.getApiBaseUrl()}/${config.phoneNumberId}?fields=${extendedFields}`;

    const res = await this._request("GET", extendedUrl);
    if (!res.success && res.code === 100) {
      // Fallback para campos base caso algum ambiente/versão não exponha campos estendidos
      const fallbackUrl = `${this.config.getApiBaseUrl()}/${config.phoneNumberId}?fields=${baseFields}`;
      return this._request("GET", fallbackUrl);
    }
    return res;
  }

  /**
   * Consulta a saúde de envio e status de pagamento da WABA (`health_status`) e o Portfólio Empresarial (`owner_business_info`).
   * Aplica fallback progressivo para garantir compatibilidade entre versões/escopos da Meta Graph API.
   * @param {string|null} [wabaIdOverride=null]
   * @returns {Promise<{ success: boolean, data?: object, paymentHealth?: object, source?: string, error?: string, code?: number|null }>}
   */
  async getWabaHealthStatus(wabaIdOverride = null) {
    const config = this.config.getConfig();
    const wabaId = String(wabaIdOverride || config.wabaId || "").trim();
    const phoneNumberId = String(config.phoneNumberId || "").trim();

    if (!wabaId && !phoneNumberId) {
      return {
        success: false,
        error: "WABA_ID e Phone Number ID não configurados para consultar saúde de pagamento.",
      };
    }

    const baseApi = this.config.getApiBaseUrl();
    let res = null;
    let source = "waba_full";

    if (wabaId) {
      const fullFields = "id,name,currency,account_review_status,owner_business_info,health_status";
      res = await this._request(
        "GET",
        `${baseApi}/${encodeURIComponent(wabaId)}?fields=${encodeURIComponent(fullFields)}`,
        null,
        {},
        0,
        { retryTransient: false }
      );

      // Fallback 1: alguns tokens não possuem permissão para owner_business_info/account_review_status
      if (!res.success && (res.code === 100 || res.code === 10 || res.code === 200)) {
        source = "waba_health_only";
        res = await this._request(
          "GET",
          `${baseApi}/${encodeURIComponent(wabaId)}?fields=id,name,health_status`,
          null,
          {},
          0,
          { retryTransient: false }
        );
      }
    }

    // Fallback 2: consulta health_status diretamente no Phone Number ID
    if ((!res || !res.success) && phoneNumberId) {
      source = "phone_health";
      const phoneRes = await this._request(
        "GET",
        `${baseApi}/${encodeURIComponent(phoneNumberId)}?fields=health_status`,
        null,
        {},
        0,
        { retryTransient: false }
      );
      if (phoneRes.success) {
        res = phoneRes;
      } else if (!res) {
        res = phoneRes;
      }
    }

    if (!res || !res.success) {
      return res || { success: false, error: "Não foi possível consultar health_status na Meta." };
    }

    const paymentHealth = extractPaymentHealth(res.data || {});
    return {
      success: true,
      source,
      data: res.data,
      paymentHealth,
    };
  }

  /**
   * Lista templates cadastrados na conta WABA com suporte a limites e filtros
   * @param {number} [limit=100] - Quantidade máxima de templates a retornar
   * @param {object} [options={}] - Filtros opcionais (status, category, after)
   * @returns {Promise<{ success: boolean, data?: object, error?: string }>}
   */
  async getWabaTemplates(limit = 100, options = {}) {
    const config = this.config.getConfig();
    if (!config.wabaId) {
      return { success: false, error: "WABA_ID não configurado. Verifique as configurações da Meta." };
    }

    let url = `${this.config.getApiBaseUrl()}/${config.wabaId}/message_templates?limit=${limit}`;
    if (options.status) {
      url += `&status=${encodeURIComponent(String(options.status).toUpperCase())}`;
    }
    if (options.category) {
      url += `&category=${encodeURIComponent(String(options.category).toUpperCase())}`;
    }
    if (options.after) {
      url += `&after=${encodeURIComponent(String(options.after))}`;
    }

    return this._request("GET", url);
  }

  /**
   * Obtém detalhes de um template específico pelo seu ID na Meta
   * @param {string} templateId - ID do template (ex: retornado na listagem ou na criação)
   * @returns {Promise<{ success: boolean, data?: object, error?: string }>}
   */
  async getTemplateById(templateId) {
    if (!templateId) {
      return { success: false, error: "ID do template é obrigatório." };
    }

    const url = `${this.config.getApiBaseUrl()}/${encodeURIComponent(String(templateId).trim())}`;
    return this._request("GET", url);
  }

  /**
   * Cria um novo Message Template e o submete automaticamente para aprovação da Meta
   * @param {string} name - Nome do template (apenas a-z, 0-9 e _)
   * @param {'MARKETING'|'UTILITY'|'AUTHENTICATION'} category - Categoria do template
   * @param {string} [language='pt_BR'] - Idioma (padrão: pt_BR)
   * @param {Array<object>} [components=[]] - Lista de componentes (HEADER, BODY, FOOTER, BUTTONS)
   * @param {object} [options={}] - Opções extras (libraryTemplateName, allowCategoryChange)
   * @returns {Promise<{ success: boolean, data?: object, id?: string, status?: string, category?: string, error?: string }>}
   */
  async createTemplate(name, category, language = "pt_BR", components = [], options = {}) {
    const config = this.config.getConfig();
    if (!config.wabaId) {
      return { success: false, error: "WABA_ID não configurado. Verifique as configurações da Meta." };
    }

    const cleanName = String(name || "").trim().toLowerCase();
    const cleanCategory = String(category || "").trim().toUpperCase();
    const cleanLanguage = String(language || "pt_BR").trim();
    components = sanitizeTemplateComponents(components);

    // Validação local prévia
    const validation = validateTemplateDefinition({
      name: cleanName,
      category: cleanCategory,
      language: cleanLanguage,
      components,
    });

    if (!validation.valid) {
      return { success: false, error: validation.error };
    }

    const payload = {
      name: cleanName,
      category: cleanCategory,
      language: cleanLanguage,
      components,
    };

    if (options.libraryTemplateName) {
      payload.library_template_name = options.libraryTemplateName;
    }

    if (options.allowCategoryChange !== undefined) {
      payload.allow_category_change = Boolean(options.allowCategoryChange);
    }

    const url = `${this.config.getApiBaseUrl()}/${config.wabaId}/message_templates`;
    const response = await this._request("POST", url, payload);

    if (response.success && response.data) {
      return {
        success: true,
        data: response.data,
        id: response.data.id || null,
        status: response.data.status || "PENDING",
        category: response.data.category || cleanCategory,
      };
    }

    return response;
  }

  /**
   * Atualiza os componentes ou categoria de um Message Template existente
   * (Nota: templates aprovados, rejeitados ou pausados podem ser editados)
   * @param {string} templateId - ID do template retornado pela Meta
   * @param {Array<object>} components - Novos componentes do template
   * @param {string|null} [category=null] - Nova categoria opcional
   * @returns {Promise<{ success: boolean, data?: object, error?: string }>}
   */
  async updateTemplate(templateId, components, category = null) {
    if (!templateId) {
      return { success: false, error: "ID do template (templateId) é obrigatório para atualização." };
    }

    if (!Array.isArray(components) || components.length === 0) {
      return { success: false, error: "Componentes atualizados são obrigatórios." };
    }

    components = sanitizeTemplateComponents(components);
    const contentValidation = validateTemplateComponents(components);
    if (!contentValidation.valid) {
      return { success: false, error: contentValidation.error };
    }

    const payload = {
      components,
    };

    if (category) {
      payload.category = String(category).trim().toUpperCase();
    }

    const url = `${this.config.getApiBaseUrl()}/${encodeURIComponent(String(templateId).trim())}`;
    return this._request("POST", url, payload);
  }

  /**
   * Exclui um Message Template na Meta por nome ou por ID específico
   * @param {string} templateName - Nome do template a excluir
   * @param {string|null} [templateId=null] - ID específico (hsm_id) para excluir apenas uma variante de idioma
   * @returns {Promise<{ success: boolean, data?: object, error?: string }>}
   */
  async deleteTemplate(templateName, templateId = null) {
    const config = this.config.getConfig();
    if (!config.wabaId) {
      return { success: false, error: "WABA_ID não configurado. Verifique as configurações da Meta." };
    }

    if (!templateName) {
      return { success: false, error: "Nome do template é obrigatório para exclusão." };
    }

    let url = `${this.config.getApiBaseUrl()}/${config.wabaId}/message_templates?name=${encodeURIComponent(
      String(templateName).trim().toLowerCase()
    )}`;

    if (templateId) {
      url += `&hsm_id=${encodeURIComponent(String(templateId).trim())}`;
    }

    return this._request("DELETE", url);
  }

  // =========================================================================
  // PERFIL COMERCIAL DO WHATSAPP BUSINESS & RESUMABLE UPLOAD API
  // =========================================================================

  /**
   * Consulta o Perfil Comercial atual do número conectado na Meta Cloud API
   * @returns {Promise<{ success: boolean, profile?: object, data?: object, error?: string }>}
   */
  async getBusinessProfile() {
    const config = this.config.getConfig();
    const url = `${this.config.getApiBaseUrl()}/${encodeURIComponent(
      config.phoneNumberId
    )}/whatsapp_business_profile?fields=${encodeURIComponent(BUSINESS_PROFILE_FIELDS)}`;

    const response = await this._request("GET", url);
    if (!response.success) {
      return response;
    }

    const rawProfile = Array.isArray(response.data?.data)
      ? response.data.data[0] || {}
      : response.data || {};

    return {
      success: true,
      profile: {
        about: rawProfile.about || "",
        address: rawProfile.address || "",
        description: rawProfile.description || "",
        email: rawProfile.email || "",
        vertical: rawProfile.vertical || "OTHER",
        websites: Array.isArray(rawProfile.websites) ? rawProfile.websites : [],
        profile_picture_url: rawProfile.profile_picture_url || "",
      },
      data: response.data,
    };
  }

  /**
   * Atualiza os campos do Perfil Comercial do WhatsApp Business na Meta Cloud API
   * @param {object} profileData - Campos a atualizar (about, address, description, email, vertical, websites, profile_picture_handle)
   * @param {object} [options={}] - Opções extras de retry
   * @returns {Promise<{ success: boolean, data?: object, error?: string, raw?: any, code?: number|null, subcode?: number|null, fbtraceId?: string|null }>}
   */
  async updateBusinessProfile(profileData, options = {}) {
    const validation = validateBusinessProfilePayload(profileData);
    if (!validation.valid) {
      return { success: false, error: validation.error };
    }

    const config = this.config.getConfig();
    const url = `${this.config.getApiBaseUrl()}/${encodeURIComponent(
      config.phoneNumberId
    )}/whatsapp_business_profile`;

    return this._request("POST", url, validation.payload, {}, 0, {
      retryTransient: options.retryTransient !== false,
      transientRetryDelaysMs: options.transientRetryDelaysMs,
    });
  }

  /**
   * Etapa 1 do Meta Resumable Upload API: cria uma sessão de upload vinculada ao App ID
   * @param {string} fileName - Nome sanitizado do arquivo (ex: profile.jpg)
   * @param {number} fileLength - Tamanho exato em bytes
   * @param {"image/jpeg"|"image/png"} fileType - MIME type da imagem
   * @param {object} [options={}]
   * @returns {Promise<{ success: boolean, sessionId?: string, data?: object, error?: string, raw?: any, fbtraceId?: string|null }>}
   */
  async createResumableUploadSession(fileName, fileLength, fileType, options = {}) {
    const config = this.config.getConfig();
    const appId = String(config.appId || "").trim();

    if (!appId) {
      return {
        success: false,
        error:
          "Meta App ID não configurado. Verifique o campo 'Meta App ID' em Opções Avançadas & Suporte Técnico para enviar fotos de perfil.",
      };
    }

    if (!["image/jpeg", "image/png"].includes(fileType)) {
      return {
        success: false,
        error: "Tipo de imagem não suportado pela Meta. Utilize JPEG (.jpg/.jpeg) ou PNG (.png).",
      };
    }

    if (!Number.isInteger(fileLength) || fileLength <= 0 || fileLength > BUSINESS_PROFILE_LIMITS.PHOTO_MAX_BYTES) {
      return {
        success: false,
        error: "O tamanho da imagem deve ser maior que 0 bytes e no máximo 5 MB.",
      };
    }

    const query = new URLSearchParams({
      file_name: String(fileName || "profile.jpg"),
      file_length: String(fileLength),
      file_type: fileType,
    });

    const requestOpts = {
      retryTransient: options.retryTransient !== false,
      transientRetryDelaysMs: options.transientRetryDelaysMs,
    };

    const url = `${this.config.getApiBaseUrl()}/${encodeURIComponent(appId)}/uploads?${query.toString()}`;
    let response = await this._request("POST", url, null, {}, 0, requestOpts);

    // Fallback seguro para /app/uploads (resolve automaticamente o App vinculado ao token caso appId divirja ou falhe)
    if (!response.success && (response.code === 1 || response.code === 100 || response.code === 190)) {
      const appAliasUrl = `${this.config.getApiBaseUrl()}/app/uploads?${query.toString()}`;
      const aliasRes = await this._request("POST", appAliasUrl, null, {}, 0, requestOpts);
      if (aliasRes.success) {
        response = aliasRes;
      }
    }

    if (!response.success) {
      return response;
    }

    const sessionId = response.data?.id;
    if (!sessionId || typeof sessionId !== "string") {
      return {
        success: false,
        error: "A Meta não retornou um ID de sessão válido para o upload da imagem.",
      };
    }

    return {
      success: true,
      sessionId,
      data: response.data,
    };
  }

  /**
   * Etapa 2 do Meta Resumable Upload API: envia os bytes binários e obtém o handle (`h`)
   * @param {string} uploadSessionId - ID retornado na Etapa 1 (ex: upload:...)
   * @param {Buffer|Uint8Array} fileBuffer - Bytes da imagem
   * @param {number} [_retryCount=0]
   * @param {object} [options={}]
   * @returns {Promise<{ success: boolean, handle?: string, data?: object, error?: string, raw?: any, fbtraceId?: string|null }>}
   */
  async uploadResumableFileBytes(uploadSessionId, fileBuffer, _retryCount = 0, options = {}) {
    const validation = this.config.validateCredentials();
    if (!validation.isValid) {
      return {
        success: false,
        error: `Configurações ausentes: ${validation.missing.join(", ")}`,
      };
    }

    const cleanSessionId = String(uploadSessionId || "").trim().replace(/^\/+/, "");
    // A Meta retorna session IDs no formato "upload:<token>?sig=<assinatura>", contendo '?' e '&'.
    // Validamos o prefixo oficial "upload:", bloqueamos traversal/whitespace/fragmento e garantimos mesma origem da Graph API.
    if (
      !cleanSessionId ||
      !cleanSessionId.startsWith("upload:") ||
      /[\s\\#]/.test(cleanSessionId) ||
      cleanSessionId.includes("..")
    ) {
      return {
        success: false,
        error: "ID de sessão de upload inválido.",
      };
    }

    const baseUrl = this.config.getApiBaseUrl();
    let url = "";
    try {
      const parsedBase = new URL(baseUrl);
      const parsedTarget = new URL(`${baseUrl}/${cleanSessionId}`);
      const expectedPrefix = `${parsedBase.pathname.replace(/\/+$/, "")}/upload:`;
      if (
        parsedTarget.origin !== parsedBase.origin ||
        !parsedTarget.pathname.startsWith(expectedPrefix)
      ) {
        return {
          success: false,
          error: "ID de sessão de upload inválido.",
        };
      }
      url = parsedTarget.toString();
    } catch (_urlErr) {
      return {
        success: false,
        error: "ID de sessão de upload inválido.",
      };
    }

    const buf = Buffer.isBuffer(fileBuffer)
      ? fileBuffer
      : fileBuffer instanceof Uint8Array
        ? Buffer.from(fileBuffer)
        : null;

    if (!buf || buf.length === 0) {
      return { success: false, error: "Conteúdo binário da imagem está vazio." };
    }

    if (buf.length > BUSINESS_PROFILE_LIMITS.PHOTO_MAX_BYTES) {
      return { success: false, error: "A imagem excede o limite máximo de 5 MB permitido pela Meta." };
    }

    const config = this.config.getConfig();
    const authScheme = options.authScheme === "Bearer" ? "Bearer" : "OAuth";

    try {
      const response = await axios({
        method: "POST",
        url,
        data: buf,
        headers: {
          Authorization: `${authScheme} ${config.accessToken}`,
          file_offset: "0",
          "Content-Type": "application/octet-stream",
        },
        maxBodyLength: BUSINESS_PROFILE_LIMITS.PHOTO_MAX_BYTES + 65536,
        maxContentLength: BUSINESS_PROFILE_LIMITS.PHOTO_MAX_BYTES + 65536,
        timeout: 60000,
      });

      rateLimiterService.resetBackoff();

      const rawHandle = response.data?.h;
      const handle = typeof rawHandle === "string" ? rawHandle.trim() : "";
      if (!handle) {
        return {
          success: false,
          error: "Upload concluído, porém a Meta não retornou o handle da imagem (profile_picture_handle).",
        };
      }

      return {
        success: true,
        handle,
        data: response.data,
      };
    } catch (error) {
      const metaError = error.response?.data?.error || {};
      const errorCode = metaError.code;
      const httpStatus = error.response?.status || 500;

      if (errorCode === 130429 && _retryCount < 3) {
        const backoff = rateLimiterService.handleRateLimitHit();
        if (backoff.shouldRetry) {
          await new Promise((resolve) => setTimeout(resolve, backoff.delayMs));
          return this.uploadResumableFileBytes(uploadSessionId, buf, _retryCount + 1, options);
        }
      }

      // Retry curto em erro transitório / Meta Error 1 (tentando também scheme Bearer como fallback em tokens BISU)
      const retryDelays = Array.isArray(options.transientRetryDelaysMs)
        ? options.transientRetryDelaysMs
        : [1000, 2000];
      if (this._isTransientMetaError(metaError, httpStatus) && _retryCount < retryDelays.length) {
        const delayMs = retryDelays[_retryCount] ?? 1000;
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
        const nextScheme = _retryCount === 0 && authScheme === "OAuth" ? "Bearer" : "OAuth";
        return this.uploadResumableFileBytes(uploadSessionId, buf, _retryCount + 1, {
          ...options,
          authScheme: nextScheme,
        });
      }

      return {
        success: false,
        error: parseMetaErrorMessage(error.response),
        raw: error.response?.data || error.message,
        status: httpStatus,
        code: errorCode || null,
        subcode: metaError.error_subcode || null,
        fbtraceId: metaError.fbtrace_id || null,
      };
    }
  }

  /**
   * Orquestra as 2 etapas do Resumable Upload API para obter um `profile_picture_handle` válido
   * @param {{ buffer: Buffer|Uint8Array, fileName?: string }} params
   * @param {object} [options={}]
   * @returns {Promise<{ success: boolean, handle?: string, mimeType?: string, fileLength?: number, error?: string }>}
   */
  async uploadProfilePictureHandle({ buffer, fileName = "profile.jpg" } = {}, options = {}) {
    const buf = Buffer.isBuffer(buffer)
      ? buffer
      : buffer instanceof Uint8Array
        ? Buffer.from(buffer)
        : null;

    if (!buf || buf.length === 0) {
      return { success: false, error: "Nenhuma imagem válida foi fornecida para envio." };
    }

    if (buf.length > BUSINESS_PROFILE_LIMITS.PHOTO_MAX_BYTES) {
      return {
        success: false,
        error: "A foto de perfil excede o tamanho máximo de 5 MB permitido pela Meta.",
      };
    }

    const detectedMime = detectImageMimeFromBuffer(buf);
    if (!detectedMime) {
      return {
        success: false,
        error: "Formato de imagem inválido. Envie um arquivo JPEG (.jpg/.jpeg) ou PNG (.png) válido.",
      };
    }

    const ext = detectedMime === "image/png" ? "png" : "jpg";
    const baseName =
      String(fileName || "profile")
        .replace(/\.[^.]+$/, "")
        .replace(/[^a-zA-Z0-9_-]/g, "_")
        .slice(0, 40) || "profile";
    const safeFileName = `${baseName}.${ext}`;

    const sessionRes = await this.createResumableUploadSession(
      safeFileName,
      buf.length,
      detectedMime,
      options
    );
    if (!sessionRes.success) {
      return sessionRes;
    }

    const uploadRes = await this.uploadResumableFileBytes(
      sessionRes.sessionId,
      buf,
      0,
      options
    );
    if (!uploadRes.success) {
      return uploadRes;
    }

    return {
      success: true,
      handle: uploadRes.handle,
      mimeType: detectedMime,
      fileLength: buf.length,
    };
  }

  /**
   * Faz upload de imagem de exemplo via Resumable Upload API para uso em HEADER de Message Template (`example.header_handle`)
   * @param {{ buffer: Buffer|Uint8Array, fileName?: string }} params
   * @param {object} [options={}]
   * @returns {Promise<{ success: boolean, handle?: string, mimeType?: string, fileLength?: number, error?: string }>}
   */
  async uploadTemplateHeaderHandle({ buffer, fileName = "template_header.jpg" } = {}, options = {}) {
    return this.uploadProfilePictureHandle({ buffer, fileName }, options);
  }

  /**
   * Faz upload de mídia (imagem JPEG/PNG) para a WhatsApp Media API (`POST /{phoneNumberId}/media`)
   * retornando um `mediaId` oficial da Meta (válido por 30 dias) para uso em envios de Templates e Broadcasts.
   * @param {{ buffer: Buffer|Uint8Array, fileName?: string, mimeType?: string }} params
   * @param {number} [_retryCount=0]
   * @returns {Promise<{ success: boolean, mediaId?: string, mimeType?: string, fileLength?: number, error?: string, code?: number|null }>}
   */
  async uploadWhatsAppMedia({ buffer, fileName = "campaign_header.jpg", mimeType = null } = {}, _retryCount = 0) {
    const validation = this.config.validateCredentials();
    if (!validation.isValid) {
      return {
        success: false,
        error: `Configurações ausentes: ${validation.missing.join(", ")}`,
      };
    }

    const buf = Buffer.isBuffer(buffer)
      ? buffer
      : buffer instanceof Uint8Array
        ? Buffer.from(buffer)
        : null;

    if (!buf || buf.length === 0) {
      return { success: false, error: "Nenhuma imagem válida foi fornecida para upload." };
    }

    if (buf.length > BUSINESS_PROFILE_LIMITS.PHOTO_MAX_BYTES) {
      return {
        success: false,
        error: "A imagem excede o limite máximo de 5 MB permitido pela Meta WhatsApp Media API.",
      };
    }

    const detectedMime = detectImageMimeFromBuffer(buf) || (["image/jpeg", "image/png"].includes(mimeType) ? mimeType : null);
    if (!detectedMime) {
      return {
        success: false,
        error: "Formato de imagem inválido. Utilize uma imagem JPEG (.jpg/.jpeg) ou PNG (.png) válida.",
      };
    }

    const ext = detectedMime === "image/png" ? "png" : "jpg";
    const baseName =
      String(fileName || "campaign_header")
        .replace(/\.[^.]+$/, "")
        .replace(/[^a-zA-Z0-9_-]/g, "_")
        .slice(0, 40) || "campaign_header";
    const safeFileName = `${baseName}.${ext}`;

    const config = this.config.getConfig();
    const url = `${this.config.getApiBaseUrl()}/${encodeURIComponent(config.phoneNumberId)}/media`;
    const multipart = buildMultipartPayload(
      {
        messaging_product: "whatsapp",
        type: detectedMime,
      },
      {
        name: "file",
        fileName: safeFileName,
        mimeType: detectedMime,
        buffer: buf,
      }
    );

    try {
      const response = await axios({
        method: "POST",
        url,
        data: multipart.body,
        headers: {
          Authorization: `Bearer ${config.accessToken}`,
          "Content-Type": multipart.contentType,
          "Content-Length": String(multipart.body.length),
        },
        maxBodyLength: BUSINESS_PROFILE_LIMITS.PHOTO_MAX_BYTES + 65536,
        maxContentLength: BUSINESS_PROFILE_LIMITS.PHOTO_MAX_BYTES + 65536,
        timeout: 60000,
      });

      rateLimiterService.resetBackoff();

      const mediaId = response.data?.id ? String(response.data.id).trim() : "";
      if (!mediaId) {
        return {
          success: false,
          error: "Upload concluído, porém a Meta não retornou o Media ID da imagem.",
        };
      }

      return {
        success: true,
        mediaId,
        mimeType: detectedMime,
        fileLength: buf.length,
        data: response.data,
      };
    } catch (error) {
      const metaError = error.response?.data?.error || {};
      const errorCode = metaError.code;
      const httpStatus = error.response?.status || 500;

      if (errorCode === 130429 && _retryCount < 3) {
        const backoff = rateLimiterService.handleRateLimitHit();
        if (backoff.shouldRetry) {
          await new Promise((resolve) => setTimeout(resolve, backoff.delayMs));
          return this.uploadWhatsAppMedia({ buffer: buf, fileName: safeFileName, mimeType: detectedMime }, _retryCount + 1);
        }
      }

      if (this._isTransientMetaError(metaError, httpStatus) && _retryCount < 2) {
        await new Promise((resolve) => setTimeout(resolve, (_retryCount + 1) * 1000));
        return this.uploadWhatsAppMedia({ buffer: buf, fileName: safeFileName, mimeType: detectedMime }, _retryCount + 1);
      }

      return {
        success: false,
        error: parseMetaErrorMessage(error.response),
        raw: error.response?.data || error.message,
        status: httpStatus,
        code: errorCode || null,
        subcode: metaError.error_subcode || null,
      };
    }
  }

  // =========================================================================
  // REGISTRO DE TELEFONE NA CLOUD API, GESTÃO MULTI-NÚMERO, OTP & PIN 2FA
  // =========================================================================

  /**
   * Lista todos os números de telefone cadastrados na WABA atual com seus status reais
   * @param {string|null} [wabaIdOverride=null]
   * @returns {Promise<{ success: boolean, phones?: Array<object>, data?: object, error?: string, code?: number|null }>}
   */
  async getWabaPhoneNumbers(wabaIdOverride = null) {
    const config = this.config.getConfig();
    const wabaId = String(wabaIdOverride || config.wabaId || "").trim();
    if (!wabaId) {
      return {
        success: false,
        error: "WABA_ID não configurado. Reconecte a conta Meta ou informe o WABA ID em Opções Avançadas.",
      };
    }

    const baseFields =
      "id,display_phone_number,verified_name,quality_rating,code_verification_status,messaging_limit_tier";
    const extendedFields = `${baseFields},status,platform_type,account_mode,name_status`;
    const url = `${this.config.getApiBaseUrl()}/${encodeURIComponent(
      wabaId
    )}/phone_numbers?fields=${encodeURIComponent(extendedFields)}&limit=50`;

    let res = await this._request("GET", url);
    if (!res.success && res.code === 100) {
      const fallbackUrl = `${this.config.getApiBaseUrl()}/${encodeURIComponent(
        wabaId
      )}/phone_numbers?fields=${encodeURIComponent(`${baseFields},status`)}&limit=50`;
      res = await this._request("GET", fallbackUrl);
      if (!res.success && res.code === 100) {
        const minUrl = `${this.config.getApiBaseUrl()}/${encodeURIComponent(
          wabaId
        )}/phone_numbers?fields=${encodeURIComponent(baseFields)}&limit=50`;
        res = await this._request("GET", minUrl);
      }
    }

    if (!res.success) return res;
    const phones = Array.isArray(res.data?.data) ? res.data.data : [];
    return { success: true, phones, data: res.data };
  }

  /**
   * Adiciona (ou recadastra) um número de telefone comercial na WABA atual via Graph API
   * @param {{ cc: string, phoneNumber: string, verifiedName: string, wabaId?: string }} params
   * @returns {Promise<{ success: boolean, phoneNumberId?: string, data?: object, error?: string, code?: number|null }>}
   */
  async addPhoneNumberToWaba({ cc, phoneNumber, verifiedName, wabaId = null } = {}) {
    const config = this.config.getConfig();
    const targetWabaId = String(wabaId || config.wabaId || "").trim();
    if (!targetWabaId) {
      return {
        success: false,
        error: "WABA_ID não configurado. Reconecte sua conta Meta antes de adicionar um número.",
      };
    }

    const cleanCc = String(cc || "").replace(/\D/g, "");
    const cleanPhone = String(phoneNumber || "").replace(/\D/g, "");
    const cleanName = String(verifiedName || "").trim();

    if (!cleanCc || cleanCc.length < 1 || cleanCc.length > 4) {
      return { success: false, error: "Informe um DDI válido (ex: 55 para Brasil)." };
    }
    if (!cleanPhone || cleanPhone.length < 6 || cleanPhone.length > 15) {
      return { success: false, error: "Informe o número de telefone com DDD (somente dígitos, ex: 11999998888)." };
    }
    if (!cleanName || cleanName.length < 3 || cleanName.length > 128) {
      return {
        success: false,
        error: "Informe o Nome de Exibição Comercial (entre 3 e 128 caracteres).",
      };
    }

    const url = `${this.config.getApiBaseUrl()}/${encodeURIComponent(targetWabaId)}/phone_numbers`;
    const res = await this._request(
      "POST",
      url,
      {
        cc: cleanCc,
        phone_number: cleanPhone,
        verified_name: cleanName,
      },
      {},
      0,
      { retryTransient: false }
    );

    if (!res.success) return res;
    const newId = res.data?.id ? String(res.data.id) : "";
    if (!newId) {
      return {
        success: false,
        error: "A Meta não retornou o Phone Number ID do número cadastrado.",
        data: res.data,
      };
    }
    return { success: true, phoneNumberId: newId, data: res.data };
  }

  /**
   * Solicita envio do código de verificação OTP (SMS ou Ligação de Voz) pela Meta Cloud API
   * @param {{ codeMethod?: "SMS"|"VOICE", language?: string, phoneNumberId?: string|null }} [params={}]
   * @returns {Promise<{ success: boolean, data?: object, error?: string, code?: number|null, phoneDeleted?: boolean }>}
   */
  async requestPhoneVerificationCode({
    codeMethod = "SMS",
    language = "pt_BR",
    phoneNumberId = null,
  } = {}) {
    const method = String(codeMethod || "SMS").trim().toUpperCase();
    if (method !== "SMS" && method !== "VOICE") {
      return { success: false, error: "Método de verificação inválido. Escolha SMS ou VOICE (Ligação)." };
    }

    const config = this.config.getConfig();
    const targetPhoneId = String(phoneNumberId || config.phoneNumberId || "").trim();
    if (!targetPhoneId) {
      return { success: false, error: "Phone Number ID não configurado." };
    }

    const url = `${this.config.getApiBaseUrl()}/${encodeURIComponent(targetPhoneId)}/request_code`;
    const res = await this._request(
      "POST",
      url,
      {
        code_method: method,
        language: String(language || "pt_BR").trim(),
      },
      {},
      0,
      { retryTransient: false }
    );

    if (!res.success) {
      return { ...res, phoneDeleted: isDeletedPhoneMetaError(res) };
    }
    return res;
  }

  /**
   * Confirma o código OTP de 6 dígitos recebido por SMS ou Ligação na Meta Cloud API
   * @param {{ code: string, phoneNumberId?: string|null }} params
   * @returns {Promise<{ success: boolean, data?: object, error?: string, code?: number|null, phoneDeleted?: boolean }>}
   */
  async verifyPhoneVerificationCode({ code, phoneNumberId = null } = {}) {
    const cleanCode = typeof code === "string" ? code.replace(/\D/g, "").trim() : "";
    if (!/^\d{6}$/.test(cleanCode)) {
      return {
        success: false,
        error: "Informe o código de verificação de 6 dígitos recebido por SMS ou Ligação.",
      };
    }

    const config = this.config.getConfig();
    const targetPhoneId = String(phoneNumberId || config.phoneNumberId || "").trim();
    if (!targetPhoneId) {
      return { success: false, error: "Phone Number ID não configurado." };
    }

    const url = `${this.config.getApiBaseUrl()}/${encodeURIComponent(targetPhoneId)}/verify_code`;
    const res = await this._request(
      "POST",
      url,
      { code: cleanCode },
      {},
      0,
      { retryTransient: false }
    );

    if (!res.success) {
      return { ...res, phoneDeleted: isDeletedPhoneMetaError(res) };
    }
    return res;
  }

  /**
   * Desregistra a sessão ativa da linha na Meta Cloud API (POST /{phoneId}/deregister)
   * Nota: não remove o número da WABA nem apaga o PIN 2FA já configurado.
   * @param {string|null} [phoneNumberId=null]
   */
  async deregisterPhoneNumber(phoneNumberId = null) {
    const config = this.config.getConfig();
    const targetPhoneId = String(phoneNumberId || config.phoneNumberId || "").trim();
    if (!targetPhoneId) {
      return { success: false, error: "Phone Number ID não configurado." };
    }

    const url = `${this.config.getApiBaseUrl()}/${encodeURIComponent(targetPhoneId)}/deregister`;
    const res = await this._request("POST", url, {}, {}, 0, { retryTransient: false });
    if (!res.success) {
      return { ...res, phoneDeleted: isDeletedPhoneMetaError(res) };
    }
    return res;
  }

  /**
   * Registra um número de telefone na Meta Cloud API (transição PENDING -> CONNECTED).
   * Não utiliza retry automático para evitar acionar o bloqueio 133016 da Meta em caso de erro de PIN.
   * @param {string} pin - PIN de verificação em duas etapas com exatamente 6 dígitos numéricos
   * @param {string|null} [phoneNumberId=null]
   * @returns {Promise<{ success: boolean, data?: object, error?: string, code?: number|null, subcode?: number|null, fbtraceId?: string|null, pinMismatch?: boolean, rateLimitedRegistration?: boolean, phoneDeleted?: boolean, needsOtp?: boolean }>}
   */
  async registerPhoneNumber(pin, phoneNumberId = null) {
    const pinValidation = validateTwoStepPin(pin);
    if (!pinValidation.valid) {
      return { success: false, error: pinValidation.error, code: "INVALID_PIN" };
    }

    const config = this.config.getConfig();
    const targetPhoneId = String(phoneNumberId || config.phoneNumberId || "").trim();
    const url = `${this.config.getApiBaseUrl()}/${encodeURIComponent(targetPhoneId)}/register`;

    const res = await this._request(
      "POST",
      url,
      {
        messaging_product: "whatsapp",
        pin: pinValidation.pin,
      },
      {},
      0,
      { retryTransient: false }
    );

    if (!res.success) {
      return {
        ...res,
        pinMismatch: res.code === 133005,
        needsOtp: res.code === 133006,
        phoneDeleted: isDeletedPhoneMetaError(res),
        rateLimitedRegistration:
          res.code === 133008 ||
          res.code === 133009 ||
          res.code === 133015 ||
          res.code === 133016,
      };
    }

    return res;
  }

  /**
   * Define ou altera o PIN de verificação em duas etapas (6 dígitos) de uma linha na Meta Cloud API.
   * Na Cloud API, este endpoint permite redefinir o PIN sem exigir o PIN anterior.
   * @param {string} newPin - Novo PIN com exatamente 6 dígitos numéricos
   * @param {string|null} [phoneNumberId=null]
   * @returns {Promise<{ success: boolean, data?: object, error?: string, code?: number|null, subcode?: number|null, fbtraceId?: string|null, pinMismatch?: boolean, phoneDeleted?: boolean, rateLimitedRegistration?: boolean }>}
   */
  async setTwoStepVerificationPin(newPin, phoneNumberId = null) {
    const pinValidation = validateTwoStepPin(newPin);
    if (!pinValidation.valid) {
      return { success: false, error: pinValidation.error, code: "INVALID_PIN" };
    }

    const config = this.config.getConfig();
    const targetPhoneId = String(phoneNumberId || config.phoneNumberId || "").trim();
    const url = `${this.config.getApiBaseUrl()}/${encodeURIComponent(targetPhoneId)}`;

    const res = await this._request(
      "POST",
      url,
      { pin: pinValidation.pin },
      {},
      0,
      { retryTransient: false }
    );

    if (!res.success) {
      return {
        ...res,
        pinMismatch: res.code === 133005,
        phoneDeleted: isDeletedPhoneMetaError(res),
        rateLimitedRegistration:
          res.code === 133008 ||
          res.code === 133009 ||
          res.code === 133015 ||
          res.code === 133016,
      };
    }

    return res;
  }
}

// Exporta instância singleton
const metaApiClient = new MetaApiClient();
module.exports = {
  MetaApiClient,
  metaApiClient,
  normalizePhoneNumber,
  containsHttpUrl,
  ensureUrlProtocol,
  normalizeTextLinksForPreview,
  shouldEnablePreviewUrl,
  parseMetaErrorMessage,
  isDeletedPhoneMetaError,
  PAYMENT_HEALTH_ERROR_CODES,
  extractPaymentHealth,
  validateTwoStepPin,
  validateTemplateDefinition,
  validateTemplateComponents,
  normalizeTemplateText,
  sanitizeTemplateComponents,
  buildMultipartPayload,
  BUSINESS_PROFILE_LIMITS,
  BUSINESS_PROFILE_FIELDS,
  VALID_BUSINESS_VERTICALS,
  detectImageMimeFromBuffer,
  validateBusinessProfilePayload,
};
