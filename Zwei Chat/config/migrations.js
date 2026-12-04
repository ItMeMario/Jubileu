// config/migrations.js
/**
 * Motor de migrações versionadas do SQLite (Zwei Chat).
 * Utiliza PRAGMA user_version nativo do SQLite para rastrear a versão do schema
 * e executa cada migração dentro de uma transação atômica (BEGIN IMMEDIATE ... COMMIT).
 *
 * Baseline v1: schema inicial já criado em config/initialize.js
 * (config, flows, instances, dee_jay_instances, dee_jay_messages,
 *  drone_instances, drone_messages, drone_clients).
 */

const LATEST_SCHEMA_VERSION = 1;

/**
 * Helpers promisificados para executar comandos SQL dentro de uma conexão sqlite3
 */
function dbRun(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) reject(err);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}

function dbGet(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
}

function dbAll(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows || []);
    });
  });
}

/**
 * Lista ordenada de migrações incrementais.
 * Para adicionar uma nova alteração de schema em versões futuras do Zwei Chat:
 *   1. Incremente LATEST_SCHEMA_VERSION
 *   2. Adicione um objeto { version: N, description: "...", async up(helpers) { ... } }
 *      usando helpers.run / helpers.get / helpers.all.
 *   3. Nunca altere migrações já publicadas; sempre adicione uma nova versão.
 */
const MIGRATIONS = [
  {
    version: 1,
    description: "Baseline inicial do schema Zwei Chat (tabelas base verificadas)",
    async up({ run }) {
      // Registra metadados úteis na tabela config sem sobrescrever nada existente
      await run(
        "INSERT OR IGNORE INTO config (key, value) VALUES (?, ?)",
        ["schema_initialized_at", new Date().toISOString()]
      );
    },
  },
];

/**
 * Lê o PRAGMA user_version atual do banco SQLite
 */
async function getCurrentSchemaVersion(db) {
  const row = await dbGet(db, "PRAGMA user_version;");
  return row && typeof row.user_version === "number" ? row.user_version : 0;
}

/**
 * Verifica integridade do banco SQLite usando PRAGMA integrity_check
 */
async function checkIntegrity(db) {
  const rows = await dbAll(db, "PRAGMA integrity_check;");
  const isOk =
    rows.length === 1 &&
    rows[0] &&
    typeof rows[0].integrity_check === "string" &&
    rows[0].integrity_check.toLowerCase() === "ok";

  return {
    ok: isOk,
    details: rows.map((r) => r.integrity_check),
  };
}

/**
 * Executa todas as migrações pendentes de forma sequencial e atômica.
 * Aceita lista customizada de migrações e callback onBeforeMigrate (ex.: backup)
 * para suportar tanto produção quanto testes automatizados.
 */
async function runMigrations(db, options = {}) {
  const migrations = Array.isArray(options.migrations) ? options.migrations : MIGRATIONS;
  const onBeforeMigrate = typeof options.onBeforeMigrate === "function" ? options.onBeforeMigrate : null;

  const currentVersion = await getCurrentSchemaVersion(db);
  const pending = migrations
    .filter((m) => m.version > currentVersion)
    .sort((a, b) => a.version - b.version);

  if (pending.length === 0) {
    return {
      previousVersion: currentVersion,
      currentVersion,
      applied: [],
    };
  }

  const targetVersion = pending[pending.length - 1].version;

  // Se já existe um schema anterior (v >= 1), dispara callback de backup pré-migração
  if (currentVersion >= 1 && onBeforeMigrate) {
    await onBeforeMigrate({ fromSchema: currentVersion, toSchema: targetVersion });
  }

  const helpers = {
    run: (sql, params) => dbRun(db, sql, params),
    get: (sql, params) => dbGet(db, sql, params),
    all: (sql, params) => dbAll(db, sql, params),
  };

  const applied = [];

  for (const migration of pending) {
    console.log(`🛠️ Executando migração SQLite v${migration.version}: ${migration.description}`);

    await dbRun(db, "BEGIN IMMEDIATE TRANSACTION;");
    try {
      await migration.up(helpers);
      await dbRun(db, `PRAGMA user_version = ${Number(migration.version)};`);
      await dbRun(db, "COMMIT;");
      applied.push({
        version: migration.version,
        description: migration.description,
      });
      console.log(`✅ Migração SQLite v${migration.version} concluída.`);
    } catch (error) {
      try {
        await dbRun(db, "ROLLBACK;");
      } catch (rollbackErr) {
        console.error("⚠️ Erro ao executar ROLLBACK da migração:", rollbackErr.message);
      }
      console.error(`❌ Falha na migração SQLite v${migration.version}:`, error.message);
      error.migrationVersion = migration.version;
      throw error;
    }
  }

  return {
    previousVersion: currentVersion,
    currentVersion: targetVersion,
    applied,
  };
}

module.exports = {
  LATEST_SCHEMA_VERSION,
  MIGRATIONS,
  getCurrentSchemaVersion,
  checkIntegrity,
  runMigrations,
  dbRun,
  dbGet,
  dbAll,
};
