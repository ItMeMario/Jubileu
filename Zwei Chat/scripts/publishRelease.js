// scripts/publishRelease.js
/**
 * CLI de Publicação Automatizada em Nuvem do Zwei Chat (1 Comando).
 *
 * Fluxo atômico seguro:
 *   1. Valida invariantes anti-perda-de-dados em package.json (name, appId, productName, NSIS)
 *   2. Aplica bump de versão opcional (--bump patch|minor|major ou --version X.Y.Z)
 *   3. Executa build Windows (electron-builder --win --publish never)
 *   4. Valida existência dos 3 artefatos (latest.yml, .exe, .blockmap) e confere SHA-512 real
 *   5. Cria release como DRAFT no GitHub Releases (ItMeMario/zwei-chat-releases), sobe os 3 arquivos e publica
 *   6. Confirma HTTP 200 do latest.yml publicado na CDN do GitHub
 *   7. Atualiza Cloud Firestore (app_config/updates + histórico app_releases/{version}) -> Push em tempo real!
 *
 * Exemplos de uso:
 *   npm run release -- --bump minor --title "Novo Sistema de Atualização" --notes "Atualização em 1 clique;Backup automático"
 *   npm run release -- --version 1.1.1 --mandatory --min-version 1.1.1 --notes "Correção urgente do WhatsApp Web"
 *   npm run release -- --dry-run
 *   npm run release:status
 *   npm run release:rollback                (Kill-switch imediato: enabled = false)
 *   npm run release:rollback -- --to 1.1.0  (Volta nuvem para uma versão anterior do histórico)
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");

const PROJECT_ROOT = path.resolve(__dirname, "..");
const PACKAGE_JSON_PATH = path.join(PROJECT_ROOT, "package.json");
const DIST_DIR = path.join(PROJECT_ROOT, "dist");
const ENV_RELEASE_PATH = path.join(PROJECT_ROOT, ".env.release");

// Invariantes que NUNCA podem mudar sob pena de quebrar %APPDATA% ou upgrade in-place do NSIS
const REQUIRED_INVARIANTS = {
  name: "zwei-chat",
  appId: "com.itmemario.zweichat",
  productName: "Zwei Chat",
  oneClick: false,
  deleteAppDataOnUninstall: false,
};

// ============================================================================
// Utilitários de Env, Argumentos, SemVer e Checksums
// ============================================================================

function loadEnvReleaseFile() {
  if (!fs.existsSync(ENV_RELEASE_PATH)) return;
  const content = fs.readFileSync(ENV_RELEASE_PATH, "utf-8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let val = line.slice(eqIndex + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

function parseArgs(argv = process.argv.slice(2)) {
  const options = {
    mode: "publish", // publish | rollback | status
    bump: null, // patch | minor | major
    version: null,
    title: null,
    notes: [],
    mandatory: false,
    minVersion: null,
    channel: "stable",
    skipBuild: false,
    dryRun: false,
    rollbackTo: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--rollback") {
      options.mode = "rollback";
    } else if (arg === "--status") {
      options.mode = "status";
    } else if (arg === "--to") {
      options.rollbackTo = (argv[++i] || "").trim().replace(/^v/i, "");
    } else if (arg === "--bump" || arg === "-b") {
      options.bump = (argv[++i] || "").trim().toLowerCase();
    } else if (arg === "--version" || arg === "-v") {
      options.version = (argv[++i] || "").trim().replace(/^v/i, "");
    } else if (arg === "--title" || arg === "-t") {
      options.title = (argv[++i] || "").trim();
    } else if (arg === "--notes") {
      const raw = (argv[++i] || "").trim();
      if (raw) {
        raw
          .split(";")
          .map((s) => s.trim())
          .filter(Boolean)
          .forEach((s) => options.notes.push(s));
      }
    } else if (arg === "--note" || arg === "-n") {
      const item = (argv[++i] || "").trim();
      if (item) options.notes.push(item);
    } else if (arg === "--mandatory") {
      options.mandatory = true;
    } else if (arg === "--min-version") {
      options.minVersion = (argv[++i] || "").trim().replace(/^v/i, "");
    } else if (arg === "--channel") {
      options.channel = (argv[++i] || "stable").trim();
    } else if (arg === "--skip-build") {
      options.skipBuild = true;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    }
  }

  return options;
}

function isValidSemver(ver) {
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(String(ver || "").trim());
}

function bumpSemver(current, type) {
  const match = String(current || "").match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) {
    throw new Error(`Versão atual inválida em package.json: ${current}`);
  }
  let major = Number(match[1]);
  let minor = Number(match[2]);
  let patch = Number(match[3]);

  if (type === "major") {
    major += 1;
    minor = 0;
    patch = 0;
  } else if (type === "minor") {
    minor += 1;
    patch = 0;
  } else if (type === "patch") {
    patch += 1;
  } else {
    throw new Error(`Tipo de bump inválido: "${type}". Use patch, minor ou major.`);
  }
  return `${major}.${minor}.${patch}`;
}

function computeFileSha512Base64(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha512");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("base64")));
    stream.on("error", reject);
  });
}

/**
 * Valida todas as invariantes críticas do package.json que protegem os dados dos clientes
 */
