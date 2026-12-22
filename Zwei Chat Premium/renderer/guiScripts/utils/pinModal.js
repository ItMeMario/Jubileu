// renderer/guiScripts/utils/pinModal.js
// Modal seguro API-First para Ativação de Número na Meta Cloud API (PENDING/DISCONNECTED -> CONNECTED),
// Troca/Redefinição de PIN 2FA (6 dígitos), Cofre Local DPAPI e Recuperação de PIN Esquecido
// (tentando sempre via API dentro do Zwei Chat Premium e deixando WhatsApp Manager apenas como último recurso).
// Construído 100% via DOM API (textContent / createElement) — zero innerHTML.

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
 * Abre o modal de Gestão de PIN 2FA / Ativação Cloud API (API-First).
 *
 * @param {object} api - window.zweiPremiumApi
 * @param {object} [options={}]
 * @param {"register"|"change"|"recover"} [options.mode="register"]
 * @param {string} [options.displayPhoneNumber=""]
 * @param {string} [options.verifiedName=""]
 * @param {string} [options.phoneStatus="UNKNOWN"]
 * @param {string} [options.phoneState="UNKNOWN"]
 * @param {boolean} [options.postOnboarding=false]
 * @returns {Promise<{ completed: boolean, action?: string, nextAction?: string, cancelled?: boolean }>}
 */
