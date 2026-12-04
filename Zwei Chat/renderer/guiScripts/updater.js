// renderer/guiScripts/updater.js
/**
 * Controlador de UI do Sistema de Atualização em 1 Clique (Zwei Chat).
 * - Atualiza dinamicamente a versão exibida no rodapé da sidebar
 * - Escuta eventos em tempo real do UpdateService (Firestore + GitHub Releases)
 * - Gerencia o pill na sidebar, o modal 1-clique, o overlay obrigatório e o toast pós-update
 */

(function () {
  // Elementos da Sidebar
  const versionLabel = document.getElementById("app-version-label");
  const btnCheckUpdates = document.getElementById("btn-check-updates");
  const sidebarUpdatePill = document.getElementById("sidebar-update-pill");
  const sidebarUpdatePillText = document.getElementById("sidebar-update-pill-text");
  const sidebarUpdatePillCta = document.getElementById("sidebar-update-pill-cta");

  // Elementos do Modal / Overlay
  const updateOverlay = document.getElementById("update-overlay");
  const btnCloseModal = document.getElementById("btn-update-close");
  const badgeEl = document.getElementById("update-badge");
  const titleEl = document.getElementById("update-modal-title");
  const currentVersionChip = document.getElementById("update-current-version");
  const targetVersionChip = document.getElementById("update-target-version");
  const notesList = document.getElementById("update-notes-list");
  const activeWorkWarning = document.getElementById("update-active-work-warning");
  const activeWorkWarningText = document.getElementById("update-active-work-text");

  // Progresso
  const progressSection = document.getElementById("update-progress-section");
  const progressFill = document.getElementById("update-progress-fill");
  const progressStatus = document.getElementById("update-progress-status");
  const progressBytes = document.getElementById("update-progress-bytes");
  const stepDownload = document.getElementById("update-step-download");
  const stepVerify = document.getElementById("update-step-verify");
  const stepBackup = document.getElementById("update-step-backup");
  const stepInstall = document.getElementById("update-step-install");

  // Erro e Ações
  const errorBox = document.getElementById("update-error-box");
  const errorText = document.getElementById("update-error-text");
  const btnFallback = document.getElementById("btn-update-fallback");
  const btnUpdateNow = document.getElementById("btn-update-now");
  const btnUpdateLater = document.getElementById("btn-update-later");

  // Toast Flutuante
  const updateToast = document.getElementById("update-toast");
  const updateToastIcon = document.getElementById("update-toast-icon");
  const updateToastTitle = document.getElementById("update-toast-title");
  const updateToastText = document.getElementById("update-toast-text");
  const btnToastClose = document.getElementById("btn-update-toast-close");

  let latestState = null;
  let modalOpen = false;
  let toastTimeout = null;
  let manualCheckRequested = false;
  let postUpdateToastActive = false;

  function formatBytes(bytes) {
    const val = Number(bytes || 0);
    if (val <= 0) return "0 MB";
    const mb = val / (1024 * 1024);
    if (mb >= 1) return `${mb.toFixed(1)} MB`;
    const kb = val / 1024;
    return `${kb.toFixed(0)} KB`;
  }

  function showToast(icon, title, text, { autoHideMs = 6000, isPostUpdate = false } = {}) {
    if (!updateToast) return;
    postUpdateToastActive = isPostUpdate;
    if (toastTimeout) {
      clearTimeout(toastTimeout);
      toastTimeout = null;
    }

    if (updateToastIcon) updateToastIcon.textContent = icon;
    if (updateToastTitle) updateToastTitle.textContent = title;
    if (updateToastText) updateToastText.textContent = text;

    updateToast.classList.add("visible");

    if (autoHideMs > 0) {
      toastTimeout = setTimeout(() => {
        hideToast();
      }, autoHideMs);
    }
  }

  function hideToast() {
    if (!updateToast) return;
    updateToast.classList.remove("visible");
    if (toastTimeout) {
      clearTimeout(toastTimeout);
      toastTimeout = null;
    }
    if (postUpdateToastActive && window.updateAPI) {
      postUpdateToastActive = false;
      window.updateAPI.ackPostUpdateNotice().catch(() => {});
    }
  }

  function openModal() {
    if (!updateOverlay) return;
    modalOpen = true;
    updateOverlay.classList.add("visible");
  }

  function closeModal() {
    if (!updateOverlay) return;
    // Bloqueia fechamento se a atualização for obrigatória ou estiver em fase crítica atômica
    if (latestState && isModalLocked(latestState)) {
      return;
    }
    modalOpen = false;
    updateOverlay.classList.remove("visible");
  }

  function isModalLocked(state) {
    if (!state) return false;
    if (state.mandatory && state.updateAvailable) return true;
    return ["verifying", "backing_up", "installing"].includes(state.status);
  }

  function setStepClasses(activeStage) {
    const stages = [
      { key: "downloading", el: stepDownload },
      { key: "verifying", el: stepVerify },
      { key: "backing_up", el: stepBackup },
      { key: "installing", el: stepInstall },
    ];
    const activeIndex = stages.findIndex((s) => s.key === activeStage);

    stages.forEach((stage, idx) => {
      if (!stage.el) return;
      stage.el.classList.remove("active", "done");
      if (activeIndex > idx) {
        stage.el.classList.add("done");
      } else if (activeIndex === idx) {
        stage.el.classList.add("active");
      }
    });
  }

  /**
   * Renderiza todos os elementos da UI com base no snapshot vindo do UpdateService
   */
  function renderState(state) {
    if (!state) return;
    latestState = state;

    // 1. Versão dinâmica no rodapé da sidebar
    if (versionLabel && state.currentVersion) {
      versionLabel.textContent = `Zwei Chat v${state.currentVersion} • Jubileu Lite Core`;
    }

    // 2. Estado do botão de checagem manual (🔄)
    const isChecking = state.status === "checking";
    const isBusy = ["checking", "downloading", "verifying", "backing_up", "installing"].includes(state.status);
    if (btnCheckUpdates) {
      btnCheckUpdates.disabled = isBusy;
      btnCheckUpdates.classList.toggle("spinning", isChecking);
    }

    // 3. Feedback para checagem manual iniciada pelo usuário
    if (manualCheckRequested && !isChecking) {
      manualCheckRequested = false;
      if (state.updateAvailable) {
        openModal();
      } else if (state.status === "up_to_date") {
        showToast(
          "✅",
          "Zwei Chat atualizado",
          `Você já está usando a versão mais recente (v${state.currentVersion}).`,
          { autoHideMs: 4500 }
        );
      } else if (state.status === "error" && state.errorMessage) {
        showToast("⚠️", "Não foi possível verificar", state.errorMessage, { autoHideMs: 6500 });
      }
    }

    // 4. Pill na sidebar
    if (sidebarUpdatePill) {
      const showPill = Boolean(state.updateAvailable);
      sidebarUpdatePill.classList.toggle("visible", showPill);
      sidebarUpdatePill.classList.toggle("mandatory", Boolean(state.mandatory));

      if (showPill) {
        const ver = state.latestVersion ? `v${state.latestVersion}` : "nova";
        if (sidebarUpdatePillText) {
          if (state.status === "downloading") {
            const pct = Math.round((state.progress && state.progress.percent) || 0);
            sidebarUpdatePillText.textContent = `Baixando ${ver} (${pct}%)`;
          } else if (state.status === "backing_up" || state.status === "installing") {
            sidebarUpdatePillText.textContent = `Aplicando ${ver}...`;
          } else {
            sidebarUpdatePillText.textContent = state.mandatory
              ? `Atualização obrigatória ${ver}`
              : `Nova versão ${ver} disponível`;
          }
        }
        if (sidebarUpdatePillCta) {
          sidebarUpdatePillCta.textContent =
            state.status === "downloading" || state.status === "backing_up" || state.status === "installing"
              ? "Ver"
              : "Atualizar";
        }
      }
    }

    // 5. Se for atualização obrigatória, força abertura do overlay
    if (state.mandatory && state.updateAvailable) {
      openModal();
    }

    // 6. Se kill-switch cancelou uma atualização que estava aberta no modal, fecha o modal
    if (!state.updateAvailable && !isBusy && state.status !== "error" && modalOpen) {
      modalOpen = false;
      if (updateOverlay) updateOverlay.classList.remove("visible");
    }

    // 7. Renderiza conteúdo do Modal
    const locked = isModalLocked(state);
    if (updateOverlay) {
      updateOverlay.classList.toggle("mandatory-mode", Boolean(state.mandatory && state.updateAvailable));
    }
    if (btnCloseModal) {
      btnCloseModal.classList.toggle("hidden", locked);
    }

    if (badgeEl) {
      badgeEl.classList.toggle("mandatory", Boolean(state.mandatory));
      badgeEl.textContent = state.mandatory
        ? "⚠️ Atualização Obrigatória"
        : "✨ Nova Atualização Sincronizada";
    }

    if (titleEl) {
      titleEl.textContent =
        state.releaseTitle ||
        (state.latestVersion ? `Zwei Chat v${state.latestVersion}` : "Atualização Disponível");
    }

    if (currentVersionChip) {
      currentVersionChip.textContent = `v${state.currentVersion || "1.0.0"}`;
    }
    if (targetVersionChip) {
      targetVersionChip.textContent = `v${state.latestVersion || state.currentVersion || "1.0.0"}`;
    }

    // Notas de versão (seguro contra XSS via textContent)
    if (notesList) {
      notesList.innerHTML = "";
      const notes =
        Array.isArray(state.releaseNotes) && state.releaseNotes.length > 0
          ? state.releaseNotes
          : ["Melhorias gerais de estabilidade, desempenho e compatibilidade com o WhatsApp."];
      notes.forEach((note) => {
        const li = document.createElement("li");
        li.textContent = note;
        notesList.appendChild(li);
      });
    }

    // Alerta de automação em andamento (Drone / Dee Jay)
    if (activeWorkWarning && activeWorkWarningText) {
      const work = state.activeWork || {};
      const activeItems = [];
      if (work.droneDispatching) activeItems.push("Disparo em massa (Drone)");
      if (work.deeJayRunning) activeItems.push("Aquecimento (Dee Jay)");

      const showWorkWarning =
        activeItems.length > 0 && !["backing_up", "installing"].includes(state.status);
      activeWorkWarning.classList.toggle("visible", showWorkWarning);
      if (showWorkWarning) {
        activeWorkWarningText.textContent = `Em execução agora: ${activeItems.join(" e ")}. Ao atualizar, será pausado com segurança e todo o progresso pendente permanecerá salvo no banco.`;
      }
    }

    // Barra de progresso e etapas
    const inProgress = ["downloading", "verifying", "backing_up", "installing"].includes(state.status);
    if (progressSection) {
      progressSection.classList.toggle("visible", inProgress);
    }

    if (inProgress) {
      setStepClasses(state.status);

      if (progressStatus) {
        progressStatus.textContent = state.statusMessage || "Processando atualização...";
      }

      if (progressFill) {
        if (state.status === "downloading") {
          const pct = Math.min(100, Math.max(0, Number((state.progress && state.progress.percent) || 0)));
          progressFill.classList.remove("indeterminate");
          progressFill.style.width = `${pct}%`;
        } else {
          progressFill.classList.add("indeterminate");
          progressFill.style.width = "100%";
        }
      }

      if (progressBytes) {
        if (state.status === "downloading" && state.progress && state.progress.total > 0) {
          const transferred = formatBytes(state.progress.transferred);
          const total = formatBytes(state.progress.total);
          const speed = state.progress.bytesPerSecond
            ? ` • ${formatBytes(state.progress.bytesPerSecond)}/s`
            : "";
          progressBytes.textContent = `${transferred} / ${total}${speed}`;
        } else if (state.status === "verifying") {
          progressBytes.textContent = "SHA-512";
        } else if (state.status === "backing_up") {
          progressBytes.textContent = "Backup SQLite";
        } else if (state.status === "installing") {
          progressBytes.textContent = "Reiniciando...";
        } else {
          progressBytes.textContent = "";
        }
      }
    }

    // Caixa de erro
    const hasError = state.status === "error" && Boolean(state.errorMessage);
    if (errorBox && errorText) {
      errorBox.classList.toggle("visible", hasError);
      if (hasError) {
        errorText.textContent = state.errorMessage;
      }
    }

    // Botões de ação do modal
    if (btnUpdateNow) {
      if (inProgress) {
        btnUpdateNow.disabled = true;
        btnUpdateNow.textContent =
          state.status === "downloading"
            ? "⏳ Baixando atualização..."
            : state.status === "backing_up"
              ? "🛡️ Protegendo seus dados..."
              : state.status === "installing"
                ? "🚀 Reiniciando Zwei Chat..."
                : "🔍 Validando pacote...";
      } else if (hasError) {
        btnUpdateNow.disabled = false;
        btnUpdateNow.textContent = "🔄 Tentar Novamente";
      } else {
        btnUpdateNow.disabled = false;
        btnUpdateNow.textContent = "⚡ Atualizar Agora";
      }
    }

    if (btnUpdateLater) {
      if (state.status === "downloading" && state.canCancel && !state.mandatory) {
        btnUpdateLater.classList.remove("hidden");
        btnUpdateLater.disabled = false;
        btnUpdateLater.textContent = "Cancelar";
      } else if (locked || inProgress) {
        btnUpdateLater.classList.add("hidden");
      } else {
        btnUpdateLater.classList.remove("hidden");
        btnUpdateLater.disabled = false;
        btnUpdateLater.textContent = "Mais tarde";
      }
    }

    // 8. Toast de boas-vindas pós-atualização (exibido 1 vez após atualizar com sucesso)
    if (state.postUpdateNotice && !postUpdateToastActive) {
      const notice = state.postUpdateNotice;
      const recoveryNote = notice.recoveredFromBackup
        ? " Uma restauração preventiva automática garantiu a integridade do banco."
        : "";
      showToast(
        "🎉",
        `Zwei Chat atualizado para v${notice.toVersion}!`,
        `Seus fluxos, contatos, configurações e sessões do WhatsApp foram preservados.${recoveryNote}`,
        { autoHideMs: 12000, isPostUpdate: true }
      );
    }
  }

  function setupEvents() {
    if (btnCheckUpdates) {
      btnCheckUpdates.addEventListener("click", async () => {
        if (!window.updateAPI) return;
        manualCheckRequested = true;
        await window.updateAPI.checkForUpdates();
      });
    }

    if (sidebarUpdatePill) {
      sidebarUpdatePill.addEventListener("click", async () => {
        if (window.updateAPI) {
          // Atualiza contagem de automações ativas antes de abrir o modal
          const freshState = await window.updateAPI.getState();
          renderState(freshState);
        }
        openModal();
      });
    }

    if (btnCloseModal) {
      btnCloseModal.addEventListener("click", closeModal);
    }

    if (updateOverlay) {
      updateOverlay.addEventListener("click", (e) => {
        if (e.target === updateOverlay) {
          closeModal();
        }
      });
    }

    if (btnUpdateNow) {
      btnUpdateNow.addEventListener("click", async () => {
        if (!window.updateAPI) return;
        await window.updateAPI.startOneClickUpdate();
      });
    }

    if (btnUpdateLater) {
      btnUpdateLater.addEventListener("click", async () => {
        if (!window.updateAPI) return;
        if (latestState && latestState.status === "downloading") {
          await window.updateAPI.cancelUpdate();
        } else {
          closeModal();
        }
      });
    }

    if (btnFallback) {
      btnFallback.addEventListener("click", async () => {
        if (!window.updateAPI) return;
        await window.updateAPI.openFallbackDownload();
      });
    }

    if (btnToastClose) {
      btnToastClose.addEventListener("click", hideToast);
    }
  }

  async function initUpdaterUI() {
    setupEvents();

    // Preenche versão real imediatamente mesmo antes do UpdateService emitir eventos
    if (window.electronAPI && typeof window.electronAPI.getAppVersion === "function" && versionLabel) {
      try {
        const ver = await window.electronAPI.getAppVersion();
        if (ver) {
          versionLabel.textContent = `Zwei Chat v${ver} • Jubileu Lite Core`;
        }
      } catch (e) {}
    }

    if (!window.updateAPI) {
      console.warn("⚠️ window.updateAPI não disponível no preload.");
      return;
    }

    window.updateAPI.onStateChanged((state) => {
      renderState(state);
    });

    try {
      const initialState = await window.updateAPI.getState();
      renderState(initialState);
    } catch (err) {
      console.warn("⚠️ Falha ao obter estado inicial do updater:", err);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initUpdaterUI);
  } else {
    initUpdaterUI();
  }
})();
