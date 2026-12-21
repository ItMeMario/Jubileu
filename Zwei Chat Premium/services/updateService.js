// services/updateService.js
/**
 * Serviço de Atualização em 1 Clique Sincronizado em Nuvem (Zwei Chat Premium).
 *
 * Arquitetura em 2 planos (isolada do Zwei Chat normal):
 * 1. Plano de Controle (Cloud Firestore -> app_config/updates_premium via onSnapshot):
 *    - Notificações em tempo real assim que uma nova versão do Premium é publicada.
 *    - Notas de versão em PT-BR, título e URL de fallback.
 *    - Kill-switch instantâneo (enabled: false).
 *    - Controle de atualização obrigatória (mandatory / minRequiredVersion).
 * 2. Plano de Binários (electron-updater -> GitHub Releases ItMeMario/zwei-chat-premium-releases):
 *    - Download incremental via .blockmap (ou completo na primeira transição).
 *    - Verificação criptográfica SHA-512 (latest.yml).
 *    - Instalação silenciosa NSIS in-place (quitAndInstall(true, true)) preservando %APPDATA%.
 */

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const { doc, onSnapshot, getDoc } = require("firebase/firestore");

const { firebaseService } = require("./firebaseService");
const backupService = require("./backupService");

const CLOUD_CONFIG_COLLECTION = "app_config";
const CLOUD_CONFIG_DOC_ID = "updates_premium";
const DEFAULT_FALLBACK_URL =
  "https://github.com/ItMeMario/zwei-chat-premium-releases/releases/latest";
const MIN_FREE_DISK_BYTES = 400 * 1024 * 1024; // 400 MB de margem segura
const PERIODIC_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4 horas

// ============================================================================
// Utilitários puros (exportados para testes automatizados sem Electron)
// ============================================================================

function parseSemver(versionStr) {
  if (!versionStr || typeof versionStr !== "string") return null;
  const cleaned = versionStr.trim().replace(/^v/i, "");
  const match = cleaned.match(
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
  );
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
  if (preA.length === 0) return 1;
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
 * Avalia o documento da nuvem (Firestore app_config/updates_premium) frente à versão instalada.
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

  const latestVersion =
    typeof cloudDoc.latestVersion === "string" ? cloudDoc.latestVersion.trim() : null;
  const minRequiredVersion =
    typeof cloudDoc.minRequiredVersion === "string"
      ? cloudDoc.minRequiredVersion.trim()
      : null;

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
    releaseTitle:
      cloudDoc.releaseTitle || (latestVersion ? `Zwei Chat Premium v${latestVersion}` : null),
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
  if (
    lower.includes("enotfound") ||
    lower.includes("err_internet_disconnected") ||
    lower.includes("getaddrinfo")
  ) {
    return {
      code: "NO_INTERNET",
      message:
        "Sem conexão com a internet. Nenhum dado foi alterado. Verifique sua rede e tente novamente.",
    };
  }
  if (
    lower.includes("etimedout") ||
    lower.includes("econnreset") ||
    lower.includes("socket hang up")
  ) {
    return {
      code: "NETWORK_UNSTABLE",
      message:
        "A conexão oscilou durante o download. Seus dados continuam intactos. Clique em Tentar Novamente.",
    };
  }
  if (lower.includes("sha512") || lower.includes("checksum")) {
    return {
      code: "CHECKSUM_MISMATCH",
      message:
        "O arquivo baixado falhou na verificação de integridade (SHA-512) e foi descartado por segurança. Tente novamente.",
    };
  }
  if (lower.includes("enospc") || lower.includes("espaço em disco")) {
    return {
      code: "DISK_FULL",
      message:
        "Espaço em disco insuficiente para baixar a atualização. Libere pelo menos 400 MB e tente novamente.",
    };
  }
  if (
    lower.includes("404") ||
    lower.includes("cannot find latest.yml") ||
    lower.includes("no published versions")
  ) {
    return {
      code: "RELEASE_NOT_READY",
      message:
        "Os arquivos da nova versão ainda estão sendo sincronizados no servidor. Aguarde 1 minuto e tente novamente.",
    };
  }
  if (lower.includes("eperm") || lower.includes("ebusy") || lower.includes("eacces")) {
    return {
      code: "PERMISSION_ERROR",
      message:
        "Permissão ou bloqueio de arquivo impediu a atualização. Tente novamente ou use o download direto do instalador.",
    };
  }

  return {
    code: "UNKNOWN_UPDATE_ERROR",
    message: `Não foi possível concluir a atualização (${raw || "erro inesperado"}). Seus dados permanecem intactos.`,
  };
}