function validatePackageInvariants(pkg) {
  const errors = [];

  if (pkg.name !== REQUIRED_INVARIANTS.name) {
    errors.push(`package.json "name" deve ser "${REQUIRED_INVARIANTS.name}" (atual: "${pkg.name}") — alterar muda %APPDATA%!`);
  }
  if (!pkg.build || pkg.build.appId !== REQUIRED_INVARIANTS.appId) {
    errors.push(`build.appId deve ser "${REQUIRED_INVARIANTS.appId}" — alterar quebra o upgrade NSIS in-place!`);
  }
  if (!pkg.build || pkg.build.productName !== REQUIRED_INVARIANTS.productName) {
    errors.push(`build.productName deve ser "${REQUIRED_INVARIANTS.productName}"!`);
  }
  if (!pkg.build || !pkg.build.nsis || pkg.build.nsis.oneClick !== REQUIRED_INVARIANTS.oneClick) {
    errors.push(`build.nsis.oneClick deve permanecer false para compatibilidade com instalações v1.0.0!`);
  }
  if (
    !pkg.build ||
    !pkg.build.nsis ||
    pkg.build.nsis.deleteAppDataOnUninstall !== REQUIRED_INVARIANTS.deleteAppDataOnUninstall
  ) {
    errors.push(`build.nsis.deleteAppDataOnUninstall DEVE ser false para proteger dados dos clientes!`);
  }

  const publishEntry =
    pkg.build && Array.isArray(pkg.build.publish) ? pkg.build.publish[0] : pkg.build && pkg.build.publish;
  if (!publishEntry || publishEntry.provider !== "github" || !publishEntry.owner || !publishEntry.repo) {
    errors.push(`build.publish deve estar configurado com provider "github", owner e repo.`);
  }

  return {
    valid: errors.length === 0,
    errors,
    publishConfig: publishEntry || null,
  };
}

/**
 * Extrai sha512 e version de dist/latest.yml sem depender de parser YAML externo
 */
function parseLatestYml(content) {
  const versionMatch = content.match(/^version:\s*['"]?([^\s'"]+)['"]?/m);
  const shaMatch = content.match(/^sha512:\s*['"]?([^\s'"]+)['"]?/m);
  const pathMatch = content.match(/^path:\s*['"]?([^\r\n'"]+)['"]?/m);
  return {
    version: versionMatch ? versionMatch[1].trim() : null,
    sha512: shaMatch ? shaMatch[1].trim() : null,
    filePath: pathMatch ? pathMatch[1].trim() : null,
  };
}

// ============================================================================
// Firebase Admin SDK (mesmo padrão de scripts/generateLicenses.js)
// ============================================================================

