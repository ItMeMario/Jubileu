# Sistema de Atualização em 1 Clique Sincronizado em Nuvem — Zwei Chat

Este documento detalha a arquitetura, as garantias de **zero perda de dados** e o manual operacional completo para publicar, monitorar e reverter atualizações do **Zwei Chat** (versão normal).

---

## 1. Arquitetura em Dois Planos

O sistema opera com dois serviços em nuvem complementares:

1. **Plano de Controle em Tempo Real — Cloud Firestore (`zwei-chat-c9d1f`)**
   - Documento principal: `app_config/updates`
   - Histórico/Auditoria: `app_releases/{version}`
   - Clientes autenticados escutam `app_config/updates` em tempo real via `onSnapshot` (somente leitura autenticada; escrita bloqueada por `firestore.rules` e restrita ao Firebase Admin SDK).
   - Fornece: aviso instantâneo sem reiniciar o app, notas de versão em PT-BR, controle de atualização obrigatória (`mandatory` / `minRequiredVersion`) e **kill-switch imediato** (`enabled: false`).
2. **Plano de Binários — GitHub Releases (`ItMeMario/zwei-chat-releases`)**
   - Repositório público dedicado exclusivamente aos artefatos compilados (sem código-fonte):
     - `latest.yml` (metadados + hash criptográfico SHA-512)
     - `zwei-chat-setup-X.Y.Z.exe` (instalador Windows NSIS x64)
     - `zwei-chat-setup-X.Y.Z.exe.blockmap` (mapa de blocos para downloads incrementais/delta)
   - Integrado nativamente ao `electron-updater` via `resources/app-update.yml`.

---

## 2. Proteção contra Perda de Dados (6 Camadas)

Todos os dados do cliente ficam isolados em `%APPDATA%\zwei-chat\` (fora do diretório de instalação do executável):

| Dado do Cliente | Localização em Produção | Preservado no Update? |
|---|---|---|
| Banco SQLite (`flows`, `instances`, `drone_*`, `dee_jay_*`, `config`) | `%APPDATA%\zwei-chat\data\database\system.db` | Sim + WAL Checkpoint + Backup pré-update |
| Sessões WhatsApp (Bot Principal, Dee Jay e Drone) | `%APPDATA%\zwei-chat\whatsapp-session*` | Sim (sem novo QR Code) |
| Configurações JSON | `%APPDATA%\zwei-chat\deeJayConfig.json`, `droneConfig.json` | Sim + incluídas no backup |
| Credenciais "Lembrar Login" (DPAPI Windows) | `%APPDATA%\zwei-chat\auth-credentials.json` | Sim + incluídas no backup |
| Preferências visuais (zoom e divisores) | `%APPDATA%\zwei-chat\Local Storage` | Sim |

### Mecanismos implementados
1. **Invariantes protegidas na CLI (`scripts/publishRelease.js`):** o script aborta automaticamente o build/publicação se `name` (`zwei-chat`), `build.appId` (`com.itmemario.zweichat`), `build.productName` (`Zwei Chat`), `nsis.oneClick` (`false`) ou `nsis.deleteAppDataOnUninstall` (`false`) forem alterados.
2. **Proteção de automações em andamento:** antes de iniciar, o modal informa caso haja disparo do Drone ou aquecimento do Dee Jay em execução, pausando-os com segurança e preservando a fila `pending`/`sent` no banco.
3. **Encerramento cirúrgico (`utils/processCleanup.js` + `main/appLifeCycle.js`):** `prepareForUpdate()` encerra clientes WhatsApp/Dee Jay/Drone e mata apenas processos `chrome.exe` cujo `--user-data-dir` pertence às sessões do Zwei Chat (nunca mata o processo Electron nem o navegador pessoal do usuário).
4. **SQLite WAL Checkpoint + Backup Atômico (`config/db.js` + `services/backupService.js`):**
   - Executa `PRAGMA wal_checkpoint(TRUNCATE)`, `PRAGMA integrity_check` e `db.close()` antes de copiar os arquivos.
   - Cria snapshot em `%APPDATA%\zwei-chat\backups\pre-update-v{atual}-to-v{nova}-{timestamp}\` com `manifest.json` contendo hashes SHA-256.
   - Mantém rotação automática dos **3 backups mais recentes**.
5. **Auto-Recuperação no Boot (`services/backupService.js` + `config/initialize.js`):** se o app detectar qualquer corrupção no `system.db` ao abrir após uma atualização, restaura automaticamente o último backup validado por SHA-256 sem precisar de suporte técnico.
6. **Migrações Versionadas (`config/migrations.js`):** utiliza `PRAGMA user_version` do SQLite com transações atômicas (`BEGIN IMMEDIATE ... COMMIT` / `ROLLBACK`) e backup automático pré-migração.

---

## 3. Fluxo para o Cliente Final (1 Clique)

1. Assim que uma nova versão é publicada, clientes abertos recebem a pílula na barra lateral (**`⬆️ Nova versão vX.Y.Z disponível — Atualizar`**) em poucos segundos (ou podem clicar no ícone `🔄` no rodapé da barra lateral).
2. Ao abrir o modal e clicar uma única vez em **`⚡ Atualizar Agora`**, o app executa automaticamente:
   - **Etapa 1 — Baixar:** download com barra de progresso em tempo real (incremental via `.blockmap` a partir da v1.1.0) e checagem prévia de espaço livre em disco (≥ 400 MB).
   - **Etapa 2 — Validar:** verificação criptográfica SHA-512 pelo `electron-updater`.
   - **Etapa 3 — Backup:** encerramento limpo de conexões, checkpoint WAL do SQLite e criação do backup atômico.
   - **Etapa 4 — Instalar:** execução silenciosa do NSIS (`quitAndInstall(true, true)` — `/S --force-run`) no diretório existente, sem wizard, reabrindo o Zwei Chat atualizado automaticamente com toast de confirmação.
3. Em caso de **atualização obrigatória** (`mandatory: true` ou versão instalada menor que `minRequiredVersion`), um overlay bloqueante exibe o botão único **`⚡ Atualizar Agora`**.

> **Nota de transição (v1.0.0 → v1.1.0):** clientes ainda na `v1.0.0` (compilada antes deste recurso) precisam instalar a `v1.1.0` uma única vez pelo executável (todos os dados em `%APPDATA%\zwei-chat\` continuam preservados). Da `v1.1.0` em diante, 100% das atualizações ocorrem em 1 clique dentro do app.

---

## 4. Manual Operacional de Publicação (Desenvolvedor)

Execute os comandos dentro da pasta `Zwei Chat/`.

### 4.1 Pré-requisitos locais (1ª configuração)
- Arquivo `.env.release` (nunca commitado; modelo em `.env.release.example`) contendo:
  - `GH_TOKEN` (Fine-Grained PAT com `Contents: Read and write` restrito a `ItMeMario/zwei-chat-releases`)
  - `GH_RELEASE_OWNER=ItMeMario`
  - `GH_RELEASE_REPO=zwei-chat-releases`
- Arquivo `serviceAccountKey.json` do projeto Firebase `zwei-chat-c9d1f` (ignorado pelo Git).
- Regras do Firestore publicadas com `firebase deploy --only firestore:rules`.

### 4.2 Publicar uma atualização normal (1 comando)
```powershell
# Patch (ex.: 1.1.0 -> 1.1.1)
npm run release -- --bump patch --title "Correções e Melhorias" --notes "Correção no envio de mídia;Otimização de memória"

