// services/window24hService.js
// Gerenciador e Validador da Janela de Atendimento de 24 Horas (Meta WhatsApp Policy)
// Com persistência atômica em disco e reidratação automática entre reinícios do app.

const fs = require("fs");
const path = require("path");
const { storagePaths } = require("./storagePaths");
const { normalizePhoneNumber } = require("../client/metaApiClient");

// Duração de 24 horas em milissegundos
const WINDOW_DURATION_MS = 24 * 60 * 60 * 1000;
const WINDOW_STORE_FILENAME = "window24h.json";

/**
 * Normaliza timestamps aceitando milissegundos, segundos Unix (10 dígitos), Date ou string ISO.
 * @param {number|string|Date|null|undefined} timestamp
 * @returns {number|null} Timestamp em milissegundos ou null se inválido
 */
function normalizeTimestampMs(timestamp) {
  if (timestamp === null || timestamp === undefined || timestamp === "") {
    return null;
  }

  if (typeof timestamp === "number") {
    if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
    // Timestamps menores que 1e12 estão em segundos Unix (ex: webhook Meta)
    return timestamp < 1e12 ? Math.round(timestamp * 1000) : Math.round(timestamp);
  }

  if (timestamp instanceof Date) {
    const ms = timestamp.getTime();
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }

  if (typeof timestamp === "string") {
    const trimmed = timestamp.trim();
    if (!trimmed) return null;
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      return normalizeTimestampMs(Number(trimmed));
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }

  return null;
}

/**
 * Retorna candidatos de busca de telefone, incluindo fallback seguro para variação do 9º dígito
 * em celulares brasileiros (DDI 55 + DDD + celular iniciando em 6-9).
 * @param {string} contactPhone
 * @returns {string[]}
 */
function getPhoneLookupCandidates(contactPhone) {
  const phone = normalizePhoneNumber(contactPhone);
  if (!phone) return [];

  const candidates = [phone];

  if (phone.startsWith("55")) {
    // 55 + DDD(2) + 9 + 8 dígitos de celular (iniciando em 6-9) => 13 dígitos
    if (phone.length === 13 && phone[4] === "9" && /[6-9]/.test(phone[5])) {
      candidates.push(phone.slice(0, 4) + phone.slice(5));
    }
    // 55 + DDD(2) + 8 dígitos de celular (iniciando em 6-9) => 12 dígitos
    else if (phone.length === 12 && /[6-9]/.test(phone[4])) {
      candidates.push(phone.slice(0, 4) + "9" + phone.slice(4));
    }
  }

  return candidates;
}

class Window24hService {
  constructor(options = {}) {
    this._customFilePath = options.filePath || null;
    this.filePath = this._customFilePath || storagePaths.getDataPath(WINDOW_STORE_FILENAME);
    // Mapa em memória: contactPhone => { lastInboundTimestamp, expiresAt }
    this.windows = new Map();

    if (options.autoLoad !== false) {
      this.loadFromDisk();
    }
  }

