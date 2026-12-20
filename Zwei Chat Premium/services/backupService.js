// services/backupService.js
/**
 * Serviço de Backup Atômico Pré-Atualização e Auto-Recuperação Pós-Update (Zwei Chat Premium).
 *
 * Responsabilidades:
 * 1. Criar snapshot íntegro (com hashes SHA-256) das credenciais (.env / meta-session.json)
 *    e de todos os arquivos de dados (fluxos, campanhas, contatos, histórico e conversas)
 *    antes de qualquer atualização.
 * 2. Manter rotação automática dos últimos N backups para não acumular espaço em disco.
 * 3. Persistir o estado de transição em update-state.json.
 * 4. Validar integridade dos arquivos JSON no boot pós-atualização e restaurar automaticamente
 *    a partir do último backup validado por SHA-256 caso alguma corrupção seja detectada.
 */

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const crypto = require("crypto");
const { storagePaths } = require("./storagePaths");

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
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf-8");
    fs.renameSync(tmpPath, filePath);
  } catch (_err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_e) {}
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf-8");
  }
}

async function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await fsp.writeFile(tmpPath, JSON.stringify(data, null, 2), "utf-8");
    await fsp.rename(tmpPath, filePath);
  } catch (_err) {
    try {
      if (fs.existsSync(tmpPath)) await fsp.unlink(tmpPath);
    } catch (_e) {}
    await fsp.writeFile(filePath, JSON.stringify(data, null, 2), "utf-8");
  }
}

class BackupService {
  constructor(options = {}) {
    this._customUserDataDir = options.userDataDir || null;
    this._customDataDir = options.dataDir || null;
    this._customEnvPath = options.envPath || null;
    this._maxBackups = options.maxBackups || MAX_BACKUPS_TO_KEEP;
  }

  getUserDataDir() {
    return this._customUserDataDir || storagePaths.getUserDataDir();
  }

  getDataDir() {
    return this._customDataDir || storagePaths.getDataDir();
  }

  getEnvPath() {
    return this._customEnvPath || storagePaths.getEnvPath();
  }

  getBackupsRootDir() {
    return path.join(this.getUserDataDir(), "backups");
  }

  getUpdateStatePath() {
    return path.join(this.getUserDataDir(), UPDATE_STATE_FILENAME);
  }

  /**
   * Coleta todos os arquivos críticos do Zwei Chat Premium (.env + arquivos de data/)
   */
  getCriticalFileSpecs() {
    const specs = [];
    const envPath = this.getEnvPath();
    if (envPath && fs.existsSync(envPath)) {
      specs.push({
        key: "env",
        backupName: ".env",
        sourcePath: envPath,
        isJson: false,
      });
    }

    const dataDir = this.getDataDir();
    if (dataDir && fs.existsSync(dataDir)) {
      try {
        const entries = fs.readdirSync(dataDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          if (!/\.(json|db|sqlite|sqlite3)$/i.test(entry.name)) continue;
          specs.push({
            key: `data:${entry.name}`,
            backupName: `data__${entry.name}`,
            sourcePath: path.join(dataDir, entry.name),
            isJson: /\.json$/i.test(entry.name),
          });
        }
      } catch (err) {
        console.warn("⚠️ [BackupService] Aviso ao listar dataDir:", err.message);
      }
    }

    return specs;
  }

  /**
   * Cria um snapshot atômico com manifesto SHA-256 de todos os arquivos críticos
   */
  async createPreUpdateBackup(fromVersion = "unknown", toVersion = "unknown") {
    const backupsRoot = this.getBackupsRootDir();
    await fsp.mkdir(backupsRoot, { recursive: true });

    const safeFrom = String(fromVersion).replace(/[^a-zA-Z0-9._-]/g, "_");
    const safeTo = String(toVersion).replace(/[^a-zA-Z0-9._-]/g, "_");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const folderName = `pre-update-v${safeFrom}-to-v${safeTo}-${stamp}`;
    const tempDir = path.join(backupsRoot, `.tmp-${folderName}`);
    const finalDir = path.join(backupsRoot, folderName);

    await fsp.mkdir(tempDir, { recursive: true });

    try {
      const specs = this.getCriticalFileSpecs();
      const copiedFiles = [];

      for (const spec of specs) {
        if (!spec.sourcePath || !fs.existsSync(spec.sourcePath)) continue;

        const destPath = path.join(tempDir, spec.backupName);
        await fsp.copyFile(spec.sourcePath, destPath);
        const stat = await fsp.stat(destPath);
        const sha256 = await computeFileSha256(destPath);

        copiedFiles.push({
          key: spec.key,
          backupName: spec.backupName,
          originalPath: spec.sourcePath,
          isJson: Boolean(spec.isJson),
          size: stat.size,
          sha256,
        });
      }

      const manifest = {
        schemaVersion: 1,
        product: "zwei-chat-premium",
        fromVersion: String(fromVersion),
        toVersion: String(toVersion),
        createdAt: new Date().toISOString(),
        files: copiedFiles,
      };

      await writeJsonAtomic(path.join(tempDir, MANIFEST_FILENAME), manifest);
      await fsp.rename(tempDir, finalDir);

      await this.rotateOldBackups();

      console.log(
        `🛡️ [BackupService] Snapshot pré-atualização criado (${copiedFiles.length} arquivo(s)) em: ${finalDir}`
      );

      return {
        success: true,
        backupDir: finalDir,
        manifest,
      };
    } catch (err) {
      try {
        if (fs.existsSync(tempDir)) {
          await fsp.rm(tempDir, { recursive: true, force: true });
        }
      } catch (_cleanupErr) {}
      throw err;
    }
  }

