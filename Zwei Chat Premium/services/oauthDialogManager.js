// services/oauthDialogManager.js
// Gerenciador de Janela Modal OAuth para Login e Embedded Signup da Meta

const { BrowserWindow, app } = require("electron");
const metaConfig = require("../config/metaConfig");
const { metaOnboardingService } = require("./metaOnboardingService");

const ALLOWED_BILLING_HOSTS = new Set(["business.facebook.com"]);

/**
 * Remove o token Electron/x.y.z do User-Agent para compatibilidade plena com Meta Embedded Signup e Billing Hub
 * @param {string} ua
 * @returns {string}
 */
function cleanElectronUserAgent(ua) {
  if (!ua || typeof ua !== "string") return "";
  return ua.replace(/\s*Electron\/[\d.]+/i, "");
}

/**
 * Valida estritamente se uma URL é um destino oficial de cobrança/pagamentos da Meta (HTTPS + business.facebook.com)
 * @param {string} urlStr
 * @returns {boolean}
 */
function isAllowedMetaBillingUrl(urlStr) {
  if (!urlStr || typeof urlStr !== "string") return false;
  try {
    const parsed = new URL(urlStr.trim());
    return parsed.protocol === "https:" && ALLOWED_BILLING_HOSTS.has(parsed.hostname.toLowerCase());
  } catch (_err) {
    return false;
  }
}

/**
 * Permite apenas popups HTTPS legítimos (ex.: verificação 3D Secure bancária ou sub-janelas da Meta)
 * @param {string} urlStr
 * @returns {boolean}
 */
function isSafeHttpsPopupUrl(urlStr) {
  if (!urlStr || typeof urlStr !== "string") return false;
  try {
    const parsed = new URL(urlStr.trim());
    return parsed.protocol === "https:";
  } catch (_err) {
    return false;
  }
}

class OAuthDialogManager {
  constructor() {
    this._activeBillingWindow = null;
  }

