// main/appLifeCycle.js
const { app } = require("electron");
const ConsoleRedirect = require("./consoleRedirect");

class AppLifecycle {
  constructor() {
    this.windowManager = null;
    this.client = null;
    this.isCleaningUp = false;
    this.isCleanedUp = false;
    this.isUpdating = false;
  }

  setup(windowManager, client = null) {
    this.windowManager = windowManager;
    this.client = client;

    this.setupActivateHandler();
    this.setupWindowAllClosedHandler();
    this.setupBeforeQuitHandler();
  }

  setupActivateHandler() {
    app.on("activate", () => {
      if (this.windowManager && !this.isUpdating) {
        this.windowManager.recreateMainWindow();
      }
    });
  }

  setupWindowAllClosedHandler() {
    app.on("window-all-closed", () => {
      if (this.isUpdating) {
        return;
      }
      if (process.platform !== "darwin") {
        app.quit();
      }
    });
  }

  setupBeforeQuitHandler() {
    app.on("before-quit", async (event) => {
      // Se já finalizou cleanup (ex.: fluxo prepareForUpdate() antes de quitAndInstall), libera saída imediata
      if (this.isCleanedUp) {
        return;
      }

      if (this.isCleaningUp) {
        event.preventDefault();
        return;
      }

      event.preventDefault();

      await this.cleanup({ closeLogs: true });
      this.isCleanedUp = true;
      app.quit();
    });
  }

  async cleanup(options = {}) {
    const { closeLogs = false } = options;

    if (this.isCleaningUp) {
      console.log("⏳ Cleanup já em andamento...");
      return;
    }

    this.isCleaningUp = true;

    try {
      console.log("🧹 Iniciando cleanup da aplicação Zwei Chat...");

      const cleanupTasks = [];

      // Destrói clientes whatsapp
      if (this.client) {
        const { safeDestroyClient } = require("../utils/processCleanup");
        for (const [instanceId, clientInstance] of this.client.entries()) {
          cleanupTasks.push(
            safeDestroyClient(clientInstance, `Cliente WhatsApp ${instanceId}`)
              .then(() => console.log(`✅ Cliente WhatsApp ${instanceId} destruído`))
              .catch(err => console.error(`⚠️ Erro ao destruir cliente WhatsApp ${instanceId}:`, err.message))
          );
        }
      }

      // Destrói clientes do Dee Jay
      try {
        const deeJayService = require("../services/deeJayService");
        cleanupTasks.push(
          deeJayService.stopAll()
            .then(() => console.log("✅ Dee Jay Service parado"))
            .catch(err => console.error("⚠️ Erro ao parar Dee Jay Service:", err.message))
        );
      } catch (err) {
        console.error("⚠️ Erro ao carregar Dee Jay para cleanup:", err.message);
      }

      // Destrói clientes do Drone
      try {
        const droneService = require("../services/droneService");
        cleanupTasks.push(
          droneService.stopAll()
            .then(() => console.log("✅ Drone Service parado"))
            .catch(err => console.error("⚠️ Erro ao parar Drone Service:", err.message))
        );
      } catch (err) {
        console.error("⚠️ Erro ao carregar Drone para cleanup:", err.message);
      }

      const timeoutPromise = new Promise((resolve) => {
        setTimeout(() => {
          console.warn("⚠️ Cleanup atingiu tempo limite (10s). Prosseguindo com etapas finais.");
          resolve();
        }, 10000);
      });

      await Promise.race([Promise.allSettled(cleanupTasks), timeoutPromise]);

      // Mata apenas processos Chrome órfãos pertencentes às sessões do Zwei Chat (nunca mata o Electron)
      try {
        const { killOrphanedChromiumProcesses } = require("../utils/processCleanup");
        const killedPids = await killOrphanedChromiumProcesses();
        if (killedPids.length > 0) {
          console.log(`🔪 ${killedPids.length} processo(s) Chrome órfão(s) encerrado(s).`);
        }
      } catch (e) {
        console.warn("⚠️ Aviso ao verificar processos Chrome órfãos:", e.message);
      }

      // Consolida WAL do SQLite e fecha conexão com integridade garantida
      try {
        const db = require("../config/db");
        if (db && typeof db.checkpointAndClose === "function") {
          await db.checkpointAndClose();
        }
      } catch (dbErr) {
        console.warn("⚠️ Aviso ao consolidar e fechar SQLite:", dbErr.message);
      }

      console.log("✅ Cleanup do Zwei Chat concluído");

      if (closeLogs) {
        await ConsoleRedirect.close();
      }
    } catch (error) {
      console.error("❌ Erro durante cleanup:", error.message);
    } finally {
      this.isCleaningUp = false;
    }
  }

  /**
   * Prepara o processo principal para uma atualização silenciosa (quitAndInstall):
   * 1. Encerra WhatsApp/DeeJay/Drone + Chrome órfãos
   * 2. Faz checkpoint WAL e fecha o SQLite (pronto para backup atômico sem locks)
   * 3. Marca isCleanedUp = true para não bloquear o before-quit disparado pelo electron-updater
   */
  async prepareForUpdate() {
    this.isUpdating = true;
    await this.cleanup({ closeLogs: false });
    this.isCleanedUp = true;
  }

  /**
   * Fecha o stream de log imediatamente antes de chamar autoUpdater.quitAndInstall()
   */
  async closeLogsForUpdate() {
    await ConsoleRedirect.close();
  }

  async forceQuit() {
    app.quit();
  }

  async restart() {
    app.relaunch();
    app.quit();
  }
}

module.exports = AppLifecycle;
