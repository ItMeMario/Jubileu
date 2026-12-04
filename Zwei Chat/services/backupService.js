// services/backupService.js
/**
 * Serviço de Backup Atômico Pré-Atualização e Auto-Recuperação Pós-Update (Zwei Chat).
 *
 * Responsabilidades:
 * 1. Criar snapshot íntegro (com hashes SHA-256) do banco SQLite já checkpointado e das configs JSON
 *    antes de qualquer atualização ou migração de schema.
 * 2. Manter rotação automática dos últimos N backups para não acumular espaço em disco.
 * 3. Persistir o estado de transição em update-state.json.
 * 4. Validar integridade do SQLite no boot após atualização e restaurar automaticamente o backup
 *    caso alguma corrupção ou falha de migração seja detectada.
 */

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const crypto = require("crypto");
const sqlite3 = require("sqlite3").verbose();

const MAX_BACKUPS_TO_KEEP = 3;
const MANIFEST_FILENAME = "manifest.json";
const UPDATE_STATE_FILENAME = "update-state.json";

function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

function writeJsonAtomicSync(filePath, data) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf-8");
  fs.renameSync(tmpPath, filePath);
}

async function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await fsp.writeFile(tmpPath, JSON.stringify(data, null, 2), "utf-8");
  await fsp.rename(tmpPath, filePath);
}

/**
 * Abre uma conexão temporária apenas para checar PRAGMA integrity_check do arquivo SQLite
 */
function checkSqliteFileIntegrity(dbPath) {
  return new Promise((resolve) => {
    if (!dbPath || !fs.existsSync(dbPath)) {
      return resolve({ ok: false, reason: "FILE_NOT_FOUND", details: [] });
    }

    const stat = fs.statSync(dbPath);
    if (stat.size === 0) {
      return resolve({ ok: false, reason: "EMPTY_FILE", details: [] });
    }

    const tempDb = new sqlite3.Database(dbPath, sqlite3.OPEN_READONLY, (openErr) => {
      if (openErr) {
        return resolve({ ok: false, reason: "OPEN_ERROR", details: [openErr.message] });
      }

      tempDb.all("PRAGMA integrity_check;", [], (err, rows) => {
        tempDb.close(() => {
          if (err) {
            return resolve({ ok: false, reason: "QUERY_ERROR", details: [err.message] });
          }

          const isOk =
            Array.isArray(rows) &&
            rows.length === 1 &&
            rows[0] &&
            typeof rows[0].integrity_check === "string" &&
            rows[0].integrity_check.toLowerCase() === "ok";

          resolve({
            ok: isOk,
            reason: isOk ? "OK" : "CORRUPT",
            details: Array.isArray(rows) ? rows.map((r) => r.integrity_check) : [],
          });
        });
      });
    });
  });
}

class BackupService {
  /**
   * Aceita overrides opcionais de diretórios para facilitar testes isolados.
   */
  constructor(options = {}) {
    this._customUserDataDir = options.userDataDir || null;
    this._customDatabasePath = options.databasePath || null;
    this._customFirebaseConfigPath = options.firebaseConfigPath || null;
    this._maxBackups = options.maxBackups || MAX_BACKUPS_TO_KEEP;
  }

  getUserDataDir() {
    if (this._customUserDataDir) {
      return this._customUserDataDir;
    }
    const pathHelper = require("../utils/pathHelper");
    return pathHelper.getUserDataPath();
  }

  getDatabasePath() {
    if (this._customDatabasePath) {
      return this._customDatabasePath;
    }
    const { DATABASE_PATH } = require("../config/initialize");
    return DATABASE_PATH;
  }

  getFirebaseConfigPath() {
    if (this._customFirebaseConfigPath) {
      return this._customFirebaseConfigPath;
    }
    const { getCustomConfigPath } = require("../config/firebaseConfig");
    return getCustomConfigPath();
  }

  getBackupsRootDir() {
    return path.join(this.getUserDataDir(), "backups");
  }

  getUpdateStatePath() {
    return path.join(this.getUserDataDir(), UPDATE_STATE_FILENAME);
  }

