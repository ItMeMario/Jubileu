// tests/updater.test.js
/**
 * Suíte de testes automatizados do Sistema de Atualização em 1 Clique (Zwei Chat).
 * Valida:
 *  - Comparação SemVer e avaliação da política em nuvem (opcional, obrigatória, minVersion, kill-switch)
 *  - Tradução amigável de erros em PT-BR
 *  - Motor de migrações versionadas SQLite (upgrade atômico e rollback automático em erro)
 *  - Backup atômico pré-atualização com WAL checkpoint, manifesto SHA-256, rotação e auto-recuperação
 *  - Guardrails anti-perda-de-dados da CLI de publicação (scripts/publishRelease.js)
 */

const assert = require("assert");
const fs = require("fs");
const fsp = fs.promises;
const os = require("os");
const path = require("path");
const sqlite3 = require("sqlite3").verbose();

const {
  compareSemver,
  evaluateCloudPolicy,
  formatFriendlyUpdateError,
} = require("../services/updateService");
const {
  runMigrations,
  getCurrentSchemaVersion,
  checkIntegrity,
  dbRun,
  dbAll,
} = require("../config/migrations");
const {
  BackupService,
  checkSqliteFileIntegrity,
} = require("../services/backupService");
const {
  validatePackageInvariants,
  bumpSemver,
  parseLatestYml,
} = require("../scripts/publishRelease");

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ❌ ${name}`);
    console.error(`     ${err.stack || err.message}`);
  }
}

function openTempDb(dbPath) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(dbPath, (err) => {
      if (err) reject(err);
      else resolve(db);
    });
  });
}

function closeTempDb(db) {
  return new Promise((resolve, reject) => {
    db.close((err) => (err ? reject(err) : resolve()));
  });
}

async function runSuite() {
  console.log("\n🧪 Executando suíte de testes do Sistema de Atualização (Zwei Chat)...\n");

  // 1. Testes SemVer e Política de Nuvem
  console.log("📦 1. SemVer & Política de Nuvem (Firestore)");

  await test("compareSemver compara versões corretamente (incluindo 1.10.0 > 1.2.0 e prerelease)", () => {
    assert.strictEqual(compareSemver("1.1.0", "1.0.0"), 1);
    assert.strictEqual(compareSemver("1.0.0", "1.1.0"), -1);
    assert.strictEqual(compareSemver("v1.2.3", "1.2.3"), 0);
    assert.strictEqual(compareSemver("1.10.0", "1.2.0"), 1);
    assert.strictEqual(compareSemver("2.0.0", "1.9.9"), 1);
    assert.strictEqual(compareSemver("1.2.0", "1.2.0-beta.1"), 1);
    assert.strictEqual(compareSemver("1.2.0-beta.2", "1.2.0-beta.1"), 1);
  });

  await test("evaluateCloudPolicy detecta atualização opcional corretamente", () => {
    const res = evaluateCloudPolicy("1.0.0", {
      enabled: true,
      latestVersion: "1.1.0",
      minRequiredVersion: "1.0.0",
      mandatory: false,
      releaseTitle: "Versão 1.1",
      releaseNotes: ["Novidade 1", "Novidade 2"],
    });
    assert.strictEqual(res.enabled, true);
    assert.strictEqual(res.updateAvailable, true);
    assert.strictEqual(res.mandatory, false);
    assert.strictEqual(res.latestVersion, "1.1.0");
    assert.strictEqual(res.releaseNotes.length, 2);
  });

  await test("evaluateCloudPolicy ativa modo obrigatório via minRequiredVersion", () => {
    const res = evaluateCloudPolicy("1.0.0", {
      enabled: true,
      latestVersion: "1.2.0",
      minRequiredVersion: "1.1.0",
      mandatory: false,
    });
    assert.strictEqual(res.updateAvailable, true);
    assert.strictEqual(res.mandatory, true);
    assert.strictEqual(res.belowMinRequired, true);
  });

  await test("evaluateCloudPolicy ativa modo obrigatório via flag mandatory=true", () => {
    const res = evaluateCloudPolicy("1.1.0", {
      enabled: true,
      latestVersion: "1.1.1",
      minRequiredVersion: "1.0.0",
      mandatory: true,
    });
    assert.strictEqual(res.updateAvailable, true);
    assert.strictEqual(res.mandatory, true);
  });

  await test("evaluateCloudPolicy respeita KILL-SWITCH (enabled=false) mesmo se mandatory=true", () => {
    const res = evaluateCloudPolicy("1.0.0", {
      enabled: false,
      latestVersion: "9.9.9",
      minRequiredVersion: "9.9.9",
      mandatory: true,
    });
    assert.strictEqual(res.enabled, false);
    assert.strictEqual(res.updateAvailable, false);
    assert.strictEqual(res.mandatory, false);
    assert.strictEqual(res.reason, "DISABLED_BY_KILL_SWITCH");
  });

  await test("evaluateCloudPolicy indica em dia quando currentVersion >= latestVersion", () => {
    const res = evaluateCloudPolicy("1.2.0", {
      enabled: true,
      latestVersion: "1.2.0",
      minRequiredVersion: "1.0.0",
      mandatory: true,
    });
    assert.strictEqual(res.updateAvailable, false);
    assert.strictEqual(res.mandatory, false);
  });

  await test("formatFriendlyUpdateError traduz erros técnicos em mensagens amigáveis PT-BR", () => {
    assert.strictEqual(formatFriendlyUpdateError(new Error("getaddrinfo ENOTFOUND github.com")).code, "NO_INTERNET");
    assert.strictEqual(formatFriendlyUpdateError(new Error("sha512 checksum mismatch")).code, "CHECKSUM_MISMATCH");
    assert.strictEqual(formatFriendlyUpdateError(new Error("ENOSPC no space left")).code, "DISK_FULL");
    assert.strictEqual(formatFriendlyUpdateError(new Error("Download cancelled")).cancelled, true);
  });

  // 2. Testes de Migrações SQLite
  console.log("\n🗄️  2. Migrações Versionadas SQLite");

  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "zwei-updater-test-"));

  try {
    await test("runMigrations aplica v1 -> v2 em transação e faz ROLLBACK atômico se v3 falhar", async () => {
      const dbPath = path.join(tempRoot, "migrations.db");
      const db = await openTempDb(dbPath);

      await dbRun(db, "CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);");
      await dbRun(db, "CREATE TABLE flows (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);");
      await dbRun(db, "INSERT INTO flows (name) VALUES ('Fluxo Cliente Original');");

      // Baseline v1
      const r1 = await runMigrations(db);
      assert.strictEqual(r1.currentVersion, 1);
      assert.strictEqual(await getCurrentSchemaVersion(db), 1);

      // Migração v2 com callback de backup pré-migração
      let preMigrateCalled = false;
      const r2 = await runMigrations(db, {
        migrations: [
          {
            version: 2,
            description: "Adiciona coluna tags em flows",
            async up({ run }) {
              await run("ALTER TABLE flows ADD COLUMN tags TEXT DEFAULT '';");
              await run("UPDATE flows SET tags = 'preservado' WHERE name = 'Fluxo Cliente Original';");
            },
          },
        ],
        onBeforeMigrate: async ({ fromSchema, toSchema }) => {
          preMigrateCalled = true;
          assert.strictEqual(fromSchema, 1);
          assert.strictEqual(toSchema, 2);
        },
      });
      assert.strictEqual(preMigrateCalled, true);
      assert.strictEqual(r2.currentVersion, 2);

      const rowsAfterV2 = await dbAll(db, "SELECT name, tags FROM flows;");
      assert.strictEqual(rowsAfterV2.length, 1);
      assert.strictEqual(rowsAfterV2[0].tags, "preservado");

      // Migração v3 propositalmente com erro após INSERT -> deve fazer ROLLBACK total
      let threw = false;
      try {
        await runMigrations(db, {
          migrations: [
            {
              version: 3,
              description: "Migração falha simulada",
              async up({ run }) {
                await run("INSERT INTO flows (name, tags) VALUES ('NaoPodePersistir', 'erro');");
                await run("SQL_INVALIDO_PROPOSITAL !!!;");
              },
            },
          ],
        });
      } catch (e) {
        threw = true;
      }
      assert.strictEqual(threw, true, "Migração inválida deveria lançar erro");
      assert.strictEqual(await getCurrentSchemaVersion(db), 2, "user_version deve permanecer 2 após rollback");

      const rowsAfterRollback = await dbAll(db, "SELECT * FROM flows;");
      assert.strictEqual(rowsAfterRollback.length, 1, "INSERT parcial deve ter sido revertido pelo ROLLBACK");

      const integrity = await checkIntegrity(db);
      assert.strictEqual(integrity.ok, true);

      await closeTempDb(db);
    });

    // 3. Testes de Backup Atômico, Rotação e Auto-Recuperação Pós-Update
    console.log("\n🛡️  3. Backup Atômico, Rotação e Auto-Recuperação Pós-Update");

    await test("createPreUpdateBackup + corrupção simulada + verifyAndRecoverOnStartup restaura 100% dos dados", async () => {
      const userDataDir = path.join(tempRoot, "userdata-recovery");
      const dbDir = path.join(userDataDir, "data", "database");
      const dbPath = path.join(dbDir, "system.db");
      await fsp.mkdir(dbDir, { recursive: true });

      // Cria banco em modo WAL com dados reais de cliente
      const db = await openTempDb(dbPath);
      await dbRun(db, "PRAGMA journal_mode = WAL;");
      await dbRun(db, "CREATE TABLE flows (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);");
      await dbRun(db, "CREATE TABLE drone_clients (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, tel TEXT);");
      await dbRun(db, "INSERT INTO flows (name) VALUES ('Atendimento VIP');");
      await dbRun(db, "INSERT INTO drone_clients (name, tel) VALUES ('Maria', '5511999998888');");
      // Checkpoint WAL antes de fechar (mesmo fluxo do AppLifecycle.prepareForUpdate)
      await dbRun(db, "PRAGMA wal_checkpoint(TRUNCATE);");
      await closeTempDb(db);

      // Cria configs JSON do cliente
      await fsp.writeFile(
        path.join(userDataDir, "deeJayConfig.json"),
        JSON.stringify({ minIntervalMinutes: 2, maxIntervalMinutes: 7 }),
        "utf-8"
      );
      await fsp.writeFile(
        path.join(userDataDir, "droneConfig.json"),
        JSON.stringify({ batchSize: 150, addCountryPrefix: true }),
        "utf-8"
      );

      const backupSvc = new BackupService({
        userDataDir,
        databasePath: dbPath,
        firebaseConfigPath: path.join(userDataDir, "data", "firebase-config.json"),
        maxBackups: 3,
      });

      const snap = await backupSvc.createPreUpdateBackup("1.0.0", "1.1.0");
      assert.strictEqual(snap.success, true);
      assert.ok(fs.existsSync(path.join(snap.backupDir, "manifest.json")));

      const verifyRes = await backupSvc.verifyBackupDir(snap.backupDir);
      assert.strictEqual(verifyRes.valid, true);
      assert.strictEqual(verifyRes.manifest.files.length, 3); // system.db + deeJayConfig + droneConfig

      // Grava marcador de atualização em andamento
      backupSvc.writeUpdateState({
        status: "installing",
        fromVersion: "1.0.0",
        toVersion: "1.1.0",
        backupDir: snap.backupDir,
        releaseTitle: "Zwei Chat v1.1.0",
        releaseNotes: ["Atualização 1 clique"],
      });

      // SIMULA CORRUPÇÃO CATASTRÓFICA DO BANCO DURANTE QUEDA DE ENERGIA!
      await fsp.writeFile(dbPath, Buffer.from("CORRUPTED_BYTES_0000_NOT_A_VALID_SQLITE_FILE"));
      const corruptCheck = await checkSqliteFileIntegrity(dbPath);
      assert.strictEqual(corruptCheck.ok, false, "Banco corrompido deve falhar na verificação");

      // Boot da v1.1.0 dispara auto-recuperação!
      const startupRes = await backupSvc.verifyAndRecoverOnStartup("1.1.0");
      assert.strictEqual(startupRes.recovered, true, "Auto-recuperação deve restaurar o banco automaticamente");

      // Confirma que 100% dos registros foram restaurados
      const restoredCheck = await checkSqliteFileIntegrity(dbPath);
      assert.strictEqual(restoredCheck.ok, true);

      const restoredDb = await openTempDb(dbPath);
      const flows = await dbAll(restoredDb, "SELECT name FROM flows;");
      const clients = await dbAll(restoredDb, "SELECT name, tel FROM drone_clients;");
      await closeTempDb(restoredDb);

      assert.strictEqual(flows.length, 1);
      assert.strictEqual(flows[0].name, "Atendimento VIP");
      assert.strictEqual(clients.length, 1);
      assert.strictEqual(clients[0].tel, "5511999998888");

      // Confirma toast pós-atualização pendente e reconhecimento (ack)
      const notice = backupSvc.getPendingPostUpdateNotice("1.1.0");
      assert.ok(notice, "Deve haver aviso pós-atualização pendente");
      assert.strictEqual(notice.toVersion, "1.1.0");
      assert.strictEqual(notice.recoveredFromBackup, true);

      backupSvc.acknowledgePostUpdateNotice();
      assert.strictEqual(backupSvc.getPendingPostUpdateNotice("1.1.0"), null);
    });

    await test("pruneOldBackups mantém apenas os 3 snapshots mais recentes", async () => {
      const userDataDir = path.join(tempRoot, "userdata-rotation");
      const dbDir = path.join(userDataDir, "data", "database");
      const dbPath = path.join(dbDir, "system.db");
      await fsp.mkdir(dbDir, { recursive: true });

      const db = await openTempDb(dbPath);
      await dbRun(db, "CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);");
      await closeTempDb(db);

      const backupSvc = new BackupService({
        userDataDir,
        databasePath: dbPath,
        firebaseConfigPath: path.join(userDataDir, "data", "firebase-config.json"),
        maxBackups: 3,
      });

      for (let i = 1; i <= 5; i++) {
        await backupSvc.createPreUpdateBackup(`1.0.${i - 1}`, `1.0.${i}`);
        await new Promise((r) => setTimeout(r, 25));
      }

      const entries = (await fsp.readdir(backupSvc.getBackupsRootDir(), { withFileTypes: true })).filter(
        (e) => e.isDirectory() && e.name.startsWith("pre-update-")
      );
      assert.strictEqual(entries.length, 3, `Esperados 3 backups após rotação, encontrados ${entries.length}`);
    });

    await test("verifyAndRecoverOnStartup limpa marcador caso usuário cancele UAC e reabra versão antiga", async () => {
      const userDataDir = path.join(tempRoot, "userdata-cancel");
      const dbDir = path.join(userDataDir, "data", "database");
      const dbPath = path.join(dbDir, "system.db");
      await fsp.mkdir(dbDir, { recursive: true });

      const db = await openTempDb(dbPath);
      await dbRun(db, "CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);");
      await closeTempDb(db);

      const backupSvc = new BackupService({ userDataDir, databasePath: dbPath });
      backupSvc.writeUpdateState({
        status: "installing",
        fromVersion: "1.0.0",
        toVersion: "1.1.0",
      });

      const res = await backupSvc.verifyAndRecoverOnStartup("1.0.0");
      assert.strictEqual(res.updateState.status, "not_applied");
      assert.strictEqual(backupSvc.getPendingPostUpdateNotice("1.0.0"), null);
    });

    // 4. Testes da CLI de Publicação e Guardrails do package.json
    console.log("\n🚀 4. CLI de Publicação & Invariantes do package.json");

    await test("package.json real do Zwei Chat passa 100% nas invariantes anti-perda-de-dados", () => {
      const realPkg = JSON.parse(
        fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf-8")
      );
      const check = validatePackageInvariants(realPkg);
      assert.strictEqual(check.valid, true, `Erros inesperados: ${check.errors.join("; ")}`);
      assert.strictEqual(check.publishConfig.owner, "ItMeMario");
      assert.strictEqual(check.publishConfig.repo, "zwei-chat-releases");
    });

    await test("validatePackageInvariants bloqueia alteração acidental de name, appId ou deleteAppDataOnUninstall", () => {
      const realPkg = JSON.parse(
        fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf-8")
      );
      const tampered = JSON.parse(JSON.stringify(realPkg));
      tampered.name = "outro-nome";
      tampered.build.nsis.deleteAppDataOnUninstall = true;

      const check = validatePackageInvariants(tampered);
      assert.strictEqual(check.valid, false);
      assert.ok(check.errors.length >= 2);
    });

    await test("bumpSemver e parseLatestYml funcionam corretamente", () => {
      assert.strictEqual(bumpSemver("1.0.0", "patch"), "1.0.1");
      assert.strictEqual(bumpSemver("1.0.4", "minor"), "1.1.0");
      assert.strictEqual(bumpSemver("1.4.2", "major"), "2.0.0");

      const sampleYml = [
        "version: 1.1.0",
        "files:",
        "  - url: zwei-chat-setup-1.1.0.exe",
        "    sha512: ABC123==",
        "    size: 123456",
        "path: zwei-chat-setup-1.1.0.exe",
        "sha512: ABC123==",
        "releaseDate: '2026-12-03T00:00:00.000Z'",
      ].join("\n");
      const parsed = parseLatestYml(sampleYml);
      assert.strictEqual(parsed.version, "1.1.0");
      assert.strictEqual(parsed.sha512, "ABC123==");
      assert.strictEqual(parsed.filePath, "zwei-chat-setup-1.1.0.exe");
    });
  } finally {
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }

  console.log("\n========================================================");
  console.log(`📊 Resultado: ${passed} passou(ram), ${failed} falhou(aram).`);
  console.log("========================================================\n");

  if (failed > 0) {
    process.exit(1);
  }
}

runSuite().catch((err) => {
  console.error("Erro fatal na suíte de testes:", err);
  process.exit(1);
});