  /**
   * Abre a janela modal do Electron apontando para o fluxo oficial de login da Meta
   * Intercepta a navegação de retorno para extrair o código de autorização OAuth
   * @param {BrowserWindow} parentWindow - Janela principal pai
   * @returns {Promise<{ success: boolean, code?: string, redirectUri?: string, preResolvedWabaId?: string|null, preResolvedPhoneId?: string|null, preResolvedBusinessId?: string|null, cancelled?: boolean, error?: string }>}
   */
  openMetaAuthDialog(parentWindow) {
    return new Promise((resolve) => {
      const config = metaConfig.getConfig();
      const redirectUri =
        config.redirectUri ||
        process.env.META_REDIRECT_URI ||
        "https://zwei-chat-c9d1f.firebaseapp.com/__/auth/handler";
      const expectedState = metaOnboardingService.generateOAuthState();
      const authUrl = metaOnboardingService.getEmbeddedSignupUrl(redirectUri, expectedState);

      const isValidParent = parentWindow && !parentWindow.isDestroyed();

      let authWindow = new BrowserWindow({
        width: 650,
        height: 750,
        minWidth: 500,
        minHeight: 600,
        parent: isValidParent ? parentWindow : null,
        modal: isValidParent,
        title: "Conectar WhatsApp Comercial - Meta Oficial",
        backgroundColor: "#11151c",
        autoHideMenuBar: true,
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          devTools: !app.isPackaged,
        },
      });

      // Remove identificador Electron do User-Agent para compatibilidade plena com o fluxo Embedded Signup v4 da Meta
      const defaultUa = authWindow.webContents.getUserAgent();
      const cleanedUa = cleanElectronUserAgent(defaultUa);
      if (cleanedUa) {
        authWindow.webContents.setUserAgent(cleanedUa);
      }

      // Trata popups legítimos disparados dentro do Embedded Signup (ex.: botão "Adicionar forma de pagamento")
      authWindow.webContents.setWindowOpenHandler(({ url: popupUrl }) => {
        if (!isSafeHttpsPopupUrl(popupUrl)) {
          return { action: "deny" };
        }
        return {
          action: "allow",
          overrideBrowserWindowOptions: {
            width: 1080,
            height: 760,
            minWidth: 720,
            minHeight: 580,
            title: "Meta Business - Configuração",
            backgroundColor: "#11151c",
            autoHideMenuBar: true,
            webPreferences: {
              nodeIntegration: false,
              contextIsolation: true,
              sandbox: true,
              devTools: !app.isPackaged,
            },
          },
        };
      });

      authWindow.webContents.on("did-create-window", (childWindow) => {
        try {
          const childUa = cleanElectronUserAgent(childWindow.webContents.getUserAgent());
          if (childUa) {
            childWindow.webContents.setUserAgent(childUa);
          }
        } catch (_uaErr) {}
      });

      let isResolved = false;
      let capturedWabaId = null;
      let capturedPhoneId = null;
      let capturedBusinessId = null;

      const finish = (result) => {
        if (!isResolved) {
          isResolved = true;
          if (authWindow && !authWindow.isDestroyed()) {
            authWindow.destroy();
          }
          authWindow = null;
          resolve(result);
        }
      };

      /**
       * Injeta ouvinte de postMessage (incluindo polyfill de window.opener para popups diretos no Electron)
       * para capturar o evento WA_EMBEDDED_SIGNUP emitido pela Meta (v3/v4)
       */
      const injectMessageListener = () => {
        if (!authWindow || authWindow.isDestroyed()) return;
        const script = `
          (function() {
            if (window.__waEmbeddedListenerAttached) return;
            window.__waEmbeddedListenerAttached = true;

            function handleEmbeddedPayload(raw) {
              try {
                var parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
                if (
                  parsed &&
                  (parsed.type === 'WA_EMBEDDED_SIGNUP' ||
                    parsed.event === 'FINISH' ||
                    parsed.event === 'FINISH_ONLY_WABA' ||
                    parsed.event === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING')
                ) {
                  console.log('__WA_EMBEDDED_SIGNUP__:' + JSON.stringify(parsed));
                }
              } catch(e) {}
            }

            window.addEventListener('message', function(event) {
              handleEmbeddedPayload(event.data);
            });

            // A Meta envia o postMessage do Embedded Signup para window.opener.postMessage.
            // Como a BrowserWindow abre a URL diretamente (sem window.opener), criamos um proxy seguro.
            try {
              if (!window.opener) {
                window.opener = {
                  postMessage: function(data) {
                    handleEmbeddedPayload(data);
                    window.postMessage(data, '*');
                  },
                  closed: false
                };
              } else if (typeof window.opener.postMessage === 'function' && !window.opener.__waProxied) {
                var origOpenerPost = window.opener.postMessage.bind(window.opener);
                window.opener.postMessage = function(data, targetOrigin) {
                  handleEmbeddedPayload(data);
                  return origOpenerPost(data, targetOrigin || '*');
                };
                window.opener.__waProxied = true;
              }
            } catch(e) {}
          })();
        `;
        authWindow.webContents.executeJavaScript(script).catch(() => {});
      };

      authWindow.webContents.on("dom-ready", injectMessageListener);
      authWindow.webContents.on("did-finish-load", injectMessageListener);
      authWindow.webContents.on("did-frame-finish-load", injectMessageListener);

      // Escuta console-message emitida pelo script injetado para extrair waba_id e phone_number_id
      authWindow.webContents.on("console-message", (_event, level, message) => {
        if (typeof message === "string" && message.startsWith("__WA_EMBEDDED_SIGNUP__:")) {
          try {
            const rawJson = message.slice("__WA_EMBEDDED_SIGNUP__:".length);
            const payload = JSON.parse(rawJson);
            console.log("📩 [OAuthDialog] Evento WA_EMBEDDED_SIGNUP interceptado:", JSON.stringify(payload));
            const detail = payload.data || payload;
            if (detail.waba_id && !capturedWabaId) {
              capturedWabaId = String(detail.waba_id);
              console.log(`🎯 [OAuthDialog] WABA ID capturado via evento Meta: ${capturedWabaId}`);
            }
            if (detail.phone_number_id && !capturedPhoneId) {
              capturedPhoneId = String(detail.phone_number_id);
              console.log(`📱 [OAuthDialog] Phone Number ID capturado via evento Meta: ${capturedPhoneId}`);
            }
            if (detail.business_id && !capturedBusinessId) {
              capturedBusinessId = String(detail.business_id);
              console.log(`🏢 [OAuthDialog] Business ID capturado via evento Meta: ${capturedBusinessId}`);
            }
          } catch (e) {
            console.warn("Aviso ao processar mensagem do Embedded Signup:", e.message);
          }
        }
      });

      /**
       * Inspeciona a URL de navegação para identificar o retorno do OAuth
       * @param {string} navUrl
       */
      const checkNavigation = (navUrl) => {
        if (!navUrl) return;

        try {
          const parsed = new URL(navUrl);

          const isFacebookHost =
            parsed.hostname === "facebook.com" ||
            parsed.hostname.endsWith(".facebook.com");

          // Verifica se atingiu a URL oficial de callback (ignorando navegações intermediárias internas do facebook.com)
          const isRedirectTarget =
            navUrl.startsWith(redirectUri) ||
            parsed.pathname.includes("/auth/handler") ||
            parsed.pathname.includes("login_success") ||
            (!isFacebookHost &&
              (parsed.searchParams.has("code") ||
                parsed.searchParams.has("error")));

          // Inspeciona se a URL de callback ou hash traz waba_id / phone_number_id / business_id
          const urlWaba = parsed.searchParams.get("waba_id") || parsed.searchParams.get("wabaId");
          const urlPhone = parsed.searchParams.get("phone_number_id") || parsed.searchParams.get("phoneNumberId");
          const urlBusiness = parsed.searchParams.get("business_id") || parsed.searchParams.get("businessId");
          if (urlWaba && !capturedWabaId) capturedWabaId = urlWaba;
          if (urlPhone && !capturedPhoneId) capturedPhoneId = urlPhone;
          if (urlBusiness && !capturedBusinessId) capturedBusinessId = urlBusiness;

          if (parsed.hash) {
            try {
              const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ""));
              const hashWaba = hashParams.get("waba_id") || hashParams.get("wabaId");
              const hashPhone = hashParams.get("phone_number_id") || hashParams.get("phoneNumberId");
              const hashBusiness = hashParams.get("business_id") || hashParams.get("businessId");
              if (hashWaba && !capturedWabaId) capturedWabaId = hashWaba;
              if (hashPhone && !capturedPhoneId) capturedPhoneId = hashPhone;
              if (hashBusiness && !capturedBusinessId) capturedBusinessId = hashBusiness;
            } catch (hashErr) {}
          }

          if (isRedirectTarget) {
            const code = parsed.searchParams.get("code");
            const incomingState = parsed.searchParams.get("state");
            const error =
              parsed.searchParams.get("error_description") ||
              parsed.searchParams.get("error");

            if (code) {
              // Validação estrita de segurança anti-CSRF
              const isStateValid = metaOnboardingService.validateOAuthState(incomingState, expectedState);
              if (!isStateValid) {
                console.error("⛔ [Alerta de Segurança] Tentativa de CSRF detectada no retorno do OAuth da Meta!");
                finish({
                  success: false,
                  cancelled: false,
                  error: "Violação de segurança (CSRF): o parâmetro de estado retornado pela Meta é inválido ou ausente.",
                });
                return;
              }

              console.log(`✅ [OAuthDialog] Autorização Meta bem-sucedida. WABA pré-resolvido: ${capturedWabaId || "nenhum"}, Phone pré-resolvido: ${capturedPhoneId || "nenhum"}, Business pré-resolvido: ${capturedBusinessId || "nenhum"}`);
              finish({
                success: true,
                code,
                redirectUri,
                state: incomingState,
                preResolvedWabaId: capturedWabaId,
                preResolvedPhoneId: capturedPhoneId,
                preResolvedBusinessId: capturedBusinessId,
              });
            } else if (error) {
              finish({
                success: false,
                cancelled: false,
                error: decodeURIComponent(error),
              });
            }
          }
        } catch (e) {
          // Ignora URLs com esquemas não parseáveis pelo URL padrão
        }
      };

