// main.js
const { app } = require("electron");
const WindowManager = require("./main/windowManager");
const ModuleLoader = require("./main/moduleLoader");
const IPCManager = require("./main/ipcManager");
const AppLifecycle = require("./main/appLifeCycle");
const { initializeAllConfigs } = require("./config/initialize");
const ConsoleRedirect = require("./main/consoleRedirect");

// Previne múltiplas instâncias do Electron rodando simultaneamente.
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  console.log("⚠️ Outra instância do Zwei Chat já está em execução. Encerrando esta.");
  app.quit();
} else {
  class Application {
    constructor() {
      this.windowManager = new WindowManager();
      this.moduleLoader = new ModuleLoader();
      this.ipcManager = new IPCManager();
      this.appLifecycle = new AppLifecycle();
    }

    async initialize() {
      try {
        // Aguarda o app estar pronto
        await app.whenReady();

        // Configura redirecionamento de console
        ConsoleRedirect.setup();

        console.log("🔧 Inicializando estruturas básicas...");
        // Cria pastas, arquivos e banco ANTES de qualquer coisa
        await initializeAllConfigs();

        console.log("📦 Carregando módulos...");
        // Carrega os módulos lite
        await this.moduleLoader.loadAll();

        console.log("🔗 Registrando handlers IPC...");
        const modules = {
          ...this.moduleLoader.getModules(),
          windowManager: this.windowManager,
        };
        this.ipcManager.registerAllHandlers(modules);

        // Inicializa o serviço Dee Jay
        console.log("🎧 Inicializando Dee Jay Service...");
        const deeJayService = require("./services/deeJayService");
        await deeJayService.initialize();

        // Inicializa o serviço Drone
        console.log("🚁 Inicializando Drone Service...");
        const droneService = require("./services/droneService");
        await droneService.initialize();

        // Inicializa o serviço de Autenticação e Licença (Firebase)
        console.log("🔐 Inicializando AuthService & Firebase...");
        const authService = require("./services/authService");
        await authService.initialize();

        // Monitor de segurança: se a licença expirar ou for revogada durante o uso, encerra todas as conexões
        authService.addStateListener(async (state) => {
          if (!state.isActivated) {
            console.log("🔒 Licença inativa/expirada. Interrompendo instâncias e loops em execução...");
            try {
              if (deeJayService) await deeJayService.stopAll();
              if (droneService) await droneService.stopAll();
              const clientModule = this.moduleLoader.getModule("client");
              if (clientModule && typeof clientModule.cleanupAll === "function") {
                await clientModule.cleanupAll();
              }
            } catch (cleanupErr) {
              console.warn("Aviso durante interrupção de serviços por expiração:", cleanupErr.message);
            }
          }
        });

        console.log("🪟 Criando janela principal...");
        this.windowManager.createMainWindow();

        console.log("🔄 Configurando ciclo de vida...");
        this.appLifecycle.setup(
          this.windowManager,
          this.moduleLoader.getModule("client")
        );

        // Inicializa o serviço de Atualização em 1 Clique sincronizado em nuvem (Firestore + GitHub Releases)
        console.log("☁️ Inicializando UpdateService...");
        const updateService = require("./services/updateService");
        await updateService.initialize({
          windowManager: this.windowManager,
          appLifecycle: this.appLifecycle,
          authService,
          clientModule: this.moduleLoader.getModule("client"),
        });

        // Configura handlers de sinal para terminação abrupta
        this.setupSignalHandlers();

        console.log("✅ Aplicação Zwei Chat inicializada com sucesso!");
      } catch (error) {
        console.error("❌ Erro na inicialização da aplicação:", error);

        const { dialog } = require("electron");
        if (this.windowManager && this.windowManager.mainWindow) {
          dialog.showErrorBox(
            "Erro de Inicialização",
            `Falha ao inicializar o Zwei Chat:\n\n${error.message}\n\nA aplicação será fechada.`
          );
        }

        process.exit(1);
      }
    }

    /**
     * Configura handlers para sinais de terminação (SIGINT, SIGTERM)
     */
    setupSignalHandlers() {
      const cleanup = async (signal) => {
        console.log(`\n🛑 Recebido sinal ${signal}, iniciando cleanup...`);
        try {
          await this.appLifecycle.cleanup();
        } catch (error) {
          console.error("Erro durante cleanup:", error);
        }
        process.exit(0);
      };

      process.on("SIGINT", () => cleanup("SIGINT"));
      process.on("SIGTERM", () => cleanup("SIGTERM"));

      if (process.platform === "win32") {
        process.on("SIGHUP", () => cleanup("SIGHUP"));
      }
    }
  }

  // Inicia a aplicação
  const zweiApp = new Application();
  zweiApp.initialize();

  // Quando uma segunda instância tenta abrir, foca a janela existente
  app.on("second-instance", () => {
    const mainWindow = zweiApp.windowManager?.getMainWindow();
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}
