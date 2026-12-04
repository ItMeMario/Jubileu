// services/updateService.js
/**
 * Serviço de Atualização em 1 Clique Sincronizado em Nuvem (Zwei Chat).
 *
 * Arquitetura em 2 planos:
 * 1. Plano de Controle (Cloud Firestore -> app_config/updates via onSnapshot):
 *    - Notificações em tempo real assim que uma nova versão é publicada.
 *    - Notas de versão em PT-BR, título e URL de fallback.
 *    - Kill-switch instantâneo (enabled: false).
 *    - Controle de atualização obrigatória (mandatory / minRequiredVersion).
 * 2. Plano de Binários (electron-updater -> GitHub Releases dedicado):
 *    - Download incremental via .blockmap (ou completo na primeira transição).
 *    - Verificação criptográfica SHA-512 (latest.yml).
 *    - Instalação silenciosa NSIS in-place (quitAndInstall(true, true)) preservando %APPDATA%.
 */

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const { doc, onSnapshot, getDoc } = require("firebase/firestore");

const firebaseService = require("./firebaseService");
const backupService = require("./backupService");

const DEFAULT_FALLBACK_URL = "https://github.com/ItMeMario/zwei-chat-releases/releases/latest";
const MIN_FREE_DISK_BYTES = 400 * 1024 * 1024; // 400 MB de margem segura
const PERIODIC_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4 horas

// ============================================================================
// Utilitários puros (exportados para testes automatizados sem Electron)
// ============================================================================

function parseSemver(versionStr) {
  if (!versionStr || typeof versionStr !== "string") return null;
  const cleaned = versionStr.trim().replace(/^v/i, "");
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

/**
 * Compara duas versões SemVer: retorna 1 se a > b, -1 se a < b, 0 se iguais.
 */
function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  const preA = pa.prerelease;
  const preB = pb.prerelease;
  if (preA.length === 0 && preB.length === 0) return 0;
  if (preA.length === 0) return 1; // release final > prerelease
  if (preB.length === 0) return -1;

  const len = Math.max(preA.length, preB.length);
  for (let i = 0; i < len; i++) {
    if (i >= preA.length) return -1;
    if (i >= preB.length) return 1;
    const idA = preA[i];
    const idB = preB[i];
    const numA = /^\d+$/.test(idA) ? Number(idA) : null;
    const numB = /^\d+$/.test(idB) ? Number(idB) : null;
    if (numA !== null && numB !== null) {
      if (numA !== numB) return numA > numB ? 1 : -1;
    } else if (numA !== null) {
      return -1;
    } else if (numB !== null) {
      return 1;
    } else if (idA !== idB) {
      return idA > idB ? 1 : -1;
    }
  }
  return 0;
}

/**
 * Avalia o documento da nuvem (Firestore app_config/updates) frente à versão atual instalada.
 */
function evaluateCloudPolicy(currentVersion, cloudDoc) {
  if (!cloudDoc || typeof cloudDoc !== "object") {
    return {
      enabled: false,
      updateAvailable: false,
      mandatory: false,
      reason: "NO_CLOUD_DOC",
    };
  }

  if (cloudDoc.enabled === false) {
    return {
      enabled: false,
      updateAvailable: false,
      mandatory: false,
      reason: "DISABLED_BY_KILL_SWITCH",
      fallbackDownloadUrl: cloudDoc.fallbackDownloadUrl || DEFAULT_FALLBACK_URL,
    };
  }

  const latestVersion = typeof cloudDoc.latestVersion === "string" ? cloudDoc.latestVersion.trim() : null;
  const minRequiredVersion =
    typeof cloudDoc.minRequiredVersion === "string" ? cloudDoc.minRequiredVersion.trim() : null;

  const hasNewer = Boolean(latestVersion && compareSemver(latestVersion, currentVersion) > 0);
  const belowMinRequired = Boolean(
    minRequiredVersion && compareSemver(currentVersion, minRequiredVersion) < 0
  );
  const isMandatory = hasNewer && (Boolean(cloudDoc.mandatory) || belowMinRequired);

  const releaseNotes = Array.isArray(cloudDoc.releaseNotes)
    ? cloudDoc.releaseNotes.filter((n) => typeof n === "string" && n.trim().length > 0)
    : [];

  return {
    enabled: true,
    updateAvailable: hasNewer,
    mandatory: isMandatory,
    belowMinRequired,
    latestVersion,
    minRequiredVersion,
    releaseTitle: cloudDoc.releaseTitle || (latestVersion ? `Zwei Chat v${latestVersion}` : null),
    releaseNotes,
    publishedAt: cloudDoc.publishedAt || null,
    channel: cloudDoc.channel || "stable",
    fallbackDownloadUrl: cloudDoc.fallbackDownloadUrl || DEFAULT_FALLBACK_URL,
    sha512: cloudDoc.sha512 || null,
  };
}