export function openPinModal(api, options = {}) {
  return new Promise((resolve) => {
    const effectiveState = String(options.phoneState || options.phoneStatus || "").toUpperCase();
    const needsRegistration =
      effectiveState === "PENDING" || effectiveState === "DISCONNECTED" || effectiveState === "OFFLINE";

    const initialMode =
      options.mode === "recover"
        ? "recover"
        : options.mode === "change" && !needsRegistration
          ? "change"
          : needsRegistration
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
    let errorAction = null; // "recover_api" | "open_phone_manager" | "open_phone_verify" | null
    let showLastResortGuide = false;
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
      box.appendChild(
        el("div", { className: "pin-vault-header" }, [
          el("span", {
            className: "pin-vault-title",
            textContent: "🔒 Cofre Local de PIN (criptografado no Windows)",
          }),
        ])
      );

      if (!savedPinStatus.hasSavedPin) {
        box.appendChild(
          el("p", {
            className: "pin-vault-empty",
            textContent:
              "Nenhum PIN salvo neste computador ainda. Ao registrar ou alterar seu PIN aqui, ele ficará salvo com criptografia local para consulta futura.",
          })
        );
        return box;
      }

      const formattedDate = formatSavedDate(savedPinStatus.updatedAt);
      box.appendChild(
        el("div", { className: "pin-vault-code-row" }, [
          el("code", {
            className: "pin-vault-code",
            textContent: revealedPin ? revealedPin : "••••••",
          }),
          formattedDate
            ? el("span", { className: "pin-vault-meta", textContent: `Salvo em ${formattedDate}` })
            : null,
        ])
      );

      const actionsRow = el("div", { className: "pin-vault-actions" });

      actionsRow.appendChild(
        el("button", {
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
        })
      );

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

      if (errorAction === "recover_api" && currentMode !== "recover") {
        box.appendChild(
          el("button", {
            type: "button",
            className: "btn btn-primary btn-sm pin-error-recover-btn",
            textContent: "⚡ Esqueci meu PIN — Redefinir direto pela API",
            onClick: () => {
              errorMessage = "";
              errorAction = null;
              draftPin = "";
              draftConfirm = "";
              showLastResortGuide = false;
              currentMode = "recover";
              render();
            },
          })
        );
      } else if (errorAction === "open_phone_manager") {
        box.appendChild(
          el("button", {
            type: "button",
            className: "btn btn-primary btn-sm pin-error-recover-btn",
            id: "pin-error-open-phone-manager",
            textContent: "📱 Abrir Gerenciador de Números (Sincronizar / Recadastrar)",
            onClick: () => close({ completed: false, nextAction: "open_phone_manager" }),
          })
        );
      } else if (errorAction === "open_phone_verify") {
        box.appendChild(
          el("button", {
            type: "button",
            className: "btn btn-primary btn-sm pin-error-recover-btn",
            id: "pin-error-open-phone-verify",
            textContent: "📲 Verificar Número por SMS / Ligação Agora",
            onClick: () => close({ completed: false, nextAction: "open_phone_verify" }),
          })
        );
      }

      return box;
    }

    function handleApiFailure(res, fallbackMsg) {
      errorMessage = res?.error || fallbackMsg;
      if (res?.code === "PHONE_DELETED" || res?.needsReconcileOrReadd || res?.phoneDeleted) {
        errorAction = "open_phone_manager";
      } else if (res?.code === "NEEDS_OTP_VERIFICATION" || res?.needsOtpVerification) {
        errorAction = "open_phone_verify";
      } else if (res?.pinMismatch || res?.code === 133005) {
        errorAction = "recover_api";
      } else {
        errorAction = null;
      }

      if (res?.requiresWhatsAppManagerFallback) {
        showLastResortGuide = true;
      }
    }

    function renderLastResortSection() {
      const wrap = el("div", { className: "pin-last-resort-box" });
      wrap.appendChild(
        el("div", {
          className: "pin-last-resort-title",
          textContent: "🛠️ Último recurso: Desativar 2FA no WhatsApp Manager",
        })
      );
      wrap.appendChild(
        el("p", {
          className: "pin-modal-desc",
          textContent:
            "Quando a própria Meta bloqueia a redefinição via API por segurança (ex.: erro 133005 persistente ou trava de tentativas), desative a verificação em duas etapas no painel da Meta e volte para cadastrar o novo PIN aqui:",
        })
      );

      wrap.appendChild(
        el("ol", { className: "pin-recovery-steps" }, [
          el("li", {
            textContent: "Clique em 'Abrir WhatsApp Manager' abaixo para abrir a lista de números da sua conta Meta.",
          }),
          el("li", {
            textContent: "Localize seu número comercial e clique no ícone de Engrenagem (Configurações).",
          }),
          el("li", {
            textContent: "Abra 'Verificação em duas etapas' e clique em 'Desativar verificação em duas etapas'.",
          }),
          el("li", {
            textContent:
              "Confirme no link enviado pela Meta para o e-mail principal do Portfólio Empresarial.",
          }),
          el("li", {
            textContent:
              "Volte ao Zwei Chat Premium e informe seu novo PIN de 6 dígitos acima.",
          }),
        ])
      );

      wrap.appendChild(
        el("div", {
          className: "pin-recovery-warning",
          textContent:
            "⚠️ Evite testar vários PINs por tentativa e erro (a Meta pode aplicar bloqueio temporário 133008/133016). Se o número foi deletado na Meta, use o botão 'Gerenciar Números' no Zwei para sincronizar o novo ID ou recadastrar.",
        })
      );

      wrap.appendChild(
        el("div", { className: "pin-vault-actions" }, [
          el("button", {
            type: "button",
            className: "btn btn-secondary btn-sm",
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
          }),
          el("button", {
            type: "button",
            className: "btn btn-secondary btn-sm",
            textContent: "📱 Trocar / Recadastrar Número no Zwei",
            onClick: () => close({ completed: false, nextAction: "open_phone_manager" }),
          }),
        ])
      );

      return wrap;
    }

    function render() {
      dialog.textContent = "";

      const phoneLabel = options.displayPhoneNumber || "Número conectado";
      const bizLabel = options.verifiedName ? `${options.verifiedName} • ${phoneLabel}` : phoneLabel;

      const headerTitle =
        currentMode === "register"
          ? "🔐 Ativar Número na Meta Cloud API"
          : currentMode === "change"
            ? "🔐 Gerenciar PIN (Verificação em Duas Etapas)"
            : "⚡ Redefinir PIN Esquecido (Direto pela API)";

      dialog.appendChild(el("h3", { textContent: headerTitle }));
      dialog.appendChild(el("div", { className: "pin-modal-account-pill", textContent: bizLabel }));

      const tabs = el("div", { className: "pin-modal-tabs" });
      if (needsRegistration) {
        tabs.appendChild(
          el("button", {
            type: "button",
            className: `pin-modal-tab ${currentMode === "register" ? "active" : ""}`,
            textContent: "Ativar Número",
            onClick: () => {
              if (busy) return;
              errorMessage = "";
              errorAction = null;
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
              errorAction = null;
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
          id: "pin-modal-tab-recover",
          textContent: "Esqueci / Redefinir PIN",
          onClick: () => {
            if (busy) return;
            errorMessage = "";
            errorAction = null;
            draftPin = "";
            draftConfirm = "";
            currentMode = "recover";
            render();
          },
        })
      );
      dialog.appendChild(tabs);

      // =====================================================
      // MODO 1: REGISTRAR / ATIVAR NÚMERO (PENDING/DISCONNECTED -> CONNECTED)
      // =====================================================
      if (currentMode === "register") {
        const introText = options.postOnboarding
          ? "Seu WhatsApp foi vinculado! Para finalizar a ativação (PENDING → CONNECTED) e liberar perfil comercial e disparos, informe um PIN de 6 dígitos para a verificação em duas etapas da Meta."
          : "Informe o PIN de 6 dígitos desejado (ou o PIN já cadastrado anteriormente neste número) para concluir a ativação na Meta Cloud API.";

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

        form.appendChild(
          el("div", { className: "pin-field-group" }, [
            el("div", { className: "pin-field-label-row" }, [
              el("label", { for: "pin-modal-input-primary", textContent: "PIN de 6 dígitos (somente números)" }),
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
            pinInput,
          ])
        );

        const existingCheckbox = el("input", { type: "checkbox", id: "pin-existing-toggle" });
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
              "🔒 O PIN será salvo localmente neste computador com criptografia do Windows para consulta futura.",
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
          errorAction = null;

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

            handleApiFailure(res, "Não foi possível registrar o número na Meta Cloud API.");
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
      // MODO 2: COFRE & TROCAR PIN (LINHA ATIVA CONNECTED)
      // =====================================================
      if (currentMode === "change") {
        dialog.appendChild(buildVaultCard(null));

        dialog.appendChild(
          el("p", {
            className: "pin-modal-desc",
            textContent:
              "Na Meta Cloud API, você pode trocar ou redefinir o PIN de 6 dígitos da sua linha ativa diretamente por aqui — sem precisar digitar o PIN anterior.",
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
          errorAction = null;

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

            handleApiFailure(res, "Não foi possível alterar o PIN na Meta.");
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
      // MODO 3: ESQUECI / REDEFINIR PIN — API-FIRST (WHATSAPP MANAGER SÓ COMO ÚLTIMO RECURSO)
      // =====================================================
      dialog.appendChild(
        el("p", {
          className: "pin-modal-desc",
          textContent:
            "Esqueceu o PIN? Primeiro o Zwei tenta sobrescrever o PIN e ativar sua linha diretamente via API da Meta (sem pedir o PIN antigo e sem precisar abrir o WhatsApp Manager).",
        })
      );

      if (savedPinStatus.hasSavedPin) {
        dialog.appendChild(
          buildVaultCard((savedPin) => {
            draftPin = savedPin;
            draftConfirm = savedPin;
            render();
          })
        );
      }

      const resetPinInput = el("input", {
        type: showPins ? "text" : "password",
        className: "form-control prompt-input pin-digits-input",
        id: "pin-modal-input-reset",
        inputmode: "numeric",
        autocomplete: "one-time-code",
        maxlength: "6",
        placeholder: "Novo PIN (6 dígitos)",
      });
      resetPinInput.value = draftPin;

      const resetConfirmInput = el("input", {
        type: showPins ? "text" : "password",
        className: "form-control prompt-input pin-digits-input",
        id: "pin-modal-input-reset-confirm",
        inputmode: "numeric",
        autocomplete: "one-time-code",
        maxlength: "6",
        placeholder: "Repita o novo PIN",
      });
      resetConfirmInput.value = draftConfirm;

      resetPinInput.addEventListener("input", () => {
        draftPin = sanitizePinInput(resetPinInput);
      });
      resetConfirmInput.addEventListener("input", () => {
        draftConfirm = sanitizePinInput(resetConfirmInput);
      });

      const resetForm = el("form", { className: "pin-modal-form" }, [
        el("div", { className: "pin-field-group" }, [
          el("div", { className: "pin-field-label-row" }, [
            el("label", { for: "pin-modal-input-reset", textContent: "Defina um novo PIN de 6 dígitos" }),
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
          resetPinInput,
        ]),
        el("div", { className: "pin-field-group" }, [
          el("label", { for: "pin-modal-input-reset-confirm", textContent: "Confirmar novo PIN (6 dígitos)" }),
          resetConfirmInput,
        ]),
      ]);

      const errNode = renderErrorBlock();
      if (errNode) resetForm.appendChild(errNode);

      const btnResetApi = el("button", {
        type: "submit",
        className: "btn btn-primary",
        id: "pin-modal-btn-reset-api",
        textContent: busy ? "⏳ Redefinindo via API da Meta..." : "⚡ Redefinir PIN via API Agora",
      });
      if (busy) btnResetApi.disabled = true;

      resetForm.appendChild(
        el("div", { className: "modal-buttons" }, [
          el("button", {
            type: "button",
            className: "btn btn-secondary",
            textContent: "Fechar",
            onClick: () => {
              if (!busy) close({ completed: false, cancelled: true });
            },
          }),
          btnResetApi,
        ])
      );

      resetForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (busy) return;
        errorMessage = "";
        errorAction = null;

        const newPin = sanitizePinInput(resetPinInput);
        const confirmPin = sanitizePinInput(resetConfirmInput);

        if (!/^\d{6}$/.test(newPin)) {
          errorMessage = "Informe exatamente 6 dígitos numéricos para o novo PIN.";
          render();
          return;
        }
        if (newPin !== confirmPin) {
          errorMessage = "Os dois campos do novo PIN não coincidem.";
          render();
          return;
        }

        busy = true;
        render();

        try {
          const resetFn =
            typeof api.resetAndRegisterPin === "function"
              ? api.resetAndRegisterPin
              : api.changeTwoStepPin;
          const res = await resetFn(newPin);
          if (res && res.success) {
            toastSuccess(
              "PIN redefinido pela API!",
              "Seu novo PIN foi salvo na Meta e sua linha está pronta para uso."
            );
            close({ completed: true, action: "reset", data: res.data });
            return;
          }

          handleApiFailure(res, "A Meta recusou redefinir o PIN diretamente pela API.");
          toastError("Redefinição via API recusada", errorMessage);
        } catch (err) {
          errorMessage = err.message || "Falha inesperada ao redefinir PIN na Meta.";
          showLastResortGuide = true;
          toastError("Erro ao redefinir PIN", errorMessage);
        } finally {
          busy = false;
          if (!isClosed) render();
        }
      });

      dialog.appendChild(resetForm);

      // Link discreto para exibir/ocultar o último recurso (WhatsApp Manager)
      const lastResortToggle = el("button", {
        type: "button",
        className: "pin-toggle-visibility pin-last-resort-toggle",
        id: "pin-btn-toggle-last-resort",
        textContent: showLastResortGuide
          ? "▲ Ocultar instruções de último recurso (WhatsApp Manager)"
          : "▼ Último recurso: a Meta recusou pela API? Ver passos no WhatsApp Manager",
        onClick: () => {
          showLastResortGuide = !showLastResortGuide;
          render();
        },
      });
      dialog.appendChild(lastResortToggle);

      if (showLastResortGuide) {
        dialog.appendChild(renderLastResortSection());
      }

      setTimeout(() => {
        if (!isClosed) resetPinInput.focus();
      }, 40);
    }

    loadVaultStatus().then(() => {
      if (!isClosed) render();
    });
  });
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { openPinModal };
}
