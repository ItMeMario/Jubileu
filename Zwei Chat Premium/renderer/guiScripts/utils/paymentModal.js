// renderer/guiScripts/utils/paymentModal.js
// Modal integrado para Diagnóstico e Configuração de Forma de Pagamento na Meta (Billing Hub)
// Construído 100% via DOM API (createElement / textContent) — zero innerHTML.

import { toastSuccess, toastError, toastWarning } from "./toastNotification.js";

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null) continue;
    if (k === "className") node.className = v;
    else if (k === "textContent") node.textContent = v;
    else if (k === "style" && typeof v === "object") Object.assign(node.style, v);
    else if (k.startsWith("on") && typeof v === "function") {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else {
      node.setAttribute(k, String(v));
    }
  }
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === null || child === undefined) continue;
    if (typeof child === "string") node.appendChild(document.createTextNode(child));
    else node.appendChild(child);
  }
  return node;
}

function getPaymentStatusMeta(state) {
  const status = String(state?.paymentStatus || "UNKNOWN").toUpperCase();
  const canSend = String(state?.canSendMessage || "UNKNOWN").toUpperCase();

  if (state?.hasPaymentIssue || status === "MISSING_OR_INVALID") {
    return {
      cls: "is-pending",
      pillCls: "status-red",
      pillText: "Pagamento Pendente",
      title: "Forma de pagamento pendente na Meta",
      lines: [
        "Nenhuma forma de pagamento válida está vinculada à sua conta de mensagens.",
      ],
    };
  }

  if (status === "AVAILABLE") {
    return {
      cls: "is-ok",
      pillCls: "status-green",
      pillText: "Ativo / Liberado",
      title: "Conta liberada pela Meta",
      lines: [
        "Sua conta está ativa e sem pendências de cobrança no painel da Meta.",
      ],
    };
  }

  if (status === "BLOCKED_OTHER") {
    const isLimited = canSend === "LIMITED";

    if (isLimited) {
      return {
        cls: "is-warning",
        pillCls: "status-yellow",
        pillText: "Restrição Parcial",
        title: "Conta com restrição parcial na Meta",
        lines: [
          "A verificação da empresa ainda está pendente no painel da Meta.",
        ],
      };
    }

    return {
      cls: "is-pending",
      pillCls: "status-red",
      pillText: "Envio Bloqueado",
      title: "Envios bloqueados pela Meta",
      lines: [
        "Há uma pendência ativa na sua conta comercial no painel da Meta.",
        "Os disparos em massa e novos envios ficam bloqueados até regularizar a forma de pagamento e as pendências da conta.",
      ],
    };
  }

  return {
    cls: "is-neutral",
    pillCls: "status-yellow",
    pillText: "Verificar na Meta",
    title: "Forma de pagamento na Meta",
    lines: [
      "Não foi possível confirmar automaticamente o status da cobrança na Meta.",
    ],
  };
}

/**
 * Abre o modal de Forma de Pagamento da Meta no Zwei Chat Premium.
 *
 * @param {object} api - window.zweiPremiumApi
 * @param {object} [options={}]
 * @param {object|null} [options.accountData=null]
 * @param {boolean} [options.postOnboarding=false]
 * @returns {Promise<{ updated: boolean, paymentStatus: string, hasPaymentIssue: boolean }>}
 */
