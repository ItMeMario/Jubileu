// renderer/guiScripts/appGuiModules/settingsModule.js
// Gestão da Interface Comercial de Onboarding e Credenciais da Meta WhatsApp Cloud API

import { $ } from "./domUtils.js";
import { customAlert, customConfirm } from "../utils/confirmModal.js";
import { toastSuccess, toastError, toastWarning } from "../utils/toastNotification.js";
import { openPinModal } from "../utils/pinModal.js";
import { openPhoneManagerModal } from "../utils/phoneManagerModal.js";
import { openPaymentModal } from "../utils/paymentModal.js";
import { initBusinessProfile } from "./businessProfileModule.js";

let businessProfileController = null;
let latestAccountData = null;

/**
 * Abre o Modal de Forma de Pagamento da Meta e sincroniza a tela de Configurações ao fechar
 */
async function launchPaymentModalFlow(api, extra = {}, callbacks = {}) {
  const acct = extra.accountData || latestAccountData || {};
  const result = await openPaymentModal(api, {
    accountData: acct,
    postOnboarding: Boolean(extra.postOnboarding),
  });

  if (result && result.updated) {
    await loadConfigForm(api);
    if (typeof callbacks.onConfigSaved === "function") {
      await callbacks.onConfigSaved();
    }
  }
  return result;
}

/**
 * Abre diretamente a janela integrada de Forma de Pagamento da Meta em 1 clique
 * e reconsulta automaticamente o status ao fechar a janela
 */
async function launchDirectBillingWindow(api, options = {}, callbacks = {}) {
  if (!api || typeof api.openBillingDialog !== "function") {
    await launchPaymentModalFlow(api, {}, callbacks);
    return null;
  }

  const target = options.target || "primary";
  const mode = options.mode || "modal";
  const hadIssueBefore = Boolean(latestAccountData?.hasPaymentIssue);

  const res = await api.openBillingDialog({ target, mode });
  if (!res || !res.success) {
    toastError("Erro ao abrir Meta", res?.error || "Não foi possível abrir a página de pagamento da Meta.");
    return res;
  }

  if (mode === "external") {
    toastSuccess(
      "Página de pagamento aberta no navegador",
      "Após adicionar seu cartão na Meta, clique em 'Verificar Status'."
    );
    return res;
  }

  if (res.alreadyOpen) {
    return res;
  }

  const refreshed = await loadConfigForm(api);
  if (typeof callbacks.onConfigSaved === "function") {
    await callbacks.onConfigSaved();
  }

  const nextData = refreshed?.data || res.health?.data || {};
  if (!nextData.hasPaymentIssue && nextData.paymentStatus === "AVAILABLE") {
    toastSuccess(
      hadIssueBefore ? "Forma de pagamento confirmada!" : "Status verificado na Meta",
      "Sua conta está liberada na Meta para envios."
    );
  } else if (nextData.hasPaymentIssue) {
    toastWarning(
      "Aguardando sincronização da Meta",
      "Se você acabou de adicionar o cartão, a Meta pode levar alguns minutos para liberar o envio. Clique em 'Verificar Status' em instantes."
    );
  }
  return res;
}

/**
 * Abre o Gerenciador Multi-Número / Cadastro / Verificação OTP e sincroniza a tela ao concluir
 */
async function launchPhoneManagerFlow(api, initialTab = "list", callbacks = {}) {
  const result = await openPhoneManagerModal(api, {
    initialTab,
    accountData: latestAccountData,
  });

  if (result && (result.completed || result.switched)) {
    const refreshedHealth = await loadConfigForm(api);
    if (typeof callbacks.onConfigSaved === "function") {
      await callbacks.onConfigSaved();
    }

    if (result.nextAction === "open_pin_register") {
      await launchPinModalFlow(
        api,
        "register",
        { accountData: refreshedHealth?.data || latestAccountData },
        callbacks
      );
    }
  }
  return result;
}

/**
 * Abre o fluxo de Ativação/Gestão/Redefinição API-First de PIN 2FA e encadeia com Gerenciador/OTP se necessário
 */
async function launchPinModalFlow(api, mode, extra = {}, callbacks = {}) {
  const acct = extra.accountData || latestAccountData || {};
  const result = await openPinModal(api, {
    mode,
    displayPhoneNumber: acct.displayPhoneNumber || "",
    verifiedName: acct.verifiedName || "",
    phoneStatus: acct.phoneStatus || "UNKNOWN",
    phoneState: acct.phoneState || acct.phoneStatus || "UNKNOWN",
    postOnboarding: Boolean(extra.postOnboarding),
  });

  if (result && result.completed) {
    const refreshedAfterPin = await loadConfigForm(api);
    if (typeof callbacks.onConfigSaved === "function") {
      await callbacks.onConfigSaved();
    }
    if (extra.postOnboarding && refreshedAfterPin?.data?.hasPaymentIssue) {
      toastWarning(
        "Falta configurar a forma de pagamento",
        "Seu número foi ativado! Use o botão 'Adicionar Forma de Pagamento' para cadastrar seu cartão direto na Meta."
      );
    }
  } else if (result && result.nextAction === "open_phone_manager") {
    await launchPhoneManagerFlow(api, "list", callbacks);
  } else if (result && result.nextAction === "open_phone_verify") {
    await launchPhoneManagerFlow(api, "verify", callbacks);
  }
  return result;
}

