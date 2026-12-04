// main/ipc/updateHandlers.js
const updateService = require("../../services/updateService");

class UpdateHandlers {
  constructor(windowManager) {
    this.windowManager = windowManager;
  }

  register(ipcMain) {
    ipcMain.handle("update:get-state", async () => {
      return updateService.getState();
    });

    ipcMain.handle("update:check", async () => {
      return updateService.checkForUpdates({ silent: false });
    });

    ipcMain.handle("update:start-one-click", async () => {
      return updateService.startOneClickUpdate();
    });

    ipcMain.handle("update:cancel", async () => {
      return updateService.cancelUpdate();
    });

    ipcMain.handle("update:open-fallback", async () => {
      return updateService.openFallbackDownload();
    });

    ipcMain.handle("update:ack-post-update", async () => {
      return updateService.acknowledgePostUpdateNotice();
    });

    console.log("🔄 Handlers de Atualização (IPC) registrados com sucesso.");
  }

  unregister(ipcMain) {
    ipcMain.removeHandler("update:get-state");
    ipcMain.removeHandler("update:check");
    ipcMain.removeHandler("update:start-one-click");
    ipcMain.removeHandler("update:cancel");
    ipcMain.removeHandler("update:open-fallback");
    ipcMain.removeHandler("update:ack-post-update");
  }
}

module.exports = UpdateHandlers;