export function openPaymentModal(api, options = {}) {
  return new Promise((resolve) => {
    const initialAcct = options.accountData || {};
    let state = {
      displayPhoneNumber: initialAcct.displayPhoneNumber || "",
      verifiedName: initialAcct.verifiedName || "",
      paymentStatus: initialAcct.paymentStatus || "UNKNOWN",
      hasPaymentIssue: Boolean(initialAcct.hasPaymentIssue),
      canSendMessage: initialAcct.canSendMessage || "UNKNOWN",
      paymentErrors: Array.isArray(initialAcct.paymentErrors) ? initialAcct.paymentErrors : [],
      otherErrors: Array.isArray(initialAcct.otherErrors) ? initialAcct.otherErrors : [],
    };

    let busy = false;
    let busyLabel = "";
    let statusNotice = "";
    let statusNoticeType = "info"; // "info" | "success" | "warning" | "error"
    let updated = false;
    let isClosed = false;

    const overlay = el("div", { className: "modal-overlay payment-modal-overlay" });
    overlay.style.display = "flex";
    const dialog = el("div", {
      className: "modal-content payment-modal-content",
      role: "dialog",
      "aria-modal": "true",
    });
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);

    const close = () => {
      if (isClosed) return;
      isClosed = true;
      document.removeEventListener("keydown", handleKeydown);
      overlay.remove();
      resolve({
        updated,
        paymentStatus: state.paymentStatus,
        hasPaymentIssue: state.hasPaymentIssue,
      });
    };

    const handleKeydown = (e) => {
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        close();
      }
    };
    document.addEventListener("keydown", handleKeydown);

    overlay.addEventListener("click", (e) => {
      if (e.target === overlay && !busy) {
        close();
      }
    });

    function applyBillingPayload(payload) {
      if (!payload || typeof payload !== "object") return;
      const src = payload.data && typeof payload.data === "object" ? payload.data : payload;
      if (src.paymentStatus) state.paymentStatus = src.paymentStatus;
      if (src.hasPaymentIssue !== undefined) state.hasPaymentIssue = Boolean(src.hasPaymentIssue);
      if (src.canSendMessage) state.canSendMessage = src.canSendMessage;
      if (Array.isArray(src.paymentErrors)) state.paymentErrors = src.paymentErrors;
      if (Array.isArray(src.otherErrors)) state.otherErrors = src.otherErrors;
      if (src.displayPhoneNumber) state.displayPhoneNumber = src.displayPhoneNumber;
      if (src.verifiedName) state.verifiedName = src.verifiedName;
    }

    async function refreshStatus({ silent = false } = {}) {
      if (busy || !api || typeof api.getBillingStatus !== "function") return;
      busy = true;
      busyLabel = "Consultando status na Meta...";
      render();
      try {
        const res = await api.getBillingStatus();
        applyBillingPayload(res);
        updated = true;

        if (!silent) {
          if (state.hasPaymentIssue) {
            statusNoticeType = "warning";
            statusNotice =
              "A Meta ainda indica forma de pagamento pendente. Se você acabou de adicionar o cartão, aguarde alguns minutos para a sincronização da Meta e verifique novamente.";
          } else if (state.paymentStatus === "AVAILABLE") {
            statusNoticeType = "success";
            statusNotice = "Status confirmado na Meta: sua conta está liberada para envio de mensagens!";
            toastSuccess("Pagamento confirmado!", "Conta liberada na Meta para envios.");
          } else if (state.paymentStatus === "BLOCKED_OTHER") {
            statusNoticeType = "warning";
            statusNotice =
              "A Meta ainda sinaliza uma restrição na conta. Se você acabou de adicionar o cartão ou regularizar alguma pendência, aguarde alguns minutos e verifique novamente.";
          } else if (res && res.error) {
            statusNoticeType = "warning";
            statusNotice = res.error;
          } else {
            statusNoticeType = "info";
            statusNotice = "Status atualizado com sucesso.";
          }
        }
      } catch (err) {
        if (!silent) {
          statusNoticeType = "error";
          statusNotice = err.message || "Falha ao consultar o status de pagamento na Meta.";
          toastError("Erro ao verificar pagamento", statusNotice);
        }
      } finally {
        busy = false;
        busyLabel = "";
        if (!isClosed) render();
      }
    }

    async function launchBilling(target = "primary", mode = "modal") {
      if (busy || !api || typeof api.openBillingDialog !== "function") return;
      const hadIssueBefore = state.hasPaymentIssue || state.paymentStatus === "BLOCKED_OTHER";
      busy = true;
      busyLabel =
        mode === "external"
          ? "Abrindo página de pagamento no navegador..."
          : "Janela da Meta aberta — adicione seu cartão e feche a janela para verificarmos automaticamente...";
      statusNotice = "";
      render();

      try {
        const res = await api.openBillingDialog({ target, mode });
        if (!res || !res.success) {
          statusNoticeType = "error";
          statusNotice = res?.error || "Não foi possível abrir a página de pagamento da Meta.";
          toastError("Erro ao abrir Meta", statusNotice);
          return;
        }

        if (mode === "external") {
          statusNoticeType = "info";
          statusNotice =
            "Página aberta no navegador externo. Depois de adicionar o cartão e defini-lo como padrão na Meta, clique em 'Verificar Status na Meta' abaixo.";
          toastSuccess(
            "Página da Meta aberta no navegador",
            "Após adicionar seu cartão, volte aqui e clique em 'Verificar Status'."
          );
          return;
        }

        if (res.alreadyOpen) {
          statusNoticeType = "info";
          statusNotice = "A janela de pagamento da Meta já estava aberta e foi trazida para frente.";
          return;
        }

        updated = true;
        if (res.health && res.health.data) {
          applyBillingPayload(res.health.data);
        } else if (typeof api.getBillingStatus === "function") {
          const refreshed = await api.getBillingStatus();
          applyBillingPayload(refreshed);
        }

        if (!state.hasPaymentIssue && state.paymentStatus === "AVAILABLE") {
          statusNoticeType = "success";
          statusNotice = hadIssueBefore
            ? "Forma de pagamento confirmada! Sua conta já está liberada na Meta para envios."
            : "Janela fechada e conta validada como apta para envio na Meta.";
          toastSuccess("Forma de pagamento ativa!", "Sua conta está liberada na Meta.");
        } else if (state.hasPaymentIssue || state.paymentStatus === "BLOCKED_OTHER") {
          statusNoticeType = "warning";
          statusNotice =
            "Janela fechada, mas a Meta ainda reporta pendência na conta. Se você acabou de salvar o cartão, aguarde de 2 a 10 minutos para a Meta propagar a atualização e clique em 'Verificar Status'.";
          toastWarning(
            "Aguardando confirmação da Meta",
            "Se você já adicionou o cartão, aguarde alguns minutos e clique em 'Verificar Status'."
          );
        } else {
          statusNoticeType = "info";
          statusNotice = "Janela da Meta fechada. Status da conta atualizado.";
        }
      } catch (err) {
        statusNoticeType = "error";
        statusNotice = err.message || "Erro inesperado ao abrir a janela de pagamento.";
        toastError("Erro ao abrir pagamento", statusNotice);
      } finally {
        busy = false;
        busyLabel = "";
        if (!isClosed) render();
      }
    }

    function render() {
      dialog.replaceChildren();

      const headerTitle = options.postOnboarding
        ? "💳 Quase lá! Configure a Forma de Pagamento"
        : "💳 Forma de Pagamento — Meta WhatsApp";

      dialog.appendChild(el("h3", { textContent: headerTitle }));

      const acctLabel = [state.verifiedName, state.displayPhoneNumber].filter(Boolean).join(" • ");
      if (acctLabel) {
        dialog.appendChild(el("div", { className: "pin-modal-account-pill", textContent: acctLabel }));
      }

      const body = el("div", { className: "payment-modal-body" });

      // 1. Card de Status Enxuto e Direto
      const meta = getPaymentStatusMeta(state);
      const explanationList = el(
        "div",
        { className: "payment-explanation-list" },
        (meta.lines || []).map((line) =>
          el("p", { className: "payment-explanation-line", textContent: line })
        )
      );

      const statusCard = el("div", { className: `payment-status-card ${meta.cls}` }, [
        el("div", { className: "payment-status-header" }, [
          el("strong", { className: "payment-status-title", textContent: meta.title }),
          el("span", { className: `status-pill ${meta.pillCls}` }, [
            el("span", { className: "status-dot" }),
            ` ${meta.pillText}`,
          ]),
        ]),
        explanationList,
      ]);

      body.appendChild(statusCard);

      // 2. Passo a passo objetivo
      const stepsBox = el("div", { className: "payment-steps-box" }, [
        el("div", { className: "payment-steps-title", textContent: "Como configurar em 3 passos:" }),
        el("ol", { className: "payment-steps-list" }, [
          el("li", {
            textContent:
              "Clique no botão verde abaixo — abriremos a tela de cobrança da Meta já apontada para sua conta (reaproveitando seu login).",
          }),
          el("li", {
            textContent:
              "Clique em 'Adicionar forma de pagamento', informe seu cartão de crédito/débito e defina-o como forma de pagamento padrão.",
          }),
          el("li", {
            textContent:
              "Feche a janela da Meta. O Zwei verificará automaticamente se o envio já foi liberado.",
          }),
        ]),
      ]);
      body.appendChild(stepsBox);

      // 3. Feedback de operação em andamento ou resultado
      if (busy && busyLabel) {
        body.appendChild(
          el("div", { className: "payment-notice notice-info", textContent: `⏳ ${busyLabel}` })
        );
      } else if (statusNotice) {
        body.appendChild(
          el("div", {
            className: `payment-notice notice-${statusNoticeType}`,
            textContent: statusNotice,
          })
        );
      }

      // 4. Ação Principal + Alternativas
      const primaryBtn = el("button", {
        type: "button",
        className: "btn btn-primary payment-primary-btn",
        disabled: busy ? "disabled" : null,
        textContent: busy
          ? "⏳ Aguardando janela da Meta..."
          : "💳 Adicionar forma de pagamento (META)",
        onClick: () => launchBilling("primary", "modal"),
      });
      body.appendChild(primaryBtn);

      const altRow = el("div", { className: "payment-alt-actions" }, [
        el("button", {
          type: "button",
          className: "btn btn-secondary btn-sm",
          disabled: busy ? "disabled" : null,
          textContent: "⚙️ Configurações de Pagamento",
          title: "Rota alternativa direta para Configurações de Pagamento no Meta Billing Hub",
          onClick: () => launchBilling("payment_settings", "modal"),
        }),
        el("button", {
          type: "button",
          className: "btn btn-secondary btn-sm",
          disabled: busy ? "disabled" : null,
          textContent: "📊 WhatsApp Manager",
          title: "Abrir visão geral da sua conta no WhatsApp Manager",
          onClick: () => launchBilling("whatsapp_manager", "modal"),
        }),
        el("button", {
          type: "button",
          className: "btn btn-secondary btn-sm",
          disabled: busy ? "disabled" : null,
          textContent: "🌐 Abrir no Navegador",
          title: "Abrir no Chrome/Edge padrão do computador (útil para cartões salvos no navegador)",
          onClick: () => launchBilling("primary", "external"),
        }),
      ]);
      body.appendChild(altRow);

      dialog.appendChild(body);

      // 5. Rodapé
      const footer = el("div", { className: "modal-buttons payment-modal-footer" }, [
        el("button", {
          type: "button",
          className: "btn btn-secondary btn-sm",
          disabled: busy ? "disabled" : null,
          textContent: "🔄 Verificar Status na Meta",
          onClick: () => refreshStatus({ silent: false }),
        }),
        el("button", {
          type: "button",
          className: "btn btn-secondary btn-sm",
          disabled: busy ? "disabled" : null,
          textContent: options.postOnboarding ? "Fazer Depois" : "Fechar",
          onClick: () => close(),
        }),
      ]);
      dialog.appendChild(footer);
    }

    render();

    // Consulta em segundo plano caso ainda não tenhamos o status de pagamento resolvido
    if (state.paymentStatus === "UNKNOWN") {
      refreshStatus({ silent: true });
    }
  });
}
