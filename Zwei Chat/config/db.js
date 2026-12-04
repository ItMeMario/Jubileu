// config/db.js
const sqlite3 = require("sqlite3").verbose();
const { DATABASE_PATH } = require("./initialize");

console.log("📂 db.js - Conectando ao banco de dados em:", DATABASE_PATH);

let isClosed = false;

const db = new sqlite3.Database(DATABASE_PATH, (err) => {
  if (err) {
    console.error("❌ Erro ao conectar ao banco:", err.message);
  } else {
    db.serialize(() => {
      db.run("PRAGMA journal_mode = WAL;");
      db.run("PRAGMA busy_timeout = 15000;");
    });
    console.log("✅ Conectado ao banco de dados SQLite (Zwei Chat).");
  }
});

/**
 * Executa checkpoint completo do WAL (TRUNCATE) para consolidar todas as transações
 * no arquivo principal system.db antes de backups ou encerramento para atualização.
 */
db.checkpointWal = function checkpointWal(mode = "TRUNCATE") {
  return new Promise((resolve, reject) => {
    if (isClosed) {
      return resolve({ skipped: true, reason: "DB_ALREADY_CLOSED" });
    }
    const safeMode = ["PASSIVE", "FULL", "RESTART", "TRUNCATE"].includes(mode)
      ? mode
      : "TRUNCATE";
    db.get(`PRAGMA wal_checkpoint(${safeMode});`, [], (err, row) => {
      if (err) {
        console.warn(`⚠️ Falha ao executar WAL checkpoint (${safeMode}):`, err.message);
        return reject(err);
      }
      console.log(`💾 WAL checkpoint (${safeMode}) concluído:`, row || "ok");
      resolve({ skipped: false, result: row });
    });
  });
};

/**
 * Executa PRAGMA integrity_check na conexão ativa
 */
db.verifyIntegrity = function verifyIntegrity() {
  return new Promise((resolve, reject) => {
    if (isClosed) {
      return resolve({ ok: true, skipped: true });
    }
    db.all("PRAGMA integrity_check;", [], (err, rows) => {
      if (err) return reject(err);
      const ok =
        Array.isArray(rows) &&
        rows.length === 1 &&
        rows[0] &&
        typeof rows[0].integrity_check === "string" &&
        rows[0].integrity_check.toLowerCase() === "ok";
      resolve({ ok, details: Array.isArray(rows) ? rows.map((r) => r.integrity_check) : [] });
    });
  });
};

/**
 * Consolida o WAL, verifica integridade e fecha a conexão SQLite de forma segura e idempotente.
 * Fundamental antes de backups pré-atualização e antes de chamar autoUpdater.quitAndInstall().
 */
db.checkpointAndClose = async function checkpointAndClose(timeoutMs = 5000) {
  if (isClosed) {
    return { success: true, alreadyClosed: true };
  }

  try {
    await db.checkpointWal("TRUNCATE").catch((err) => {
      console.warn("⚠️ Aviso no WAL checkpoint durante fechamento:", err.message);
    });

    const integrity = await db.verifyIntegrity().catch((err) => ({
      ok: false,
      details: [err.message],
    }));

    if (!integrity.ok) {
      console.warn("⚠️ Integridade SQLite retornou alerta antes do fechamento:", integrity.details);
    }

    await new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          console.warn("⚠️ Timeout ao aguardar db.close(). Prosseguindo com encerramento.");
          resolve();
        }
      }, timeoutMs);

      db.close((closeErr) => {
        clearTimeout(timer);
        if (closeErr) {
          console.warn("⚠️ Aviso ao fechar conexão SQLite:", closeErr.message);
        } else {
          isClosed = true;
          console.log("✅ Conexão SQLite (Zwei Chat) fechada com segurança.");
        }
        if (!settled) {
          settled = true;
          resolve();
        }
      });
    });

    return { success: true, integrity };
  } catch (error) {
    console.error("❌ Erro durante checkpointAndClose do SQLite:", error.message);
    return { success: false, error: error.message };
  }
};

module.exports = db;
