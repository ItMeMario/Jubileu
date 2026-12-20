// renderer/guiScripts/appGuiModules/updaterModule.js
// Controlador de UI do Sistema de Atualização em 1 Clique (Zwei Chat Premium)

import { $ } from "./domUtils.js";

function formatBytes(bytes) {
  const val = Number(bytes || 0);
  if (val <= 0) return "0 MB";
  const mb = val / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  const kb = val / 1024;
  return `${kb.toFixed(0)} KB`;
}

export function initUpdater(api) {
  if (!api) return;

  // Elementos da Sidebar
  const versionLabel = $("#app-version-label");
  const btnCheckUpdates = $("#btn-check-updates");
  const sidebarUpdatePill = $("#sidebar-update-pill");
  const sidebarUpdatePillText = $("#sidebar-update-pill-text");
  const sidebarUpdatePillCta = $("#sidebar-update-pill-cta");

  // Elementos do Modal / Overlay
  const updateOverlay = $("#update-overlay");
  const btnCloseModal = $("#btn-update-close");
  const badgeEl = $("#update-badge");
  const titleEl = $("#update-modal-title");
  const currentVersionChip = $("#update-current-version");
  const targetVersionChip = $("#update-target-version");
  const notesList = $("#update-notes-list");
  const activeWorkWarning = $("#update-active-work-warning");
  const activeWorkWarningText = $("#update-active-work-text");

  // Progresso
  const progressSection = $("#update-progress-section");
  const progressFill = $("#update-progress-fill");
  const progressStatus = $("#update-progress-status");
  const progressBytes = $("#update-progress-bytes");
  const stepDownload = $("#update-step-download");
  const stepVerify = $("#update-step-verify");
  const stepBackup = $("#update-step-backup");
  const stepInstall = $("#update-step-install");

  // Erro e Ações
  const errorBox = $("#update-error-box");
  const errorText = $("#update-error-text");
  const btnFallback = $("#btn-update-fallback");
  const btnUpdateNow = $("#btn-update-now");
  const btnUpdateLater = $("#btn-update-later");

  // Toast Flutuante
  const updateToast = $("#update-toast");
  const updateToastIcon = $("#update-toast-icon");
  const updateToastTitle = $("#update-toast-title");
  const updateToastText = $("#update-toast-text");
  const btnToastClose = $("#btn-update-toast-close");

  let latestState = null;
  let modalOpen = false;
  let toastTimeout = null;
  let manualCheckRequested = false;
  let postUpdateToastActive = false;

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
    if (postUpdateToastActive && typeof api.ackPostUpdateNotice === "function") {
      postUpdateToastActive = false;
      api.ackPostUpdateNotice().catch(() => {});
    }
  }

  function isModalLocked(state) {
    if (!state) return false;
    if (state.mandatory && state.updateAvailable) return true;
    return ["verifying", "backing_up", "installing"].includes(state.status);
  }

  function openModal() {
    if (!updateOverlay) return;
    modalOpen = true;
    updateOverlay.classList.add("visible");
  }

  function closeModal() {
    if (!updateOverlay) return;
    if (latestState && isModalLocked(latestState)) {
      return;
    }
    modalOpen = false;
    updateOverlay.classList.remove("visible");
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

  function renderState(state) {
    if (!state) return;
    latestState = state;

    // 1. Versão dinâmica no rodapé da sidebar
    if (versionLabel && state.currentVersion) {
      versionLabel.textContent = `Zwei Chat Premium v${state.currentVersion}`;
    }

    // 2. Estado do botão de checagem manual (🔄)
    const isChecking = state.status === "checking";
    const isBusy = ["checking", "downloading", "verifying", "backing_up", "installing"].includes(
      state.status
    );
    if (btnCheckUpdates) {
      btnCheckUpdates.disabled = isBusy;
      btnCheckUpdates.classList.toggle("spinning", isChecking);
    }

    // 3. Feedback de checagem manual iniciada pelo usuário
    if (manualCheckRequested && !isChecking) {
      manualCheckRequested = false;
      if (state.updateAvailable) {
        openModal();
      } else if (state.status === "up_to_date") {
        showToast(
          "✅",
          "Zwei Chat Premium atualizado",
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
            state.status === "downloading" ||
            state.status === "backing_up" ||
            state.status === "installing"
              ? "Ver"
              : "Atualizar";
        }
      }
    }

    // 5. Atualização obrigatória abre overlay automaticamente
    if (state.mandatory && state.updateAvailable) {
      openModal();
    }

    // 6. Kill-switch remoto fecha modal aberto
    if (!state.updateAvailable && !isBusy && state.status !== "error" && modalOpen) {
      modalOpen = false;
      if (updateOverlay) updateOverlay.classList.remove("visible");
    }

    // 7. Conteúdo do Modal
    const locked = isModalLocked(state);
    if (updateOverlay) {
      updateOverlay.classList.toggle(
        "mandatory-mode",
        Boolean(state.mandatory && state.updateAvailable)
      );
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
        (state.latestVersion
          ? `Zwei Chat Premium v${state.latestVersion}`
          : "Atualização Disponível");
    }

    if (currentVersionChip) {
      currentVersionChip.textContent = `v${state.currentVersion || "1.0.1"}`;
    }
    if (targetVersionChip) {
      targetVersionChip.textContent = `v${state.latestVersion || state.currentVersion || "1.0.1"}`;
    }

    // Notas de versão (seguro contra XSS via textContent)
    if (notesList) {
      notesList.innerHTML = "";
      const notes =
        Array.isArray(state.releaseNotes) && state.releaseNotes.length > 0
          ? state.releaseNotes
          : ["Melhorias gerais de estabilidade, desempenho e compatibilidade com a Meta Cloud API."];
      notes.forEach((note) => {
        const li = document.createElement("li");
        li.textContent = note;
        notesList.appendChild(li);
      });
    }

    // Alerta de campanha ativa no Disparador Oficial
    if (activeWorkWarning && activeWorkWarningText) {
      const work = state.activeWork || {};
      const showWorkWarning =
        Boolean(work.broadcastRunning) && !["backing_up", "installing"].includes(state.status);
      activeWorkWarning.classList.toggle("visible", showWorkWarning);
      if (showWorkWarning) {
        activeWorkWarningText.textContent =
          "Há um Disparo Oficial em andamento. Ao atualizar, ele será pausado com segurança e os destinatários pendentes permanecerão salvos.";
      }
    }

    // Barra de progresso e etapas
    const inProgress = ["downloading", "verifying", "backing_up", "installing"].includes(
      state.status
    );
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
          const pct = Math.min(
            100,
            Math.max(0, Number((state.progress && state.progress.percent) || 0))
          );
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
          progressBytes.textContent = "Backup SHA-256";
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
                ? "🚀 Reiniciando Zwei Chat Premium..."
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

    // 8. Toast pós-atualização
    if (state.postUpdateNotice && !postUpdateToastActive) {
      const notice = state.postUpdateNotice;
      const recoveryNote = notice.recoveredFromBackup
        ? " Uma restauração preventiva automática garantiu a integridade dos dados."
        : "";
      showToast(
        "🎉",
        `Zwei Chat Premium atualizado para v${notice.toVersion}!`,
        `Sua conexão WhatsApp, fluxos, campanhas e configurações foram preservados.${recoveryNote}`,
        { autoHideMs: 12000, isPostUpdate: true }
      );
    }
  }

  // Event listeners
  if (btnCheckUpdates && typeof api.checkForUpdates === "function") {
    btnCheckUpdates.addEventListener("click", async () => {
      manualCheckRequested = true;
      await api.checkForUpdates();
    });
  }

  if (sidebarUpdatePill) {
    sidebarUpdatePill.addEventListener("click", async () => {
      if (typeof api.getUpdateState === "function") {
        const freshState = await api.getUpdateState();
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

  if (btnUpdateNow && typeof api.startOneClickUpdate === "function") {
    btnUpdateNow.addEventListener("click", async () => {
      await api.startOneClickUpdate();
    });
  }

  if (btnUpdateLater) {
    btnUpdateLater.addEventListener("click", async () => {
      if (latestState && latestState.status === "downloading" && typeof api.cancelUpdate === "function") {
        await api.cancelUpdate();
      } else {
        closeModal();
      }
    });
  }

  if (btnFallback && typeof api.openUpdateFallback === "function") {
    btnFallback.addEventListener("click", async () => {
      await api.openUpdateFallback();
    });
  }

  if (btnToastClose) {
    btnToastClose.addEventListener("click", hideToast);
  }

  // Inicialização assíncrona
  (async () => {
    if (typeof api.getAppVersion === "function" && versionLabel) {
      try {
        const ver = await api.getAppVersion();
        if (ver) {
          versionLabel.textContent = `Zwei Chat Premium v${ver}`;
        }
      } catch (_e) {}
    }

    if (typeof api.onUpdateStateChanged === "function") {
      api.onUpdateStateChanged((state) => {
        renderState(state);
      });
    }

    if (typeof api.getUpdateState === "function") {
      try {
        const initialState = await api.getUpdateState();
        renderState(initialState);
      } catch (err) {
        console.warn("⚠️ Falha ao obter estado inicial do updater:", err);
      }
    }
  })();
}

// Compatibilidade para testes em ambiente Node.js
if (typeof module !== "undefined" && module.exports) {
  module.exports = { initUpdater, formatBytes };
}
