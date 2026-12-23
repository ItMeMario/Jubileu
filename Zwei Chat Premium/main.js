// main.js
// Processo Principal Electron para Zwei Chat Premium (Meta Official API Edition)

const { app, BrowserWindow, ipcMain, dialog, shell, Menu, powerMonitor } = require("electron");
const path = require("path");
const log = require("electron-log");

// Serviços do Backend Premium
const { storagePaths } = require("./services/storagePaths");
const metaConfig = require("./config/metaConfig");
const { metaApiClient } = require("./client/metaApiClient");
const { metaAccountService } = require("./services/metaAccountService");
const { metaProfileService } = require("./services/metaProfileService");
const { metaOnboardingService } = require("./services/metaOnboardingService");
const { oauthDialogManager } = require("./services/oauthDialogManager");
const { metaTemplateService } = require("./services/metaTemplateService");
const { metaBroadcastService } = require("./services/metaBroadcastService");
const { broadcastRecipientsService } = require("./services/broadcastRecipientsService");
const { broadcastHistoryService } = require("./services/broadcastHistoryService");
const { flowService } = require("./services/flowService");
const { window24hService } = require("./services/window24hService");
const { syncService } = require("./services/syncService");
const { botIntegrationService } = require("./services/botIntegrationService");
const { antiLoopService } = require("./services/antiLoopService");
const { firebaseService } = require("./services/firebaseService");
const { cloudGatewayService, tunnelWatchdogService } = require("./cloud-gateway/server");
const { rateLimiterService } = require("./services/rateLimiterService");
const { conversationService } = require("./services/conversationService");
const updateService = require("./services/updateService");

let mainWindow = null;

function createWindow() {
  // 🛡️ Segurança: Remove o menu nativo da aplicação em produção para evitar atalhos e menus de depuração
  if (app.isPackaged) {
    Menu.setApplicationMenu(null);
  }

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 850,
    minWidth: 1024,
    minHeight: 700,
    title: "Zwei Chat Premium - Meta WhatsApp Cloud API",
    backgroundColor: "#0d1117",
    webPreferences: {
      preload: path.join(__dirname, "renderer/preload/preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      devTools: !app.isPackaged,
    },
    autoHideMenuBar: true,
  });

  mainWindow.loadFile(path.join(__dirname, "renderer/html/index.html"));

  // 🛡️ Segurança: Bloqueia abertura de DevTools e intercepta atalhos de depuração em produção
  if (app.isPackaged) {
    mainWindow.webContents.on("devtools-opened", () => {
      mainWindow.webContents.closeDevTools();
    });

    mainWindow.webContents.on("before-input-event", (event, input) => {
      const key = (input.key || "").toUpperCase();
      const isCtrlOrCmd = input.control || input.meta;
      const isInspectShortcut =
        key === "F12" ||
        (isCtrlOrCmd && input.shift && (key === "I" || key === "J" || key === "C")) ||
        (isCtrlOrCmd && key === "U");

      if (isInspectShortcut) {
        event.preventDefault();
      }
    });
  }

  // 🛡️ Segurança: Bloqueia navegações internas indevidas e abre links externos no navegador padrão do SO
  mainWindow.webContents.on("will-navigate", (event, navigationUrl) => {
    try {
      const parsedUrl = new URL(navigationUrl);
      if (parsedUrl.protocol !== "file:") {
        event.preventDefault();
        shell.openExternal(navigationUrl);
      }
    } catch (err) {
      event.preventDefault();
    }
  });

  // 🛡️ Segurança: Intercepta window.open() do renderer, impedindo popups arbitrários e abrindo links externos no browser
  mainWindow.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    if (targetUrl.startsWith("http:") || targetUrl.startsWith("https:")) {
      shell.openExternal(targetUrl);
    }
    return { action: "deny" };
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

/**
 * Registra todos os manipuladores de IPC (Comunicação Frontend <-> Backend)
 */
