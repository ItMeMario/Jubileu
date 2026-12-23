// services/conversationService.js
// Serviço de Gerenciamento de Conversas Locais, Histórico e Handover (Atendimento Humano)
// Projetado com Repository Pattern extensível para sincronização em nuvem no futuro.

const EventEmitter = require("events");
const fs = require("fs");
const path = require("path");
const { storagePaths } = require("./storagePaths");
const { normalizePhoneNumber } = require("../client/metaApiClient");
const { window24hService, normalizeTimestampMs } = require("./window24hService");
const { syncService } = require("./syncService");

// Limite máximo de mensagens no histórico por contato para evitar consumo excessivo de memória
const MAX_MESSAGES_PER_CONTACT = 500;

/**
 * Adaptador de Armazenamento Local em JSON
 */
class LocalConversationStore {
  constructor(filePath) {
    this.filePath = filePath;
    this._ensureDir();
  }

  _ensureDir() {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch (err) {
        console.warn("⚠️ Não foi possível criar diretório para conversas:", err.message);
      }
    }
  }

  load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, "utf8");
        return JSON.parse(raw || "{}");
      }
    } catch (err) {
      console.error("❌ Erro ao ler conversations.json local:", err.message);
    }
    return {};
  }

  save(data) {
    try {
      this._ensureDir();
      const tempPath = `${this.filePath}.tmp`;
      fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), "utf8");
      fs.renameSync(tempPath, this.filePath);
      return true;
    } catch (err) {
      console.error("❌ Erro ao salvar conversations.json local:", err.message);
      return false;
    }
  }
}

class ConversationService extends EventEmitter {
  constructor(options = {}) {
    super();
    this._customFilePath = options.filePath || null;
    this._windowService = options.windowService || window24hService;
    this.filePath = this._customFilePath || storagePaths.getDataPath("conversations.json");
    this.store = new LocalConversationStore(this.filePath);
    // Mapa em memória: contactPhone => Conversation
    this.conversations = new Map();
    this.isListening = false;

    this.loadConversations();
    if (options.bindSync !== false) {
      this.bindInboundEvents();
    }
  }

  /**
   * Conecta o ouvinte global de mensagens inbound do SyncService
   */
  bindInboundEvents() {
    if (this.isListening) return;

    if (syncService && typeof syncService.on === "function") {
      syncService.on("message:inbound", (msg) => {
        try {
          this.recordInboundMessage(msg);
        } catch (err) {
          console.error("❌ Erro ao registrar mensagem de entrada em conversationService:", err);
        }
      });
      this.isListening = true;
      console.log("💬 ConversationService: Ouvinte de mensagens inbound vinculado.");
    }
  }

  /**
   * Extrai o timestamp mais recente de mensagem inbound de uma conversa
   * @private
   * @param {object} conv
   * @returns {number|null}
   */
  _extractLatestInboundTimestamp(conv) {
    if (!conv || typeof conv !== "object") return null;

    let latest = normalizeTimestampMs(conv.lastInboundTimestamp) || 0;

    if (Array.isArray(conv.messages)) {
      for (const msg of conv.messages) {
        if (!msg || typeof msg !== "object") continue;
        if (msg.direction === "inbound" || msg.sender === "client") {
          const ts = normalizeTimestampMs(msg.timestamp);
          if (ts && ts > latest) {
            latest = ts;
          }
        }
      }
    }

    return latest > 0 ? latest : null;
  }