/**
 * Traduz erros técnicos de rede/updater para mensagens amigáveis em PT-BR
 */
function formatFriendlyUpdateError(error) {
  const raw = String((error && (error.message || error)) || "");
  const lower = raw.toLowerCase();

  if (lower.includes("cancelled") || lower.includes("canceled")) {
    return { code: "CANCELLED", message: "Atualização cancelada pelo usuário.", cancelled: true };
  }
  if (lower.includes("enotfound") || lower.includes("err_internet_disconnected") || lower.includes("getaddrinfo")) {
    return {
      code: "NO_INTERNET",
      message: "Sem conexão com a internet. Nenhum dado foi alterado. Verifique sua rede e tente novamente.",
    };
  }
  if (lower.includes("etimedout") || lower.includes("econnreset") || lower.includes("socket hang up")) {
    return {
      code: "NETWORK_UNSTABLE",
      message: "A conexão oscilou durante o download. Seus dados continuam intactos. Clique em Tentar Novamente.",
    };
  }
  if (lower.includes("sha512") || lower.includes("checksum")) {
    return {
      code: "CHECKSUM_MISMATCH",
      message: "O arquivo baixado falhou na verificação de integridade (SHA-512) e foi descartado por segurança. Tente novamente.",
    };
  }
  if (lower.includes("enospc") || lower.includes("espaço em disco")) {
    return {
      code: "DISK_FULL",
      message: "Espaço em disco insuficiente para baixar a atualização. Libere pelo menos 400 MB e tente novamente.",
    };
  }
  if (lower.includes("404") || lower.includes("cannot find latest.yml") || lower.includes("no published versions")) {
    return {
      code: "RELEASE_NOT_READY",
      message: "Os arquivos da nova versão ainda estão sendo sincronizados no servidor. Aguarde 1 minuto e tente novamente.",
    };
  }
  if (lower.includes("eperm") || lower.includes("ebusy") || lower.includes("eacces")) {
    return {
      code: "PERMISSION_ERROR",
      message: "Permissão ou bloqueio de arquivo impediu a atualização. Tente novamente ou use o download direto do instalador.",
    };
  }

  return {
    code: "UNKNOWN_UPDATE_ERROR",
    message: `Não foi possível concluir a atualização (${raw || "erro inesperado"}). Seus dados permanecem intactos.`,
  };
}

/**
 * Verifica espaço livre em disco usando fs.promises.statfs (nativo no Node 20+/Electron 39)
 */
async function checkFreeDiskSpaceBytes(targetDir) {
  try {
    if (typeof fsp.statfs !== "function") {
      return { ok: true, skipped: true, freeBytes: null };
    }
    const existingDir = fs.existsSync(targetDir) ? targetDir : path.dirname(targetDir);
    const stats = await fsp.statfs(existingDir);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    return {
      ok: freeBytes >= MIN_FREE_DISK_BYTES,
      skipped: false,
      freeBytes,
      requiredBytes: MIN_FREE_DISK_BYTES,
    };
  } catch (err) {
    return { ok: true, skipped: true, freeBytes: null, warning: err.message };
  }
}

// ============================================================================
// Classe principal UpdateService
// ============================================================================