/**
 * Atualiza o status visual e preenche os dados da conta na aba de Configurações
 * @param {object} api - Instância da API (window.zweiPremiumApi)
 */
export async function loadConfigForm(api) {
  if (!api || typeof api.getConfig !== "function") return;

  const viewDisconnected = $("#view-disconnected");
  const viewConnected = $("#view-connected");
  const settingsQuickStatus = $("#settings-quick-status");

  // Campos do estado conectado
  const connStatusPill = $("#conn-status-pill");
  const connDeletedBanner = $("#conn-deleted-banner");
  const connDeletedBannerTitle = $("#conn-deleted-banner-title");
  const connDeletedBannerDesc = $("#conn-deleted-banner-desc");
  const btnReconcileReplacement = $("#btn-reconcile-replacement-phone");
  const btnVerifyUnverified = $("#btn-verify-unverified-phone");
  const connPendingBanner = $("#conn-pending-banner");
  const connPaymentBanner = $("#conn-payment-banner");
  const connPaymentBannerTitle = $("#conn-payment-banner-title");
  const connPaymentBannerDesc = $("#conn-payment-banner-desc");
  const connPaymentStatus = $("#conn-payment-status");
  const connPaymentSubtext = $("#conn-payment-subtext");
  const btnManagePayment = $("#btn-manage-payment");
  const btnManagePhones = $("#btn-manage-phones");
  const btnManagePin = $("#btn-manage-pin");
  const connFooterNote = $("#view-connected .connected-footer-note span");
  const connVerifiedName = $("#conn-verified-name");
  const connDisplayPhone = $("#conn-display-phone");
  const connPhoneId = $("#conn-phone-id");
  const connQualityRating = $("#conn-quality-rating");
  const connMessagingTier = $("#conn-messaging-tier");

  // Campos do formulário técnico de suporte
  const cfgAppId = $("#cfg-app-id");
  const cfgConfigId = $("#cfg-config-id");
  const cfgPhoneId = $("#cfg-phone-id");
  const cfgWabaId = $("#cfg-waba-id");
  const cfgBusinessId = $("#cfg-business-id");
  const cfgAccessToken = $("#cfg-access-token");
  const cfgAppSecret = $("#cfg-app-secret");
  const cfgVerifyToken = $("#cfg-verify-token");

  try {
    const config = await api.getConfig();
    if (config) {
      if (cfgAppId) cfgAppId.value = config.appId || "";
      if (cfgConfigId) cfgConfigId.value = config.configId || "";
      if (cfgPhoneId) cfgPhoneId.value = config.phoneNumberId || "";
      if (cfgWabaId) cfgWabaId.value = config.wabaId || "";
      if (cfgBusinessId) cfgBusinessId.value = config.businessId || "";
      if (cfgAccessToken) cfgAccessToken.value = config.accessToken || "";
      if (cfgAppSecret) cfgAppSecret.value = config.appSecret || "";
      if (cfgVerifyToken) cfgVerifyToken.value = config.verifyToken || "";
    }

    // Consulta o diagnóstico de saúde da conta Meta
    const health = await api.getAccountHealth();
    const isConnected = !!(health && health.success && health.data && health.data.isConnected);

    if (isConnected) {
      const data = health.data;
      latestAccountData = data;
      const phoneStatus = String(data.phoneStatus || "").toUpperCase();
      const phoneState = String(data.phoneState || phoneStatus || "CONNECTED").toUpperCase();
      const platformType = String(data.platformType || "").toUpperCase();
      const isDeletedOrBanned = Boolean(data.phoneDeleted) || phoneState === "DELETED" || phoneState === "BANNED";
      const isUnverified = !isDeletedOrBanned && phoneState === "UNVERIFIED";
      const isPendingOrDisconnected =
        !isDeletedOrBanned &&
        !isUnverified &&
        (phoneState === "PENDING" || phoneState === "DISCONNECTED") &&
        platformType !== "SMB";

      // Atualiza campo técnico Business ID se descoberto dinamicamente via Graph API
      if (cfgBusinessId && data.businessId && !cfgBusinessId.value) {
        cfgBusinessId.value = data.businessId;
      }

      const hasPaymentIssue = Boolean(data.hasPaymentIssue);
      const paymentStatus = String(data.paymentStatus || "UNKNOWN").toUpperCase();
      const canSendMessage = String(data.canSendMessage || "UNKNOWN").toUpperCase();
      const isAccountRestricted = !hasPaymentIssue && paymentStatus === "BLOCKED_OTHER";

      // Exibe card de Conectado e oculta Onboarding
      if (viewDisconnected) viewDisconnected.style.display = "none";
      if (viewConnected) viewConnected.style.display = "block";
      if (btnManagePhones) btnManagePhones.style.display = "inline-flex";
      if (btnManagePayment) {
        btnManagePayment.style.display = "inline-flex";
        btnManagePayment.classList.toggle("btn-payment-alert", hasPaymentIssue || isAccountRestricted);
        btnManagePayment.textContent = hasPaymentIssue
          ? "💳 Pagamento Pendente"
          : "💳 Forma de Pagamento";
      }

      if (settingsQuickStatus) {
        if (isDeletedOrBanned) {
          settingsQuickStatus.className = "status-pill status-red";
          settingsQuickStatus.innerHTML =
            phoneState === "BANNED"
              ? '<span class="status-dot"></span> Linha Restrita'
              : '<span class="status-dot"></span> Número Deletado';
        } else if (isUnverified) {
          settingsQuickStatus.className = "status-pill status-yellow";
          settingsQuickStatus.innerHTML = '<span class="status-dot"></span> Verificação Pendente';
        } else if (isPendingOrDisconnected) {
          settingsQuickStatus.className = "status-pill status-yellow";
          settingsQuickStatus.innerHTML = '<span class="status-dot"></span> Registro Pendente';
        } else if (hasPaymentIssue) {
          settingsQuickStatus.className = "status-pill status-yellow";
          settingsQuickStatus.innerHTML = '<span class="status-dot"></span> Pagamento Pendente';
        } else if (isAccountRestricted) {
          settingsQuickStatus.className = "status-pill status-yellow";
          settingsQuickStatus.innerHTML = '<span class="status-dot"></span> Conectado (Restrição)';
        } else {
          settingsQuickStatus.className = "status-pill status-green";
          settingsQuickStatus.innerHTML = '<span class="status-dot"></span> Conectado';
        }
      }

      if (connStatusPill) {
        if (isDeletedOrBanned) {
          connStatusPill.className = "status-pill status-red";
          connStatusPill.innerHTML =
            phoneState === "BANNED"
              ? '<span class="status-dot"></span> Linha Bloqueada / Restrita na Meta'
              : '<span class="status-dot"></span> Número Deletado na Meta (ID antigo)';
        } else if (isUnverified) {
          connStatusPill.className = "status-pill status-yellow";
          connStatusPill.innerHTML = '<span class="status-dot"></span> Verificação SMS/Ligação Pendente';
        } else if (isPendingOrDisconnected) {
          connStatusPill.className = "status-pill status-yellow";
          connStatusPill.innerHTML =
            phoneState === "DISCONNECTED"
              ? '<span class="status-dot"></span> Desconectado na Cloud API'
              : '<span class="status-dot"></span> Registro Pendente (PENDING)';
        } else if (hasPaymentIssue) {
          connStatusPill.className = "status-pill status-yellow";
          connStatusPill.innerHTML = '<span class="status-dot"></span> WhatsApp Conectado (Pagamento Pendente)';
        } else if (isAccountRestricted) {
          connStatusPill.className = "status-pill status-yellow";
          connStatusPill.innerHTML =
            canSendMessage === "LIMITED"
              ? '<span class="status-dot"></span> WhatsApp Conectado (Restrição Parcial na Meta)'
              : '<span class="status-dot"></span> WhatsApp Conectado (Envio Restrito na Meta)';
        } else {
          connStatusPill.className = "status-pill status-green";
          connStatusPill.innerHTML = '<span class="status-dot"></span> WhatsApp Conectado e Operacional';
        }
      }

      if (connDeletedBanner) {
        if (isDeletedOrBanned || isUnverified) {
          connDeletedBanner.style.display = "flex";
          connDeletedBanner.classList.toggle("is-warning", isUnverified);
          const candidate = data.replacementCandidate || null;

          if (isUnverified) {
            if (connDeletedBannerTitle) {
              connDeletedBannerTitle.textContent = "📲 Confirmação por SMS ou Ligação Pendente";
            }
            if (connDeletedBannerDesc) {
              connDeletedBannerDesc.textContent =
                "Este número já está na sua conta Meta, mas ainda precisa confirmar o código de 6 dígitos por SMS ou Ligação antes de definir o PIN e operar.";
            }
            if (btnReconcileReplacement) btnReconcileReplacement.style.display = "none";
            if (btnVerifyUnverified) btnVerifyUnverified.style.display = "inline-flex";
          } else {
            if (connDeletedBannerTitle) {
              connDeletedBannerTitle.textContent =
                phoneState === "BANNED"
                  ? "🚫 Linha restrita/bloqueada na Meta"
                  : "⚠️ Número deletado na Meta (Phone Number ID desatualizado)";
            }
            if (connDeletedBannerDesc) {
              connDeletedBannerDesc.textContent = candidate
                ? `O ID antigo foi removido na Meta, mas encontramos o número ${candidate.displayPhoneNumber} ativo/recadastrado na sua conta (novo ID ${candidate.id} • ${candidate.phoneState}). Clique ao lado para reconectar em 1 clique.`
                : "O Phone Number ID salvo nesta máquina foi deletado/desativado na Meta. Troque para outro número da sua conta ou recadastre o telefone direto aqui pelo Zwei.";
            }
            if (btnReconcileReplacement) {
              btnReconcileReplacement.style.display = candidate ? "inline-flex" : "none";
            }
            if (btnVerifyUnverified) btnVerifyUnverified.style.display = "none";
          }
        } else {
          connDeletedBanner.style.display = "none";
        }
      }

      if (connPendingBanner) {
        connPendingBanner.style.display = isPendingOrDisconnected ? "flex" : "none";
      }

      if (connPaymentBanner) {
        connPaymentBanner.style.display = hasPaymentIssue ? "flex" : "none";
        if (hasPaymentIssue) {
          if (connPaymentBannerTitle) {
            connPaymentBannerTitle.textContent = "💳 Forma de pagamento pendente na Meta";
          }
          if (connPaymentBannerDesc) {
            connPaymentBannerDesc.textContent =
              "Seu número foi conectado, mas a Meta ainda não identificou um cartão válido vinculado à sua conta de mensagens. Você continua recebendo mensagens, mas disparos em massa ficam bloqueados até adicionar o cartão.";
          }
        }
      }

      if (connPaymentStatus) {
        if (hasPaymentIssue || paymentStatus === "MISSING_OR_INVALID") {
          connPaymentStatus.innerHTML =
            '<span class="status-pill status-red"><span class="status-dot"></span> PENDENTE</span>';
          if (connPaymentSubtext) {
            connPaymentSubtext.textContent = "Disparos bloqueados • Clique para adicionar cartão";
          }
        } else if (paymentStatus === "AVAILABLE") {
          connPaymentStatus.innerHTML =
            '<span class="status-pill status-green"><span class="status-dot"></span> ATIVA</span>';
          if (connPaymentSubtext) {
            connPaymentSubtext.textContent = data.wabaCurrency
              ? `Conta liberada (${data.wabaCurrency}) • Clique para gerenciar`
              : "Conta liberada • Clique para gerenciar";
          }
        } else if (paymentStatus === "BLOCKED_OTHER") {
          connPaymentStatus.innerHTML =
            '<span class="status-pill status-yellow"><span class="status-dot"></span> RESTRIÇÃO</span>';
          if (connPaymentSubtext) {
            connPaymentSubtext.textContent = "Envios podem ser limitados • Clique para entender";
          }
        } else {
          connPaymentStatus.innerHTML =
            '<span class="status-pill status-yellow"><span class="status-dot"></span> GERENCIAR</span>';
          if (connPaymentSubtext) {
            connPaymentSubtext.textContent = "Clique para adicionar ou conferir cartão";
          }
        }
      }

      if (btnManagePin) {
        if (platformType === "SMB" || isDeletedOrBanned || isUnverified) {
          btnManagePin.style.display = "none";
        } else {
          btnManagePin.style.display = "inline-flex";
          btnManagePin.textContent = isPendingOrDisconnected ? "🔐 Ativar Número (PIN)" : "🔐 Gerenciar PIN";
        }
      }

      if (connFooterNote) {
        if (isDeletedOrBanned) {
          connFooterNote.textContent =
            "⚠️ Esta linha não pode enviar mensagens enquanto apontar para um ID deletado. Use os botões acima para sincronizar ou recadastrar o número.";
        } else if (isUnverified) {
          connFooterNote.textContent =
            "📲 Conclua a verificação por SMS/Ligação acima e em seguida defina o PIN de 6 dígitos para liberar sua linha.";
        } else if (isPendingOrDisconnected) {
          connFooterNote.textContent =
            "⚠️ Conclua o registro acima com seu PIN de 6 dígitos para ativar disparos, respostas automáticas e edição de perfil.";
        } else if (hasPaymentIssue) {
          connFooterNote.textContent =
            "💳 Número conectado, mas falta adicionar uma forma de pagamento na Meta para liberar disparos em massa e novas conversas.";
        } else if (isAccountRestricted) {
          connFooterNote.textContent =
            "⚠️ Número conectado, mas a Meta indicou uma restrição de envio na conta. Clique em 'Forma de Pagamento' acima para entender o impacto e regularizar.";
        } else {
          connFooterNote.textContent =
            "💡 Seu robô está pronto para disparos em massa oficiais e atendimento automático.";
        }
      }

      if (connVerifiedName) connVerifiedName.textContent = data.verifiedName || "Nome Comercial Registrado";
      if (connDisplayPhone) connDisplayPhone.textContent = data.displayPhoneNumber || "Número Ativo";
      if (connPhoneId) connPhoneId.textContent = `ID do Telefone: ${config?.phoneNumberId || "-"}`;
      if (connMessagingTier) connMessagingTier.textContent = data.messagingLimitTier || "TIER_1K";

      if (connQualityRating) {
        const rating = (data.qualityRating || "GREEN").toUpperCase();
        let pillClass = "status-green";
        if (rating === "YELLOW") pillClass = "status-yellow";
        else if (rating === "RED" || rating === "UNKNOWN") pillClass = "status-red";

        connQualityRating.innerHTML = `<span class="status-pill ${pillClass}"><span class="status-dot"></span> ${rating}</span>`;
      }

      if (businessProfileController) {
        businessProfileController.setConnectionState({
          isConnected: true,
          phoneNumberId: config?.phoneNumberId || "",
          verifiedName: data.verifiedName || "Nome Comercial Registrado",
          displayPhoneNumber: data.displayPhoneNumber || "",
          phoneStatus: data.phoneStatus || "",
          phoneState: phoneState,
          phoneDeleted: Boolean(data.phoneDeleted),
          platformType: data.platformType || "",
        });
      }
      return health;
    } else if (health && health.hasSavedCredentials && health.transientError) {
      latestAccountData = health.data || null;
      if (connDeletedBanner) connDeletedBanner.style.display = "none";
      if (connPendingBanner) connPendingBanner.style.display = "none";
      if (connPaymentBanner) connPaymentBanner.style.display = "none";
      if (btnManagePayment) btnManagePayment.style.display = "none";
      if (btnManagePin) btnManagePin.style.display = "none";
      if (btnManagePhones) btnManagePhones.style.display = "none";
      // Credenciais existem e estão preservadas, mas houve falha temporária de rede/Meta:
      // NÃO retorna ao onboarding para evitar dar a impressão de desconexão
      if (viewDisconnected) viewDisconnected.style.display = "none";
      if (viewConnected) viewConnected.style.display = "block";

      if (settingsQuickStatus) {
        settingsQuickStatus.className = "status-pill status-yellow";
        settingsQuickStatus.innerHTML = '<span class="status-dot"></span> Sem resposta da Meta';
      }

      if (connVerifiedName) {
        connVerifiedName.textContent = health.data?.verifiedName || "Conta vinculada (aguardando rede)";
      }
      if (connDisplayPhone) {
        connDisplayPhone.textContent = health.data?.displayPhoneNumber || "Credenciais preservadas";
      }
      if (connPhoneId) {
        connPhoneId.textContent = `ID do Telefone: ${config?.phoneNumberId || "-"}`;
      }
      if (connQualityRating) {
        connQualityRating.innerHTML =
          '<span class="status-pill status-yellow"><span class="status-dot"></span> RECONECTANDO</span>';
      }
      return health;
    } else {
      latestAccountData = null;
      if (connDeletedBanner) connDeletedBanner.style.display = "none";
      if (connPendingBanner) connPendingBanner.style.display = "none";
      if (connPaymentBanner) connPaymentBanner.style.display = "none";
      if (btnManagePayment) btnManagePayment.style.display = "none";
      if (btnManagePin) btnManagePin.style.display = "none";
      if (btnManagePhones) btnManagePhones.style.display = "none";
      // Exibe card de Onboarding e oculta Conectado
      if (viewDisconnected) viewDisconnected.style.display = "block";
      if (viewConnected) viewConnected.style.display = "none";

      if (settingsQuickStatus) {
        settingsQuickStatus.className = "status-pill status-red";
        settingsQuickStatus.innerHTML = health?.authExpired
          ? '<span class="status-dot"></span> Sessão Expirada'
          : '<span class="status-dot"></span> Desconectado';
      }

      if (businessProfileController) {
        businessProfileController.setConnectionState({ isConnected: false });
      }
      return health;
    }
  } catch (error) {
    latestAccountData = null;
    console.error("Erro ao carregar status da conta nas configurações:", error);
    if (viewDisconnected) viewDisconnected.style.display = "block";
    if (viewConnected) viewConnected.style.display = "none";
    if (settingsQuickStatus) {
      settingsQuickStatus.className = "status-pill status-red";
      settingsQuickStatus.innerHTML = '<span class="status-dot"></span> Erro de Conexão';
    }
    if (businessProfileController) {
      businessProfileController.setConnectionState({ isConnected: false });
    }
  }
}

