// renderer/guiScripts/utils/pinModal.js
// Modal seguro para Ativação de Número na Meta Cloud API (PENDING -> CONNECTED),
// Troca/Redefinição de PIN 2FA (6 dígitos), Cofre Local DPAPI e Fluxo de Recuperação de PIN Esquecido.
// Construído 100% via DOM API (textContent / createElement) — zero innerHTML com dados dinâmicos.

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

function formatSavedDate(isoStr) {
  if (!isoStr) return "";
  try {
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString("pt-BR", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch (_err) {
    return "";
  }
}

/**
 * Abre o modal de Gestão de PIN 2FA / Ativação Cloud API.
 *
 * @param {object} api - window.zweiPremiumApi
 * @param {object} [options={}]
 * @param {"register"|"change"|"recover"} [options.mode="register"]
 * @param {string} [options.displayPhoneNumber=""]
 * @param {string} [options.verifiedName=""]
 * @param {string} [options.phoneStatus="UNKNOWN"]
 * @param {boolean} [options.postOnboarding=false]
 * @returns {Promise<{ completed: boolean, action?: string, cancelled?: boolean }>}
 */
export function openPinModal(api, options = {}) {
  return new Promise((resolve) => {
    const isPendingPhone = String(options.phoneStatus || "").toUpperCase() === "PENDING";
    const initialMode =
      options.mode === "recover"
        ? "recover"
        : options.mode === "change" && !isPendingPhone
          ? "change"
          : isPendingPhone
            ? "register"
            : options.mode || "change";

    let currentMode = initialMode;
    let busy = false;
    let showPins = false;
    let skipConfirmForExisting = false;
    let draftPin = "";
    let draftConfirm = "";
    let revealedPin = "";
    let savedPinStatus = { hasSavedPin: false, updatedAt: null, source: null };
    let errorMessage = "";
    let showMismatchRecoveryCta = false;
    let isClosed = false;

    const overlay = el("div", { className: "modal-overlay pin-modal-overlay" });
    overlay.style.display = "flex";
    const dialog = el("div", {
      className: "modal-content pin-modal-content",
      role: "dialog",
      "aria-modal": "true",
    });
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);

    const close = (result) => {
      if (isClosed) return;
      isClosed = true;
      document.removeEventListener("keydown", handleKeydown);
      overlay.remove();
      resolve(result);
    };

    const handleKeydown = (e) => {
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        close({ completed: false, cancelled: true });
      }
    };
    document.addEventListener("keydown", handleKeydown);

    overlay.addEventListener("click", (e) => {
      if (e.target === overlay && !busy) {
        close({ completed: false, cancelled: true });
      }
    });

    async function loadVaultStatus() {
      if (!api || typeof api.getSavedPinStatus !== "function") return;
      try {
        const st = await api.getSavedPinStatus();
        if (st && typeof st === "object") {
          savedPinStatus = {
            hasSavedPin: Boolean(st.hasSavedPin),
            updatedAt: st.updatedAt || null,
            source: st.source || null,
          };
        }
      } catch (_err) {
        savedPinStatus = { hasSavedPin: false, updatedAt: null, source: null };
      }
    }

    function sanitizePinInput(inputEl) {
      const digits = String(inputEl.value || "")
        .replace(/\D/g, "")
        .slice(0, 6);
      if (inputEl.value !== digits) {
        inputEl.value = digits;
      }
      return digits;
    }

    function buildVaultCard(onUsePinCallback) {
      const box = el("div", { className: "pin-vault-box" });
      const titleRow = el("div", { className: "pin-vault-header" }, [
        el("span", { className: "pin-vault-title", textContent: "🔒 Cofre Local de PIN (criptografado no Windows)" }),
      ]);
      box.appendChild(titleRow);

      if (!savedPinStatus.hasSavedPin) {
        box.appendChild(
          el("p", {
            className: "pin-vault-empty",
            textContent:
              "Nenhum PIN salvo neste computador ainda. Ao registrar ou alterar seu PIN aqui, ele ficará salvo com criptografia local para consulta futura caso você esqueça.",
          })
        );
        return box;
      }

      const formattedDate = formatSavedDate(savedPinStatus.updatedAt);
      const pinDisplay = el("div", { className: "pin-vault-code-row" }, [
        el("code", {
          className: "pin-vault-code",
          textContent: revealedPin ? revealedPin : "••••••",
        }),
        formattedDate
          ? el("span", {
              className: "pin-vault-meta",
              textContent: `Salvo em ${formattedDate}`,
            })
          : null,
      ]);
      box.appendChild(pinDisplay);

      const actionsRow = el("div", { className: "pin-vault-actions" });

      const btnReveal = el("button", {
        type: "button",
        className: "btn btn-secondary btn-sm",
        textContent: revealedPin ? "🙈 Ocultar PIN" : "👁️ Mostrar PIN salvo",
        onClick: async () => {
          if (busy) return;
          if (revealedPin) {
            revealedPin = "";
            render();
            return;
          }
          if (!api || typeof api.revealSavedPin !== "function") return;
          const res = await api.revealSavedPin();
          if (res && res.success && res.pin) {
            revealedPin = res.pin;
            render();
          } else {
            toastError("Cofre de PIN", res?.error || "Não foi possível ler o PIN salvo.");
          }
        },
      });
      actionsRow.appendChild(btnReveal);

      if (revealedPin) {
        actionsRow.appendChild(
          el("button", {
            type: "button",
            className: "btn btn-secondary btn-sm",
            textContent: "📋 Copiar",
            onClick: async () => {
              try {
                await navigator.clipboard.writeText(revealedPin);
                toastSuccess("PIN copiado", "O PIN salvo foi copiado para a área de transferência.");
              } catch (_e) {
                toastWarning("Aviso", "Não foi possível copiar automaticamente.");
              }
            },
          })
        );

        if (typeof onUsePinCallback === "function") {
          actionsRow.appendChild(
            el("button", {
              type: "button",
              className: "btn btn-primary btn-sm",
              textContent: "Usar este PIN",
              onClick: () => onUsePinCallback(revealedPin),
            })
          );
        }
      }

      actionsRow.appendChild(
        el("button", {
          type: "button",
          className: "btn btn-danger btn-sm",
          textContent: "🗑️ Remover",
          onClick: async () => {
            if (busy || !api || typeof api.clearSavedPin !== "function") return;
            await api.clearSavedPin();
            revealedPin = "";
            savedPinStatus = { hasSavedPin: false, updatedAt: null, source: null };
            toastSuccess("Cofre limpo", "O PIN salvo neste computador foi removido.");
            render();
          },
        })
      );

      box.appendChild(actionsRow);
      return box;
    }

    function renderErrorBlock() {
      if (!errorMessage) return null;
      const box = el("div", { className: "pin-modal-error" }, [
        el("div", { textContent: errorMessage }),
      ]);
      if (showMismatchRecoveryCta && currentMode !== "recover") {
        box.appendChild(
          el("button", {
            type: "button",
            className: "btn btn-secondary btn-sm pin-error-recover-btn",
            textContent: "❓ Esqueci meu PIN — Ver como redefinir",
            onClick: () => {
              errorMessage = "";
              showMismatchRecoveryCta = false;
              currentMode = "recover";
              render();
            },
          })
        );
      }
      return box;
    }

    function render() {
      dialog.textContent = "";

      const phoneLabel = options.displayPhoneNumber || "Número conectado";
      const bizLabel = options.verifiedName ? `${options.verifiedName} • ${phoneLabel}` : phoneLabel;

      // Cabeçalho
      const headerTitle =
        currentMode === "register"
          ? "🔐 Ativar Número na Meta Cloud API"
          : currentMode === "change"
            ? "🔐 Gerenciar PIN (Verificação em Duas Etapas)"
            : "❓ Recuperar PIN Esquecido";

      dialog.appendChild(el("h3", { textContent: headerTitle }));
      dialog.appendChild(el("div", { className: "pin-modal-account-pill", textContent: bizLabel }));

      // Abas de navegação rápida no topo
      const tabs = el("div", { className: "pin-modal-tabs" });
      if (isPendingPhone) {
        tabs.appendChild(
          el("button", {
            type: "button",
            className: `pin-modal-tab ${currentMode === "register" ? "active" : ""}`,
            textContent: "Ativar Número",
            onClick: () => {
              if (busy) return;
              errorMessage = "";
              showMismatchRecoveryCta = false;
              draftPin = "";
              draftConfirm = "";
              currentMode = "register";
              render();
            },
          })
        );
      } else {
        tabs.appendChild(
          el("button", {
            type: "button",
            className: `pin-modal-tab ${currentMode === "change" ? "active" : ""}`,
            textContent: "Cofre & Trocar PIN",
            onClick: () => {
              if (busy) return;
              errorMessage = "";
              showMismatchRecoveryCta = false;
              draftPin = "";
              draftConfirm = "";
              currentMode = "change";
              render();
            },
          })
        );
      }
      tabs.appendChild(
        el("button", {
          type: "button",
          className: `pin-modal-tab ${currentMode === "recover" ? "active" : ""}`,
          textContent: "Esqueci meu PIN",
          onClick: () => {
            if (busy) return;
            errorMessage = "";
            showMismatchRecoveryCta = false;
            currentMode = "recover";
            render();
          },
        })
      );
      dialog.appendChild(tabs);

      // =====================================================
      // MODO 1: REGISTRAR / ATIVAR NÚMERO (PENDING -> CONNECTED)
      // =====================================================
      if (currentMode === "register") {
        const introText = options.postOnboarding
          ? "Seu WhatsApp foi vinculado com sucesso! Para finalizar a ativação (sair de PENDING para CONNECTED) e liberar a edição de perfil e disparos, informe um PIN de 6 dígitos para a verificação em duas etapas da Meta."
          : "Este número está aguardando a conclusão do registro na Meta Cloud API (status PENDING). Informe o PIN de 6 dígitos desejado (ou o PIN já cadastrado anteriormente neste número) para ativá-lo agora.";

        dialog.appendChild(el("p", { className: "pin-modal-desc", textContent: introText }));

        const pinInput = el("input", {
          type: showPins ? "text" : "password",
          className: "form-control prompt-input pin-digits-input",
          id: "pin-modal-input-primary",
          inputmode: "numeric",
          autocomplete: "one-time-code",
          maxlength: "6",
          placeholder: "Ex: 482910",
        });
        pinInput.value = draftPin;

        const confirmInput = el("input", {
          type: showPins ? "text" : "password",
          className: "form-control prompt-input pin-digits-input",
          id: "pin-modal-input-confirm",
          inputmode: "numeric",
          autocomplete: "one-time-code",
          maxlength: "6",
          placeholder: "Repita os 6 dígitos",
        });
        confirmInput.value = draftConfirm;

        pinInput.addEventListener("input", () => {
          draftPin = sanitizePinInput(pinInput);
        });
        confirmInput.addEventListener("input", () => {
          draftConfirm = sanitizePinInput(confirmInput);
        });

        if (savedPinStatus.hasSavedPin) {
          dialog.appendChild(
            buildVaultCard((savedPin) => {
              draftPin = savedPin;
              draftConfirm = savedPin;
              pinInput.value = savedPin;
              confirmInput.value = savedPin;
            })
          );
        }

        const form = el("form", { className: "pin-modal-form" });

        const primaryRow = el("div", { className: "pin-field-group" }, [
          el("div", { className: "pin-field-label-row" }, [
            el("label", { for: "pin-modal-input-primary", textContent: "PIN de 6 dígitos (somente números)" }),
            el("button", {
              type: "button",
              className: "pin-toggle-visibility",
              textContent: showPins ? "🙈 Ocultar" : "👁️ Mostrar",
              onClick: () => {
                showPins = !showPins;
                pinInput.type = showPins ? "text" : "password";
                confirmInput.type = showPins ? "text" : "password";
                render();
              },
            }),
          ]),
          pinInput,
        ]);
        form.appendChild(primaryRow);

        const existingCheckbox = el("input", {
          type: "checkbox",
          id: "pin-existing-toggle",
        });
        existingCheckbox.checked = skipConfirmForExisting;
        existingCheckbox.addEventListener("change", () => {
          skipConfirmForExisting = existingCheckbox.checked;
          render();
        });

        form.appendChild(
          el("label", { className: "pin-checkbox-row", for: "pin-existing-toggle" }, [
            existingCheckbox,
            el("span", { textContent: "Este número já possui um PIN anterior na Meta (pular confirmação)" }),
          ])
        );

        if (!skipConfirmForExisting) {
          form.appendChild(
            el("div", { className: "pin-field-group" }, [
              el("label", { for: "pin-modal-input-confirm", textContent: "Confirmar PIN de 6 dígitos" }),
              confirmInput,
            ])
          );
        }

        const errNode = renderErrorBlock();
        if (errNode) form.appendChild(errNode);

        form.appendChild(
          el("div", {
            className: "pin-modal-hint",
            textContent:
              "🔒 O PIN será salvo localmente neste computador com criptografia do Windows para você poder consultá-lo depois se precisar.",
          })
        );

        const btnSubmit = el("button", {
          type: "submit",
          className: "btn btn-primary",
          id: "pin-modal-btn-submit",
          textContent: busy ? "⏳ Ativando na Meta..." : "🔐 Ativar Número na Cloud API",
        });
        if (busy) btnSubmit.disabled = true;

        const btnCancel = el("button", {
          type: "button",
          className: "btn btn-secondary",
          textContent: "Agora não",
          onClick: () => {
            if (!busy) close({ completed: false, cancelled: true });
          },
        });
        if (busy) btnCancel.disabled = true;

        form.appendChild(el("div", { className: "modal-buttons" }, [btnCancel, btnSubmit]));

        form.addEventListener("submit", async (e) => {
          e.preventDefault();
          if (busy) return;
          errorMessage = "";
          showMismatchRecoveryCta = false;

          const pin = sanitizePinInput(pinInput);
          if (!/^\d{6}$/.test(pin)) {
            errorMessage = "Informe exatamente 6 dígitos numéricos (0 a 9) para o PIN.";
            render();
            return;
          }
          if (!skipConfirmForExisting) {
            const confirmVal = sanitizePinInput(confirmInput);
            if (pin !== confirmVal) {
              errorMessage = "Os dois campos de PIN não coincidem. Verifique os 6 dígitos digitados.";
              render();
              return;
            }
          }

          busy = true;
          render();

          try {
            const res = await api.registerPhoneNumber(pin);
            if (res && res.success) {
              toastSuccess(
                "Número ativado na Cloud API!",
                "Seu WhatsApp mudou para CONNECTED. A edição de perfil e o envio de mensagens estão liberados."
              );
              close({ completed: true, action: "register", data: res.data });
              return;
            }

            errorMessage = res?.error || "Não foi possível registrar o número na Meta Cloud API.";
            showMismatchRecoveryCta = Boolean(res?.pinMismatch || res?.code === 133005);
            toastError("Falha ao ativar número", errorMessage);
          } catch (err) {
            errorMessage = err.message || "Erro inesperado ao registrar o número na Meta.";
            toastError("Falha ao ativar número", errorMessage);
          } finally {
            busy = false;
            if (!isClosed) render();
          }
        });

        dialog.appendChild(form);
        setTimeout(() => {
          if (!isClosed) pinInput.focus();
        }, 40);
        return;
      }

      // =====================================================
      // MODO 2: TROCAR / REDEFINIR PIN & COFRE (LINHA ATIVA)
      // =====================================================
      if (currentMode === "change") {
        dialog.appendChild(buildVaultCard(null));

        dialog.appendChild(
          el("p", {
            className: "pin-modal-desc",
            textContent:
              "Quer trocar ou esqueceu o PIN da sua linha ativa? Na Meta Cloud API, você pode definir um novo PIN de 6 dígitos diretamente aqui — não é necessário informar o PIN anterior.",
          })
        );

        const newPinInput = el("input", {
          type: showPins ? "text" : "password",
          className: "form-control prompt-input pin-digits-input",
          id: "pin-modal-input-new",
          inputmode: "numeric",
          autocomplete: "one-time-code",
          maxlength: "6",
          placeholder: "Novo PIN (6 dígitos)",
        });
        newPinInput.value = draftPin;
        const confirmNewInput = el("input", {
          type: showPins ? "text" : "password",
          className: "form-control prompt-input pin-digits-input",
          id: "pin-modal-input-new-confirm",
          inputmode: "numeric",
          autocomplete: "one-time-code",
          maxlength: "6",
          placeholder: "Repita o novo PIN",
        });
        confirmNewInput.value = draftConfirm;

        newPinInput.addEventListener("input", () => {
          draftPin = sanitizePinInput(newPinInput);
        });
        confirmNewInput.addEventListener("input", () => {
          draftConfirm = sanitizePinInput(confirmNewInput);
        });

        const form = el("form", { className: "pin-modal-form" });
        form.appendChild(
          el("div", { className: "pin-field-group" }, [
            el("div", { className: "pin-field-label-row" }, [
              el("label", { for: "pin-modal-input-new", textContent: "Novo PIN de 6 dígitos" }),
              el("button", {
                type: "button",
                className: "pin-toggle-visibility",
                textContent: showPins ? "🙈 Ocultar" : "👁️ Mostrar",
                onClick: () => {
                  showPins = !showPins;
                  render();
                },
              }),
            ]),
            newPinInput,
          ])
        );

        form.appendChild(
          el("div", { className: "pin-field-group" }, [
            el("label", { for: "pin-modal-input-new-confirm", textContent: "Confirmar novo PIN (6 dígitos)" }),
            confirmNewInput,
          ])
        );

        const errNode = renderErrorBlock();
        if (errNode) form.appendChild(errNode);

        const btnSubmit = el("button", {
          type: "submit",
          className: "btn btn-primary",
          id: "pin-modal-btn-change",
          textContent: busy ? "⏳ Salvando novo PIN..." : "💾 Salvar Novo PIN na Meta",
        });
        if (busy) btnSubmit.disabled = true;

        const btnClose = el("button", {
          type: "button",
          className: "btn btn-secondary",
          textContent: "Fechar",
          onClick: () => {
            if (!busy) close({ completed: false, cancelled: true });
          },
        });
        if (busy) btnClose.disabled = true;

        form.appendChild(el("div", { className: "modal-buttons" }, [btnClose, btnSubmit]));

        form.addEventListener("submit", async (e) => {
          e.preventDefault();
          if (busy) return;
          errorMessage = "";
          showMismatchRecoveryCta = false;

          const newPin = sanitizePinInput(newPinInput);
          const confirmPin = sanitizePinInput(confirmNewInput);

          if (!/^\d{6}$/.test(newPin)) {
            errorMessage = "O novo PIN deve conter exatamente 6 dígitos numéricos (0 a 9).";
            render();
            return;
          }
          if (newPin !== confirmPin) {
            errorMessage = "A confirmação do novo PIN não coincide.";
            render();
            return;
          }

          busy = true;
          render();

          try {
            const res = await api.changeTwoStepPin(newPin);
            if (res && res.success) {
              toastSuccess(
                "PIN atualizado na Meta!",
                "Seu novo PIN de 6 dígitos foi salvo na Meta Cloud API e protegido no cofre local deste PC."
              );
              close({ completed: true, action: "change" });
              return;
            }

            errorMessage = res?.error || "Não foi possível alterar o PIN na Meta.";
            showMismatchRecoveryCta = Boolean(res?.pinMismatch || res?.code === 133005);
            toastError("Erro ao alterar PIN", errorMessage);
          } catch (err) {
            errorMessage = err.message || "Falha inesperada ao alterar o PIN na Meta.";
            toastError("Erro ao alterar PIN", errorMessage);
          } finally {
            busy = false;
            if (!isClosed) render();
          }
        });

        dialog.appendChild(form);
        setTimeout(() => {
          if (!isClosed) newPinInput.focus();
        }, 40);
        return;
      }

      // =====================================================
      // MODO 3: RECUPERAR PIN ESQUECIDO (PASSO A PASSO OFICIAL)
      // =====================================================
      dialog.appendChild(
        el("p", {
          className: "pin-modal-desc",
          textContent: isPendingPhone
            ? "Quando um número PENDING já tinha um PIN anterior na Meta e ele foi esquecido (erro 133005), por segurança a Meta exige desativar a verificação em duas etapas no WhatsApp Manager via confirmação por e-mail."
            : "Se você esqueceu o PIN atual e sua linha já está CONNECTED, você pode simplesmente redefinir um novo PIN na aba 'Cofre & Trocar PIN'. Se precisar desativar a verificação em duas etapas ou destravar a conta na Meta, siga os passos abaixo:",
        })
      );

      const stepsList = el("ol", { className: "pin-recovery-steps" }, [
        el("li", {
          textContent: "Clique em 'Abrir WhatsApp Manager' abaixo para abrir a lista de números da sua conta Meta.",
        }),
        el("li", {
          textContent: "Localize seu número comercial e clique no ícone de Engrenagem (Configurações).",
        }),
        el("li", {
          textContent: "Abra a aba 'Verificação em duas etapas' e clique em 'Desativar verificação em duas etapas'.",
        }),
        el("li", {
          textContent:
            "A Meta enviará um link de confirmação para o e-mail principal do Portfólio Empresarial — abra o e-mail e confirme a desativação.",
        }),
        el("li", {
          textContent:
            "Volte para o Zwei Chat Premium, escolha um novo PIN de 6 dígitos e clique em 'Ativar Número na Cloud API'.",
        }),
      ]);
      dialog.appendChild(stepsList);

      dialog.appendChild(
        el("div", {
          className: "pin-recovery-warning",
          textContent:
            "⚠️ Dica de segurança: evite tentar adivinhar vários PINs em sequência (a Meta pode aplicar bloqueio temporário por erro 133008/133016). Se a aba 'Verificação em duas etapas' não aparecer no WhatsApp Manager, a conta pode estar no novo modelo sem PIN ou exigir desbloqueio pelo Suporte Meta.",
        })
      );

      const btnOpenMeta = el("button", {
        type: "button",
        className: "btn btn-primary",
        id: "pin-modal-btn-open-wm",
        textContent: "🌐 Abrir WhatsApp Manager (Meta)",
        onClick: async () => {
          if (api && typeof api.openWhatsAppManager === "function") {
            const res = await api.openWhatsAppManager();
            if (!res || !res.success) {
              toastError("Aviso", res?.error || "Não foi possível abrir o navegador automaticamente.");
            }
          }
        },
      });

      const btnBack = el("button", {
        type: "button",
        className: "btn btn-secondary",
        textContent: isPendingPhone ? "← Voltar e informar novo PIN" : "← Voltar para Cofre & Trocar PIN",
        onClick: () => {
          errorMessage = "";
          showMismatchRecoveryCta = false;
          currentMode = isPendingPhone ? "register" : "change";
          render();
        },
      });

      dialog.appendChild(el("div", { className: "modal-buttons" }, [btnBack, btnOpenMeta]));
    }

    // Carrega status do cofre DPAPI e renderiza
    loadVaultStatus().then(() => {
      if (!isClosed) render();
    });
  });
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { openPinModal };
}