class UpdateService {
  constructor() {
    this.initialized = false;
    this.isPackaged = false;
    this.currentVersion = "1.0.0";
    this.autoUpdater = null;
    this.CancellationToken = null;
    this.cancellationToken = null;

    this.windowManager = null;
    this.appLifecycle = null;
    this.authService = null;
    this.clientModule = null;

    this.firestoreUnsubscribe = null;
    this.authListenerUnsubscribe = null;
    this.periodicTimer = null;

    this.cloudDoc = null;
    this.githubUpdateInfo = null;
    this.downloadedUpdateReady = false;
    this.listeners = new Set();

    this.state = {
      status: "idle", // idle | checking | up_to_date | available | downloading | verifying | backing_up | installing | error
      currentVersion: "1.0.0",
      isPackaged: false,
      cloudSynced: false,
      updateAvailable: false,
      mandatory: false,
      latestVersion: null,
      minRequiredVersion: null,
      releaseTitle: null,
      releaseNotes: [],
      publishedAt: null,
      fallbackDownloadUrl: DEFAULT_FALLBACK_URL,
      progress: {
        percent: 0,
        transferred: 0,
        total: 0,
        bytesPerSecond: 0,
      },
      statusMessage: "",
      errorMessage: null,
      errorCode: null,
      canCancel: false,
      lastCheckedAt: null,
      postUpdateNotice: null,
      activeWork: {
        droneDispatching: false,
        deeJayRunning: false,
        connectedInstancesCount: 0,
      },
    };
  }

  /**
   * Inicializa o UpdateService com as referências do processo principal
   */
  async initialize({ windowManager, appLifecycle, authService, clientModule } = {}) {
    if (this.initialized) return;

    this.windowManager = windowManager || null;
    this.appLifecycle = appLifecycle || null;
    this.authService = authService || null;
    this.clientModule = clientModule || null;

    try {
      const { app } = require("electron");
      this.isPackaged = Boolean(app && app.isPackaged);
      this.currentVersion = app ? app.getVersion() : this._readPackageVersion();
    } catch (e) {
      this.isPackaged = false;
      this.currentVersion = this._readPackageVersion();
    }

    const postUpdateNotice = backupService.getPendingPostUpdateNotice(this.currentVersion);

    this.state = {
      ...this.state,
      currentVersion: this.currentVersion,
      isPackaged: this.isPackaged,
      postUpdateNotice,
    };

    // Configura electron-updater e logger dedicado
    this._setupElectronUpdater();

    // Conecta sincronização em tempo real com Firestore baseada no estado de autenticação
    if (this.authService && typeof this.authService.addStateListener === "function") {
      this.authListenerUnsubscribe = this.authService.addStateListener((authState) => {
        if (authState && authState.isAuthenticated) {
          this.startCloudSync();
        } else {
          this.stopCloudSync();
        }
      });

      const currentAuth = this.authService.getAuthState();
      if (currentAuth && currentAuth.isAuthenticated) {
        this.startCloudSync();
      }
    }

    // Checagem periódica de segurança a cada 4h
    this._startPeriodicChecks();

    this.initialized = true;
    console.log(
      `🚀 [UpdateService] Inicializado (v${this.currentVersion} | empacotado: ${this.isPackaged})`
    );
  }

  _readPackageVersion() {
    try {
      return require("../package.json").version || "1.0.0";
    } catch {
      return "1.0.0";
    }
  }

  /**
   * Configura o autoUpdater do electron-updater e conecta todos os eventos
   */
  _setupElectronUpdater() {
    try {
      const electronUpdater = require("electron-updater");
      this.autoUpdater = electronUpdater.autoUpdater;
      this.CancellationToken = electronUpdater.CancellationToken;

      // Configura log dedicado de atualizações via electron-log
      try {
        const log = require("electron-log");
        log.transports.file.level = "info";
        log.transports.file.fileName = "updater.log";
        this.autoUpdater.logger = log;
      } catch (logErr) {
        console.warn("⚠️ [UpdateService] electron-log indisponível, usando console:", logErr.message);
      }

      // Controle total pelo nosso fluxo 1-clique + backup antes de instalar
      this.autoUpdater.autoDownload = false;
      this.autoUpdater.autoInstallOnAppQuit = false;
      this.autoUpdater.allowDowngrade = false;
      this.autoUpdater.allowPrerelease = false;

      this.autoUpdater.on("checking-for-update", () => {
        console.log("🔍 [UpdateService] electron-updater consultando GitHub Releases...");
      });

      this.autoUpdater.on("update-available", (info) => {
        console.log(`⬆️ [UpdateService] GitHub Releases confirmou nova versão: v${info.version}`);
        this.githubUpdateInfo = info;
        this._reconcileStateAfterCheck();
      });

      this.autoUpdater.on("update-not-available", (info) => {
        console.log(`✅ [UpdateService] GitHub Releases: versão atual (v${this.currentVersion}) está em dia.`);
        this.githubUpdateInfo = null;
        this._reconcileStateAfterCheck();
      });

      this.autoUpdater.on("download-progress", (progressObj) => {
        if (this.state.status !== "downloading") return;
        const percent = Math.min(100, Math.max(0, Number(progressObj.percent || 0)));
        this._updateState({
          progress: {
            percent: Math.round(percent * 10) / 10,
            transferred: Number(progressObj.transferred || 0),
            total: Number(progressObj.total || 0),
            bytesPerSecond: Number(progressObj.bytesPerSecond || 0),
          },
          statusMessage: `Baixando atualização... ${Math.round(percent)}%`,
        });
      });

      this.autoUpdater.on("update-downloaded", (info) => {
        console.log(`📦 [UpdateService] Pacote v${info.version} baixado e validado com SHA-512!`);
        this.downloadedUpdateReady = true;
        this.githubUpdateInfo = info;
      });

      this.autoUpdater.on("error", (err) => {
        // Erros durante download/check explícito são tratados nos blocos try/catch;
        // aqui apenas logamos para evitar unhandled error event.
        console.error("⚠️ [UpdateService] Evento de erro do autoUpdater:", err && err.message ? err.message : err);
      });
    } catch (err) {
      console.error("❌ [UpdateService] Falha ao configurar electron-updater:", err.message);
      this.autoUpdater = null;
    }
  }