function getAdminFirestore() {
  const candidates = [
    path.join(__dirname, "serviceAccountKey.json"),
    path.join(PROJECT_ROOT, "serviceAccountKey.json"),
    path.join(PROJECT_ROOT, "data", "serviceAccountKey.json"),
  ];
  const keyPath = candidates.find((p) => fs.existsSync(p));
  if (!keyPath) {
    throw new Error(
      "Arquivo 'serviceAccountKey.json' não encontrado em 'Zwei Chat/'. Baixe a chave de serviço no Firebase Console."
    );
  }

  const { initializeApp, cert, getApps } = require("firebase-admin/app");
  const { getFirestore } = require("firebase-admin/firestore");

  if (!getApps().length) {
    const serviceAccount = require(keyPath);
    initializeApp({ credential: cert(serviceAccount) });
  }
  return getFirestore();
}

// ============================================================================
// GitHub Releases REST API (Draft -> Upload 3 artefatos -> Publish -> HTTP 200)
// ============================================================================

async function githubApiRequest(url, { method = "GET", token, headers = {}, body = null } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "zwei-chat-release-cli",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body,
  });

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}

  if (!res.ok) {
    const detail = (json && json.message) || text || res.statusText;
    throw new Error(`GitHub API ${method} ${url} falhou (${res.status}): ${detail}`);
  }
  return json;
}

async function ensureGitHubRepoHasInitialCommit({ owner, repo, token }) {
  // Nota: a API do GitHub reporta repo.size em KB arredondado (pode ser 0 mesmo com README.md existente).
  // Por isso verificamos diretamente a existência de commits (409 = repositório vazio).
  try {
    const commits = await githubApiRequest(`https://api.github.com/repos/${owner}/${repo}/commits?per_page=1`, { token });
    if (Array.isArray(commits) && commits.length > 0) {
      return;
    }
  } catch (err) {
    if (!String(err.message || "").includes("(409)")) {
      throw err;
    }
  }

  console.log(`📄 [GitHub] Repositório ${owner}/${repo} está vazio. Criando README.md inicial para habilitar Releases...`);
  const readmeContent = Buffer.from(
    `# Zwei Chat — Releases\n\nRepositório oficial de distribuição de binários e atualizações automáticas do **Zwei Chat**.\n`,
    "utf-8"
  ).toString("base64");

  await githubApiRequest(`https://api.github.com/repos/${owner}/${repo}/contents/README.md`, {
    method: "PUT",
    token,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message: "chore: inicializar repositório de releases do Zwei Chat",
      content: readmeContent,
    }),
  });
  console.log("✅ [GitHub] README.md inicial criado com sucesso.");
}

