// services/metaTemplateService.js
// Serviço de Gerenciamento, Sincronização e Mapeamento de Message Templates da Meta

const EventEmitter = require("events");
const axios = require("axios");
const { metaApiClient, detectImageMimeFromBuffer } = require("../client/metaApiClient");
const { syncService } = require("./syncService");

const MAX_GROUP_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB

/**
 * Decodifica entidades HTML comuns (hex, decimal e nomeadas) presentes em tags Open Graph
 * @param {string} str
 * @returns {string}
 */
function decodeHtmlEntities(str) {
  if (!str || typeof str !== "string") return "";
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _m;
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _m;
    })
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

/**
 * Valida e extrai o código de convite de um link oficial de grupo do WhatsApp (`chat.whatsapp.com/<codigo>`).
 * Bloqueia estritamente qualquer outro host para segurança anti-SSRF.
 * @param {string} rawUrl
 * @returns {{ valid: boolean, inviteCode?: string, cleanUrl?: string, error?: string }}
 */
function parseWhatsAppGroupInviteUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") {
    return { valid: false, error: "Informe um link de convite de grupo do WhatsApp (ex: https://chat.whatsapp.com/...)." };
  }

  let candidate = rawUrl.trim();
  if (!candidate) {
    return { valid: false, error: "Informe um link de convite de grupo do WhatsApp." };
  }

  if (/^chat\.whatsapp\.com\//i.test(candidate)) {
    candidate = `https://${candidate}`;
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch (_err) {
    return { valid: false, error: "Link de grupo inválido. Use o formato https://chat.whatsapp.com/CODIGO." };
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { valid: false, error: "Protocolo inválido para link de grupo." };
  }

  if (parsed.hostname.toLowerCase() !== "chat.whatsapp.com") {
    return {
      valid: false,
      error: "Informe um link oficial do domínio chat.whatsapp.com.",
    };
  }

  const segments = parsed.pathname.split("/").filter(Boolean);
  const inviteCode = segments[0] ? segments[0].trim() : "";
  if (!inviteCode || !/^[A-Za-z0-9_-]{8,64}$/.test(inviteCode)) {
    return {
      valid: false,
      error: "Não foi possível identificar o código de convite válido no link do grupo.",
    };
  }

  return {
    valid: true,
    inviteCode,
    cleanUrl: `https://chat.whatsapp.com/${inviteCode}`,
  };
}

/**
 * Extrai apenas o sufixo dinâmico exigido pela Meta para botões URL com `{{1}}`.
 * Ex: templateUrl = "https://chat.whatsapp.com/{{1}}" e inputValue = "https://chat.whatsapp.com/ABC123?s=cl&p=i&iam=2"
 *     => retorna "ABC123"
 * @param {string} inputValue
 * @param {string} templateUrl
 * @returns {string}
 */
