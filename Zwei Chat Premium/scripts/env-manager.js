// scripts/env-manager.js
// Gerenciador de Ambientes (Dev/Testes vs Produção) para Zwei Chat Premium

const fs = require("fs");
const path = require("path");

const rootDir = path.resolve(__dirname, "..");
const envFile = path.join(rootDir, ".env");
const devFile = path.join(rootDir, ".env.development");
const prodFile = path.join(rootDir, ".env.production");

function readEnvParams(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const content = fs.readFileSync(filePath, "utf-8");
  const params = {};
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf("=");
    if (idx !== -1) {
      const key = trimmed.slice(0, idx).trim();
      const val = trimmed.slice(idx + 1).trim();
      params[key] = val;
    }
  }
  return params;
}

function mask(str, visibleChars = 4) {
  if (!str) return "(não definido)";
  if (str.length <= visibleChars * 2) return str;
  return `${str.slice(0, visibleChars)}...${str.slice(-visibleChars)}`;
}

function printStatus() {
  const current = readEnvParams(envFile);
  const dev = readEnvParams(devFile);
  const prod = readEnvParams(prodFile);

  console.log("\n========================================================");
  console.log("   ZWEI CHAT PREMIUM - STATUS DO AMBIENTE ATIVO");
  console.log("========================================================");

  if (!current) {
    console.log("⚠️  Nenhum arquivo .env ativo encontrado!");
    console.log("👉 Execute 'npm run env:dev' ou 'npm run env:prod' para ativar.");
    console.log("========================================================\n");
    return;
  }

  let identified = "CUSTOMIZADO / MANUAL";
  if (dev && current.META_PHONE_NUMBER_ID === dev.META_PHONE_NUMBER_ID) {
    identified = "DESENVOLVIMENTO / TESTES (App Developer 984356641342628)";
  } else if (prod && current.META_PHONE_NUMBER_ID === prod.META_PHONE_NUMBER_ID) {
    identified = "PRODUÇÃO (App Oficial 1824502742321385)";
  }

  let appName = "Desconhecido";
  if (current.META_APP_ID === "984356641342628") {
    appName = "Zwei chat developer (Testes)";
  } else if (current.META_APP_ID === "1824502742321385") {
    appName = "Zwei Chat Oficial (Produção/Embedded Signup)";
  }

  console.log(`📌 Perfil Ativo:       ${identified}`);
  console.log(`🌐 NODE_ENV:           ${current.NODE_ENV || "development"}`);
  console.log(`📱 Phone Number ID:    ${current.META_PHONE_NUMBER_ID || "(vazio)"}`);
  console.log(`🏢 WABA ID:            ${current.META_WABA_ID || "(vazio)"}`);
  console.log(`🆔 Meta App ID:        ${current.META_APP_ID || "(vazio)"} [${appName}]`);
  console.log(`🔑 Access Token:       ${mask(current.META_ACCESS_TOKEN, 6)}`);
  console.log(`🛡️ Verify Token:       ${mask(current.META_VERIFY_TOKEN, 4)}`);
  console.log(`🔥 Firebase Project:   ${current.FIREBASE_PROJECT_ID || "(não configurado)"}`);
  console.log("========================================================\n");
}

function switchEnv(target) {
  let sourceFile = null;
  let label = "";

  if (target === "dev" || target === "test" || target === "development") {
    sourceFile = devFile;
    label = "DESENVOLVIMENTO / TESTES (.env.development)";
  } else if (target === "prod" || target === "production") {
    sourceFile = prodFile;
    label = "PRODUÇÃO (.env.production)";
  } else {
    console.error(`\n❌ Comando inválido: "${target}"`);
    console.log("Uso:");
    console.log("  node scripts/env-manager.js dev     # Ativa ambiente de testes");
    console.log("  node scripts/env-manager.js prod    # Ativa ambiente de produção");
    console.log("  node scripts/env-manager.js status  # Exibe ambiente atual\n");
    process.exit(1);
  }

  if (!fs.existsSync(sourceFile)) {
    console.error(`\n❌ Arquivo de origem não encontrado: ${sourceFile}`);
    console.error("Crie o arquivo antes de alternar o ambiente.\n");
    process.exit(1);
  }

  const resetCredentials = process.argv.includes("--reset");
  const currentParams = readEnvParams(envFile) || {};
  const targetParams = readEnvParams(sourceFile) || {};

  // Preserva credenciais da conta conectada se o ambiente de destino usar o mesmo META_APP_ID
  // (evita que 'npm run start:prod' ou 'npm run env:prod' apague o número vinculado)
  const sameAppId =
    currentParams.META_APP_ID &&
    targetParams.META_APP_ID &&
    currentParams.META_APP_ID === targetParams.META_APP_ID;

  const preservedKeys = ["META_PHONE_NUMBER_ID", "META_WABA_ID", "META_ACCESS_TOKEN"];
  let preservedCount = 0;

  let content = fs.readFileSync(sourceFile, "utf-8");

  if (!resetCredentials && sameAppId) {
    const lines = content.split(/\r?\n/).map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) return line;
      const eqIdx = line.indexOf("=");
      if (eqIdx === -1) return line;
      const key = line.slice(0, eqIdx).trim();
      const targetVal = line.slice(eqIdx + 1).trim();

      if (preservedKeys.includes(key) && !targetVal && currentParams[key]) {
        preservedCount++;
        return `${key}=${currentParams[key]}`;
      }
      return line;
    });
    content = lines.join("\n");
  }

  const banner = `# ===================================================\n# AMBIENTE ATIVO: ${label.toUpperCase()}\n# Alternado via scripts/env-manager.js em ${new Date().toLocaleString("pt-BR")}\n# ===================================================\n\n`;

  fs.writeFileSync(envFile, banner + content, "utf-8");

  console.log(`\n✅ Ambiente alterado com sucesso para: [${label}]!`);
  if (preservedCount > 0) {
    console.log(`🔒 ${preservedCount} credencial(is) da conta conectada preservada(s) (use --reset para limpar).`);
  }
  console.log(`📄 Arquivo ativo: ${envFile}`);
  printStatus();
}

// CLI handler
const action = (process.argv[2] || "status").toLowerCase();

if (action === "status") {
  printStatus();
} else {
  switchEnv(action);
}