      // Listeners de navegação para capturar o redirecionamento
      authWindow.webContents.on("will-navigate", (_event, navUrl) => {
        checkNavigation(navUrl);
      });

      authWindow.webContents.on("will-redirect", (_event, navUrl) => {
        checkNavigation(navUrl);
      });

      authWindow.webContents.on("did-navigate", (_event, navUrl) => {
        checkNavigation(navUrl);
      });

      // Falhas de rede / carregamento
      authWindow.webContents.on(
        "did-fail-load",
        (_event, errorCode, errorDescription, validatedURL) => {
          // Se falhou no redirectUri após captura ou se for cancelamento de navegação, ignora
          if (
            validatedURL &&
            (validatedURL.startsWith(redirectUri) ||
              validatedURL.includes("/auth/handler") ||
              validatedURL.includes("login_success"))
          ) {
            return;
          }
          if (errorCode === -3) return; // ERR_ABORTED

          finish({
            success: false,
            error: `Falha na conexão com a Meta: ${errorDescription} (${errorCode})`,
          });
        }
      );

      // Usuário fechou o pop-up manualmente
      authWindow.on("closed", () => {
        finish({
          success: false,
          cancelled: true,
          error: "O processo de conexão foi cancelado pelo usuário.",
        });
      });

      console.log("⚡ [OAuthDialog] Abrindo janela oficial de login da Meta:", authUrl);
      authWindow.loadURL(authUrl).catch((err) => {
        finish({
          success: false,
          error: `Erro ao iniciar diálogo da Meta: ${err.message}`,
        });
      });
    });
  }

  /**
   * Abre uma janela dedicada do Electron (reaproveitando os cookies da sessão Meta)
   * apontando diretamente para o Billing Hub / Forma de Pagamento da WABA do cliente.
   * Por segurança PCI-DSS, nenhum script é injetado nesta janela.
   *
   * @param {BrowserWindow} parentWindow - Janela principal pai
   * @param {{ url: string, title?: string }} options
   * @returns {Promise<{ success: boolean, closedByUser?: boolean, alreadyOpen?: boolean, durationMs?: number, error?: string }>}
   */
  openMetaBillingDialog(parentWindow, options = {}) {
    return new Promise((resolve) => {
      const targetUrl = String(options?.url || "").trim();
      const windowTitle = String(
        options?.title || "Forma de Pagamento - Meta WhatsApp Business"
      ).trim();

      if (!isAllowedMetaBillingUrl(targetUrl)) {
        resolve({
          success: false,
          error: "URL oficial de pagamento da Meta inválida ou não autorizada.",
        });
        return;
      }

      // Evita abrir múltiplas janelas de pagamento simultâneas
      if (this._activeBillingWindow && !this._activeBillingWindow.isDestroyed()) {
        try {
          if (this._activeBillingWindow.isMinimized()) {
            this._activeBillingWindow.restore();
          }
          this._activeBillingWindow.focus();
          this._activeBillingWindow.loadURL(targetUrl).catch(() => {});
        } catch (_focusErr) {}
        resolve({ success: true, alreadyOpen: true });
        return;
      }

      const isValidParent = parentWindow && !parentWindow.isDestroyed();
      const openedAt = Date.now();
      let isResolved = false;
      let loadedAtLeastOnce = false;

      let billingWindow = new BrowserWindow({
        width: 1120,
        height: 780,
        minWidth: 820,
        minHeight: 620,
        parent: isValidParent ? parentWindow : null,
        modal: false,
        title: windowTitle,
        backgroundColor: "#11151c",
        autoHideMenuBar: true,
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          devTools: !app.isPackaged,
        },
      });

      this._activeBillingWindow = billingWindow;

      const cleanedUa = cleanElectronUserAgent(billingWindow.webContents.getUserAgent());
      if (cleanedUa) {
        billingWindow.webContents.setUserAgent(cleanedUa);
      }

      // Permite sub-janelas HTTPS (ex.: autenticação 3D Secure bancária ou login Meta) de forma isolada
      billingWindow.webContents.setWindowOpenHandler(({ url: popupUrl }) => {
        if (!isSafeHttpsPopupUrl(popupUrl)) {
          return { action: "deny" };
        }
        return {
          action: "allow",
          overrideBrowserWindowOptions: {
            width: 900,
            height: 700,
            minWidth: 520,
            minHeight: 520,
            title: "Verificação Meta / Pagamento",
            backgroundColor: "#11151c",
            autoHideMenuBar: true,
            webPreferences: {
              nodeIntegration: false,
              contextIsolation: true,
              sandbox: true,
              devTools: !app.isPackaged,
            },
          },
        };
      });

      billingWindow.webContents.on("did-create-window", (childWindow) => {
        try {
          const childUa = cleanElectronUserAgent(childWindow.webContents.getUserAgent());
          if (childUa) {
            childWindow.webContents.setUserAgent(childUa);
          }
        } catch (_uaErr) {}
      });

      const finish = (result) => {
        if (!isResolved) {
          isResolved = true;
          if (this._activeBillingWindow === billingWindow) {
            this._activeBillingWindow = null;
          }
          if (billingWindow && !billingWindow.isDestroyed()) {
            billingWindow.destroy();
          }
          billingWindow = null;
          resolve(result);
        }
      };

      billingWindow.webContents.on("did-finish-load", () => {
        loadedAtLeastOnce = true;
      });

      billingWindow.webContents.on(
        "did-fail-load",
        (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
          if (errorCode === -3 || !isMainFrame) return; // ERR_ABORTED ou sub-frame
          if (!loadedAtLeastOnce) {
            finish({
              success: false,
              error: `Não foi possível carregar a página de pagamento da Meta: ${errorDescription} (${errorCode})`,
            });
          }
        }
      );

      billingWindow.on("closed", () => {
        finish({
          success: true,
          closedByUser: true,
          durationMs: Date.now() - openedAt,
        });
      });

      console.log("💳 [BillingDialog] Abrindo janela de forma de pagamento da Meta:", targetUrl);
      billingWindow.loadURL(targetUrl).catch((err) => {
        finish({
          success: false,
          error: `Erro ao abrir página de pagamento da Meta: ${err.message}`,
        });
      });
    });
  }
}

const oauthDialogManager = new OAuthDialogManager();
module.exports = {
  OAuthDialogManager,
  oauthDialogManager,
  cleanElectronUserAgent,
  isAllowedMetaBillingUrl,
  isSafeHttpsPopupUrl,
};