  /**
   * Carrega as conversas do armazenamento local e reidrata automaticamente a janela de 24h
   */
  loadConversations() {
    const rawData = this.store.load();
    this.conversations.clear();

    if (rawData && typeof rawData === "object") {
      for (const [phone, conv] of Object.entries(rawData)) {
        if (conv && conv.contactPhone) {
          const normalizedPhone = normalizePhoneNumber(conv.contactPhone || phone) || conv.contactPhone;
          const messages = Array.isArray(conv.messages) ? conv.messages : [];
          const lastInboundTimestamp = this._extractLatestInboundTimestamp(conv);

          this.conversations.set(normalizedPhone, {
            contactPhone: normalizedPhone,
            contactName: conv.contactName || normalizedPhone,
            isBotActive: conv.isBotActive !== false, // Padrão: bot ativo
            lastSender: conv.lastSender || "client", // "client" | "bot" | "operator"
            lastMessage: conv.lastMessage || "",
            lastMessageType: conv.lastMessageType || "text",
            lastInteractionTimestamp: conv.lastInteractionTimestamp || Date.now(),
            lastInboundTimestamp,
            unreadCount: Number(conv.unreadCount) || 0,
            assumedAt: conv.assumedAt || null,
            messages,
          });
        }
      }
    }

    // Reidrata automaticamente a janela de 24h a partir das mensagens inbound salvas
    if (this._windowService && typeof this._windowService.rehydrateFromConversations === "function") {
      const rehydrated = this._windowService.rehydrateFromConversations(this.conversations.values());
      if (rehydrated.updatedCount > 0) {
        console.log(
          `⏱️ ConversationService: ${rehydrated.updatedCount} janela(s) de 24h reidratada(s) do histórico local.`
        );
      }
    }

    console.log(`💬 ConversationService: ${this.conversations.size} conversas carregadas.`);
  }

  /**
   * Re-resolve o caminho de persistência pós-app.whenReady() e recarrega conversas + janelas de 24h
   */
  reloadFromDisk() {
    if (!this._customFilePath) {
      this.filePath = storagePaths.getDataPath("conversations.json");
      this.store = new LocalConversationStore(this.filePath);
    }
    this.loadConversations();
    return this.conversations.size;
  }

  /**
   * Salva as conversas em memória no armazenamento local
   * @private
   */
  _persist() {
    const obj = {};
    for (const [phone, conv] of this.conversations.entries()) {
      obj[phone] = conv;
    }
    this.store.save(obj);
  }

  /**
   * Retorna todas as conversas ordenadas pela interação mais recente
   * @returns {Array<object>}
   */
  getAllConversations() {
    const list = Array.from(this.conversations.values());
    list.sort((a, b) => (b.lastInteractionTimestamp || 0) - (a.lastInteractionTimestamp || 0));
    return list;
  }

  /**
   * Retorna os detalhes de uma conversa por telefone
   * @param {string} contactPhone
   * @returns {object|null}
   */
  getConversationByPhone(contactPhone) {
    const phone = normalizePhoneNumber(contactPhone);
    if (!phone) return null;
    return this.conversations.get(phone) || null;
  }

  /**
   * Obtém ou inicializa uma conversa
   * @private
   * @param {string} phone
   * @param {string} [name=""]
   * @returns {object}
   */
  _getOrCreateConversation(phone, name = "") {
    let conv = this.conversations.get(phone);
    if (!conv) {
      conv = {
        contactPhone: phone,
        contactName: name || phone,
        isBotActive: true,
        lastSender: "client",
        lastMessage: "",
        lastMessageType: "text",
        lastInteractionTimestamp: Date.now(),
        lastInboundTimestamp: null,
        unreadCount: 0,
        assumedAt: null,
        messages: [],
      };
      this.conversations.set(phone, conv);
    } else if (name && conv.contactName === phone) {
      conv.contactName = name;
    }
    return conv;
  }