/**
 * Verifica espaço livre em disco usando fs.promises.statfs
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
// Classe principal UpdateService (Zwei Chat Premium)
// ============================================================================

class UpdateService {
  constructor() {
    this.initialized = false;
    this.isPackaged = false;
    this.currentVersion = "1.0.2";
    this.autoUpdater = null;
    this.CancellationToken = null;
    this.cancellationToken = null;

    this.getMainWindow = null;
    this.prepareForUpdate = null;

    this.firestoreUnsubscribe = null;
    this.periodicTimer = null;

    this.cloudDoc = null;
    this.githubUpdateInfo = null;
    this.downloadedUpdateReady = false;
    this.listeners = new Set();

    this.state = {
      status: "idle", // idle | checking | up_to_date | available | downloading | verifying | backing_up | installing | error
      currentVersion: "1.0.2",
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
        broadcastRunning: false,
        botEnabled: false,
      },
    };
  }

  /**
   * Inicializa o UpdateService com referências do processo principal
   */
  async initialize({ getMainWindow, prepareForUpdate } = {}) {
    if (this.initialized) return;

    this.getMainWindow = typeof getMainWindow === "function" ? getMainWindow : null;
    this.prepareForUpdate = typeof prepareForUpdate === "function" ? prepareForUpdate : null;

    try {
      const { app } = require("electron");
      this.isPackaged = Boolean(app && app.isPackaged);
      this.currentVersion = app ? app.getVersion() : this._readPackageVersion();
    } catch (_e) {
      this.isPackaged = false;
      this.currentVersion = this._readPackageVersion();
    }

    // Auto-verificação pós-update de integridade de arquivos locais
    try {
      await backupService.verifyAndRecoverOnBoot(this.currentVersion);
    } catch (recErr) {
      console.warn("⚠️ [UpdateService] Aviso na verificação pós-update:", recErr.message);
    }

    const postUpdateNotice = backupService.getPendingPostUpdateNotice(this.currentVersion);

    this.state = {
      ...this.state,
      currentVersion: this.currentVersion,
      isPackaged: this.isPackaged,
      postUpdateNotice,
    };

    this._setupElectronUpdater();

    if (firebaseService && firebaseService.isFirebaseReady()) {
      this.startCloudSync();
    }

    this._startPeriodicChecks();

    // Checagem silenciosa inicial após o boot (em produção)
    if (this.isPackaged) {
      setTimeout(() => {
        if (!this.isBusy()) {
          this.checkForUpdates({ silent: true }).catch(() => {});
        }
      }, 8000);
    }

    this.initialized = true;
    console.log(
      `🚀 [UpdateService] Inicializado (Zwei Chat Premium v${this.currentVersion} | empacotado: ${this.isPackaged})`
    );
  }

  _readPackageVersion() {
    try {
      return require("../package.json").version || "1.0.2";
    } catch (_e) {
      return "1.0.2";
    }
  }

  _setupElectronUpdater() {
    try {
      const electronUpdater = require("electron-updater");
      this.autoUpdater = electronUpdater.autoUpdater;
      this.CancellationToken = electronUpdater.CancellationToken;

      try {
        const log = require("electron-log");
        this.autoUpdater.logger = log;
      } catch (_logErr) {}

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

      this.autoUpdater.on("update-not-available", () => {
        console.log(
          `✅ [UpdateService] GitHub Releases: versão atual (v${this.currentVersion}) está em dia.`
        );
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
        console.error(
          "⚠️ [UpdateService] Evento de erro do autoUpdater:",
          err && err.message ? err.message : err
        );
      });
    } catch (err) {
      console.error("❌ [UpdateService] Falha ao configurar electron-updater:", err.message);
      this.autoUpdater = null;
    }
  }

  /**
   * Inicia escuta em tempo real no Cloud Firestore (app_config/updates_premium)
   */
  startCloudSync() {
    if (this.firestoreUnsubscribe) return;
    if (!firebaseService || !firebaseService.isFirebaseReady()) {
      return;
    }

    try {
      const db = firebaseService.getDb();
      if (!db) return;

      const updatesDocRef = doc(db, CLOUD_CONFIG_COLLECTION, CLOUD_CONFIG_DOC_ID);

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
          console.warn(
            `⚠️ [UpdateService] Aviso no listener Firestore ${CLOUD_CONFIG_COLLECTION}/${CLOUD_CONFIG_DOC_ID}:`,
            err.message
          );
          this._updateState({ cloudSynced: false });
        }
      );

      console.log(
        `☁️ [UpdateService] Listener em tempo real conectado ao Firestore (${CLOUD_CONFIG_COLLECTION}/${CLOUD_CONFIG_DOC_ID}).`
      );
    } catch (err) {
      console.error("❌ [UpdateService] Erro ao iniciar listener Firestore:", err.message);
    }
  }

  stopCloudSync() {
    if (this.firestoreUnsubscribe) {
      try {
        this.firestoreUnsubscribe();
      } catch (_e) {}
      this.firestoreUnsubscribe = null;
      this._updateState({ cloudSynced: false });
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

  async _handleCloudDocumentChange() {
    const policy = evaluateCloudPolicy(this.currentVersion, this.cloudDoc);

    // KILL-SWITCH remoto
    if (!policy.enabled) {
      if (this.state.status === "downloading" && this.cancellationToken) {
        try {
          this.cancellationToken.cancel();
        } catch (_e) {}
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

    if (["downloading", "verifying", "backing_up", "installing"].includes(this.state.status)) {
      return;
    }

    if (policy.updateAvailable) {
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
          console.warn(
            "⚠️ [UpdateService] Falha ao validar release no GitHub após push Firestore:",
            err.message
          );
        }
      }

      this._reconcileStateAfterCheck();
    } else {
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

  _reconcileStateAfterCheck() {
    if (["downloading", "verifying", "backing_up", "installing"].includes(this.state.status)) {
      return;
    }

    const policy = evaluateCloudPolicy(this.currentVersion, this.cloudDoc);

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
      this.githubUpdateInfo && this.githubUpdateInfo.version
        ? String(this.githubUpdateInfo.version)
        : null;
    const ghHasNewer = Boolean(ghVersion && compareSemver(ghVersion, this.currentVersion) > 0);

    const effectiveHasNewer = this.isPackaged
      ? ghHasNewer || policy.updateAvailable
      : policy.updateAvailable;
    const effectiveVersion =
      (ghHasNewer && ghVersion) ||
      (policy.updateAvailable && policy.latestVersion) ||
      this.currentVersion;

    if (effectiveHasNewer) {
      this._updateState({
        status: "available",
        updateAvailable: true,
        mandatory: policy.mandatory,
        latestVersion: effectiveVersion,
        minRequiredVersion: policy.minRequiredVersion || null,
        releaseTitle: policy.releaseTitle || `Zwei Chat Premium v${effectiveVersion}`,
        releaseNotes:
          policy.releaseNotes && policy.releaseNotes.length > 0
            ? policy.releaseNotes
            : ["Melhorias de desempenho, estabilidade e segurança."],
        publishedAt:
          policy.publishedAt ||
          (this.githubUpdateInfo && this.githubUpdateInfo.releaseDate) ||
          null,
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
      // 1. Consulta documento mais recente no Firestore (se disponível)
      if (firebaseService && firebaseService.isFirebaseReady()) {
        try {
          const db = firebaseService.getDb();
          if (db) {
            const snap = await getDoc(doc(db, CLOUD_CONFIG_COLLECTION, CLOUD_CONFIG_DOC_ID));
            if (snap.exists()) {
              this.cloudDoc = snap.data();
              this._updateState({ cloudSynced: true });
            }
          }
        } catch (fbErr) {
          console.warn(
            "⚠️ [UpdateService] Falha ao ler Firestore na checagem manual:",
            fbErr.message
          );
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

      return {
        success: false,
        error: friendly.message,
        code: friendly.code,
        state: this.getState(),
      };
    }
  }

  /**
   * Inspeciona atividades em andamento no Zwei Chat Premium (Disparador Oficial / Chatbot)
   */
  getActiveWorkStatus() {
    let broadcastRunning = false;
    let botEnabled = false;

    try {
      const { metaBroadcastService } = require("./metaBroadcastService");
      broadcastRunning = Boolean(
        metaBroadcastService &&
          (metaBroadcastService.isRunning || metaBroadcastService.isBroadcasting)
      );
    } catch (_e) {}

    try {
      const { botIntegrationService } = require("./botIntegrationService");
      botEnabled = Boolean(
        botIntegrationService &&
          typeof botIntegrationService.isEnabled === "function" &&
          botIntegrationService.isEnabled()
      );
    } catch (_e) {}

    return {
      broadcastRunning,
      botEnabled,
    };
  }

  /**
   * Fluxo principal de atualização em 1 clique:
   * 1. Valida espaço em disco
   * 2. Baixa pacote com progresso em tempo real + SHA-512
   * 3. Pausa disparo / encerra gateway e cria backup atômico com SHA-256
   * 4. Executa quitAndInstall(true, true) preservando %APPDATA% e conexão WhatsApp
   */
  async startOneClickUpdate() {
    if (["downloading", "verifying", "backing_up", "installing"].includes(this.state.status)) {
      return { success: false, message: "Uma atualização já está em andamento." };
    }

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

    try {
      const { app } = require("electron");
      const tempSpace = await checkFreeDiskSpaceBytes(app.getPath("temp"));
      const userDataSpace = await checkFreeDiskSpaceBytes(app.getPath("userData"));
      if (!tempSpace.ok || !userDataSpace.ok) {
        const friendly = formatFriendlyUpdateError(new Error("Espaço em disco insuficiente (ENOSPC)"));
        this._updateState({
          status: "error",
          errorCode: friendly.code,
          errorMessage: friendly.message,
          canCancel: false,
        });
        return { success: false, code: friendly.code, message: friendly.message };
      }
    } catch (_spaceErr) {}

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

        if (!this.githubUpdateInfo) {
          const checkRes = await this.autoUpdater.checkForUpdates();
          if (
            !checkRes ||
            !checkRes.updateInfo ||
            compareSemver(checkRes.updateInfo.version, this.currentVersion) <= 0
          ) {
            throw new Error("404: cannot find latest.yml com versão superior disponível.");
          }
          this.githubUpdateInfo = checkRes.updateInfo;
        }

        this.cancellationToken = new this.CancellationToken();
        await this.autoUpdater.downloadUpdate(this.cancellationToken);
        this.downloadedUpdateReady = true;
      }

      this._updateState({
        status: "verifying",
        canCancel: false,
        progress: { ...this.state.progress, percent: 100 },
        statusMessage: "Integridade do pacote (SHA-512) verificada com sucesso!",
      });

      await new Promise((resolve) => setTimeout(resolve, 350));

      await this._finalizeBackupAndInstall();

      return { success: true };
    } catch (error) {
      this.cancellationToken = null;
      const friendly = formatFriendlyUpdateError(error);

      if (friendly.cancelled) {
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

  async _finalizeBackupAndInstall() {
    const targetVersion =
      (this.githubUpdateInfo && this.githubUpdateInfo.version) ||
      this.state.latestVersion ||
      "nova";

    this._updateState({
      status: "backing_up",
      canCancel: false,
      statusMessage: "Salvando dados, pausando serviços e criando backup de segurança...",
    });

    if (typeof this.prepareForUpdate === "function") {
      await this.prepareForUpdate();
    }

    const backupResult = await backupService.createPreUpdateBackup(
      this.currentVersion,
      targetVersion
    );

    backupService.writeUpdateState({
      status: "installing",
      fromVersion: this.currentVersion,
      toVersion: targetVersion,
      backupDir: backupResult.backupDir,
      releaseTitle: this.state.releaseTitle,
      releaseNotes: this.state.releaseNotes,
      startedAt: new Date().toISOString(),
    });

    this._updateState({
      status: "installing",
      canCancel: false,
      statusMessage: `Aplicando atualização para v${targetVersion} e reiniciando o Zwei Chat Premium...`,
    });

    await new Promise((resolve) => setTimeout(resolve, 450));

    this.autoUpdater.quitAndInstall(true, true);
  }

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

  acknowledgePostUpdateNotice() {
    backupService.acknowledgePostUpdateNotice();
    this._updateState({ postUpdateNotice: null });
    return { success: true };
  }

  isBusy() {
    return ["checking", "downloading", "verifying", "backing_up", "installing"].includes(
      this.state.status
    );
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

    const mainWindow = this.getMainWindow ? this.getMainWindow() : null;
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.webContents.send("update:state-changed", snapshot);
      } catch (_e) {}
    }
  }

  shutdown() {
    this.stopCloudSync();
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
  }
}

const updateService = new UpdateService();

module.exports = updateService;
module.exports.UpdateService = UpdateService;
module.exports.CLOUD_CONFIG_COLLECTION = CLOUD_CONFIG_COLLECTION;
module.exports.CLOUD_CONFIG_DOC_ID = CLOUD_CONFIG_DOC_ID;
module.exports.DEFAULT_FALLBACK_URL = DEFAULT_FALLBACK_URL;
module.exports.parseSemver = parseSemver;
module.exports.compareSemver = compareSemver;
module.exports.evaluateCloudPolicy = evaluateCloudPolicy;
module.exports.formatFriendlyUpdateError = formatFriendlyUpdateError;
module.exports.checkFreeDiskSpaceBytes = checkFreeDiskSpaceBytes;