async function publishToGitHubReleases({ owner, repo, token, version, title, notes, artifacts }) {
  await ensureGitHubRepoHasInitialCommit({ owner, repo, token });

  const tagName = `v${version}`;
  const releaseBody = [
    `## ${title}`,
    "",
    ...notes.map((n) => `- ${n}`),
    "",
    "---",
    "_Atualize automaticamente em 1 clique dentro do Zwei Chat. Todos os seus dados e sessões são preservados._",
  ].join("\n");

  console.log(`\n🐙 [GitHub] Preparando release draft ${tagName} em ${owner}/${repo}...`);

  // Verifica se já existe release/draft com essa tag
  let release = null;
  const existingReleases = await githubApiRequest(
    `https://api.github.com/repos/${owner}/${repo}/releases?per_page=30`,
    { token }
  );
  const existing = Array.isArray(existingReleases)
    ? existingReleases.find((r) => r.tag_name === tagName)
    : null;

  if (existing) {
    if (!existing.draft) {
      throw new Error(
        `A release ${tagName} já está PUBLICADA em ${owner}/${repo}. Incremente a versão (--bump patch) para publicar uma nova release.`
      );
    }
    console.log(`♻️ [GitHub] Reutilizando draft existente #${existing.id} para ${tagName}...`);
    // Remove assets antigos do draft para evitar conflito de nome
    for (const asset of existing.assets || []) {
      await githubApiRequest(
        `https://api.github.com/repos/${owner}/${repo}/releases/assets/${asset.id}`,
        { method: "DELETE", token }
      );
    }
    release = await githubApiRequest(
      `https://api.github.com/repos/${owner}/${repo}/releases/${existing.id}`,
      {
        method: "PATCH",
        token,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: `${title} (${tagName})`,
          body: releaseBody,
          draft: true,
        }),
      }
    );
  } else {
    release = await githubApiRequest(`https://api.github.com/repos/${owner}/${repo}/releases`, {
      method: "POST",
      token,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tag_name: tagName,
        name: `${title} (${tagName})`,
        body: releaseBody,
        draft: true,
        prerelease: false,
      }),
    });
  }

  const uploadBaseUrl = release.upload_url.replace(/\{[^}]+\}$/, "");

  // Sobe os 3 artefatos obrigatórios dentro do draft
  for (const artifact of artifacts) {
    const fileSizeMb = (fs.statSync(artifact.fullPath).size / (1024 * 1024)).toFixed(2);
    console.log(`⬆️ [GitHub] Enviando ${artifact.fileName} (${fileSizeMb} MB)...`);
    const fileBuffer = fs.readFileSync(artifact.fullPath);
    const uploadUrl = `${uploadBaseUrl}?name=${encodeURIComponent(artifact.fileName)}`;

    await githubApiRequest(uploadUrl, {
      method: "POST",
      token,
      headers: {
        "Content-Type": artifact.contentType,
        "Content-Length": String(fileBuffer.length),
      },
      body: fileBuffer,
    });
    console.log(`   ✅ ${artifact.fileName} enviado com sucesso.`);
  }

  // Promove draft -> published atomicamente!
  console.log(`🚀 [GitHub] Publicando release ${tagName}...`);
  const published = await githubApiRequest(
    `https://api.github.com/repos/${owner}/${repo}/releases/${release.id}`,
    {
      method: "PATCH",
      token,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ draft: false }),
    }
  );

  // Validação HTTP 200 do latest.yml público antes de avisar o Firestore
  const latestYmlUrl = `https://github.com/${owner}/${repo}/releases/download/${tagName}/latest.yml`;
  console.log(`🔍 [GitHub] Validando disponibilidade pública de latest.yml...`);
  let verified = false;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const checkRes = await fetch(latestYmlUrl, { redirect: "follow" });
      if (checkRes.ok) {
        const ymlBody = await checkRes.text();
        if (ymlBody.includes(`version: ${version}`)) {
          verified = true;
          break;
        }
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 2000));
  }

  if (!verified) {
    throw new Error(
      `A release ${tagName} foi publicada, mas ${latestYmlUrl} não respondeu HTTP 200 com a versão ${version}. O Firestore NÃO foi atualizado por segurança.`
    );
  }

  console.log(`✅ [GitHub] Release ${tagName} verificada e online em: ${published.html_url}`);
  return published;
}

// ============================================================================
// Comandos Principais: status | rollback | publish
// ============================================================================

async function handleStatus() {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf-8"));
  const db = getAdminFirestore();
  const snap = await db.collection("app_config").doc("updates").get();

  console.log("\n========================================================");
  console.log("   ☁️ STATUS DE ATUALIZAÇÕES EM NUVEM — ZWEI CHAT");
  console.log("========================================================");
  console.log(`📦 Versão local (package.json): v${pkg.version}`);

  if (!snap.exists) {
    console.log("ℹ️ Documento app_config/updates ainda não foi publicado no Firestore.");
  } else {
    const data = snap.data();
    console.log(`🟢 Habilitado (kill-switch):    ${data.enabled ? "SIM (ATIVO)" : "NÃO (PAUSADO)"}`);
    console.log(`🚀 Última versão na nuvem:      v${data.latestVersion}`);
    console.log(`🔒 Versão mínima exigida:       v${data.minRequiredVersion || "nenhuma"}`);
    console.log(`⚠️ Obrigatória:                 ${data.mandatory ? "SIM" : "NÃO"}`);
    console.log(`📝 Título:                      ${data.releaseTitle || "-"}`);
    console.log(`📅 Publicada em:                ${data.publishedAt || "-"}`);
    if (Array.isArray(data.releaseNotes) && data.releaseNotes.length > 0) {
      console.log("📋 Notas:");
      data.releaseNotes.forEach((n) => console.log(`   - ${n}`));
    }
  }
  console.log("========================================================\n");
}