  /**
   * Registra mensagem recebida do cliente (Inbound)
   * @param {object} msg - Mensagem normalizada do Webhook
   */
  recordInboundMessage(msg) {
    if (!msg || !msg.from) return;
    const phone = normalizePhoneNumber(msg.from);
    if (!phone) return;

    const senderName = msg.senderName || phone;
    const bodyText = msg.body || (msg.type ? `[${msg.type}]` : "[Mensagem]");
    const timestamp = normalizeTimestampMs(msg.timestamp) || Date.now();

    const conv = this._getOrCreateConversation(phone, senderName);

    // Atualiza estado da conversa (Verde = Cliente)
    conv.contactName = senderName;
    conv.lastSender = "client";
    conv.lastMessage = bodyText;
    conv.lastMessageType = msg.type || "text";
    conv.lastInteractionTimestamp = timestamp;
    conv.lastInboundTimestamp = Math.max(conv.lastInboundTimestamp || 0, timestamp);
    conv.unreadCount = (conv.unreadCount || 0) + 1;

    // Garante sincronia imediata e persistente da janela de 24h para este contato
    if (this._windowService && typeof this._windowService.recordInboundInteraction === "function") {
      this._windowService.recordInboundInteraction(phone, timestamp);
    }

    // Adiciona ao histórico de mensagens
    const messageEntry = {
      id: msg.id || `in_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      direction: "inbound",
      sender: "client",
      body: bodyText,
      timestamp: timestamp,
      type: msg.type || "text",
      interactiveType: msg.interactiveType || null,
      status: "received",
    };

    // Previne duplicação de mensagens pelo mesmo ID
    const alreadyExists = conv.messages.some((m) => m.id === messageEntry.id);
    if (!alreadyExists) {
      conv.messages.push(messageEntry);
      if (conv.messages.length > MAX_MESSAGES_PER_CONTACT) {
        conv.messages.shift();
      }
    }

    this._persist();

    // Notifica o barramento de eventos interno e Electron
    this.emit("conversation:updated", conv);
    this.emit("conversation:message-added", { phone, message: messageEntry });
    return conv;
  }

  /**
   * Registra mensagem enviada pelo robô (Outbound Bot)
   * @param {string} contactPhone
   * @param {string} text
   * @param {string} [messageId=null]
   */
  recordBotMessage(contactPhone, text, messageId = null) {
    const phone = normalizePhoneNumber(contactPhone);
    if (!phone) return;

    const conv = this._getOrCreateConversation(phone);
    const timestamp = Date.now();
    const bodyText = String(text || "");

    // Atualiza estado da conversa (Vermelho = Bot)
    conv.lastSender = "bot";
    conv.lastMessage = bodyText;
    conv.lastMessageType = "text";
    conv.lastInteractionTimestamp = timestamp;

    const messageEntry = {
      id: messageId || `bot_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      direction: "outbound",
      sender: "bot",
      body: bodyText,
      timestamp: timestamp,
      type: "text",
      status: "sent",
    };

    conv.messages.push(messageEntry);
    if (conv.messages.length > MAX_MESSAGES_PER_CONTACT) {
      conv.messages.shift();
    }

    this._persist();
    this.emit("conversation:updated", conv);
    this.emit("conversation:message-added", { phone, message: messageEntry });
    return conv;
  }

  /**
   * Consulta se o robô está ativo para um contato específico
   * @param {string} contactPhone
   * @returns {boolean}
   */
  isBotActiveForContact(contactPhone) {
    const phone = normalizePhoneNumber(contactPhone);
    if (!phone) return true;
    const conv = this.conversations.get(phone);
    if (!conv) return true; // Por padrão o bot responde novos contatos
    return conv.isBotActive !== false;
  }

  /**
   * Assume o atendimento da conversa, silenciando o bot apenas para este contato
   * @param {string} contactPhone
   * @returns {object}
   */
  takeoverConversation(contactPhone) {
    const phone = normalizePhoneNumber(contactPhone);
    if (!phone) throw new Error("Número de telefone inválido.");

    const conv = this._getOrCreateConversation(phone);
    conv.isBotActive = false;
    conv.assumedAt = Date.now();

    this._persist();
    console.log(`👤 [Handover] Conversa de ${phone} assumida pelo operador. Bot pausado para este contato.`);

    this.emit("conversation:updated", conv);
    return { success: true, isBotActive: false, phone };
  }

  /**
   * Reativa o robô para este contato específico
   * @param {string} contactPhone
   * @returns {object}
   */
  activateBotForContact(contactPhone) {
    const phone = normalizePhoneNumber(contactPhone);
    if (!phone) throw new Error("Número de telefone inválido.");

    const conv = this._getOrCreateConversation(phone);
    conv.isBotActive = true;
    conv.assumedAt = null;

    // Se houver executor de fluxo ativo para este número, reinicializa a sessão para fluxo limpo
    try {
      const { flowExecutor } = require("../client/flowExecutor");
      if (flowExecutor && typeof flowExecutor.resetSession === "function") {
        flowExecutor.resetSession(phone);
      }
    } catch (_e) {
      // Ignora erro caso flowExecutor não esteja acessível neste instante
    }

    this._persist();
    console.log(`🤖 [Handover] Robô reativado para o contato ${phone}.`);

    this.emit("conversation:updated", conv);
    return { success: true, isBotActive: true, phone };
  }

