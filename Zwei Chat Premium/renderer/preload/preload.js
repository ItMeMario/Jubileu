// renderer/preload/preload.js
// Context Bridge seguro entre o processo de Renderização (UI) e o processo Principal (Node.js/Electron)

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("zweiPremiumApi", {
  // 1. Diagnóstico e Configurações Meta
  getConfig: () => ipcRenderer.invoke("meta:get-config"),
  saveConfig: (config) => ipcRenderer.invoke("meta:save-config", config),
  testConnection: (config) => ipcRenderer.invoke("meta:test-connection", config),
  getAccountHealth: () => ipcRenderer.invoke("meta:get-account-health"),

  // Registro de Número (PENDING -> CONNECTED), Gestão Multi-Número, OTP & PIN 2FA
  registerPhoneNumber: (pin) => ipcRenderer.invoke("meta:register-phone-number", pin),
  resetAndRegisterPin: (newPin) => ipcRenderer.invoke("meta:reset-and-register-pin", newPin),
  changeTwoStepPin: (newPin) => ipcRenderer.invoke("meta:change-two-step-pin", newPin),
  listWabaPhones: () => ipcRenderer.invoke("meta:list-waba-phones"),
  switchPhoneNumber: (phoneNumberId) => ipcRenderer.invoke("meta:switch-phone-number", phoneNumberId),
  addPhoneNumber: (params) => ipcRenderer.invoke("meta:add-phone-number", params),
  requestVerificationCode: (params) => ipcRenderer.invoke("meta:request-verification-code", params),
  verifyVerificationCode: (params) => ipcRenderer.invoke("meta:verify-verification-code", params),
  deregisterPhoneNumber: () => ipcRenderer.invoke("meta:deregister-phone-number"),
  getSavedPinStatus: () => ipcRenderer.invoke("meta:get-saved-pin-status"),
  revealSavedPin: () => ipcRenderer.invoke("meta:reveal-saved-pin"),
  clearSavedPin: () => ipcRenderer.invoke("meta:clear-saved-pin"),
  openWhatsAppManager: () => ipcRenderer.invoke("meta:open-whatsapp-manager"),

  // Forma de Pagamento / Billing Hub da Meta (Diagnóstico & Janela Integrada)
  getBillingStatus: () => ipcRenderer.invoke("meta:get-billing-status"),
  openBillingDialog: (options) => ipcRenderer.invoke("meta:open-billing-dialog", options),

  // Perfil Comercial do WhatsApp Business
  getBusinessProfile: (options) => ipcRenderer.invoke("meta:get-business-profile", options),
  updateBusinessProfile: (profileData) => ipcRenderer.invoke("meta:update-business-profile", profileData),
  uploadProfilePicture: (imagePayload) => ipcRenderer.invoke("meta:upload-profile-picture", imagePayload),

  // Onboarding Oficial Meta (Embedded Signup)
  getEmbeddedSignupUrl: () => ipcRenderer.invoke("meta:get-embedded-signup-url"),
  startEmbeddedSignup: () => ipcRenderer.invoke("meta:start-embedded-signup"),
  completeOnboarding: (data) => ipcRenderer.invoke("meta:complete-onboarding", data),
  disconnectAccount: () => ipcRenderer.invoke("meta:disconnect-account"),
  getLastOnboardingDiagnostics: () => ipcRenderer.invoke("meta:get-last-diagnostics"),

  // 2. Message Templates
  syncTemplates: () => ipcRenderer.invoke("templates:sync"),
  getApprovedTemplates: (language) => ipcRenderer.invoke("templates:get-approved", language),
  getTemplates: (language) => ipcRenderer.invoke("templates:get-approved", language),
  getAllTemplates: (filters) => ipcRenderer.invoke("templates:get-all", filters),
  getTemplateById: (templateId) => ipcRenderer.invoke("templates:get-by-id", templateId),
  createTemplate: (templateData) => ipcRenderer.invoke("templates:create", templateData),
  updateTemplate: (templateId, updateData) =>
    ipcRenderer.invoke("templates:update", { templateId, ...updateData }),
  deleteTemplate: (templateName, templateId) =>
    ipcRenderer.invoke("templates:delete", { templateName, templateId }),
  refreshTemplateStatus: (templateId) => ipcRenderer.invoke("templates:refresh-status", templateId),
  inspectWhatsAppGroupLink: (groupUrl) => ipcRenderer.invoke("templates:inspect-group-link", groupUrl),
  renderTemplatePreview: (templateName, values) =>
    ipcRenderer.invoke("templates:render-preview", { templateName, values }),


  // 3. Disparador Oficial (Broadcast)
  startBroadcast: (params) => ipcRenderer.invoke("broadcast:start", params),
  pauseBroadcast: () => ipcRenderer.invoke("broadcast:pause"),
  resumeBroadcast: () => ipcRenderer.invoke("broadcast:resume"),
  stopBroadcast: () => ipcRenderer.invoke("broadcast:stop"),
  getBroadcastStats: () => ipcRenderer.invoke("broadcast:get-stats"),
  getRecipients: () => ipcRenderer.invoke("broadcast:get-recipients"),
  addRecipient: (contact) => ipcRenderer.invoke("broadcast:add-recipient", contact),
  addRecipientsBatch: (contacts) => ipcRenderer.invoke("broadcast:add-recipients-batch", contacts),
  removeRecipient: (id) => ipcRenderer.invoke("broadcast:remove-recipient", id),
  clearRecipients: (type) => ipcRenderer.invoke("broadcast:clear-recipients", type),
  getBroadcastConfig: () => ipcRenderer.invoke("broadcast:get-config"),
  saveBroadcastConfig: (config) => ipcRenderer.invoke("broadcast:save-config", config),
  getCampaignHistory: () => ipcRenderer.invoke("broadcast:get-history"),
  exportCampaignCsv: (campaignId) => ipcRenderer.invoke("broadcast:export-csv", campaignId),

  // 4. Fluxos Interativos e Chatbot
  getAllFlows: () => ipcRenderer.invoke("flows:get-all"),
  getActiveFlow: () => ipcRenderer.invoke("flows:get-active"),
  getFlowById: (flowId) => ipcRenderer.invoke("flows:get-by-id", flowId),
  createEmptyFlow: (name) => ipcRenderer.invoke("flows:create-empty", name),
  saveFlow: (flow) => ipcRenderer.invoke("flows:save", flow),
  deleteFlow: (flowId) => ipcRenderer.invoke("flows:delete", flowId),
  duplicateFlow: (flowId) => ipcRenderer.invoke("flows:duplicate", flowId),
  setActiveFlow: (flowId) => ipcRenderer.invoke("flows:set-active", flowId),
  getBotStatus: () => ipcRenderer.invoke("bot:get-status"),
  toggleBot: (enabled) => ipcRenderer.invoke("bot:toggle", enabled),

  // 5. Janela de 24 Horas e Conversas
  check24hWindow: (phone) => ipcRenderer.invoke("window24h:check", phone),
  getConversations: () => ipcRenderer.invoke("conversations:get-all"),
  getConversationByPhone: (phone) => ipcRenderer.invoke("conversations:get-by-phone", phone),
  takeoverConversation: (phone) => ipcRenderer.invoke("conversations:takeover", phone),
  activateBotForContact: (phone) => ipcRenderer.invoke("conversations:activate-bot", phone),
  sendManualMessage: (phone, text, options = {}) =>
    ipcRenderer.invoke("conversations:send-manual-message", {
      phone,
      text,
      ...(options && typeof options === "object" ? options : {}),
    }),
  markConversationAsRead: (phone) => ipcRenderer.invoke("conversations:mark-as-read", phone),
  clearConversations: () => ipcRenderer.invoke("conversations:clear"),
  getGatewayStatus: () => ipcRenderer.invoke("gateway:get-status"),
  getRecentInboundMessages: (limit) => ipcRenderer.invoke("sync:get-recent-inbound", limit),
  clearRecentInboundMessages: () => ipcRenderer.invoke("sync:clear-recent-inbound"),

  // 6. Listeners de Eventos em Tempo Real
  onBroadcastLog: (callback) => {
    const subscription = (_event, logEntry) => callback(logEntry);
    ipcRenderer.on("broadcast:log", subscription);
    return () => ipcRenderer.removeListener("broadcast:log", subscription);
  },
  onBroadcastProgress: (callback) => {
    const subscription = (_event, stats) => callback(stats);
    ipcRenderer.on("broadcast:progress", subscription);
    return () => ipcRenderer.removeListener("broadcast:progress", subscription);
  },
  onBroadcastCompleted: (callback) => {
    const subscription = (_event, stats) => callback(stats);
    ipcRenderer.on("broadcast:completed", subscription);
    return () => ipcRenderer.removeListener("broadcast:completed", subscription);
  },
  onRecipientUpdated: (callback) => {
    const subscription = (_event, data) => callback(data);
    ipcRenderer.on("broadcast:recipient_updated", subscription);
    return () => ipcRenderer.removeListener("broadcast:recipient_updated", subscription);
  },
  onMessageInbound: (callback) => {
    const subscription = (_event, message) => callback(message);
    ipcRenderer.on("message:inbound", subscription);
    return () => ipcRenderer.removeListener("message:inbound", subscription);
  },
  onStatusUpdated: (callback) => {
    const subscription = (_event, statusData) => callback(statusData);
    ipcRenderer.on("message:status_updated", subscription);
    return () => ipcRenderer.removeListener("message:status_updated", subscription);
  },
  onConversationsUpdated: (callback) => {
    const subscription = (_event, conversations) => callback(conversations);
    ipcRenderer.on("conversations:updated", subscription);
    return () => ipcRenderer.removeListener("conversations:updated", subscription);
  },
  onConversationUpdated: (callback) => {
    const subscription = (_event, conv) => callback(conv);
    ipcRenderer.on("conversation:updated", subscription);
    return () => ipcRenderer.removeListener("conversation:updated", subscription);
  },
  onConversationMessageAdded: (callback) => {
    const subscription = (_event, data) => callback(data);
    ipcRenderer.on("conversation:message-added", subscription);
    return () => ipcRenderer.removeListener("conversation:message-added", subscription);
  },
  onConversationsCleared: (callback) => {
    const subscription = () => callback();
    ipcRenderer.on("conversations:cleared", subscription);
    return () => ipcRenderer.removeListener("conversations:cleared", subscription);
  },
  onTemplateStatusChanged: (callback) => {
    const subscription = (_event, data) => callback(data);
    ipcRenderer.on("template:status-changed", subscription);
    return () => ipcRenderer.removeListener("template:status-changed", subscription);
  },

  // 7. Proteção Anti-Loop & Guerra de Robôs
  getAntiLoopStatus: () => ipcRenderer.invoke("anti-loop:get-status"),
  releaseAntiLoop: (phone) => ipcRenderer.invoke("anti-loop:release", phone),
  onAntiLoopTriggered: (callback) => {
    const subscription = (_event, data) => callback(data);
    ipcRenderer.on("bot:anti_loop_triggered", subscription);
    return () => ipcRenderer.removeListener("bot:anti_loop_triggered", subscription);
  },

  // 8. Proteção Anti-Bloqueio e Rate Limiter Adaptativo (Vulnerabilidade #5)
  getRateLimitStatus: () => ipcRenderer.invoke("ratelimit:get-status"),
  onBroadcastThrottled: (callback) => {
    const subscription = (_event, data) => callback(data);
    ipcRenderer.on("broadcast:throttled", subscription);
    return () => ipcRenderer.removeListener("broadcast:throttled", subscription);
  },
  onRateLimitTierUpgraded: (callback) => {
    const subscription = (_event, data) => callback(data);
    ipcRenderer.on("ratelimit:tier-upgraded", subscription);
    return () => ipcRenderer.removeListener("ratelimit:tier-upgraded", subscription);
  },
  onRateLimitTierChanged: (callback) => {
    const subscription = (_event, data) => callback(data);
    ipcRenderer.on("ratelimit:tier-changed", subscription);
    return () => ipcRenderer.removeListener("ratelimit:tier-changed", subscription);
  },

  // 9. Cloudflare Tunnel Watchdog & Alta Disponibilidade (Vulnerabilidade #7)
  getTunnelStatus: () => ipcRenderer.invoke("tunnel:get-status"),
  reconnectTunnel: () => ipcRenderer.invoke("tunnel:reconnect-now"),
  checkTunnelHealth: () => ipcRenderer.invoke("tunnel:check-health"),
  onTunnelStatusChanged: (callback) => {
    const subscription = (_event, data) => callback(data);
    ipcRenderer.on("tunnel:status-changed", subscription);
    return () => ipcRenderer.removeListener("tunnel:status-changed", subscription);
  },
  onTunnelHeartbeat: (callback) => {
    const subscription = (_event, data) => callback(data);
    ipcRenderer.on("tunnel:heartbeat", subscription);
    return () => ipcRenderer.removeListener("tunnel:heartbeat", subscription);
  },
  onTunnelReconnecting: (callback) => {
    const subscription = (_event, data) => callback(data);
    ipcRenderer.on("tunnel:reconnecting", subscription);
    return () => ipcRenderer.removeListener("tunnel:reconnecting", subscription);
  },
  onTunnelReconnected: (callback) => {
    const subscription = (_event, data) => callback(data);
    ipcRenderer.on("tunnel:reconnected", subscription);
    return () => ipcRenderer.removeListener("tunnel:reconnected", subscription);
  },
  onTunnelUrlChanged: (callback) => {
    const subscription = (_event, data) => callback(data);
    ipcRenderer.on("tunnel:url-changed", subscription);
    return () => ipcRenderer.removeListener("tunnel:url-changed", subscription);
  },

  // 10. Sistema de Atualização em 1 Clique Sincronizado em Nuvem
  getAppVersion: () => ipcRenderer.invoke("app:get-version"),
  getUpdateState: () => ipcRenderer.invoke("update:get-state"),
  checkForUpdates: () => ipcRenderer.invoke("update:check"),
  startOneClickUpdate: () => ipcRenderer.invoke("update:start-one-click"),
  cancelUpdate: () => ipcRenderer.invoke("update:cancel"),
  openUpdateFallback: () => ipcRenderer.invoke("update:open-fallback"),
  ackPostUpdateNotice: () => ipcRenderer.invoke("update:ack-post-update"),
  onUpdateStateChanged: (callback) => {
    const subscription = (_event, data) => callback(data);
    ipcRenderer.on("update:state-changed", subscription);
    return () => ipcRenderer.removeListener("update:state-changed", subscription);
  },
});