async function handleRollback(options) {
  const db = getAdminFirestore();
  const updatesRef = db.collection("app_config").doc("updates");

  if (!options.rollbackTo) {
    // Kill-switch imediato!
    console.log("\n🛑 Ativando KILL-SWITCH de atualizações no Firestore (enabled = false)...");
    await updatesRef.set(
      {
        enabled: false,
        disabledAt: new Date().toISOString(),
        disabledReason: "kill-switch-cli",
      },
      { merge: true }
    );
    console.log("✅ Kill-switch ativado! Todos os clientes abertos deixarão de ofertar atualizações imediatamente.\n");
    return;
  }

  const targetVer = options.rollbackTo;
  const histSnap = await db.collection("app_releases").doc(targetVer).get();
  if (!histSnap.exists) {
    throw new Error(`Versão v${targetVer} não encontrada na coleção app_releases do Firestore.`);
  }

  const histData = histSnap.data();
  await updatesRef.set({
    ...histData,
    enabled: true,
    rolledBackAt: new Date().toISOString(),
  });

  console.log(`\n♻️ Rollback concluído! Nuvem sincronizada de volta para a v${targetVer}.\n`);
}

async function handlePublish(options) {
  console.log("\n========================================================");
  console.log("   🚀 PUBLICAÇÃO EM NUVEM — ZWEI CHAT (1 COMANDO)");
  console.log("========================================================\n");

  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf-8"));

  // 1. Guardrail de invariantes
  const invCheck = validatePackageInvariants(pkg);
  if (!invCheck.valid) {
    console.error("❌ ERRO CRÍTICO: Invariantes de segurança violadas em package.json:");
    invCheck.errors.forEach((e) => console.error(`   - ${e}`));
    process.exit(1);
  }
  console.log("✅ Invariantes anti-perda-de-dados validadas (name, appId, productName, NSIS).");

  const owner = process.env.GH_RELEASE_OWNER || invCheck.publishConfig.owner;
  const repo = process.env.GH_RELEASE_REPO || invCheck.publishConfig.repo;
  const ghToken = process.env.GH_TOKEN || "";

  if (!options.dryRun && !ghToken) {
    throw new Error(
      "GH_TOKEN não encontrado. Copie '.env.release.example' para '.env.release' e preencha seu Fine-Grained PAT do GitHub."
    );
  }

  // 2. Define nova versão
  let targetVersion = pkg.version;
  if (options.version) {
    if (!isValidSemver(options.version)) {
      throw new Error(`Versão inválida informada em --version: "${options.version}"`);
    }
    targetVersion = options.version;
  } else if (options.bump) {
    targetVersion = bumpSemver(pkg.version, options.bump);
  }

  const releaseTitle = options.title || `Zwei Chat v${targetVersion}`;
  const releaseNotes =
    options.notes.length > 0
      ? options.notes
      : ["Melhorias de estabilidade, segurança e desempenho."];
  const minRequiredVersion = options.minVersion || "1.0.0";

  console.log(`📌 Versão alvo:        v${pkg.version} → v${targetVersion}`);
  console.log(`🐙 Repositório:        ${owner}/${repo}`);
  console.log(`⚠️ Obrigatória:        ${options.mandatory ? "SIM" : "NÃO"} (mínima: v${minRequiredVersion})`);
  console.log(`📝 Notas da versão:    ${releaseNotes.join(" | ")}`);

  if (options.dryRun) {
    console.log("\n🧪 [DRY-RUN] Validação concluída com sucesso. Nenhuma alteração foi feita no disco ou na nuvem.\n");
    return;
  }

  // Atualiza package.json se a versão mudou
  if (targetVersion !== pkg.version) {
    pkg.version = targetVersion;
    fs.writeFileSync(PACKAGE_JSON_PATH, `${JSON.stringify(pkg, null, 2)}\n`, "utf-8");
    console.log(`📝 package.json atualizado para v${targetVersion}.`);
  }

  // 3. Executa build do instalador NSIS + latest.yml + .blockmap
  if (!options.skipBuild) {
    console.log("\n🔨 Compilando executável Windows (electron-builder --win --publish never)...");
    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    const buildRes = spawnSync(npmCmd, ["run", "dist:win"], {
      cwd: PROJECT_ROOT,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    if (buildRes.status !== 0) {
      throw new Error(`Build do electron-builder falhou com código ${buildRes.status}.`);
    }
  } else {
    console.log("\n⏭️ Pulando build (--skip-build). Validando artefatos existentes em dist/...");
  }

  // 4. Validação rígida dos 3 artefatos + conferência criptográfica SHA-512
  const exeName = `zwei-chat-setup-${targetVersion}.exe`;
  const blockmapName = `${exeName}.blockmap`;
  const latestYmlName = "latest.yml";

  const exePath = path.join(DIST_DIR, exeName);
  const blockmapPath = path.join(DIST_DIR, blockmapName);
  const latestYmlPath = path.join(DIST_DIR, latestYmlName);

  for (const requiredPath of [exePath, blockmapPath, latestYmlPath]) {
    if (!fs.existsSync(requiredPath)) {
      throw new Error(`Artefato obrigatório não encontrado após build: ${requiredPath}`);
    }
  }

  const latestYmlRaw = fs.readFileSync(latestYmlPath, "utf-8");
  const parsedYml = parseLatestYml(latestYmlRaw);
  if (parsedYml.version !== targetVersion) {
    throw new Error(
      `Versão em dist/latest.yml (${parsedYml.version}) diverge da versão alvo (${targetVersion}).`
    );
  }

  const actualSha512 = await computeFileSha512Base64(exePath);
  if (!parsedYml.sha512 || parsedYml.sha512 !== actualSha512) {
    throw new Error("Checksum SHA-512 em dist/latest.yml NÃO coincide com o .exe gerado! Publicação abortada.");
  }
  console.log("✅ Artefatos e hash criptográfico SHA-512 verificados com sucesso.");

  // 5. Upload atômico para GitHub Releases + verificação HTTP 200
  const artifacts = [
    { fileName: latestYmlName, fullPath: latestYmlPath, contentType: "text/yaml" },
    { fileName: blockmapName, fullPath: blockmapPath, contentType: "application/octet-stream" },
    { fileName: exeName, fullPath: exePath, contentType: "application/vnd.microsoft.portable-executable" },
  ];

  const ghRelease = await publishToGitHubReleases({
    owner,
    repo,
    token: ghToken,
    version: targetVersion,
    title: releaseTitle,
    notes: releaseNotes,
    artifacts,
  });

  // 6. Sincroniza metadados em tempo real no Cloud Firestore (SOMENTE após GitHub 200 OK!)
  console.log("\n☁️ [Firestore] Sincronizando app_config/updates e histórico app_releases...");
  const db = getAdminFirestore();
  const nowIso = new Date().toISOString();
  const cloudPayload = {
    enabled: true,
    latestVersion: targetVersion,
    minRequiredVersion,
    mandatory: Boolean(options.mandatory),
    releaseTitle,
    releaseNotes,
    channel: options.channel,
    publishedAt: nowIso,
    githubOwner: owner,
    githubRepo: repo,
    githubTag: `v${targetVersion}`,
    fallbackDownloadUrl: ghRelease.html_url || `https://github.com/${owner}/${repo}/releases/latest`,
    sha512: actualSha512,
    updatedBy: "publishRelease-cli",
  };

  const batch = db.batch();
  batch.set(db.collection("app_config").doc("updates"), cloudPayload);
  batch.set(db.collection("app_releases").doc(targetVersion), cloudPayload);
  await batch.commit();

  console.log("\n========================================================");
  console.log(`🎉 ZWEI CHAT v${targetVersion} PUBLICADO E SINCRONIZADO NA NUVEM!`);
  console.log("   Todos os clientes conectados receberão o aviso em segundos.");
  console.log("========================================================\n");
}

async function main() {
  loadEnvReleaseFile();
  const options = parseArgs();

  if (options.mode === "status") {
    await handleStatus();
  } else if (options.mode === "rollback") {
    await handleRollback(options);
  } else {
    await handlePublish(options);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`\n❌ Falha no release CLI: ${err.message}\n`);
    process.exit(1);
  });
}

module.exports = {
  validatePackageInvariants,
  bumpSemver,
  isValidSemver,
  parseLatestYml,
  REQUIRED_INVARIANTS,
};