/**
 * Inicializa os ouvintes de eventos da aba de Configurações
 * @param {object} api - Instância da API
 * @param {object} [callbacks={}]
 * @param {Function} [callbacks.onConfigSaved] - Callback disparado após alteração de conexão
 */
export function initSettings(api, callbacks = {}) {
  // Inicializa o sub-módulo de Edição de Perfil Comercial do WhatsApp
  businessProfileController = initBusinessProfile(api, {
    onRequestActivatePhone: () => launchPinModalFlow(api, "register", {}, callbacks),
    onRequestManagePhones: () => launchPhoneManagerFlow(api, "list", callbacks),
    onRequestVerifyPhone: () => launchPhoneManagerFlow(api, "verify", callbacks),
  });

  // Botões de Onboarding, Multi-Número, OTP, Registro/PIN 2FA e Conexão Comercial
  const btnStartOnboarding = $("#btn-start-onboarding");
  const btnOnboardingText = $("#btn-onboarding-text");
  const btnRefreshSettings = $("#btn-refresh-settings-status");
  const btnDisconnectAccount = $("#btn-disconnect-account");
  const btnManagePayment = $("#btn-manage-payment");
  const btnAddPaymentDirect = $("#btn-add-payment-direct");
  const btnPaymentMoreOptions = $("#btn-payment-more-options");
  const btnRecheckPaymentStatus = $("#btn-recheck-payment-status");
  const connPaymentInfoBox = $("#conn-payment-info-box");
  const btnManagePhones = $("#btn-manage-phones");
  const btnManagePin = $("#btn-manage-pin");
  const btnActivatePendingPhone = $("#btn-activate-pending-phone");
  const btnPendingForgotPin = $("#btn-pending-forgot-pin");
  const btnReconcileReplacement = $("#btn-reconcile-replacement-phone");
  const btnVerifyUnverified = $("#btn-verify-unverified-phone");
  const btnOpenPhoneManagerFromBanner = $("#btn-open-phone-manager-from-banner");

  if (btnManagePayment) {
    btnManagePayment.addEventListener("click", async () => {
      await launchPaymentModalFlow(api, {}, callbacks);
    });
  }

  if (connPaymentInfoBox) {
    connPaymentInfoBox.addEventListener("click", async () => {
      await launchPaymentModalFlow(api, {}, callbacks);
    });
  }

  if (btnPaymentMoreOptions) {
    btnPaymentMoreOptions.addEventListener("click", async () => {
      await launchPaymentModalFlow(api, {}, callbacks);
    });
  }

  if (btnAddPaymentDirect) {
    btnAddPaymentDirect.addEventListener("click", async () => {
      btnAddPaymentDirect.disabled = true;
      const origText = btnAddPaymentDirect.textContent;
      btnAddPaymentDirect.textContent = "⏳ Abrindo janela da Meta...";
      try {
        await launchDirectBillingWindow(api, { target: "primary", mode: "modal" }, callbacks);
      } finally {
        btnAddPaymentDirect.disabled = false;
        btnAddPaymentDirect.textContent = origText;
      }
    });
  }

  if (btnRecheckPaymentStatus) {
    btnRecheckPaymentStatus.addEventListener("click", async () => {
      btnRecheckPaymentStatus.disabled = true;
      const origText = btnRecheckPaymentStatus.textContent;
      btnRecheckPaymentStatus.textContent = "Verificando...";
      try {
        const refreshed = await loadConfigForm(api);
        const data = refreshed?.data || {};
        if (!data.hasPaymentIssue && data.paymentStatus === "AVAILABLE") {
          toastSuccess("Forma de pagamento confirmada!", "Sua conta está liberada na Meta para envios.");
        } else if (data.hasPaymentIssue) {
          toastWarning(
            "Pagamento ainda pendente na Meta",
            "Se você acabou de adicionar o cartão, aguarde alguns minutos para a Meta sincronizar e tente novamente."
          );
        } else {
          toastSuccess("Status atualizado", "Diagnóstico da conta atualizado.");
        }
      } finally {
        btnRecheckPaymentStatus.disabled = false;
        btnRecheckPaymentStatus.textContent = origText;
      }
    });
  }

  if (btnManagePhones) {
    btnManagePhones.addEventListener("click", async () => {
      await launchPhoneManagerFlow(api, "list", callbacks);
    });
  }

  if (btnOpenPhoneManagerFromBanner) {
    btnOpenPhoneManagerFromBanner.addEventListener("click", async () => {
      await launchPhoneManagerFlow(api, "list", callbacks);
    });
  }

  if (btnVerifyUnverified) {
    btnVerifyUnverified.addEventListener("click", async () => {
      await launchPhoneManagerFlow(api, "verify", callbacks);
    });
  }

  if (btnReconcileReplacement) {
    btnReconcileReplacement.addEventListener("click", async () => {
      const candidate = latestAccountData?.replacementCandidate;
      if (!candidate || !candidate.id) {
        await launchPhoneManagerFlow(api, "list", callbacks);
        return;
      }
      btnReconcileReplacement.disabled = true;
      btnReconcileReplacement.textContent = "⏳ Reconectando...";
      try {
        const res = await api.switchPhoneNumber(candidate.id);
        if (res && res.success) {
          toastSuccess(
            "Linha sincronizada com o novo ID!",
            `Agora operando com ${candidate.displayPhoneNumber} (ID ${candidate.id}).`
          );
          const nextHealth = await loadConfigForm(api);
          if (typeof callbacks.onConfigSaved === "function") {
            await callbacks.onConfigSaved();
          }
          const nextState = String(nextHealth?.data?.phoneState || "").toUpperCase();
          if (nextState === "UNVERIFIED") {
            await launchPhoneManagerFlow(api, "verify", callbacks);
          } else if (nextState === "PENDING" || nextState === "DISCONNECTED") {
            await launchPinModalFlow(api, "register", { accountData: nextHealth?.data }, callbacks);
          }
        } else {
          toastError("Erro ao sincronizar", res?.error || "Não foi possível trocar para o novo ID.");
        }
      } catch (err) {
        toastError("Erro ao sincronizar", err.message);
      } finally {
        btnReconcileReplacement.disabled = false;
        btnReconcileReplacement.textContent = "✨ Reconectar ao Novo ID Detectado";
      }
    });
  }

  if (btnManagePin) {
    btnManagePin.addEventListener("click", async () => {
      const st = String(latestAccountData?.phoneState || latestAccountData?.phoneStatus || "").toUpperCase();
      const needsReg = st === "PENDING" || st === "DISCONNECTED";
      await launchPinModalFlow(api, needsReg ? "register" : "change", {}, callbacks);
    });
  }

  if (btnActivatePendingPhone) {
    btnActivatePendingPhone.addEventListener("click", async () => {
      await launchPinModalFlow(api, "register", {}, callbacks);
    });
  }

  if (btnPendingForgotPin) {
    btnPendingForgotPin.addEventListener("click", async () => {
      await launchPinModalFlow(api, "recover", {}, callbacks);
    });
  }

  // Accordion do Modo Técnico
  const toggleTechnicalMode = $("#toggle-technical-mode");
  const technicalModeBody = $("#technical-mode-body");
  const accordionArrow = $("#accordion-arrow");

  // Formulário Manual de Suporte
  const formMetaConfig = $("#form-meta-config");
  const cfgAppId = $("#cfg-app-id");
  const cfgConfigId = $("#cfg-config-id");
  const cfgPhoneId = $("#cfg-phone-id");
  const cfgWabaId = $("#cfg-waba-id");
  const cfgBusinessId = $("#cfg-business-id");
  const cfgAccessToken = $("#cfg-access-token");
  const cfgAppSecret = $("#cfg-app-secret");
  const cfgVerifyToken = $("#cfg-verify-token");
  const btnTestMetaConfig = $("#btn-test-meta-config");

  // ====================================================
  // 1. AÇÃO: INICIAR ONBOARDING META (EMBEDDED SIGNUP)
  // ====================================================
  if (btnStartOnboarding) {
    btnStartOnboarding.addEventListener("click", async () => {
      btnStartOnboarding.disabled = true;
      if (btnOnboardingText) {
        btnOnboardingText.textContent = "Aguardando cadastro na janela da Meta...";
      }

      try {
        const res = await api.startEmbeddedSignup();

        if (res && res.success) {
          const latestHealth = await loadConfigForm(api);
          if (typeof callbacks.onConfigSaved === "function") {
            await callbacks.onConfigSaved();
          }

          const acct = latestHealth?.data || res.data?.health || {};
          const acctState = String(acct.phoneState || acct.phoneStatus || "").toUpperCase();
          const acctPlatform = String(acct.platformType || "").toUpperCase();

          if (acctState === "DELETED" || acct.phoneDeleted) {
            await launchPhoneManagerFlow(api, "list", callbacks);
          } else if (acctState === "UNVERIFIED") {
            await launchPhoneManagerFlow(api, "verify", callbacks);
          } else if ((acctState === "PENDING" || acctState === "DISCONNECTED") && acctPlatform !== "SMB") {
            await launchPinModalFlow(
              api,
              "register",
              { postOnboarding: true, accountData: acct },
              callbacks
            );
          } else if (acct.hasPaymentIssue) {
            await launchPaymentModalFlow(
              api,
              { postOnboarding: true, accountData: acct },
              callbacks
            );
          } else {
            await customAlert("✅ WhatsApp Comercial conectado e verificado com sucesso!");
          }
        } else if (res && res.cancelled) {
          // Usuário fechou o diálogo sem concluir
          console.log("Onboarding cancelado pelo usuário.");
        } else {
          const errDetail = res?.error || "Não foi possível concluir o vínculo com a Meta.";
          await customAlert(
            `⚠️ Aviso de Conexão: ${errDetail}\n\n💡 Dica de Suporte: Você pode consultar ou copiar o Relatório de Diagnóstico completo em "Opções Avançadas & Suporte Técnico".`
          );
        }
      } catch (err) {
        await customAlert(`❌ Erro ao abrir janela de conexão: ${err.message}`);
      } finally {
        btnStartOnboarding.disabled = false;
        if (btnOnboardingText) {
          btnOnboardingText.textContent = "Conectar meu WhatsApp Comercial";
        }
      }
    });
  }

  // ====================================================
  // 2. AÇÃO: DESVINCULAR NÚMERO
  // ====================================================
  if (btnDisconnectAccount) {
    btnDisconnectAccount.addEventListener("click", async () => {
      const confirmed = await customConfirm(
        "Tem certeza que deseja desvincular este número de WhatsApp do sistema? Os disparos e respostas automáticas serão pausados até que uma nova conexão seja feita.",
        "Desconectar WhatsApp",
        "Sim, Desvincular",
        "Cancelar",
        "btn-danger"
      );

      if (!confirmed) return;

      try {
        const res = await api.disconnectAccount();
        if (res && res.success) {
          await customAlert("Conta desvinculada com sucesso.");
          await loadConfigForm(api);
          if (typeof callbacks.onConfigSaved === "function") {
            await callbacks.onConfigSaved();
          }
        } else {
          await customAlert("❌ Falha ao desvincular conta.");
        }
      } catch (err) {
        await customAlert(`❌ Erro ao desvincular: ${err.message}`);
      }
    });
  }

  // ====================================================
  // 3. AÇÃO: ATUALIZAR STATUS
  // ====================================================
  if (btnRefreshSettings) {
    btnRefreshSettings.addEventListener("click", async () => {
      btnRefreshSettings.disabled = true;
      btnRefreshSettings.textContent = "Atualizando...";
      await loadConfigForm(api);
      btnRefreshSettings.disabled = false;
      btnRefreshSettings.textContent = "🔄 Atualizar Diagnóstico";
    });
  }

  // ====================================================
  // 4. ACCORDION DO MODO TÉCNICO
  // ====================================================
  if (toggleTechnicalMode && technicalModeBody) {
    toggleTechnicalMode.addEventListener("click", () => {
      const isHidden = technicalModeBody.style.display === "none";
      technicalModeBody.style.display = isHidden ? "block" : "none";
      if (accordionArrow) {
        accordionArrow.classList.toggle("open", isHidden);
      }
    });
  }

  // ====================================================
  // 5. SALVAR MANUALMENTE (MODO TÉCNICO)
  // ====================================================
  if (formMetaConfig) {
    formMetaConfig.addEventListener("submit", async (e) => {
      e.preventDefault();

      const newConfig = {
        appId: cfgAppId?.value?.trim() || "",
        configId: cfgConfigId?.value?.trim() || "",
        phoneNumberId: cfgPhoneId?.value?.trim() || "",
        wabaId: cfgWabaId?.value?.trim() || "",
        businessId: cfgBusinessId?.value?.trim() || "",
        accessToken: cfgAccessToken?.value?.trim() || "",
        verifyToken: cfgVerifyToken?.value?.trim() || "",
      };

      // Apenas adiciona appSecret se o desenvolvedor preencheu explicitamente o campo avançado
      const secretInput = cfgAppSecret?.value?.trim();
      if (secretInput) {
        newConfig.appSecret = secretInput;
      }

      try {
        const res = await api.saveConfig(newConfig);
        if (res && res.success) {
          await customAlert("✅ Credenciais salvas com sucesso!");
          await loadConfigForm(api);
          if (typeof callbacks.onConfigSaved === "function") {
            await callbacks.onConfigSaved();
          }
        } else {
          await customAlert("❌ Falha ao salvar configurações.");
        }
      } catch (err) {
        await customAlert(`❌ Erro ao salvar: ${err.message}`);
      }
    });
  }

  // ====================================================
  // 6. TESTAR CONEXÃO (MODO TÉCNICO)
  // ====================================================
  if (btnTestMetaConfig) {
    btnTestMetaConfig.addEventListener("click", async () => {
      btnTestMetaConfig.disabled = true;
      btnTestMetaConfig.textContent = "Testando...";

      try {
        const testData = {
          phoneNumberId: cfgPhoneId?.value?.trim() || "",
          wabaId: cfgWabaId?.value?.trim() || "",
          accessToken: cfgAccessToken?.value?.trim() || "",
        };

        const res = await api.testConnection(testData);

        if (res && res.success && res.data) {
          const name = res.data.verified_name || res.data.displayPhoneNumber || "OK";
          const rating = res.data.quality_rating || "GREEN";
          await customAlert(
            `✅ Conexão bem-sucedida com a Meta!\nNome Verificado: ${name}\nQuality Rating: ${rating}`
          );
        } else {
          const errDetail = res?.error || "Verifique o Access Token e os IDs informados.";
          await customAlert(`⚠️ Falha no teste de conexão: ${errDetail}`);
        }
      } catch (error) {
        await customAlert(`❌ Erro no teste de conexão: ${error.message}`);
      } finally {
        btnTestMetaConfig.disabled = false;
        btnTestMetaConfig.textContent = "🔍 Testar Conexão";
      }
    });
  }

  // ====================================================
  // 6. AÇÃO: VISUALIZAR E COPIAR DIAGNÓSTICO DE ONBOARDING
  // ====================================================
  const btnViewDiag = $("#btn-view-onboarding-diag");
  const btnCopyDiag = $("#btn-copy-onboarding-diag");

  if (btnViewDiag) {
    btnViewDiag.addEventListener("click", async () => {
      try {
        if (typeof api.getLastOnboardingDiagnostics !== "function") {
          await customAlert("API de diagnóstico não disponível nesta versão.");
          return;
        }

        const diag = await api.getLastOnboardingDiagnostics();
        if (!diag) {
          await customAlert("Nenhuma tentativa recente de onboarding foi registrada ainda.");
          return;
        }

        const stagesText = Array.isArray(diag.stages)
          ? diag.stages.map((s) => `  • [${s.status}] ${s.stage} (${s.durationMs || 0}ms)`).join("\n")
          : "  Nenhuma etapa registrada";

        const summary =
          `📊 Relatório da Última Conexão com a Meta\n\n` +
          `• Horário: ${diag.timestamp || "--"}\n` +
          `• App ID: ${diag.appId || "--"}\n` +
          `• Config ID: ${diag.configId || "--"}\n` +
          `• Sucesso: ${diag.success ? "✅ SIM" : "❌ NÃO"}\n` +
          `• Erro: ${diag.error || "Nenhum erro registrado"}\n\n` +
          `🏢 Identificação:\n` +
          `• WABA ID: ${diag.discovered?.wabaId || "Não identificado"}\n` +
          `• Telefone: ${diag.discovered?.displayPhoneNumber || diag.discovered?.phoneNumberId || "Não identificado"}\n\n` +
          `⚙️ Etapas de Execução:\n${stagesText}`;

        await customAlert(summary);
      } catch (e) {
        await customAlert(`Erro ao consultar diagnóstico: ${e.message}`);
      }
    });
  }

  if (btnCopyDiag) {
    btnCopyDiag.addEventListener("click", async () => {
      try {
        if (typeof api.getLastOnboardingDiagnostics !== "function") {
          await customAlert("API de diagnóstico não disponível nesta versão.");
          return;
        }

        const diag = await api.getLastOnboardingDiagnostics();
        if (!diag) {
          await customAlert("Nenhum relatório de diagnóstico encontrado para copiar.");
          return;
        }

        await navigator.clipboard.writeText(JSON.stringify(diag, null, 2));
        await customAlert("✅ Relatório de diagnóstico completo copiado para a área de transferência! Envie para o suporte técnico se necessário.");
      } catch (e) {
        await customAlert(`Erro ao copiar relatório: ${e.message}`);
      }
    });
  }

  return {
    loadConfigForm: () => loadConfigForm(api),
  };
}

// Compatibilidade para testes em ambiente Node.js
if (typeof module !== "undefined" && module.exports) {
  module.exports = { loadConfigForm, initSettings };
}