  /**
   * Inicia escuta em tempo real no Cloud Firestore (app_config/updates)
   */
  startCloudSync() {
    if (this.firestoreUnsubscribe) return;
    if (!firebaseService.isFirebaseReady()) {
      console.log("ℹ️ [UpdateService] Firebase ainda não está pronto para sincronização de updates.");
      return;
    }

    try {
      const db = firebaseService.getDb();
      const updatesDocRef = doc(db, "app_config", "updates");

      this.firestoreUnsubscribe = onSnapshot(
        updatesDocRef,
        async (snapshot) => {
          if (snapshot.exists()) {
            this.cloudDoc = snapshot.data();
            console.log(
              `☁️ [UpdateService] Sincronização em nuvem recebida: latest=${this.cloudDoc.latestVersion} enabled=${this.cloudDoc.enabled}`
            );
          } else {
            this.cloudDoc = null;
          }

          this._updateState({ cloudSynced: true });
          await this._handleCloudDocumentChange();
        },
        (err) => {
          console.warn("⚠️ [UpdateService] Aviso no listener Firestore app_config/updates:", err.message);
          this._updateState({ cloudSynced: false });
        }
      );

      console.log("☁️ [UpdateService] Listener em tempo real conectado ao Firestore (app_config/updates).");
    } catch (err) {
      console.error("❌ [UpdateService] Erro ao iniciar listener Firestore:", err.message);
    }
  }

  stopCloudSync() {
    if (this.firestoreUnsubscribe) {
      try {
        this.firestoreUnsubscribe();
      } catch (e) {}
      this.firestoreUnsubscribe = null;
      this._updateState({ cloudSynced: false });
      console.log("🔌 [UpdateService] Listener em tempo real do Firestore desconectado.");
    }
  }