function registerIpcHandlers() {
  // 1. Configurações e Diagnóstico Meta
  ipcMain.handle("meta:get-config", () => metaConfig.getConfig({ safeForClient: true }));

  ipcMain.handle("meta:save-config", async (_event, newConfig) => {
    metaConfig.saveToEnvFile(newConfig);
    metaProfileService.clearCache();
    if (
      cloudGatewayService &&
      typeof cloudGatewayService.registerWebhookOnMeta === "function" &&
      cloudGatewayService.publicUrl
    ) {
      try {
        await cloudGatewayService.registerWebhookOnMeta(cloudGatewayService.publicUrl);
      } catch (gwErr) {
        log.warn("Aviso ao sincronizar webhook com novas credenciais:", gwErr.message);
      }
    }
    const health = await metaAccountService.checkConnectionStatus();
    return { success: true, health };
  });

  ipcMain.handle("meta:test-connection", async (_event, configToTest) => {
    return metaAccountService.testCredentials(configToTest);
  });

  ipcMain.handle("meta:get-account-health", async () => {
    return metaAccountService.checkConnectionStatus();
  });

  // Registro na Meta Cloud API (PENDING -> CONNECTED), Gestão Multi-Número, OTP & PIN 2FA
  ipcMain.handle("meta:register-phone-number", async (_event, pin) => {
    const res = await metaAccountService.registerPhoneNumber(pin);
    if (res && res.success) {
      metaProfileService.clearCache();
    }
    return res;
  });

  ipcMain.handle("meta:reset-and-register-pin", async (_event, newPin) => {
    const res = await metaAccountService.resetAndRegisterPin(newPin);
    if (res && res.success) {
      metaProfileService.clearCache();
    }
    return res;
  });

  ipcMain.handle("meta:change-two-step-pin", async (_event, newPin) => {
    const res = await metaAccountService.changeTwoStepPin(newPin);
    if (res && res.success) {
      metaProfileService.clearCache();
    }
    return res;
  });

  ipcMain.handle("meta:list-waba-phones", async () => {
    return metaAccountService.listWabaPhoneNumbers();
  });

  ipcMain.handle("meta:switch-phone-number", async (_event, phoneNumberId) => {
    const res = await metaAccountService.switchActivePhoneNumber(phoneNumberId);
    if (res && res.success) {
      metaProfileService.clearCache();
    }
    return res;
  });

  ipcMain.handle("meta:add-phone-number", async (_event, params) => {
    const res = await metaAccountService.addPhoneNumberToWaba(params || {});
    if (res && res.success) {
      metaProfileService.clearCache();
    }
    return res;
  });

  ipcMain.handle("meta:request-verification-code", async (_event, params) => {
    return metaAccountService.requestPhoneVerificationCode(params || {});
  });

  ipcMain.handle("meta:verify-verification-code", async (_event, params) => {
    const res = await metaAccountService.verifyPhoneVerificationCode(params || {});
    if (res && res.success) {
      metaProfileService.clearCache();
    }
    return res;
  });

  ipcMain.handle("meta:deregister-phone-number", async () => {
    const res = await metaAccountService.deregisterPhoneNumber();
    if (res && res.success) {
      metaProfileService.clearCache();
    }
    return res;
  });

  ipcMain.handle("meta:get-saved-pin-status", () => {
    return metaAccountService.getSavedPinStatus();
  });

  ipcMain.handle("meta:reveal-saved-pin", () => {
    return metaAccountService.revealSavedPin();
  });

  ipcMain.handle("meta:clear-saved-pin", () => {
    return metaAccountService.clearSavedPin();
  });

  ipcMain.handle("meta:open-whatsapp-manager", async () => {
    const url = metaAccountService.getWhatsAppManagerRecoveryUrl();
    if (typeof url === "string" && url.startsWith("https://business.facebook.com/")) {
      await shell.openExternal(url);
      return { success: true, url };
    }
    return { success: false, error: "URL oficial do WhatsApp Manager inválida." };
  });

  // Forma de Pagamento / Billing Hub da Meta (Diagnóstico health_status + Janela Integrada)
  ipcMain.handle("meta:get-billing-status", async () => {
    return metaAccountService.checkBillingHealth();
  });

  ipcMain.handle("meta:open-billing-dialog", async (_event, options = {}) => {
    try {
      const target = String(options?.target || "primary").trim().toLowerCase();
      const mode = String(options?.mode || "modal").trim().toLowerCase();

      // Garante que temos o businessId mais recente antes de montar o deep link direto
      let urls = metaAccountService.getBillingUrls();
      if (!urls.businessId) {
        try {
          await metaAccountService.checkBillingHealth();
          urls = metaAccountService.getBillingUrls();
        } catch (_resolveErr) {}
      }

      const routeMap = {
        primary: {
          url: urls.primaryUrl,
          title: "Forma de Pagamento - Meta WhatsApp Business",
        },
        payment_settings: {
          url: urls.paymentSettingsUrl,
          title: "Configurações de Pagamento - Meta Business",
        },
        whatsapp_manager: {
          url: urls.whatsappManagerUrl,
          title: "WhatsApp Manager - Meta Business",
        },
        billing_hub: {
          url: urls.billingHubUrl,
          title: "Cobrança e Pagamentos - Meta Business",
        },
      };

      const selected = routeMap[target] || routeMap.primary;
      const targetUrl = selected.url;

      if (typeof targetUrl !== "string" || !targetUrl.startsWith("https://business.facebook.com/")) {
        return { success: false, error: "URL oficial de pagamento da Meta inválida." };
      }

      if (mode === "external") {
        await shell.openExternal(targetUrl);
        return {
          success: true,
          mode: "external",
          target,
          url: targetUrl,
          billingUrls: urls,
        };
      }

      const dialogResult = await oauthDialogManager.openMetaBillingDialog(mainWindow, {
        url: targetUrl,
        title: selected.title,
      });

      if (!dialogResult.success) {
        return {
          success: false,
          mode: "modal",
          target,
          url: targetUrl,
          error: dialogResult.error || "Não foi possível abrir a página de pagamento da Meta.",
        };
      }

      // Após o fechamento da janela de pagamento, reconsulta automaticamente o status da conta e pagamento
      let health = null;
      if (!dialogResult.alreadyOpen) {
        try {
          health = await metaAccountService.checkConnectionStatus({ retryOnNetworkError: false });
        } catch (_recheckErr) {}
      }

      return {
        success: true,
        mode: "modal",
        target,
        url: targetUrl,
        alreadyOpen: Boolean(dialogResult.alreadyOpen),
        durationMs: dialogResult.durationMs || 0,
        health,
      };
    } catch (err) {
      log.error("Erro ao abrir janela de pagamento da Meta:", err);
      return {
        success: false,
        error: err.message || "Erro inesperado ao abrir configurações de pagamento da Meta.",
      };
    }
  });

  // Perfil Comercial do WhatsApp Business (Meta Cloud API)
  ipcMain.handle("meta:get-business-profile", async (_event, options) => {
    return metaProfileService.getProfile(options || {});
  });

  ipcMain.handle("meta:update-business-profile", async (_event, profileData) => {
    return metaProfileService.updateProfile(profileData || {});
  });

  ipcMain.handle("meta:upload-profile-picture", async (_event, imagePayload) => {
    return metaProfileService.updateProfilePicture(imagePayload || {});
  });

  // Onboarding Oficial Meta (Embedded Signup)
  ipcMain.handle("meta:get-embedded-signup-url", () => {
    return metaOnboardingService.getEmbeddedSignupUrl();
  });

  ipcMain.handle("meta:start-embedded-signup", async () => {
    try {
      const authResult = await oauthDialogManager.openMetaAuthDialog(mainWindow);

      if (!authResult.success) {
        return {
          success: false,
          cancelled: !!authResult.cancelled,
          error: authResult.error || "Operação cancelada ou falha na autenticação.",
        };
      }

      // Troca o código obtido pelas credenciais completas e ativa a conta
      const onboardingResult = await metaOnboardingService.completeOnboarding(
        authResult.code,
        authResult.redirectUri,
        authResult.preResolvedWabaId || null,
        authResult.preResolvedPhoneId || null,
        authResult.preResolvedBusinessId || null
      );

      if (onboardingResult.success) {
        metaProfileService.clearCache();
      }

      if (
        onboardingResult.success &&
        cloudGatewayService &&
        typeof cloudGatewayService.registerWebhookOnMeta === "function" &&
        cloudGatewayService.publicUrl
      ) {
        try {
          await cloudGatewayService.registerWebhookOnMeta(cloudGatewayService.publicUrl);
        } catch (gwErr) {
          log.warn("Aviso ao sincronizar webhook pós-onboarding:", gwErr.message);
        }
      }

      return onboardingResult;
    } catch (err) {
      console.error("Erro no fluxo do Embedded Signup:", err);
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle("meta:complete-onboarding", async (_event, { authCode, redirectUri, preResolvedWabaId, preResolvedPhoneId, preResolvedBusinessId }) => {
    const result = await metaOnboardingService.completeOnboarding(authCode, redirectUri, preResolvedWabaId, preResolvedPhoneId, preResolvedBusinessId);
    if (result && result.success) {
      metaProfileService.clearCache();
    }
    return result;
  });

  ipcMain.handle("meta:disconnect-account", async () => {
    metaProfileService.clearCache();
    return metaOnboardingService.disconnectAccount();
  });

  ipcMain.handle("meta:get-last-diagnostics", () => {
    return metaOnboardingService.getLastDiagnosticsReport();
  });

  // 2. Message Templates
  ipcMain.handle("templates:sync", async () => {
    return metaTemplateService.syncTemplates();
  });

  ipcMain.handle("templates:get-approved", (_event, language) => {
    return metaTemplateService.getApprovedTemplates(language);
  });

  ipcMain.handle("templates:get-all", (_event, filters) => {
    return metaTemplateService.getAllTemplates(filters);
  });

  ipcMain.handle("templates:get-by-id", (_event, templateId) => {
    return metaTemplateService.getTemplateById(templateId);
  });

  ipcMain.handle("templates:create", async (_event, templateData) => {
    return metaTemplateService.createTemplate(templateData || {});
  });

  ipcMain.handle("templates:update", async (_event, { templateId, components, category, headerImagePayload } = {}) => {
    return metaTemplateService.updateTemplate(templateId, { components, category, headerImagePayload });
  });

  ipcMain.handle("templates:inspect-group-link", async (_event, groupUrl) => {
    return metaTemplateService.inspectWhatsAppGroupLink(groupUrl);
  });

  ipcMain.handle("templates:delete", async (_event, { templateName, templateId } = {}) => {
    return metaTemplateService.deleteTemplate(templateName, templateId);
  });

  ipcMain.handle("templates:refresh-status", async (_event, templateId) => {
    return metaTemplateService.refreshTemplateStatus(templateId);
  });

  ipcMain.handle("templates:render-preview", (_event, { templateName, values } = {}) => {
    const template = metaTemplateService.getTemplateByName(templateName);
    return metaTemplateService.renderPreview(template, values);
  });

  // 3. Disparador Oficial (Broadcast)
  ipcMain.handle("broadcast:start", async (_event, params) => {
    return metaBroadcastService.startBroadcast(params);
  });

  ipcMain.handle("broadcast:pause", () => {
    metaBroadcastService.pause();
    return true;
  });

  ipcMain.handle("broadcast:resume", () => {
    metaBroadcastService.resume();
    return true;
  });

  ipcMain.handle("broadcast:stop", () => {
    metaBroadcastService.stop();
    return true;
  });

  ipcMain.handle("broadcast:get-stats", () => {
    return broadcastRecipientsService.getStats();
  });

  ipcMain.handle("broadcast:get-recipients", () => {
    return broadcastRecipientsService.getRecipients();
  });

  ipcMain.handle("broadcast:add-recipient", (_event, contact) => {
    return broadcastRecipientsService.addRecipient(contact);
  });

  ipcMain.handle("broadcast:add-recipients-batch", (_event, contacts) => {
    return broadcastRecipientsService.addRecipientsBatch(contacts);
  });

  ipcMain.handle("broadcast:remove-recipient", (_event, id) => {
    return broadcastRecipientsService.removeRecipient(id);
  });

  ipcMain.handle("broadcast:clear-recipients", (_event, type) => {
    return broadcastRecipientsService.clearRecipients(type);
  });

  ipcMain.handle("broadcast:get-config", () => {
    return broadcastRecipientsService.getConfig();
  });

  ipcMain.handle("broadcast:save-config", (_event, config) => {
    return broadcastRecipientsService.saveConfig(config);
  });

  ipcMain.handle("broadcast:get-history", () => {
    return broadcastHistoryService.getAllCampaigns();
  });

  ipcMain.handle("broadcast:export-csv", async (_event, campaignId) => {
    const csvContent = broadcastHistoryService.exportCampaignLogsToCsv(campaignId);
    return { success: true, csv: csvContent };
  });

  // 4. Fluxos e Chatbot
  ipcMain.handle("flows:get-all", () => flowService.getAllFlows());
  ipcMain.handle("flows:get-active", () => flowService.getActiveFlow());
  ipcMain.handle("flows:get-by-id", (_event, flowId) => flowService.getFlowById(flowId));
  ipcMain.handle("flows:create-empty", (_event, name) => flowService.createEmptyFlow(name));
  ipcMain.handle("flows:save", (_event, flow) => flowService.saveFlow(flow));
  ipcMain.handle("flows:delete", (_event, flowId) => flowService.deleteFlow(flowId));
  ipcMain.handle("flows:duplicate", (_event, flowId) => flowService.duplicateFlow(flowId));
  ipcMain.handle("flows:set-active", (_event, flowId) => {
    flowService.setActiveFlow(flowId);
    return true;
  });

  ipcMain.handle("bot:get-status", () => botIntegrationService.isEnabled());
  ipcMain.handle("bot:toggle", (_event, enabled) => {
    if (enabled) {
      botIntegrationService.enable();
    } else {
      botIntegrationService.disable();
    }
    return botIntegrationService.isBotEnabled;
  });

  // 6. Gateway e Webhook Status
  ipcMain.handle("gateway:get-status", () => ({
    isRunning: cloudGatewayService.isRunning,
    publicUrl: cloudGatewayService.publicUrl,
    port: cloudGatewayService.port,
  }));

  // 5. Janela de 24 Horas
  ipcMain.handle("window24h:check", (_event, phone) => {
    return window24hService.checkWindow(phone);
  });

  // 7. Proteção Anti-Loop & Guerra de Robôs
  ipcMain.handle("anti-loop:get-status", () => {
    return antiLoopService.getAllActiveCooldowns();
  });

  ipcMain.handle("anti-loop:release", (_event, phone) => {
    return antiLoopService.releaseCooldown(phone);
  });

  // 8. Histórico em Tempo Real de Mensagens Recebidas (Inbound Feed)
  ipcMain.handle("sync:get-recent-inbound", (_event, limit) => {
    return syncService.getRecentInboundMessages(limit);
  });

  ipcMain.handle("sync:clear-recent-inbound", () => {
    return syncService.clearRecentInboundMessages();
  });

  // 9. Controle de Vazão Adaptativo e Anti-Bloqueio (Rate Limiting)
  ipcMain.handle("ratelimit:get-status", () => {
    return rateLimiterService.getStatus();
  });

  // 10. Cloudflare Tunnel Watchdog & Alta Disponibilidade (Vulnerabilidade #7)
  ipcMain.handle("tunnel:get-status", () => {
    return tunnelWatchdogService.getStatus();
  });

  ipcMain.handle("tunnel:reconnect-now", async () => {
    return await tunnelWatchdogService.forceReconnect();
  });

  ipcMain.handle("tunnel:check-health", async () => {
    return await tunnelWatchdogService.executeHeartbeat();
  });

  // 11. Gestão de Conversas Locais & Atendimento Humano (Takeover)
  ipcMain.handle("conversations:get-all", () => {
    return conversationService.getAllConversations();
  });

  ipcMain.handle("conversations:get-by-phone", (_event, phone) => {
    return conversationService.getConversationByPhone(phone);
  });

  ipcMain.handle("conversations:takeover", (_event, phone) => {
    return conversationService.takeoverConversation(phone);
  });

  ipcMain.handle("conversations:activate-bot", (_event, phone) => {
    return conversationService.activateBotForContact(phone);
  });

  ipcMain.handle("conversations:send-manual-message", async (_event, { phone, text, force, previewUrl } = {}) => {
    return await conversationService.sendManualMessage(phone, text, {
      force: Boolean(force),
      previewUrl,
    });
  });

  ipcMain.handle("conversations:mark-as-read", (_event, phone) => {
    conversationService.markAsRead(phone);
    return true;
  });

  ipcMain.handle("conversations:clear", () => {
    return conversationService.clearConversations();
  });

  // Alias para retrocompatibilidade
  ipcMain.handle("sync:get-conversations", () => {
    return conversationService.getAllConversations();
  });

  // 12. Sistema de Atualização em 1 Clique Sincronizado em Nuvem
  ipcMain.handle("app:get-version", () => app.getVersion());
  ipcMain.handle("update:get-state", () => updateService.getState());
  ipcMain.handle("update:check", async () => updateService.checkForUpdates({ silent: false }));
  ipcMain.handle("update:start-one-click", async () => updateService.startOneClickUpdate());
  ipcMain.handle("update:cancel", () => updateService.cancelUpdate());
  ipcMain.handle("update:open-fallback", async () => updateService.openFallbackDownload());
  ipcMain.handle("update:ack-post-update", () => updateService.acknowledgePostUpdateNotice());
}

/**
 * Encaminha eventos em tempo real do backend para a janela do Electron
 */
function setupEventForwarding() {
  // Eventos de Progresso e Logs do Disparador
  metaBroadcastService.on("broadcast:log", (logEntry) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("broadcast:log", logEntry);
    }
  });

  metaBroadcastService.on("broadcast:progress", (stats) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("broadcast:progress", stats);
    }
  });

  metaBroadcastService.on("broadcast:completed", (stats) => {
    broadcastHistoryService.saveCampaignResult(stats);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("broadcast:completed", stats);
    }
  });

  metaBroadcastService.on("broadcast:recipient_updated", (data) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("broadcast:recipient_updated", data);
    }
  });

  metaBroadcastService.on("broadcast:throttled", (data) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("broadcast:throttled", data);
    }
  });

  // Eventos de Rate Limiting Adaptativo
  rateLimiterService.on("ratelimit:tier-upgraded", (data) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("ratelimit:tier-upgraded", data);
    }
  });

  rateLimiterService.on("ratelimit:tier-changed", (data) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("ratelimit:tier-changed", data);
    }
  });

  // Eventos de Sincronização em Tempo Real
  syncService.on("message:inbound", (msg) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("message:inbound", msg);
    }
  });

  syncService.on("message:status_updated", (statusData) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("message:status_updated", statusData);
    }
  });

  syncService.on("conversations:updated", (conversations) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("conversations:updated", conversations);
    }
  });

  // Evento de Alerta de Loop Infinito / Bot vs Bot
  syncService.on("bot:anti_loop_triggered", (data) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("bot:anti_loop_triggered", data);
    }
  });

  // Eventos de Message Templates da Meta (Aprovação, Rejeição, etc.)
  syncService.on("template:status_updated", (templateData) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("template:status-changed", templateData);
    }
  });

  metaTemplateService.on("template:status_changed", (data) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("template:status-changed", data);
    }
  });

  // Eventos do Cloudflare Tunnel Watchdog (Vulnerabilidade #7)
  tunnelWatchdogService.on("status-changed", (data) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("tunnel:status-changed", data);
    }
  });

  tunnelWatchdogService.on("heartbeat", (data) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("tunnel:heartbeat", data);
    }
  });

  tunnelWatchdogService.on("reconnecting", (data) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("tunnel:reconnecting", data);
    }
  });

  tunnelWatchdogService.on("reconnected", (data) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("tunnel:reconnected", data);
    }
  });

  tunnelWatchdogService.on("url-changed", (data) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("tunnel:url-changed", data);
    }
  });

  // Eventos de Conversas Locais & Atendimento Humano
  conversationService.on("conversation:updated", (conv) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("conversation:updated", conv);
    }
  });

  conversationService.on("conversation:message-added", (data) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("conversation:message-added", data);
    }
  });

  conversationService.on("conversations:cleared", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("conversations:cleared");
    }
  });
}