  /**
   * Garante a existência do diretório de armazenamento local
   * @private
   */
  _ensureDir() {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch (err) {
        console.warn("⚠️ [Window24hService] Não foi possível criar diretório de persistência:", err.message);
      }
    }
  }

  /**
   * Carrega janelas salvas em disco (suporta formato versionado e formato mapa plano)
   * @returns {number} Quantidade de janelas carregadas
   */
  loadFromDisk() {
    this.windows.clear();

    try {
      if (!this.filePath || !fs.existsSync(this.filePath)) {
        return 0;
      }

      const raw = fs.readFileSync(this.filePath, "utf8");
      if (!raw || !raw.trim()) return 0;

      const parsed = JSON.parse(raw);
      const entries =
        parsed && typeof parsed === "object" && parsed.windows && typeof parsed.windows === "object"
          ? parsed.windows
          : parsed;

      if (!entries || typeof entries !== "object") return 0;

      for (const [rawPhone, data] of Object.entries(entries)) {
        const phone = normalizePhoneNumber(rawPhone);
        if (!phone || !data || typeof data !== "object") continue;

        const lastInbound = normalizeTimestampMs(data.lastInboundTimestamp);
        if (!lastInbound) continue;

        const existing = this.windows.get(phone);
        if (!existing || lastInbound > existing.lastInboundTimestamp) {
          this.windows.set(phone, {
            lastInboundTimestamp: lastInbound,
            expiresAt: lastInbound + WINDOW_DURATION_MS,
          });
        }
      }
    } catch (err) {
      console.error("❌ [Window24hService] Erro ao carregar window24h.json:", err.message);
    }

    return this.windows.size;
  }

  /**
   * Re-resolve o caminho de persistência pós-app.whenReady() e recarrega o estado em disco
   * @returns {number} Quantidade de janelas carregadas
   */
  reloadFromDisk() {
    if (!this._customFilePath) {
      this.filePath = storagePaths.getDataPath(WINDOW_STORE_FILENAME);
    }
    return this.loadFromDisk();
  }

  /**
   * Persiste as janelas em disco de forma atômica (.tmp + renameSync)
   * @private
   * @returns {boolean}
   */
  _persist() {
    if (!this.filePath) return false;

    const windowsObj = {};
    for (const [phone, data] of this.windows.entries()) {
      windowsObj[phone] = {
        lastInboundTimestamp: data.lastInboundTimestamp,
        expiresAt: data.expiresAt,
      };
    }

    const payload = {
      schemaVersion: 1,
      updatedAt: Date.now(),
      windows: windowsObj,
    };

    try {
      this._ensureDir();
      const tmpPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
      try {
        fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
        fs.renameSync(tmpPath, this.filePath);
      } catch (_renameErr) {
        try {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch (_cleanupErr) {}
        fs.writeFileSync(this.filePath, JSON.stringify(payload, null, 2), "utf8");
      }
      return true;
    } catch (err) {
      console.error("❌ [Window24hService] Erro ao persistir window24h.json:", err.message);
      return false;
    }
  }

  /**
   * Registra a última interação de entrada (mensagem do cliente) para abrir/renovar a janela de 24h.
   * Nunca sobrescreve um timestamp mais recente por um mais antigo.
   * @param {string} contactPhone - Número do contato
   * @param {number|string|Date} [timestamp=Date.now()] - Timestamp do evento
   * @param {{ persist?: boolean }} [options={}]
   * @returns {boolean} True se o estado foi criado ou atualizado
   */
  recordInboundInteraction(contactPhone, timestamp = Date.now(), options = {}) {
    const phone = normalizePhoneNumber(contactPhone);
    if (!phone) return false;

    const time = normalizeTimestampMs(timestamp) ?? Date.now();
    const existing = this.windows.get(phone);

    // Guarda cronológica: ignora eventos antigos ou duplicados
    if (existing && existing.lastInboundTimestamp >= time) {
      return false;
    }

    const expiresAt = time + WINDOW_DURATION_MS;

    this.windows.set(phone, {
      lastInboundTimestamp: time,
      expiresAt,
    });

    if (options.persist !== false) {
      this._persist();
    }

    return true;
  }

  /**
   * Reidrata janelas de 24h a partir de conversas salvas localmente (ex: conversations.json).
   * Considera apenas mensagens INBOUND do cliente (nunca mensagens outbound do bot/operador).
   * @param {Iterable<object>|Array<object>|Map<string, object>} conversationsIterable
   * @returns {{ updatedCount: number, totalWindows: number }}
   */
  rehydrateFromConversations(conversationsIterable) {
    if (!conversationsIterable) {
      return { updatedCount: 0, totalWindows: this.windows.size };
    }

    const list =
      conversationsIterable instanceof Map
        ? Array.from(conversationsIterable.values())
        : Array.isArray(conversationsIterable)
        ? conversationsIterable
        : typeof conversationsIterable[Symbol.iterator] === "function"
        ? Array.from(conversationsIterable)
        : Object.values(conversationsIterable);

    let updatedCount = 0;

    for (const conv of list) {
      if (!conv || typeof conv !== "object") continue;

      const phone = normalizePhoneNumber(conv.contactPhone || conv.phone);
      if (!phone) continue;

      let latestInbound = normalizeTimestampMs(conv.lastInboundTimestamp) || 0;

      if (Array.isArray(conv.messages)) {
        for (const msg of conv.messages) {
          if (!msg || typeof msg !== "object") continue;
          const isInbound = msg.direction === "inbound" || msg.sender === "client";
          if (!isInbound) continue;

          const msgTime = normalizeTimestampMs(msg.timestamp);
          if (msgTime && msgTime > latestInbound) {
            latestInbound = msgTime;
          }
        }
      }

      if (latestInbound > 0) {
        const changed = this.recordInboundInteraction(phone, latestInbound, { persist: false });
        if (changed) {
          updatedCount++;
        }
      }
    }

    if (updatedCount > 0) {
      this._persist();
    }

    return { updatedCount, totalWindows: this.windows.size };
  }

  /**
   * Verifica o estado da janela de atendimento de 24h para um contato
   * @param {string} contactPhone - Número do contato
   * @param {number} [now=Date.now()] - Referência temporal atual (útil para testes)
   * @returns {{
   *   isOpen: boolean,
   *   isExpired: boolean,
   *   hasInboundHistory: boolean,
   *   lastInboundTimestamp: number|null,
   *   expiresAt: number|null,
   *   remainingMs: number,
   *   formattedStatus: string
   * }}
   */
  checkWindow(contactPhone, now = Date.now()) {
    const candidates = getPhoneLookupCandidates(contactPhone);
    let windowData = null;

    for (const candidate of candidates) {
      const entry = this.windows.get(candidate);
      if (!entry || !entry.lastInboundTimestamp) continue;
      if (!windowData || entry.lastInboundTimestamp > windowData.lastInboundTimestamp) {
        windowData = entry;
      }
    }

    if (!windowData || !windowData.lastInboundTimestamp) {
      return {
        isOpen: false,
        isExpired: true,
        hasInboundHistory: false,
        lastInboundTimestamp: null,
        expiresAt: null,
        remainingMs: 0,
        formattedStatus: "Sem histórico de mensagens do cliente (Janela fechada)",
      };
    }

    const remainingMs = windowData.expiresAt - now;
    const isOpen = remainingMs > 0;

    return {
      isOpen,
      isExpired: !isOpen,
      hasInboundHistory: true,
      lastInboundTimestamp: windowData.lastInboundTimestamp,
      expiresAt: windowData.expiresAt,
      remainingMs: Math.max(0, remainingMs),
      formattedStatus: isOpen
        ? `Janela aberta (${this._formatDuration(remainingMs)} restantes)`
        : `Janela expirada há ${this._formatDuration(Math.abs(remainingMs))}`,
    };
  }

  /**
   * Valida se uma mensagem de formato livre (texto, mídia, botões) pode ser enviada
   * @param {string} contactPhone
   * @returns {{ allowed: boolean, reason?: string }}
   */
  canSendFreeForm(contactPhone) {
    const status = this.checkWindow(contactPhone);
    if (status.isOpen) {
      return { allowed: true };
    }

    return {
      allowed: false,
      reason:
        "Janela de 24 horas expirada. A política da Meta exige o envio de um Message Template aprovado para reabrir o canal de atendimento.",
    };
  }

  /**
   * Formata milissegundos em horas e minutos legíveis
   * @private
   */
  _formatDuration(ms) {
    const totalMinutes = Math.floor(ms / (60 * 1000));
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;

    if (hours > 0) {
      return `${hours}h ${minutes}m`;
    }
    return `${minutes}m`;
  }

  /**
   * Limpa a memória de janelas (útil para testes)
   * @param {{ persist?: boolean }} [options={}]
   */
  clear(options = {}) {
    this.windows.clear();
    if (options.persist !== false) {
      this._persist();
    }
  }
}

// Exporta instância singleton
const window24hService = new Window24hService();
module.exports = {
  Window24hService,
  window24hService,
  WINDOW_DURATION_MS,
  normalizeTimestampMs,
  getPhoneLookupCandidates,
};