  /**
   * Lista de arquivos críticos do cliente que devem compor o snapshot de backup
   */
  getCriticalFileSpecs() {
    const userDataDir = this.getUserDataDir();
    const dbPath = this.getDatabasePath();
    const firebaseConfigPath = this.getFirebaseConfigPath();

    return [
      { key: "database", backupName: "system.db", sourcePath: dbPath, required: true },
      {
        key: "deeJayConfig",
        backupName: "deeJayConfig.json",
        sourcePath: path.join(userDataDir, "deeJayConfig.json"),
        required: false,
      },
      {
        key: "droneConfig",
        backupName: "droneConfig.json",
        sourcePath: path.join(userDataDir, "droneConfig.json"),
        required: false,
      },
      {
        key: "authCredentials",
        backupName: "auth-credentials.json",
        sourcePath: path.join(userDataDir, "auth-credentials.json"),
        required: false,
      },
      {
        key: "firebaseConfig",
        backupName: "firebase-config.json",
        sourcePath: firebaseConfigPath,
        required: false,
      },
    ];
  }

  /**
   * Cria um snapshot atômico com manifesto SHA-256 de todos os arquivos críticos
   */
  async createSnapshot({
    prefix = "pre-update",
    fromVersion = "unknown",
    toVersion = "unknown",
    reason = "update",
  } = {}) {
    const backupsRoot = this.getBackupsRootDir();
    await fsp.mkdir(backupsRoot, { recursive: true });

    const safeFrom = String(fromVersion).replace(/[^a-zA-Z0-9._-]/g, "_");
    const safeTo = String(toVersion).replace(/[^a-zA-Z0-9._-]/g, "_");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const folderName = `${prefix}-v${safeFrom}-to-v${safeTo}-${stamp}`;
    const tempDir = path.join(backupsRoot, `.tmp-${folderName}`);
    const finalDir = path.join(backupsRoot, folderName);

    await fsp.mkdir(tempDir, { recursive: true });

    try {
      const specs = this.getCriticalFileSpecs();
      const copiedFiles = [];

      for (const spec of specs) {
        if (!spec.sourcePath || !fs.existsSync(spec.sourcePath)) {
          if (spec.required) {
            console.warn(`⚠️ [BackupService] Arquivo esperado não encontrado: ${spec.sourcePath}`);
          }
          continue;
        }

        // Verifica se há arquivos WAL residuais não vazios ao copiar o banco
        if (spec.key === "database") {
          const walPath = `${spec.sourcePath}-wal`;
          if (fs.existsSync(walPath)) {
            const walStat = fs.statSync(walPath);
            if (walStat.size > 0) {
              console.warn(
                `⚠️ [BackupService] WAL residual detectado (${walStat.size} bytes). Copiando também -wal/-shm por segurança.`
              );
              await fsp.copyFile(walPath, path.join(tempDir, `${spec.backupName}-wal`));
              const shmPath = `${spec.sourcePath}-shm`;
              if (fs.existsSync(shmPath)) {
                await fsp.copyFile(shmPath, path.join(tempDir, `${spec.backupName}-shm`));
              }
            }
          }
        }

        const destPath = path.join(tempDir, spec.backupName);
        await fsp.copyFile(spec.sourcePath, destPath);
        const stat = await fsp.stat(destPath);
        const sha256 = await computeFileSha256(destPath);

        copiedFiles.push({
          key: spec.key,
          backupName: spec.backupName,
          originalPath: spec.sourcePath,
          size: stat.size,
          sha256,
        });
      }

      // Valida integridade da cópia do banco dentro do backup
      const backedUpDb = copiedFiles.find((f) => f.key === "database");
      let dbIntegrity = { ok: true, reason: "NO_DB_PRESENT" };
      if (backedUpDb) {
        dbIntegrity = await checkSqliteFileIntegrity(path.join(tempDir, backedUpDb.backupName));
        if (!dbIntegrity.ok) {
          throw new Error(
            `Cópia de backup do SQLite falhou na verificação de integridade (${dbIntegrity.reason}: ${dbIntegrity.details.join(", ")})`
          );
        }
      }

      const manifest = {
        schema: 1,
        prefix,
        reason,
        fromVersion,
        toVersion,
        createdAt: new Date().toISOString(),
        dbIntegrity,
        files: copiedFiles,
      };

      await writeJsonAtomic(path.join(tempDir, MANIFEST_FILENAME), manifest);
      await fsp.rename(tempDir, finalDir);

      // Rotaciona backups antigos mantendo os últimos N
      await this.pruneOldBackups(prefix);

      console.log(`🛡️ [BackupService] Snapshot criado com sucesso em: ${finalDir} (${copiedFiles.length} arquivo(s))`);
      return {
        success: true,
        backupDir: finalDir,
        manifest,
      };
    } catch (error) {
      // Remove diretório temporário incompleto em caso de erro
      await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      console.error("❌ [BackupService] Falha ao criar snapshot:", error.message);
      throw error;
    }
  }