  /**
   * Envia uma mensagem manual de operador com validação da janela de 24h
   * e pausa automática do robô para este contato após confirmação da Meta.
   * @param {string} contactPhone
   * @param {string} text
   * @param {{ force?: boolean, previewUrl?: boolean|"auto" }} [options={}]
   * @returns {Promise<{ success: boolean, messageId?: string, error?: string, code?: number|null, windowExpired?: boolean }>}
   */
  async sendManualMessage(contactPhone, text, options = {}) {
    const phone = normalizePhoneNumber(contactPhone);
    if (!phone) {
      return { success: false, error: "Número de telefone destinatário inválido." };
    }

    const cleanText = String(text || "").trim();
    if (!cleanText) {
      return { success: false, error: "O texto da mensagem não pode estar vazio." };
    }

    const force = Boolean(options && options.force);
    const previewUrlOption = options && options.previewUrl !== undefined ? options.previewUrl : "auto";

    // 1. Validação da Política de Atendimento de 24 Horas da Meta (pode ser forçada pelo operador após confirmação)
    if (!force && this._windowService && typeof this._windowService.checkWindow === "function") {
      const windowStatus = this._windowService.checkWindow(phone);
      if (windowStatus.isExpired) {
        return {
          success: false,
          error:
            "Janela de atendimento de 24 horas expirada. A Meta WhatsApp Cloud API proíbe mensagens de formato livre fora da janela. Utilize um Message Template aprovado.",
          windowExpired: true,
        };
      }
    }

    // 2. Dispara a mensagem via Meta Cloud API Oficial (com preview automático para links)
    try {
      const { metaApiClient } = require("../client/metaApiClient");
      const sendResult = await metaApiClient.sendTextMessage(phone, cleanText, previewUrlOption);

      if (!sendResult || !sendResult.success) {
        const errorCode = sendResult?.code || null;
        return {
          success: false,
          error: sendResult?.error || "Falha ao enviar mensagem pela Meta API.",
          code: errorCode,
          windowExpired: errorCode === 131047,
        };
      }

      // 3. Assume automaticamente a conversa somente após confirmação de envio pela Meta
      this.takeoverConversation(phone);

      const timestamp = Date.now();
      const conv = this._getOrCreateConversation(phone);

      // Vermelho = Bot / Atendente (já respondido, aguardando cliente)
      conv.lastSender = "bot";
      conv.lastMessage = cleanText;
      conv.lastMessageType = "text";
      conv.lastInteractionTimestamp = timestamp;

      const messageEntry = {
        id: sendResult?.messageId || `op_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        direction: "outbound",
        sender: "operator",
        body: cleanText,
        timestamp: timestamp,
        type: "text",
        status: "sent",
      };

      conv.messages.push(messageEntry);
      if (conv.messages.length > MAX_MESSAGES_PER_CONTACT) {
        conv.messages.shift();
      }

      this._persist();
      this.emit("conversation:updated", conv);
      this.emit("conversation:message-added", { phone, message: messageEntry });

      return {
        success: true,
        messageId: messageEntry.id,
        phone,
      };
    } catch (err) {
      console.error(`❌ Erro ao enviar mensagem manual para ${phone}:`, err.message);
      return {
        success: false,
        error: err.message || "Falha ao enviar mensagem pela Meta API.",
      };
    }
  }

  /**
   * Marca mensagens de uma conversa como lidas (zera contador)
   * @param {string} contactPhone
   */
  markAsRead(contactPhone) {
    const phone = normalizePhoneNumber(contactPhone);
    if (!phone) return;
    const conv = this.conversations.get(phone);
    if (conv && conv.unreadCount > 0) {
      conv.unreadCount = 0;
      this._persist();
      this.emit("conversation:updated", conv);
    }
  }

  /**
   * Limpa todas as conversas do repositório local
   */
  clearConversations() {
    this.conversations.clear();
    this.store.save({});
    this.emit("conversations:cleared");
    return true;
  }
}

// Exporta instância singleton
const conversationService = new ConversationService();
module.exports = {
  ConversationService,
  conversationService,
};