# Minor (ex.: 1.0.0 -> 1.1.0)
npm run release -- --bump minor --title "Nova Funcionalidade" --notes "Item 1;Item 2;Item 3"

# Versão específica (sem bump automático)
npm run release -- --version 1.2.0 --title "Zwei Chat v1.2.0" --notes "Novidade principal"
```

### 4.3 Publicar uma atualização obrigatória (emergência / quebra do WhatsApp Web)
```powershell
npm run release -- --bump patch --mandatory --min-version 1.1.2 --title "Atualização Obrigatória de Compatibilidade" --notes "Correção crítica de conexão com WhatsApp Web"
```

### 4.4 Simular validação sem publicar (`--dry-run`) ou reutilizar build (`--skip-build`)
```powershell
npm run release -- --dry-run --bump patch --notes "Teste de validação"
npm run release -- --skip-build --title "Publicar build já gerado em dist/" --notes "Nota 1"
```

### 4.5 Consultar status, ativar Kill-Switch ou fazer Rollback
```powershell
# Consultar o estado atual na nuvem (Firestore) vs package.json local
npm run release:status

# KILL-SWITCH IMEDIATO: pausa a oferta de atualizações em todos os clientes em segundos
npm run release:rollback

# ROLLBACK: volta app_config/updates para uma versão anterior registrada em app_releases
npm run release:rollback -- --to 1.1.0
```

### 4.6 Como adicionar novas migrações SQLite no futuro
Em `config/migrations.js`:
1. Incremente `LATEST_SCHEMA_VERSION`.
2. Adicione um novo item ao array `MIGRATIONS` com `version: N`, `description` e `async up({ run, get, all })`.
3. Nunca edite migrações já publicadas; adicione sempre uma nova versão incremental.

### 4.7 Publicar alterações em `firestore.rules`
```powershell
$env:GOOGLE_APPLICATION_CREDENTIALS = "$PWD\serviceAccountKey.json"
firebase.cmd deploy --only firestore:rules --project zwei-chat-c9d1f --non-interactive
```

---

## 5. Testes e Diagnóstico

- **Rodar suíte automatizada de testes:**
  ```powershell
  npm run test:updater
  ```
- **Arquivos úteis na máquina do cliente para diagnóstico (se necessário):**
  - `%APPDATA%\zwei-chat\logs\updater.log` — logs detalhados do `electron-updater`
  - `%APPDATA%\zwei-chat\logs\main.log` — logs gerais do processo principal
  - `%APPDATA%\zwei-chat\update-state.json` — estado da última transição de atualização
  - `%APPDATA%\zwei-chat\backups\` — últimos 3 snapshots pré-atualização com `manifest.json` (SHA-256)