  /**
   * Mantém apenas os N backups mais recentes
   */
  async rotateOldBackups() {
    const backupsRoot = this.getBackupsRootDir();
    if (!fs.existsSync(backupsRoot)) return;

    const entries = await fsp.readdir(backupsRoot, { withFileTypes: true });
    const dirs = entries
      .filter((e) => e.isDirectory() && e.name.startsWith("pre-update-"))
      .map((e) => {
        const fullPath = path.join(backupsRoot, e.name);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(fullPath).mtimeMs;
        } catch (_e) {}
        return { name: e.name, fullPath, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    const toDelete = dirs.slice(this._maxBackups);
    for (const old of toDelete) {
      try {
        await fsp.rm(old.fullPath, { recursive: true, force: true });
      } catch (err) {
        console.warn(`⚠️ [BackupService] Falha ao remover backup antigo ${old.name}:`, err.message);
      }
    }
  }

  /**
   * Valida integridade de arquivos JSON pós-update e restaura do último backup se algum estiver corrompido
   */
  async verifyAndRecoverOnBoot(currentVersion) {
    const state = this.readUpdateState();
    if (!state || !state.backupDir || !fs.existsSync(state.backupDir)) {
      return { checked: false, recoveredFiles: [] };
    }

    const manifestPath = path.join(state.backupDir, MANIFEST_FILENAME);
    if (!fs.existsSync(manifestPath)) {
      return { checked: false, recoveredFiles: [] };
    }

    const recoveredFiles = [];
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
      for (const fileEntry of manifest.files || []) {
        const backupFile = path.join(state.backupDir, fileEntry.backupName);
        if (!fs.existsSync(backupFile)) continue;

        let needsRestore = false;
        if (!fs.existsSync(fileEntry.originalPath)) {
          needsRestore = true;
        } else if (fileEntry.isJson) {
          try {
            JSON.parse(fs.readFileSync(fileEntry.originalPath, "utf-8"));
          } catch (_parseErr) {
            needsRestore = true;
          }
        }

        if (needsRestore) {
          const actualSha = await computeFileSha256(backupFile);
          if (actualSha === fileEntry.sha256) {
            await fsp.mkdir(path.dirname(fileEntry.originalPath), { recursive: true });
            await fsp.copyFile(backupFile, fileEntry.originalPath);
            recoveredFiles.push(fileEntry.key);
            console.warn(
              `♻️ [BackupService] Arquivo ${fileEntry.key} restaurado automaticamente a partir do backup validado por SHA-256.`
            );
          }
        }
      }

      if (recoveredFiles.length > 0 && state.toVersion === currentVersion) {
        this.writeUpdateState({
          ...state,
          recoveredFromBackup: true,
          recoveredFiles,
        });
      }
    } catch (err) {
      console.warn("⚠️ [BackupService] Aviso na verificação pós-update:", err.message);
    }

    return { checked: true, recoveredFiles };
  }

  writeUpdateState(stateObj) {
    writeJsonAtomicSync(this.getUpdateStatePath(), stateObj);
  }

  readUpdateState() {
    try {
      const statePath = this.getUpdateStatePath();
      if (!fs.existsSync(statePath)) return null;
      return JSON.parse(fs.readFileSync(statePath, "utf-8"));
    } catch (_err) {
      return null;
    }
  }

  /**
   * Retorna notificação pendente de boas-vindas pós-atualização se a versão atual
   * corresponde à versão alvo recém-instalada
   */
  getPendingPostUpdateNotice(currentVersion) {
    const state = this.readUpdateState();
    if (!state || state.acknowledged) return null;

    if (
      state.status === "installing" &&
      state.toVersion &&
      String(state.toVersion) === String(currentVersion)
    ) {
      return {
        fromVersion: state.fromVersion || null,
        toVersion: state.toVersion,
        releaseTitle: state.releaseTitle || `Zwei Chat Premium v${state.toVersion}`,
        recoveredFromBackup: Boolean(state.recoveredFromBackup),
        completedAt: new Date().toISOString(),
      };
    }

    return null;
  }

  acknowledgePostUpdateNotice() {
    const state = this.readUpdateState();
    if (!state) return;
    this.writeUpdateState({
      ...state,
      status: "completed",
      acknowledged: true,
      acknowledgedAt: new Date().toISOString(),
    });
  }
}

const backupService = new BackupService();

module.exports = backupService;
module.exports.BackupService = BackupService;
module.exports.computeFileSha256 = computeFileSha256;