  /**
   * Atalho semântico para backup pré-atualização
   */
  async createPreUpdateBackup(fromVersion, toVersion) {
    return this.createSnapshot({
      prefix: "pre-update",
      fromVersion,
      toVersion,
      reason: "app-update",
    });
  }

  /**
   * Atalho semântico para backup pré-migração de schema
   */
  async createPreMigrationBackup(fromSchema, toSchema) {
    return this.createSnapshot({
      prefix: "pre-migration",
      fromVersion: `schema-${fromSchema}`,
      toVersion: `schema-${toSchema}`,
      reason: "schema-migration",
    });
  }

  /**
   * Remove backups antigos mantendo apenas os últimos `this._maxBackups` de um prefixo
   */
  async pruneOldBackups(prefix = "pre-update") {
    const backupsRoot = this.getBackupsRootDir();
    if (!fs.existsSync(backupsRoot)) return;

    try {
      const entries = await fsp.readdir(backupsRoot, { withFileTypes: true });
      const matching = entries
        .filter((e) => e.isDirectory() && e.name.startsWith(`${prefix}-`))
        .map((e) => {
          const fullPath = path.join(backupsRoot, e.name);
          const stat = fs.statSync(fullPath);
          return { name: e.name, fullPath, mtimeMs: stat.mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      const toRemove = matching.slice(this._maxBackups);
      for (const old of toRemove) {
        await fsp.rm(old.fullPath, { recursive: true, force: true }).catch(() => {});
        console.log(`🧹 [BackupService] Backup antigo removido pela rotação: ${old.name}`);
      }
    } catch (err) {
      console.warn("⚠️ [BackupService] Aviso ao rotacionar backups antigos:", err.message);
    }
  }

  /**
   * Valida o manifesto e os hashes SHA-256 de um diretório de backup
   */
  async verifyBackupDir(backupDir) {
    if (!backupDir || !fs.existsSync(backupDir)) {
      return { valid: false, reason: "BACKUP_DIR_NOT_FOUND" };
    }

    const manifestPath = path.join(backupDir, MANIFEST_FILENAME);
    if (!fs.existsSync(manifestPath)) {
      return { valid: false, reason: "MANIFEST_NOT_FOUND" };
    }

    try {
      const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf-8"));
      if (!manifest || !Array.isArray(manifest.files)) {
        return { valid: false, reason: "INVALID_MANIFEST" };
      }

      for (const fileEntry of manifest.files) {
        const filePath = path.join(backupDir, fileEntry.backupName);
        if (!fs.existsSync(filePath)) {
          return { valid: false, reason: `MISSING_FILE:${fileEntry.backupName}` };
        }
        const actualHash = await computeFileSha256(filePath);
        if (actualHash !== fileEntry.sha256) {
          return { valid: false, reason: `CHECKSUM_MISMATCH:${fileEntry.backupName}` };
        }
      }

      return { valid: true, manifest };
    } catch (error) {
      return { valid: false, reason: `VERIFY_ERROR:${error.message}` };
    }
  }

  /**
   * Restaura os arquivos críticos a partir de um backup validado por SHA-256
   */
  async restoreFromBackup(backupDir) {
    const verification = await this.verifyBackupDir(backupDir);
    if (!verification.valid) {
      throw new Error(`Backup inválido (${verification.reason}). Restauração abortada.`);
    }

    const { manifest } = verification;
    const specsByKey = new Map(this.getCriticalFileSpecs().map((s) => [s.key, s]));
    const restoredFiles = [];

    for (const fileEntry of manifest.files) {
      const spec = specsByKey.get(fileEntry.key);
      const targetPath = (spec && spec.sourcePath) || fileEntry.originalPath;
      if (!targetPath) continue;

      const sourceBackupFile = path.join(backupDir, fileEntry.backupName);
      await fsp.mkdir(path.dirname(targetPath), { recursive: true });

      // Remove arquivos WAL/SHM corrompidos ou antigos antes de restaurar o banco
      if (fileEntry.key === "database") {
        await fsp.rm(`${targetPath}-wal`, { force: true }).catch(() => {});
        await fsp.rm(`${targetPath}-shm`, { force: true }).catch(() => {});
      }

      const tmpTarget = `${targetPath}.restore-${Date.now()}`;
      await fsp.copyFile(sourceBackupFile, tmpTarget);
      await fsp.rename(tmpTarget, targetPath);

      // Se havia WAL/SHM no snapshot, restaura também
      if (fileEntry.key === "database") {
        const walBackup = path.join(backupDir, `${fileEntry.backupName}-wal`);
        const shmBackup = path.join(backupDir, `${fileEntry.backupName}-shm`);
        if (fs.existsSync(walBackup)) {
          await fsp.copyFile(walBackup, `${targetPath}-wal`);
        }
        if (fs.existsSync(shmBackup)) {
          await fsp.copyFile(shmBackup, `${targetPath}-shm`);
        }
      }

      restoredFiles.push(fileEntry.backupName);
    }

    console.log(`♻️ [BackupService] Restauração concluída a partir de ${backupDir} (${restoredFiles.join(", ")})`);
    return { success: true, restoredFiles, manifest };
  }

  /**
   * Encontra o backup mais recente e válido disponível
   */
  async findLatestValidBackup(prefix = null) {
    const backupsRoot = this.getBackupsRootDir();
    if (!fs.existsSync(backupsRoot)) return null;

    const entries = await fsp.readdir(backupsRoot, { withFileTypes: true });
    const dirs = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith(".tmp-"))
      .filter((e) => (!prefix ? true : e.name.startsWith(`${prefix}-`)))
      .map((e) => {
        const fullPath = path.join(backupsRoot, e.name);
        return { fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const candidate of dirs) {
      const check = await this.verifyBackupDir(candidate.fullPath);
      if (check.valid) {
        return { backupDir: candidate.fullPath, manifest: check.manifest };
      }
    }
    return null;
  }

  // =========================================================================
  // Persistência de estado de transição de atualização (update-state.json)
  // =========================================================================

  readUpdateState() {
    try {
      const statePath = this.getUpdateStatePath();
      if (!fs.existsSync(statePath)) return null;
      return JSON.parse(fs.readFileSync(statePath, "utf-8"));
    } catch (error) {
      console.warn("⚠️ [BackupService] Não foi possível ler update-state.json:", error.message);
      return null;
    }
  }

  writeUpdateState(state) {
    try {
      writeJsonAtomicSync(this.getUpdateStatePath(), {
        ...state,
        updatedAt: new Date().toISOString(),
      });
      return true;
    } catch (error) {
      console.error("❌ [BackupService] Falha ao gravar update-state.json:", error.message);
      return false;
    }
  }

  /**
   * Executado no início do boot (antes de abrir a conexão singleton do SQLite):
   * 1. Verifica integridade do banco de dados.
   * 2. Se detectar corrupção (especialmente após atualização) e houver backup válido,
   *    restaura automaticamente o banco e configs sem intervenção do usuário.
   * 3. Atualiza o estado em update-state.json para que a UI possa exibir o toast pós-update.
   */
  async verifyAndRecoverOnStartup(currentAppVersion = null) {
    const state = this.readUpdateState();
    const dbPath = this.getDatabasePath();
    let recovered = false;
    let recoveredFromDir = null;

    // 1. Verifica integridade do banco caso ele já exista (ou se acabamos de atualizar e ele sumiu!)
    const dbExists = fs.existsSync(dbPath);
    const shouldCheckIntegrity = dbExists || (state && state.status === "installing");

    if (shouldCheckIntegrity) {
      const integrity = await checkSqliteFileIntegrity(dbPath);
      if (!integrity.ok) {
        console.error(
          `🚨 [BackupService] Anomalia detectada no banco SQLite (${integrity.reason}). Iniciando auto-recuperação...`
        );

        let candidateBackupDir = state && state.backupDir ? state.backupDir : null;
        if (candidateBackupDir) {
          const verify = await this.verifyBackupDir(candidateBackupDir);
          if (!verify.valid) {
            candidateBackupDir = null;
          }
        }

        if (!candidateBackupDir) {
          const latest = await this.findLatestValidBackup();
          candidateBackupDir = latest ? latest.backupDir : null;
        }

        if (candidateBackupDir) {
          await this.restoreFromBackup(candidateBackupDir);
          const postRestoreIntegrity = await checkSqliteFileIntegrity(dbPath);
          if (postRestoreIntegrity.ok) {
            recovered = true;
            recoveredFromDir = candidateBackupDir;
            console.log("✅ [BackupService] Banco SQLite auto-recuperado com sucesso!");
          } else {
            console.error("❌ [BackupService] Banco permaneceu inválido após restauração.");
          }
        } else {
          console.warn("⚠️ [BackupService] Nenhum backup válido disponível para auto-recuperação.");
        }
      }
    }

    // 2. Atualiza status da transição de atualização, se houver
    if (state && state.status === "installing" && currentAppVersion) {
      if (state.toVersion && state.toVersion === currentAppVersion) {
        this.writeUpdateState({
          ...state,
          status: "completed_unseen",
          completedAt: new Date().toISOString(),
          recoveredFromBackup: recovered,
          recoveredFromDir,
        });
        console.log(`🎉 [BackupService] Atualização confirmada: v${state.fromVersion} → v${currentAppVersion}`);
      } else if (state.fromVersion && state.fromVersion === currentAppVersion) {
        // Usuário pode ter cancelado o UAC ou o instalador não concluiu — limpa status pendente
        this.writeUpdateState({
          ...state,
          status: "not_applied",
          checkedAt: new Date().toISOString(),
          recoveredFromBackup: recovered,
        });
        console.log(
          `ℹ️ [BackupService] App reaberto ainda na v${currentAppVersion} (atualização para v${state.toVersion} não concluída).`
        );
      }
    }

    return {
      recovered,
      recoveredFromDir,
      updateState: this.readUpdateState(),
    };
  }

  /**
   * Retorna aviso pós-atualização pendente (para toast na UI na 1ª abertura pós-update)
   */
  getPendingPostUpdateNotice(currentAppVersion) {
    const state = this.readUpdateState();
    if (!state || state.status !== "completed_unseen") {
      return null;
    }
    if (currentAppVersion && state.toVersion && state.toVersion !== currentAppVersion) {
      return null;
    }
    return {
      fromVersion: state.fromVersion,
      toVersion: state.toVersion,
      releaseTitle: state.releaseTitle || null,
      releaseNotes: Array.isArray(state.releaseNotes) ? state.releaseNotes : [],
      completedAt: state.completedAt || null,
      recoveredFromBackup: !!state.recoveredFromBackup,
    };
  }

  /**
   * Marca o aviso pós-atualização como visualizado pelo cliente
   */
  acknowledgePostUpdateNotice() {
    const state = this.readUpdateState();
    if (!state) return false;
    return this.writeUpdateState({
      ...state,
      status: "acknowledged",
      acknowledgedAt: new Date().toISOString(),
    });
  }
}

const backupService = new BackupService();

module.exports = backupService;
module.exports.BackupService = BackupService;
module.exports.checkSqliteFileIntegrity = checkSqliteFileIntegrity;
module.exports.computeFileSha256 = computeFileSha256;