// Inicialização do Ciclo de Vida do App
app.whenReady().then(async () => {
  log.info("🚀 Iniciando Zwei Chat Premium...");

  // 🛡️ Garante diretórios de persistência e descriptografa credenciais salvas (DPAPI)
  // agora que o Electron safeStorage está oficialmente pronto após app.whenReady()
  try {
    storagePaths.initialize();
    const reloadInfo = metaConfig.reloadFromDisk();
    log.info(
      `🔐 Credenciais carregadas pós-ready: hasCredentials=${reloadInfo.hasCredentials}, restoredFromBackup=${reloadInfo.restoredFromBackup}, envPath=${reloadInfo.envPath}`
    );

    // Recarrega janelas de 24h e histórico de conversas do diretório definitivo (AppData/data)
    const loadedWindows = window24hService.reloadFromDisk();
    const loadedConversations = conversationService.reloadFromDisk();
    log.info(
      `⏱️ Persistência local pós-ready: ${loadedConversations} conversa(s), ${window24hService.windows.size} janela(s) de 24h (${loadedWindows} em disco).`
    );
  } catch (cfgErr) {
    log.error("⚠️ Erro ao recarregar credenciais salvas pós-ready:", cfgErr.message);
  }

  registerIpcHandlers();
  setupEventForwarding();
  createWindow();

  // Inicializa serviços de backend em segundo plano
  try {
    await firebaseService.initialize();
    botIntegrationService.initialize();
    await metaAccountService.checkConnectionStatus();

    // Inicializa sistema de atualização em 1 clique sincronizado em nuvem (Firestore + GitHub Releases)
    await updateService.initialize({
      getMainWindow: () => mainWindow,
      prepareForUpdate: async () => {
        try {
          if (metaBroadcastService && typeof metaBroadcastService.pause === "function") {
            metaBroadcastService.pause();
          }
        } catch (_e) {}
        tunnelWatchdogService.stop();
        rateLimiterService.destroy();
        await cloudGatewayService.stop();
      },
    });

    // Consulta periódica do tier da conta para ajuste adaptativo de vazão (a cada 30 min)
    rateLimiterService.startTierAutoRefresh(async () => {
      const res = await metaAccountService.checkConnectionStatus();
      if (res && res.success && res.data) {
        return res.data.messagingLimitTier;
      }
      return null;
    });

    await cloudGatewayService.start();

    // 🛡️ Proteção de Suspensão/Hibernação: Vincula o powerMonitor do Electron ao TunnelWatchdog
    if (powerMonitor) {
      powerMonitor.on("suspend", () => {
        log.info("💤 powerMonitor: Máquina entrando em suspensão. Pausando TunnelWatchdog.");
        tunnelWatchdogService.handleSuspend();
      });

      powerMonitor.on("resume", () => {
        log.info("⚡ powerMonitor: Máquina acordou do sleep. Acionando TunnelWatchdog.");
        tunnelWatchdogService.handleResume();
      });
    }
  } catch (err) {
    log.error("Aviso na inicialização dos serviços:", err.message);
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("before-quit", async () => {
  updateService.shutdown();
  tunnelWatchdogService.stop();
  rateLimiterService.destroy();
  await cloudGatewayService.stop();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