  _startPeriodicChecks() {
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
    }
    this.periodicTimer = setInterval(() => {
      if (this.isBusy()) return;
      this.checkForUpdates({ silent: true }).catch(() => {});
    }, PERIODIC_CHECK_INTERVAL_MS);
  }

  /**
   * Reage imediatamente a mudanças no documento Firestore (nova release, obrigatoriedade ou kill-switch)
   */
  async _handleCloudDocumentChange() {
    const policy = evaluateCloudPolicy(this.currentVersion, this.cloudDoc);

    // KILL-SWITCH: se desabilitado remotamente na nuvem, interrompe imediatamente oferta ou download
    if (!policy.enabled) {
      if (this.state.status === "downloading" && this.cancellationToken) {
        try {
          this.cancellationToken.cancel();
        } catch (e) {}
      }
      if (!["backing_up", "installing"].includes(this.state.status)) {
        this.downloadedUpdateReady = false;
        this._updateState({
          status: "idle",
          updateAvailable: false,
          mandatory: false,
          latestVersion: null,
          releaseTitle: null,
          releaseNotes: [],
          errorMessage: null,
          canCancel: false,
          statusMessage: "",
        });
      }
      return;
    }

    // Se já está em processo crítico de instalação, não interrompe
    if (["downloading", "verifying", "backing_up", "installing"].includes(this.state.status)) {
      return;
    }

    if (policy.updateAvailable) {
      // Atualiza metadados ricos imediatamente e dispara checagem no GitHub Releases
      this._updateState({
        latestVersion: policy.latestVersion,
        minRequiredVersion: policy.minRequiredVersion,
        releaseTitle: policy.releaseTitle,
        releaseNotes: policy.releaseNotes,
        publishedAt: policy.publishedAt,
        fallbackDownloadUrl: policy.fallbackDownloadUrl,
        mandatory: policy.mandatory,
      });

      if (this.isPackaged && this.autoUpdater) {
        try {
          await this.autoUpdater.checkForUpdates();
        } catch (err) {
          console.warn("⚠️ [UpdateService] Falha ao validar release no GitHub após push Firestore:", err.message);
        }
      }

      this._reconcileStateAfterCheck();
    } else {
      // Versão atual já é igual ou superior à latestVersion da nuvem
      this._updateState({
        status: "up_to_date",
        updateAvailable: false,
        mandatory: false,
        latestVersion: policy.latestVersion || this.currentVersion,
        minRequiredVersion: policy.minRequiredVersion || null,
        releaseTitle: policy.releaseTitle || null,
        releaseNotes: policy.releaseNotes || [],
        publishedAt: policy.publishedAt || null,
        fallbackDownloadUrl: policy.fallbackDownloadUrl || DEFAULT_FALLBACK_URL,
        errorMessage: null,
        lastCheckedAt: new Date().toISOString(),
      });
    }
  }

  /**
   * Reconcilia os metadados do Firestore com o resultado do GitHub Releases (electron-updater)
   */
  _reconcileStateAfterCheck() {
    if (["downloading", "verifying", "backing_up", "installing"].includes(this.state.status)) {
      return;
    }

    const policy = evaluateCloudPolicy(this.currentVersion, this.cloudDoc);

    // Se o Firestore desativou explicitamente via kill-switch, sempre respeita o kill-switch
    if (this.cloudDoc && this.cloudDoc.enabled === false) {
      this._updateState({
        status: "idle",
        updateAvailable: false,
        mandatory: false,
        lastCheckedAt: new Date().toISOString(),
      });
      return;
    }

    const ghVersion =
      this.githubUpdateInfo && this.githubUpdateInfo.version ? String(this.githubUpdateInfo.version) : null;
    const ghHasNewer = Boolean(ghVersion && compareSemver(ghVersion, this.currentVersion) > 0);

    // Em produção, exigimos confirmação do GitHub OU do Firestore (e quando o usuário clicar,
    // o download sempre baixa validado pelo electron-updater via latest.yml no GitHub)
    const effectiveHasNewer = this.isPackaged ? ghHasNewer || policy.updateAvailable : policy.updateAvailable;
    const effectiveVersion =
      (ghHasNewer && ghVersion) || (policy.updateAvailable && policy.latestVersion) || this.currentVersion;

    if (effectiveHasNewer) {
      this._updateState({
        status: "available",
        updateAvailable: true,
        mandatory: policy.mandatory,
        latestVersion: effectiveVersion,
        minRequiredVersion: policy.minRequiredVersion || null,
        releaseTitle: policy.releaseTitle || `Nova versão v${effectiveVersion}`,
        releaseNotes:
          policy.releaseNotes && policy.releaseNotes.length > 0
            ? policy.releaseNotes
            : ["Melhorias de desempenho, estabilidade e segurança."],
        publishedAt: policy.publishedAt || (this.githubUpdateInfo && this.githubUpdateInfo.releaseDate) || null,
        fallbackDownloadUrl: policy.fallbackDownloadUrl || DEFAULT_FALLBACK_URL,
        errorMessage: null,
        errorCode: null,
        lastCheckedAt: new Date().toISOString(),
        activeWork: this.getActiveWorkStatus(),
      });
    } else {
      this._updateState({
        status: "up_to_date",
        updateAvailable: false,
        mandatory: false,
        latestVersion: this.currentVersion,
        errorMessage: null,
        errorCode: null,
        lastCheckedAt: new Date().toISOString(),
      });
    }
  }

  /**
   * Consulta ativa (manual pelo botão 🔄 ou periódica) na nuvem + GitHub Releases
   */
  async checkForUpdates({ silent = false } = {}) {
    if (this.isBusy()) {
      return { success: true, state: this.getState(), busy: true };
    }

    if (!silent) {
      this._updateState({
        status: "checking",
        statusMessage: "Verificando atualizações na nuvem...",
        errorMessage: null,
        errorCode: null,
      });
    }

    try {
      // 1. Consulta documento mais recente no Firestore (se autenticado)
      if (firebaseService.isFirebaseReady()) {
        try {
          const db = firebaseService.getDb();
          const snap = await getDoc(doc(db, "app_config", "updates"));
          if (snap.exists()) {
            this.cloudDoc = snap.data();
            this._updateState({ cloudSynced: true });
          }
        } catch (fbErr) {
          console.warn("⚠️ [UpdateService] Falha ao ler Firestore na checagem manual:", fbErr.message);
        }
      }

      // 2. Respeita kill-switch antes de consultar GitHub
      if (this.cloudDoc && this.cloudDoc.enabled === false) {
        this._reconcileStateAfterCheck();
        return { success: true, state: this.getState() };
      }

      // 3. Consulta GitHub Releases via electron-updater quando empacotado
      if (this.isPackaged && this.autoUpdater) {
        const result = await this.autoUpdater.checkForUpdates();
        if (result && result.updateInfo) {
          if (compareSemver(result.updateInfo.version, this.currentVersion) > 0) {
            this.githubUpdateInfo = result.updateInfo;
          } else {
            this.githubUpdateInfo = null;
          }
        }
      }

      this._reconcileStateAfterCheck();
      return { success: true, state: this.getState() };
    } catch (error) {
      const friendly = formatFriendlyUpdateError(error);
      console.error("❌ [UpdateService] Erro ao verificar atualizações:", error.message);

      if (!silent) {
        this._updateState({
          status: "error",
          errorCode: friendly.code,
          errorMessage: friendly.message,
          statusMessage: "",
          lastCheckedAt: new Date().toISOString(),
        });
      }

      return { success: false, error: friendly.message, code: friendly.code, state: this.getState() };
    }
  }

  /**
   * Inspeciona atividades em andamento (Drone / Dee Jay / Instâncias WhatsApp)
   * para alertar o cliente de forma transparente antes da atualização.
   */
  getActiveWorkStatus() {
    let droneDispatching = false;
    let deeJayRunning = false;
    let connectedInstancesCount = 0;

    try {
      const droneService = require("./droneService");
      droneDispatching = Boolean(droneService && droneService.isDispatching);
      if (droneService && typeof droneService.getConnectedInstances === "function") {
        connectedInstancesCount += droneService.getConnectedInstances().length;
      }
    } catch (e) {}

    try {
      const deeJayService = require("./deeJayService");
      deeJayRunning = Boolean(deeJayService && deeJayService.isRunning);
      if (deeJayService && typeof deeJayService.getConnectedCount === "function") {
        connectedInstancesCount += deeJayService.getConnectedCount();
      }
    } catch (e) {}

    try {
      if (this.clientModule && typeof this.clientModule.values === "function") {
        for (const client of this.clientModule.values()) {
          if (client && (client.info || client.pupPage)) {
            connectedInstancesCount += 1;
          }
        }
      }
    } catch (e) {}

    return {
      droneDispatching,
      deeJayRunning,
      connectedInstancesCount,
    };
  }

  /**
   * FLUXO PRINCIPAL DE 1 CLIQUE:
   * 1. Valida ambiente e espaço em disco
   * 2. Baixa pacote (delta .blockmap ou completo) com progresso em tempo real + SHA-512
   * 3. Encerra serviços/Chrome graciosamente e consolida SQLite WAL
   * 4. Cria backup atômico com manifesto SHA-256 e grava update-state.json
   * 5. Executa autoUpdater.quitAndInstall(true, true) — atualização silenciosa + reinício automático
   */
  async startOneClickUpdate() {
    if (["downloading", "verifying", "backing_up", "installing"].includes(this.state.status)) {
      return { success: false, message: "Uma atualização já está em andamento." };
    }

    // Respeita kill-switch em nuvem caso tenha sido ativado segundos antes do clique
    if (this.cloudDoc && this.cloudDoc.enabled === false) {
      this._reconcileStateAfterCheck();
      return { success: false, message: "Esta atualização foi temporariamente pausada na nuvem." };
    }

    if (!this.isPackaged) {
      const devMsg =
        "Modo de desenvolvimento detectado: compile o instalador com 'npm run dist:win' para executar a atualização real do binário.";
      this._updateState({
        status: "error",
        errorCode: "DEV_MODE",
        errorMessage: devMsg,
        canCancel: false,
      });
      return { success: false, code: "DEV_MODE", message: devMsg };
    }

    if (!this.autoUpdater) {
      const msg = "Módulo de atualização indisponível nesta build.";
      this._updateState({ status: "error", errorCode: "NO_UPDATER", errorMessage: msg });
      return { success: false, message: msg };
    }

    // 1. Checagem de espaço em disco antes de iniciar o download
    try {
      const { app } = require("electron");
      const tempSpace = await checkFreeDiskSpaceBytes(app.getPath("temp"));
      const userDataSpace = await checkFreeDiskSpaceBytes(app.getPath("userData"));
      if (!tempSpace.ok || !userDataSpace.ok) {
        const err = new Error("Espaço em disco insuficiente (ENOSPACE)");
        const friendly = formatFriendlyUpdateError(err);
        this._updateState({
          status: "error",
          errorCode: friendly.code,
          errorMessage: friendly.message,
          canCancel: false,
        });
        return { success: false, code: friendly.code, message: friendly.message };
      }
    } catch (spaceErr) {
      console.warn("⚠️ [UpdateService] Aviso ao checar espaço em disco:", spaceErr.message);
    }

    // 2. Download com progresso em tempo real + integridade SHA-512
    try {
      if (!this.downloadedUpdateReady) {
        this._updateState({
          status: "downloading",
          statusMessage: "Conectando ao servidor de atualização...",
          errorMessage: null,
          errorCode: null,
          canCancel: true,
          progress: { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 },
        });

        // Garante que o autoUpdater tem os metadados do latest.yml carregados antes de baixar
        if (!this.githubUpdateInfo) {
          const checkRes = await this.autoUpdater.checkForUpdates();
          if (!checkRes || !checkRes.updateInfo || compareSemver(checkRes.updateInfo.version, this.currentVersion) <= 0) {
            throw new Error("404: cannot find latest.yml com versão superior disponível.");
          }
          this.githubUpdateInfo = checkRes.updateInfo;
        }

        this.cancellationToken = new this.CancellationToken();
        await this.autoUpdater.downloadUpdate(this.cancellationToken);
        this.downloadedUpdateReady = true;
      }

      // 3. Verificação concluída pelo electron-updater (SHA-512 validado)
      this._updateState({
        status: "verifying",
        canCancel: false,
        progress: { ...this.state.progress, percent: 100 },
        statusMessage: "Integridade do pacote (SHA-512) verificada com sucesso!",
      });

      await new Promise((resolve) => setTimeout(resolve, 350));

      // 4. Encerramento seguro + Checkpoint SQLite + Backup Atômico + Instalação Silenciosa
      await this._finalizeBackupAndInstall();

      return { success: true };
    } catch (error) {
      this.cancellationToken = null;
      const friendly = formatFriendlyUpdateError(error);

      if (friendly.cancelled) {
        console.log("ℹ️ [UpdateService] Download cancelado pelo usuário.");
        this._updateState({
          status: "available",
          canCancel: false,
          statusMessage: "",
          errorMessage: null,
          errorCode: null,
          progress: { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 },
        });
        return { success: false, cancelled: true, message: friendly.message };
      }

      console.error("❌ [UpdateService] Erro no fluxo de atualização em 1 clique:", error);
      this._updateState({
        status: "error",
        canCancel: false,
        errorCode: friendly.code,
        errorMessage: friendly.message,
        statusMessage: "",
      });

      return { success: false, code: friendly.code, message: friendly.message };
    }
  }

  /**
   * Executa a transição atômica para o instalador silencioso NSIS
   */
  async _finalizeBackupAndInstall() {
    const targetVersion =
      (this.githubUpdateInfo && this.githubUpdateInfo.version) || this.state.latestVersion || "nova";

    this._updateState({
      status: "backing_up",
      canCancel: false,
      statusMessage: "Salvando dados, encerrando conexões e criando backup de segurança...",
    });

    // Passo A: Encerra WhatsApp/DeeJay/Drone + Chrome órfãos + Checkpoint SQLite WAL + db.close()
    if (this.appLifecycle && typeof this.appLifecycle.prepareForUpdate === "function") {
      await this.appLifecycle.prepareForUpdate();
    }

    // Passo B: Snapshot atômico com manifesto SHA-256 (banco já consolidado e sem locks!)
    const backupResult = await backupService.createPreUpdateBackup(this.currentVersion, targetVersion);

    // Passo C: Persiste marcador de estado para verificação/toast na abertura da nova versão
    backupService.writeUpdateState({
      status: "installing",
      fromVersion: this.currentVersion,
      toVersion: targetVersion,
      backupDir: backupResult.backupDir,
      releaseTitle: this.state.releaseTitle,
      releaseNotes: this.state.releaseNotes,
      startedAt: new Date().toISOString(),
    });

    // Passo D: Feedback visual final na UI antes do encerramento
    this._updateState({
      status: "installing",
      canCancel: false,
      statusMessage: `Aplicando atualização para v${targetVersion} e reiniciando o Zwei Chat...`,
    });

    await new Promise((resolve) => setTimeout(resolve, 450));

    // Fecha arquivo de log antes de transferir o controle ao instalador NSIS
    if (this.appLifecycle && typeof this.appLifecycle.closeLogsForUpdate === "function") {
      await this.appLifecycle.closeLogsForUpdate();
    }

    // Passo E: Instalação silenciosa (/S) no diretório atual + reinício automático (--force-run)
    // isSilent = true  -> Sem wizard Next > Next > Install
    // isForceRunAfter = true -> Reabre o Zwei Chat atualizado automaticamente
    this.autoUpdater.quitAndInstall(true, true);
  }

  /**
   * Cancela um download em andamento (somente permitido enquanto status === "downloading")
   */
  cancelUpdate() {
    if (this.state.status === "downloading" && this.cancellationToken) {
      try {
        this.cancellationToken.cancel();
        return { success: true };
      } catch (err) {
        return { success: false, message: err.message };
      }
    }
    return { success: false, message: "Não há download cancelável neste momento." };
  }

  /**
   * Abre a URL segura de fallback no navegador padrão (caso proxy/firewall impeça download automático)
   */
  async openFallbackDownload() {
    try {
      const { shell } = require("electron");
      const targetUrl = this.state.fallbackDownloadUrl || DEFAULT_FALLBACK_URL;
      if (!targetUrl.startsWith("https://")) {
        throw new Error("URL de download inválida.");
      }
      await shell.openExternal(targetUrl);
      return { success: true };
    } catch (err) {
      return { success: false, message: err.message };
    }
  }

  /**
   * Marca o aviso pós-atualização como visualizado pelo usuário
   */
  acknowledgePostUpdateNotice() {
    backupService.acknowledgePostUpdateNotice();
    this._updateState({ postUpdateNotice: null });
    return { success: true };
  }

  isBusy() {
    return ["checking", "downloading", "verifying", "backing_up", "installing"].includes(this.state.status);
  }

  getState() {
    return {
      ...this.state,
      activeWork: this.getActiveWorkStatus(),
    };
  }

  addStateListener(callback) {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  _updateState(patch) {
    this.state = {
      ...this.state,
      ...patch,
    };

    const snapshot = this.getState();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch (e) {
        console.error("Erro no listener do UpdateService:", e.message);
      }
    }

    const mainWindow = this.windowManager && this.windowManager.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.webContents.send("update:state-changed", snapshot);
      } catch (e) {}
    }
  }

  shutdown() {
    this.stopCloudSync();
    if (this.authListenerUnsubscribe) {
      this.authListenerUnsubscribe();
      this.authListenerUnsubscribe = null;
    }
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
  }
}

const updateService = new UpdateService();

module.exports = updateService;
module.exports.UpdateService = UpdateService;
module.exports.parseSemver = parseSemver;
module.exports.compareSemver = compareSemver;
module.exports.evaluateCloudPolicy = evaluateCloudPolicy;
module.exports.formatFriendlyUpdateError = formatFriendlyUpdateError;
module.exports.checkFreeDiskSpaceBytes = checkFreeDiskSpaceBytes;