function extractDynamicUrlSuffix(inputValue, templateUrl = "") {
  const raw = String(inputValue || "").trim();
  if (!raw) return "";

  const cleanTemplateUrl = String(templateUrl || "").trim();
  const baseUrl = cleanTemplateUrl.replace(/\{\{1\}\}$/, "");

  // Caso especial: template de convite de grupo chat.whatsapp.com/{{1}}
  if (/^https?:\/\/chat\.whatsapp\.com\/$/i.test(baseUrl)) {
    const parsedGroup = parseWhatsAppGroupInviteUrl(raw);
    if (parsedGroup.valid) {
      return parsedGroup.inviteCode;
    }
    // Se usuário informou apenas o código (com ou sem query params extras)
    return raw.replace(/^\/+/, "").split(/[?#]/)[0].trim();
  }

  if (baseUrl) {
    const lowerRaw = raw.toLowerCase();
    const lowerBase = baseUrl.toLowerCase();
    if (lowerRaw.startsWith(lowerBase)) {
      return raw.slice(baseUrl.length).trim();
    }
    // Também trata quando usuário colou sem https://
    const baseNoProto = baseUrl.replace(/^https?:\/\//i, "");
    if (lowerRaw.startsWith(baseNoProto.toLowerCase())) {
      return raw.slice(baseNoProto.length).trim();
    }
  }

  return raw;
}

/**
 * Decodifica payload de imagem vindo do frontend (Buffer, Uint8Array, base64 puro ou data URL)
 * @param {{ buffer?: Buffer|Uint8Array, base64?: string, dataUrl?: string, fileName?: string }} payload
 * @returns {{ buffer: Buffer, fileName: string }|null}
 */
function decodeImagePayload(payload) {
  if (!payload || typeof payload !== "object") return null;

  if (Buffer.isBuffer(payload.buffer)) {
    return { buffer: payload.buffer, fileName: payload.fileName || "image.jpg" };
  }
  if (payload.buffer instanceof Uint8Array) {
    return { buffer: Buffer.from(payload.buffer), fileName: payload.fileName || "image.jpg" };
  }

  const rawBase64 = payload.base64 || payload.dataUrl || "";
  if (typeof rawBase64 === "string" && rawBase64.trim()) {
    const stripped = rawBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/i, "").trim();
    if (stripped) {
      return {
        buffer: Buffer.from(stripped, "base64"),
        fileName: payload.fileName || "image.jpg",
      };
    }
  }

  return null;
}

class MetaTemplateService extends EventEmitter {
  constructor() {
    super();
    this.templates = [];
    this.lastSyncTimestamp = null;

    // Escuta atualizações de status emitidas pelo webhook da Meta
    if (syncService && typeof syncService.on === "function") {
      syncService.on("template:status_updated", (update) => {
        this.handleStatusUpdate(update);
      });
    }
  }

  /**
   * Sincroniza todos os templates da conta WABA com a Graph API da Meta
   * @returns {Promise<{ success: boolean, count?: number, templates?: Array, error?: string }>}
   */
  async syncTemplates() {
    try {
      const response = await metaApiClient.getWabaTemplates(100);

      if (response.success && response.data?.data) {
        this.templates = response.data.data.map((tmpl) => this._normalizeTemplate(tmpl));
        this.lastSyncTimestamp = Date.now();

        return {
          success: true,
          count: this.templates.length,
          templates: this.templates,
          lastSync: this.lastSyncTimestamp,
        };
      } else {
        return {
          success: false,
          error: response.error || "Falha ao obter templates da Meta",
        };
      }
    } catch (error) {
      return {
        success: false,
        error: error.message,
      };
    }
  }

  /**
   * Normaliza a estrutura interna do template para facilitar manipulação na UI e no disparador
   * @private
   */
  _normalizeTemplate(tmpl) {
    let headerComp = null;
    let bodyComp = null;
    let footerComp = null;
    let buttonsComp = null;

    if (Array.isArray(tmpl.components)) {
      headerComp = tmpl.components.find((c) => String(c.type || "").toUpperCase() === "HEADER");
      bodyComp = tmpl.components.find((c) => String(c.type || "").toUpperCase() === "BODY");
      footerComp = tmpl.components.find((c) => String(c.type || "").toUpperCase() === "FOOTER");
      buttonsComp = tmpl.components.find((c) => String(c.type || "").toUpperCase() === "BUTTONS");
    } else if (tmpl.components && typeof tmpl.components === "object") {
      headerComp = tmpl.components.header;
      bodyComp = tmpl.components.body;
      footerComp = tmpl.components.footer;
      buttonsComp = tmpl.components.buttons ? { buttons: tmpl.components.buttons } : null;
    }

    // Extrai variáveis no formato {{1}}, {{2}} do corpo
    const bodyText = bodyComp?.text || "";
    const bodyVariables = this.extractVariableIndices(bodyText);

    const headerFormat = headerComp
      ? String(headerComp.format || (headerComp.text ? "TEXT" : "NONE")).toUpperCase()
      : "NONE";
    const requiresHeaderMedia = ["IMAGE", "VIDEO", "DOCUMENT"].includes(headerFormat);
    const headerMediaType = requiresHeaderMedia ? headerFormat.toLowerCase() : null;

    const rawButtons = buttonsComp
      ? Array.isArray(buttonsComp.buttons)
        ? buttonsComp.buttons
        : Array.isArray(buttonsComp)
        ? buttonsComp
        : []
      : [];

    const normalizedButtons = rawButtons.map((btn, idx) => {
      const btnType = String(btn?.type || "QUICK_REPLY").toUpperCase();
      const url = btn?.url ? String(btn.url).trim() : null;
      const isDynamicUrl = btnType === "URL" && Boolean(url && /\{\{1\}\}/.test(url));
      return {
        ...btn,
        index: idx,
        type: btnType,
        text: btn?.text || btn?.title || "",
        url,
        isDynamicUrl,
        urlBase: isDynamicUrl ? url.replace(/\{\{1\}\}$/, "") : url,
        example: btn?.example || null,
      };
    });

    const dynamicUrlButtons = normalizedButtons.filter((b) => b.isDynamicUrl);

    return {
      id: tmpl.id,
      name: tmpl.name,
      status: tmpl.status || "APPROVED", // 'APPROVED' | 'PENDING' | 'REJECTED' | 'PAUSED' | 'DISABLED'
      category: tmpl.category || "UTILITY", // 'UTILITY' | 'MARKETING' | 'AUTHENTICATION'
      language: tmpl.language || "pt_BR", // 'pt_BR', etc.
      rejectionReason: tmpl.rejectionReason || tmpl.reason || null,
      rejectionRecommendation: tmpl.rejectionRecommendation || null,
      lastStatusUpdate: tmpl.lastStatusUpdate || Date.now(),
      requiresHeaderMedia,
      headerMediaType,
      dynamicUrlButtons,
      components: {
        header: headerComp
          ? {
              format: headerFormat, // 'TEXT' | 'IMAGE' | 'DOCUMENT' | 'VIDEO'
              text: headerComp.text || null,
              exampleHandle: headerComp.example?.header_handle?.[0] || null,
            }
          : null,
        body: {
          text: bodyText,
          variables: bodyVariables,
          variableCount: bodyVariables.length,
        },
        footer: footerComp ? { text: footerComp.text } : null,
        buttons: normalizedButtons,
      },
      raw: tmpl,
    };
  }

  /**
   * Extrai índices de variáveis dinâmicas (ex: {{1}}, {{2}}) de um texto
   * @param {string} text
   * @returns {string[]} Ex: ["1", "2"]
   */
  extractVariableIndices(text) {
    if (!text) return [];
    const matches = text.match(/\{\{(\d+)\}\}/g) || [];
    return [...new Set(matches.map((m) => m.replace(/[{}]/g, "")))].sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
  }

  /**
   * Retorna apenas os templates homologados e aprovados para envio
   * @param {string} [language='pt_BR']
   * @returns {Array}
   */
  getApprovedTemplates(language = null) {
    return this.templates.filter((t) => {
      const isApproved = t.status === "APPROVED";
      if (language) {
        return isApproved && t.language === language;
      }
      return isApproved;
    });
  }

  /**
   * Busca um template específico por nome e idioma
   * @param {string} name
   * @param {string} [language='pt_BR']
   */
  getTemplateByName(name, language = "pt_BR") {
    return this.templates.find(
      (t) => t.name.toLowerCase() === String(name).toLowerCase() && (!language || t.language === language)
    );
  }

  /**
   * Consulta metadados públicos (nome e foto oficial) de um link de convite de grupo do WhatsApp (`chat.whatsapp.com/...`).
   * Restrito estritamente aos domínios oficiais `chat.whatsapp.com` e `*.whatsapp.net` (proteção anti-SSRF).
   * @param {string} rawUrl
   * @param {{ httpGet?: Function }} [options={}]
   * @returns {Promise<{
   *   success: boolean,
   *   inviteCode?: string,
   *   cleanUrl?: string,
   *   title?: string,
   *   description?: string,
   *   imageBase64?: string|null,
   *   imageMimeType?: string|null,
   *   imageDataUrl?: string|null,
   *   imageFileName?: string|null,
   *   error?: string
   * }>}
   */
  async inspectWhatsAppGroupLink(rawUrl, options = {}) {
    const parsed = parseWhatsAppGroupInviteUrl(rawUrl);
    if (!parsed.valid) {
      return { success: false, error: parsed.error };
    }

    const httpGet = options.httpGet || ((url, cfg) => axios.get(url, cfg));

    try {
      const pageRes = await httpGet(parsed.cleanUrl, {
        headers: {
          "User-Agent": "WhatsApp/2.23.2.78 A",
          Accept: "text/html,application/xhtml+xml",
        },
        timeout: 12000,
        responseType: "text",
        maxRedirects: 2,
      });

      const html = String(pageRes?.data || "");
      const extractMeta = (propName) => {
        const patterns = [
          new RegExp(`<meta[^>]+property=["']${propName}["'][^>]+content=["']([^"']*)["']`, "i"),
          new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+property=["']${propName}["']`, "i"),
        ];
        for (const regex of patterns) {
          const m = html.match(regex);
          if (m && m[1]) return decodeHtmlEntities(m[1]);
        }
        return "";
      };

      const title = extractMeta("og:title");
      const description = extractMeta("og:description") || "Convite para conversa em grupo";
      const rawImageUrl = extractMeta("og:image");

      let imageBase64 = null;
      let imageMimeType = null;
      let imageDataUrl = null;
      let imageFileName = null;

      if (rawImageUrl) {
        try {
          const parsedImg = new URL(rawImageUrl);
          const host = parsedImg.hostname.toLowerCase();
          const isWhatsAppCdn =
            parsedImg.protocol === "https:" &&
            (host === "whatsapp.net" || host.endsWith(".whatsapp.net") || host.endsWith(".fbcdn.net"));

          if (isWhatsAppCdn) {
            const imgRes = await httpGet(parsedImg.toString(), {
              headers: { "User-Agent": "WhatsApp/2.23.2.78 A" },
              responseType: "arraybuffer",
              timeout: 12000,
              maxContentLength: MAX_GROUP_IMAGE_BYTES,
            });
            const imgBuf = Buffer.from(imgRes.data);
            if (imgBuf.length > 0 && imgBuf.length <= MAX_GROUP_IMAGE_BYTES) {
              const detectedMime = detectImageMimeFromBuffer(imgBuf);
              if (detectedMime) {
                imageMimeType = detectedMime;
                imageBase64 = imgBuf.toString("base64");
                imageDataUrl = `data:${detectedMime};base64,${imageBase64}`;
                imageFileName = `grupo_${parsed.inviteCode.slice(0, 12)}.${detectedMime === "image/png" ? "png" : "jpg"}`;
              }
            }
          }
        } catch (_imgErr) {
          // Segue mesmo se a foto do grupo não estiver disponível publicamente
        }
      }

      if (!title && !imageBase64) {
        return {
          success: false,
          inviteCode: parsed.inviteCode,
          cleanUrl: parsed.cleanUrl,
          error:
            "Não foi possível carregar os metadados do grupo. Verifique se o link de convite está ativo ou selecione uma imagem manualmente.",
        };
      }

      return {
        success: true,
        inviteCode: parsed.inviteCode,
        cleanUrl: parsed.cleanUrl,
        title: title || "Grupo do WhatsApp",
        description,
        imageBase64,
        imageMimeType,
        imageDataUrl,
        imageFileName,
      };
    } catch (error) {
      return {
        success: false,
        inviteCode: parsed.inviteCode,
        cleanUrl: parsed.cleanUrl,
        error: `Falha ao consultar dados do grupo WhatsApp: ${error.message}`,
      };
    }
  }

  /**
   * Constrói o array de componentes e parâmetros exigido pela Meta Graph API
   * a partir das variáveis do corpo, mídia de cabeçalho e parâmetros dinâmicos de botões URL.
   * @param {object|string} templateOrName - Objeto do template normalizado ou nome do template
   * @param {Array<string>|object} [values=[]] - Lista de valores na ordem [val1, val2] ou objeto { "1": val1, "2": val2 }
   * @param {object|null} [headerMedia=null] - Mídia de cabeçalho opcional { type: 'image'|'document'|'video', id?: 'mediaId', link?: 'url' }
   * @param {string|Array<string>|Record<string, string>|null} [buttonParams=null] - Parâmetros dinâmicos para botões URL com `{{1}}`
   * @returns {Array<object>} Payload de components formatado para a Meta
   */
  buildTemplateComponents(templateOrName, values = [], headerMedia = null, buttonParams = null) {
    const template =
      typeof templateOrName === "string" ? this.getTemplateByName(templateOrName) : templateOrName;

    const components = [];

    // 1. Cabeçalho com Mídia (suporta Media ID oficial da Meta ou URL pública HTTPS)
    if (headerMedia && (headerMedia.id || headerMedia.link)) {
      const mediaType = (
        headerMedia.type ||
        template?.headerMediaType ||
        "image"
      ).toLowerCase();
      const mediaPayload = headerMedia.id
        ? { id: String(headerMedia.id).trim() }
        : { link: String(headerMedia.link).trim() };

      components.push({
        type: "header",
        parameters: [
          {
            type: mediaType,
            [mediaType]: mediaPayload,
          },
        ],
      });
    }

    // 2. Variáveis do Corpo (Body)
    const varIndices = template?.components?.body?.variables || [];
    if (varIndices.length > 0) {
      const bodyParameters = [];

      varIndices.forEach((idx, i) => {
        let val = "";
        if (Array.isArray(values)) {
          val = values[i] !== undefined ? String(values[i]) : "";
        } else if (typeof values === "object" && values !== null) {
          val = values[idx] !== undefined ? String(values[idx]) : values[`var_${idx}`] || "";
        }

        bodyParameters.push({
          type: "text",
          text: String(val || "-"),
        });
      });

      if (bodyParameters.length > 0) {
        components.push({
          type: "body",
          parameters: bodyParameters,
        });
      }
    }

    // 3. Botões URL Dinâmicos (sub_type: "url", index: "0"...)
    // Nota: botões URL estáticos (sem {{1}}) NÃO devem ser incluídos nos components de envio.
    const templateButtons = Array.isArray(template?.components?.buttons)
      ? template.components.buttons
      : [];

    templateButtons.forEach((btn, idx) => {
      const btnType = String(btn?.type || "").toUpperCase();
      const btnUrl = String(btn?.url || "").trim();
      if (btnType !== "URL" || !/\{\{1\}\}/.test(btnUrl)) return;

      const btnIndex = btn.index !== undefined ? btn.index : idx;
      let rawParam = "";

      if (typeof buttonParams === "string") {
        rawParam = buttonParams;
      } else if (Array.isArray(buttonParams)) {
        rawParam = buttonParams[btnIndex] !== undefined ? buttonParams[btnIndex] : buttonParams[0] || "";
      } else if (buttonParams && typeof buttonParams === "object") {
        rawParam =
          buttonParams[btnIndex] ??
          buttonParams[String(btnIndex)] ??
          buttonParams.url ??
          buttonParams.suffix ??
          buttonParams.groupLink ??
          "";
      }

      const suffix = extractDynamicUrlSuffix(rawParam, btnUrl);
      if (suffix) {
        components.push({
          type: "button",
          sub_type: "url",
          index: String(btnIndex),
          parameters: [
            {
              type: "text",
              text: suffix,
            },
          ],
        });
      }
    });

    return components;
  }

  /**
   * Renderiza uma prévia aproximada do texto do template com as variáveis preenchidas
   * @param {object} template
   * @param {Array<string>|object} values
   * @returns {string} Texto com variáveis substituídas
   */
  renderPreview(template, values = []) {
    if (!template || !template.components?.body?.text) return "";

    let text = template.components.body.text;
    const varIndices = template.components.body.variables || [];

    varIndices.forEach((idx, i) => {
      let val = "";
      if (Array.isArray(values)) {
        val = values[i] !== undefined ? String(values[i]) : `{{${idx}}}`;
      } else if (typeof values === "object" && values !== null) {
        val = values[idx] !== undefined ? String(values[idx]) : `{{${idx}}}`;
      }
      text = text.replace(new RegExp(`\\{\\{${idx}\\}\\}`, "g"), val);
    });

    return text;
  }

  /**
   * Processa atualização de status recebida via webhook da Meta e atualiza o cache local
   * @param {object} update - Dados recebidos do webhook
   */
  handleStatusUpdate(update) {
    if (!update) return;

    const { templateId, templateName, event, reason, recommendation } = update;
    let target = null;

    for (let i = 0; i < this.templates.length; i++) {
      const tmpl = this.templates[i];
      if (
        (templateId && String(tmpl.id) === String(templateId)) ||
        (templateName && tmpl.name.toLowerCase() === String(templateName).toLowerCase())
      ) {
        tmpl.status = event; // 'APPROVED' | 'REJECTED' | 'FLAGGED' | 'DISABLED' | 'PAUSED'
        if (reason) tmpl.rejectionReason = reason;
        if (recommendation) tmpl.rejectionRecommendation = recommendation;
        tmpl.lastStatusUpdate = Date.now();
        target = tmpl;
        break;
      }
    }

    // Se o template não estava no cache local, insere para manter consistência
    if (!target && templateName) {
      target = this._normalizeTemplate({
        id: templateId || `tmpl_${Date.now()}`,
        name: templateName,
        status: event,
        category: update.category || "UTILITY",
        language: update.language || "pt_BR",
        rejectionReason: reason || null,
        rejectionRecommendation: recommendation || null,
        components: [],
      });
      this.templates.unshift(target);
    }

    this.emit("template:status_changed", {
      ...update,
      template: target,
    });
  }

  /**
   * Retorna todos os templates cadastrados no cache local com filtros opcionais
   * @param {object} [filters={}] - { status, category, language, search }
   * @returns {Array<object>}
   */
  getAllTemplates(filters = {}) {
    return this.templates.filter((tmpl) => {
      if (filters.status && tmpl.status !== String(filters.status).toUpperCase()) {
        return false;
      }
      if (filters.category && tmpl.category !== String(filters.category).toUpperCase()) {
        return false;
      }
      if (filters.language && tmpl.language !== filters.language) {
        return false;
      }
      if (filters.search) {
        const query = String(filters.search).toLowerCase();
        const matchesName = tmpl.name.toLowerCase().includes(query);
        const matchesBody = (tmpl.components?.body?.text || "").toLowerCase().includes(query);
        if (!matchesName && !matchesBody) return false;
      }
      return true;
    });
  }

  /**
   * Busca um template por ID no cache local
   * @param {string} templateId
   * @returns {object|null}
   */
  getTemplateById(templateId) {
    if (!templateId) return null;
    return this.templates.find((t) => String(t.id) === String(templateId)) || null;
  }

  /**
   * Anexa automaticamente `example.header_handle` via Resumable Upload API quando o template usa HEADER de IMAGE
   * @private
   */
  async _prepareComponentsWithHeaderMedia(components = [], headerImagePayload = null) {
    if (!Array.isArray(components)) return { success: true, components };

    const cloned = components.map((c) => (c && typeof c === "object" ? { ...c } : c));
    const headerIdx = cloned.findIndex((c) => c && String(c.type || "").toUpperCase() === "HEADER");
    if (headerIdx < 0) return { success: true, components: cloned };

    const header = cloned[headerIdx];
    const format = String(header.format || "").toUpperCase();
    const alreadyHasHandle = Boolean(
      header.example && Array.isArray(header.example.header_handle) && header.example.header_handle[0]
    );

    if (format === "IMAGE" && !alreadyHasHandle && headerImagePayload) {
      const decoded = decodeImagePayload(headerImagePayload);
      if (!decoded) {
        return { success: false, error: "Imagem de cabeçalho inválida. Selecione um arquivo JPG ou PNG." };
      }

      const uploadRes = await metaApiClient.uploadTemplateHeaderHandle(decoded);
      if (!uploadRes || !uploadRes.success || !uploadRes.handle) {
        return {
          success: false,
          error: uploadRes?.error || "Falha ao enviar a imagem de exemplo do cabeçalho para a Meta.",
        };
      }

      cloned[headerIdx] = {
        ...header,
        type: "HEADER",
        format: "IMAGE",
        example: {
          header_handle: [uploadRes.handle],
        },
      };
    }

    return { success: true, components: cloned };
  }

  /**
   * Cria um novo template na Meta e atualiza o cache local
   * @param {object} params
   * @param {string} params.name - Nome do template
   * @param {string} params.category - Categoria (MARKETING, UTILITY, AUTHENTICATION)
   * @param {string} [params.language='pt_BR'] - Idioma
   * @param {Array<object>} [params.components=[]] - Componentes do template
   * @param {object|null} [params.headerImagePayload=null] - Imagem de exemplo para HEADER IMAGE ({ base64, fileName })
   * @param {object} [params.options={}] - Opções adicionais
   * @returns {Promise<{ success: boolean, template?: object, id?: string, status?: string, error?: string }>}
   */
  async createTemplate({ name, category, language = "pt_BR", components = [], headerImagePayload = null, options = {} }) {
    try {
      const prepared = await this._prepareComponentsWithHeaderMedia(components, headerImagePayload);
      if (!prepared.success) {
        return { success: false, error: prepared.error };
      }

      const response = await metaApiClient.createTemplate(name, category, language, prepared.components, options);

      if (response.success) {
        const createdTmpl = this._normalizeTemplate({
          id: response.id || `pending_${Date.now()}`,
          name: String(name).trim().toLowerCase(),
          status: response.status || "PENDING",
          category: response.category || category,
          language: language || "pt_BR",
          components: prepared.components,
        });

        // Adiciona ou substitui no início do cache local
        const existingIdx = this.templates.findIndex(
          (t) => t.name === createdTmpl.name && t.language === createdTmpl.language
        );
        if (existingIdx >= 0) {
          this.templates[existingIdx] = createdTmpl;
        } else {
          this.templates.unshift(createdTmpl);
        }

        this.emit("template:created", createdTmpl);

        return {
          success: true,
          template: createdTmpl,
          id: response.id,
          status: response.status || "PENDING",
        };
      }

      return {
        success: false,
        error: response.error || "Falha ao criar template na Meta.",
      };
    } catch (error) {
      return {
        success: false,
        error: error.message,
      };
    }
  }

  /**
   * Atualiza os componentes ou categoria de um template existente na Meta
   * @param {string} templateId
   * @param {object} updateData - { components, category, headerImagePayload }
   * @returns {Promise<{ success: boolean, template?: object, error?: string }>}
   */
  async updateTemplate(templateId, { components, category = null, headerImagePayload = null } = {}) {
    try {
      if (!templateId) {
        return { success: false, error: "ID do template é obrigatório." };
      }

      const prepared = await this._prepareComponentsWithHeaderMedia(components, headerImagePayload);
      if (!prepared.success) {
        return { success: false, error: prepared.error };
      }

      const response = await metaApiClient.updateTemplate(templateId, prepared.components, category);

      if (response.success) {
        // Atualiza template no cache local
        const localTemplate = this.getTemplateById(templateId);
        if (localTemplate) {
          if (prepared.components) {
            const normalized = this._normalizeTemplate({
              ...localTemplate,
              components: prepared.components,
              category: category || localTemplate.category,
            });
            Object.assign(localTemplate, normalized);
          }
          if (category) {
            localTemplate.category = category;
          }
          localTemplate.status = "PENDING"; // Retorna para análise da Meta após edição
          localTemplate.lastStatusUpdate = Date.now();
        }

        this.emit("template:updated", localTemplate);

        return {
          success: true,
          template: localTemplate,
        };
      }

      return {
        success: false,
        error: response.error || "Falha ao atualizar template na Meta.",
      };
    } catch (error) {
      return {
        success: false,
        error: error.message,
      };
    }
  }

  /**
   * Exclui um template na Meta e remove do cache local
   * @param {string} templateName
   * @param {string|null} [templateId=null]
   * @returns {Promise<{ success: boolean, error?: string }>}
   */
  async deleteTemplate(templateName, templateId = null) {
    try {
      if (!templateName) {
        return { success: false, error: "Nome do template é obrigatório." };
      }

      const response = await metaApiClient.deleteTemplate(templateName, templateId);

      if (response.success) {
        const cleanName = String(templateName).trim().toLowerCase();
        this.templates = this.templates.filter((t) => {
          if (templateId) {
            return String(t.id) !== String(templateId);
          }
          return t.name.toLowerCase() !== cleanName;
        });

        this.emit("template:deleted", { name: templateName, id: templateId });

        return { success: true };
      }

      return {
        success: false,
        error: response.error || "Falha ao excluir template na Meta.",
      };
    } catch (error) {
      return {
        success: false,
        error: error.message,
      };
    }
  }

  /**
   * Consulta os detalhes e status mais recente de um template diretamente na Meta e atualiza o cache
   * @param {string} templateId
   * @returns {Promise<{ success: boolean, template?: object, error?: string }>}
   */
  async refreshTemplateStatus(templateId) {
    try {
      if (!templateId) {
        return { success: false, error: "ID do template é obrigatório." };
      }

      const response = await metaApiClient.getTemplateById(templateId);

      if (response.success && response.data) {
        const normalized = this._normalizeTemplate(response.data);
        const idx = this.templates.findIndex((t) => String(t.id) === String(templateId));
        if (idx >= 0) {
          this.templates[idx] = normalized;
        } else {
          this.templates.unshift(normalized);
        }

        return {
          success: true,
          template: normalized,
        };
      }

      return {
        success: false,
        error: response.error || "Falha ao consultar template na Meta.",
      };
    } catch (error) {
      return {
        success: false,
        error: error.message,
      };
    }
  }
}

// Exporta instância singleton
const metaTemplateService = new MetaTemplateService();
module.exports = {
  MetaTemplateService,
  metaTemplateService,
  parseWhatsAppGroupInviteUrl,
  decodeHtmlEntities,
  extractDynamicUrlSuffix,
  decodeImagePayload,
};
