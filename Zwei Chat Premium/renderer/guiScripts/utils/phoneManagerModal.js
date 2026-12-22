// renderer/guiScripts/utils/phoneManagerModal.js
// Gerenciador Multi-Número da WABA, Reconciliação de Número Deletado,
// Cadastro/Recadastro via API e Verificação OTP (SMS / Ligação) dentro do Zwei Chat Premium.
// 100% DOM API (textContent / createElement) — zero innerHTML.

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

function getStateMeta(phoneState) {
  switch (String(phoneState || "").toUpperCase()) {
    case "CONNECTED":
      return { label: "CONNECTED", cls: "status-green" };
    case "PENDING":
      return { label: "PENDING (Falta PIN)", cls: "status-yellow" };
    case "UNVERIFIED":
      return { label: "NÃO VERIFICADO (SMS/Voz)", cls: "status-yellow" };
    case "DISCONNECTED":
      return { label: "DESCONECTADO", cls: "status-yellow" };
    case "DELETED":
      return { label: "DELETADO NA META", cls: "status-red" };
    case "BANNED":
      return { label: "BLOQUEADO / RESTRITO", cls: "status-red" };
    default:
      return { label: phoneState || "DESCONHECIDO", cls: "status-yellow" };
  }
}

/**
 * Abre o modal de Gerenciamento de Números da Conta Meta (WABA):
 *  - "list": listar/trocar números e reconciliar número deletado/recadastrado
 *  - "add": adicionar/recadastrar número via POST /{wabaId}/phone_numbers
 *  - "verify": confirmar código OTP via SMS ou Ligação (request_code / verify_code)
 *
 * @param {object} api - window.zweiPremiumApi
 * @param {object} [options={}]
 * @param {"list"|"add"|"verify"} [options.initialTab="list"]
 * @param {object|null} [options.accountData=null]
 * @returns {Promise<{ completed: boolean, switched?: boolean, nextAction?: string, cancelled?: boolean }>}
 */
export function openPhoneManagerModal(api, options = {}) {
  return new Promise((resolve) => {
    let currentTab = options.initialTab || "list";
    let loadingList = false;
    let busy = false;
    let phones = [];
    let activePhoneId = "";
    let replacementCandidate = options.accountData?.replacementCandidate || null;
    let errorMessage = "";
    let infoMessage = "";
    let isClosed = false;

    // Drafts preservados entre re-renders
    let draftCc = "55";
    let draftPhone = "";
    let draftVerifiedName = options.accountData?.verifiedName && options.accountData.verifiedName !== "Nome não cadastrado"
      ? options.accountData.verifiedName
      : "";
    let verifyMethod = "SMS";
    let otpSent = false;
    let otpVerified = false;
    let draftOtp = "";
    let targetPhoneLabel = options.accountData?.displayPhoneNumber || "";
    let targetPhoneId = "";

    const overlay = el("div", { className: "modal-overlay phone-manager-overlay" });
    overlay.style.display = "flex";
    const dialog = el("div", {
      className: "modal-content phone-manager-content",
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

    async function refreshPhonesList() {
      if (!api || typeof api.listWabaPhones !== "function") return;
      loadingList = true;
      errorMessage = "";
      render();
      try {
        const res = await api.listWabaPhones();
        if (res && res.success) {
          phones = Array.isArray(res.phones) ? res.phones : [];
          activePhoneId = res.activePhoneId || "";
          replacementCandidate = res.replacementCandidate || null;
          const active = phones.find((p) => p.isActive);
          if (active && !targetPhoneId) {
            targetPhoneId = active.id;
            targetPhoneLabel = active.displayPhoneNumber || active.id;
          }
        } else {
          errorMessage = res?.error || "Não foi possível carregar os números da conta Meta.";
        }
      } catch (err) {
        errorMessage = err.message || "Falha ao consultar números na Meta.";
      } finally {
        loadingList = false;
        if (!isClosed) render();
      }
    }

    async function handleSwitchPhone(phone) {
      if (busy || !api || typeof api.switchPhoneNumber !== "function") return;
      busy = true;
      errorMessage = "";
      render();
      try {
        const res = await api.switchPhoneNumber(phone.id);
        if (res && res.success) {
          const nextState = String(res.data?.phoneState || phone.phoneState || "").toUpperCase();
          toastSuccess(
            "Linha alterada nesta máquina!",
            `Agora operando com ${phone.displayPhoneNumber || phone.id} (${nextState}).`
          );
          if (nextState === "UNVERIFIED") {
            targetPhoneId = phone.id;
            targetPhoneLabel = phone.displayPhoneNumber || phone.id;
            currentTab = "verify";
            otpSent = false;
            otpVerified = false;
            busy = false;
            render();
            return;
          }
          close({
            completed: true,
            switched: true,
            nextAction:
              nextState === "PENDING" || nextState === "DISCONNECTED"
                ? "open_pin_register"
                : null,
          });
          return;
        }
        errorMessage = res?.error || "Não foi possível alternar para este número.";
        toastError("Falha ao trocar número", errorMessage);
      } catch (err) {
        errorMessage = err.message || "Erro inesperado ao trocar de linha.";
      } finally {
        busy = false;
        if (!isClosed) render();
      }
    }

    function render() {
      dialog.textContent = "";

      dialog.appendChild(
        el("h3", { textContent: "📱 Gerenciar Números da Conta Meta (WABA)" })
      );

      // Abas do modal
      const tabs = el("div", { className: "pin-modal-tabs" }, [
        el("button", {
          type: "button",
          className: `pin-modal-tab ${currentTab === "list" ? "active" : ""}`,
          id: "pm-tab-list",
          textContent: "Números da Conta",
          onClick: () => {
            if (busy) return;
            errorMessage = "";
            infoMessage = "";
            currentTab = "list";
            render();
          },
        }),
        el("button", {
          type: "button",
          className: `pin-modal-tab ${currentTab === "add" ? "active" : ""}`,
          id: "pm-tab-add",
          textContent: "➕ Adicionar / Recadastrar",
          onClick: () => {
            if (busy) return;
            errorMessage = "";
            infoMessage = "";
            currentTab = "add";
            render();
          },
        }),
        el("button", {
          type: "button",
          className: `pin-modal-tab ${currentTab === "verify" ? "active" : ""}`,
          id: "pm-tab-verify",
          textContent: "📲 Verificar SMS / Ligação",
          onClick: () => {
            if (busy) return;
            errorMessage = "";
            infoMessage = "";
            currentTab = "verify";
            render();
          },
        }),
      ]);
      dialog.appendChild(tabs);

      if (errorMessage) {
        dialog.appendChild(el("div", { className: "pin-modal-error", textContent: errorMessage }));
      }
      if (infoMessage) {
        dialog.appendChild(el("div", { className: "pm-info-box", textContent: infoMessage }));
      }

      // =====================================================
      // ABA 1: LISTA DE NÚMEROS DA WABA & AUTO-RECONCILIAÇÃO
      // =====================================================
      if (currentTab === "list") {
        dialog.appendChild(
          el("p", {
            className: "pin-modal-desc",
            textContent:
              "Veja todas as linhas vinculadas à mesma conta Meta (WABA) e escolha qual número esta máquina deve usar — sem precisar refazer login ou abrir o WhatsApp Manager.",
          })
        );

        const activeLine = phones.find((p) => p.isActive);
        const activeIsDead = Boolean(options.accountData?.phoneDeleted || activeLine?.isDeleted);

        if (activeIsDead && replacementCandidate) {
          dialog.appendChild(
            el("div", { className: "pm-reconcile-box" }, [
              el("div", {
                className: "pm-reconcile-title",
                textContent: "✨ Novo ID encontrado para sua linha na Meta!",
              }),
              el("p", {
                className: "pm-reconcile-desc",
                textContent: `O número ${replacementCandidate.displayPhoneNumber} já consta na sua conta com o novo ID ${replacementCandidate.id} (${replacementCandidate.phoneState}).`,
              }),
              el("button", {
                type: "button",
                className: "btn btn-primary btn-sm",
                id: "pm-btn-reconcile-auto",
                textContent: busy ? "⏳ Reconectando..." : "✨ Reconectar ao Novo ID Agora",
                onClick: () => handleSwitchPhone(replacementCandidate),
              }),
            ])
          );
        }

        if (loadingList) {
          dialog.appendChild(
            el("div", { className: "pm-loading", textContent: "⏳ Consultando números da conta na Meta..." })
          );
        } else if (phones.length === 0) {
          dialog.appendChild(
            el("div", {
              className: "pin-vault-box",
              textContent:
                "Nenhum número listado para esta WABA. Use a aba '➕ Adicionar / Recadastrar' para cadastrar um número diretamente por aqui.",
            })
          );
        } else {
          const listWrap = el("div", { className: "pm-phone-list" });
          for (const p of phones) {
            const st = getStateMeta(p.phoneState);
            const row = el("div", {
              className: `pm-phone-item ${p.isActive ? "is-active" : ""} ${p.isDeleted ? "is-deleted" : ""}`,
            });

            const metaCol = el("div", { className: "pm-phone-meta" }, [
              el("div", { className: "pm-phone-top" }, [
                el("strong", { textContent: p.displayPhoneNumber || p.id }),
                p.isActive
                  ? el("span", { className: "pm-active-tag", textContent: "ATIVO NESTA MÁQUINA" })
                  : null,
              ]),
              el("div", {
                className: "pm-phone-sub",
                textContent: `${p.verifiedName} • ID: ${p.id}`,
              }),
              el("div", { className: "pm-phone-badges" }, [
                el("span", { className: `status-pill ${st.cls}` }, [
                  el("span", { className: "status-dot" }),
                  ` ${st.label}`,
                ]),
                p.platformType === "SMB"
                  ? el("span", { className: "pm-chip", textContent: "Coexistência (SMB)" })
                  : null,
              ]),
            ]);
            row.appendChild(metaCol);

            const actCol = el("div", { className: "pm-phone-actions" });
            if (!p.isActive && !p.isDeleted) {
              const btnUse = el("button", {
                type: "button",
                className: "btn btn-primary btn-sm pm-btn-switch",
                "data-phone-id": p.id,
                textContent: "Usar este número",
                onClick: () => handleSwitchPhone(p),
              });
              if (busy) btnUse.disabled = true;
              actCol.appendChild(btnUse);
            } else if (p.isActive && p.needsOtp) {
              actCol.appendChild(
                el("button", {
                  type: "button",
                  className: "btn btn-primary btn-sm",
                  textContent: "📲 Verificar SMS/Voz",
                  onClick: () => {
                    targetPhoneId = p.id;
                    targetPhoneLabel = p.displayPhoneNumber || p.id;
                    currentTab = "verify";
                    render();
                  },
                })
              );
            } else if (p.isActive && p.needsPinRegistration) {
              actCol.appendChild(
                el("button", {
                  type: "button",
                  className: "btn btn-primary btn-sm",
                  textContent: "🔐 Ativar com PIN",
                  onClick: () => close({ completed: true, nextAction: "open_pin_register" }),
                })
              );
            }
            row.appendChild(actCol);
            listWrap.appendChild(row);
          }
          dialog.appendChild(listWrap);
        }

        const footer = el("div", { className: "modal-buttons" }, [
          el("button", {
            type: "button",
            className: "btn btn-secondary",
            textContent: "🔄 Atualizar Lista",
            onClick: () => {
              if (!busy && !loadingList) refreshPhonesList();
            },
          }),
          el("button", {
            type: "button",
            className: "btn btn-primary",
            textContent: "➕ Adicionar / Recadastrar",
            onClick: () => {
              if (busy) return;
              errorMessage = "";
              currentTab = "add";
              render();
            },
          }),
          el("button", {
            type: "button",
            className: "btn btn-secondary",
            textContent: "Fechar",
            onClick: () => {
              if (!busy) close({ completed: false, cancelled: true });
            },
          }),
        ]);
        dialog.appendChild(footer);
        return;
      }

      // =====================================================
      // ABA 2: ADICIONAR / RECADASTRAR NÚMERO NA WABA VIA API
      // =====================================================
      if (currentTab === "add") {
        dialog.appendChild(
          el("p", {
            className: "pin-modal-desc",
            textContent:
              "Cadastre um número novo ou recadastre um telefone deletado diretamente pela API da Meta. Após o cadastro, você receberá o código por SMS ou Ligação aqui mesmo no Zwei.",
          })
        );

        const ccInput = el("input", {
          type: "text",
          className: "form-control prompt-input",
          id: "pm-add-cc",
          inputmode: "numeric",
          maxlength: "4",
          placeholder: "55",
        });
        ccInput.value = draftCc;
        ccInput.addEventListener("input", () => {
          draftCc = ccInput.value.replace(/\D/g, "").slice(0, 4);
          ccInput.value = draftCc;
        });

        const phoneInput = el("input", {
          type: "text",
          className: "form-control prompt-input",
          id: "pm-add-phone",
          inputmode: "numeric",
          maxlength: "15",
          placeholder: "Ex: 11933162488 (DDD + número)",
        });
        phoneInput.value = draftPhone;
        phoneInput.addEventListener("input", () => {
          draftPhone = phoneInput.value.replace(/\D/g, "").slice(0, 15);
          phoneInput.value = draftPhone;
        });

        const nameInput = el("input", {
          type: "text",
          className: "form-control prompt-input",
          id: "pm-add-name",
          maxlength: "128",
          placeholder: "Ex: Minha Empresa Oficial",
        });
        nameInput.value = draftVerifiedName;
        nameInput.addEventListener("input", () => {
          draftVerifiedName = nameInput.value;
        });

        const form = el("form", { className: "pin-modal-form" }, [
          el("div", { className: "pm-add-grid" }, [
            el("div", { className: "pin-field-group" }, [
              el("label", { for: "pm-add-cc", textContent: "DDI" }),
              ccInput,
            ]),
            el("div", { className: "pin-field-group" }, [
              el("label", { for: "pm-add-phone", textContent: "Telefone com DDD (sem traços)" }),
              phoneInput,
            ]),
          ]),
          el("div", { className: "pin-field-group" }, [
            el("label", { for: "pm-add-name", textContent: "Nome de Exibição Comercial" }),
            nameInput,
          ]),
          el("div", {
            className: "pin-modal-hint",
            textContent:
              "💡 Dica: o número não pode estar ativo simultaneamente no app WhatsApp / WhatsApp Business do celular (exceto Coexistência). Se já existiu antes, precisa ter sido removido do app do celular.",
          }),
        ]);

        const btnSubmit = el("button", {
          type: "submit",
          className: "btn btn-primary",
          id: "pm-btn-add-submit",
          textContent: busy ? "⏳ Cadastrando na Meta..." : "➕ Cadastrar e Avançar para SMS/Voz",
        });
        if (busy) btnSubmit.disabled = true;

        form.appendChild(
          el("div", { className: "modal-buttons" }, [
            el("button", {
              type: "button",
              className: "btn btn-secondary",
              textContent: "Voltar",
              onClick: () => {
                if (!busy) {
                  errorMessage = "";
                  currentTab = "list";
                  render();
                }
              },
            }),
            btnSubmit,
          ])
        );

        form.addEventListener("submit", async (e) => {
          e.preventDefault();
          if (busy || !api || typeof api.addPhoneNumber !== "function") return;
          errorMessage = "";
          infoMessage = "";

          if (!draftCc || draftPhone.length < 8) {
            errorMessage = "Informe DDI e telefone completo com DDD (somente dígitos).";
            render();
            return;
          }
          if (!draftVerifiedName.trim() || draftVerifiedName.trim().length < 3) {
            errorMessage = "Informe o Nome de Exibição Comercial (mínimo 3 caracteres).";
            render();
            return;
          }

          busy = true;
          render();
          try {
            const res = await api.addPhoneNumber({
              cc: draftCc,
              phoneNumber: draftPhone,
              verifiedName: draftVerifiedName.trim(),
              autoSwitch: true,
            });

            if (res && res.success) {
              targetPhoneId = res.phoneNumberId;
              targetPhoneLabel = `+${draftCc} ${draftPhone}`;
              otpSent = false;
              otpVerified = false;
              infoMessage = `✅ Número cadastrado na Meta com novo ID (${res.phoneNumberId})! Agora solicite o código por SMS ou Ligação abaixo.`;
              toastSuccess("Número cadastrado na Meta!", "Prossiga com a verificação por SMS ou Ligação.");
              currentTab = "verify";
              busy = false;
              render();
              return;
            }

            errorMessage = res?.error || "Não foi possível cadastrar o número na WABA.";
            toastError("Falha ao cadastrar número", errorMessage);
          } catch (err) {
            errorMessage = err.message || "Erro inesperado ao cadastrar número.";
          } finally {
            busy = false;
            if (!isClosed) render();
          }
        });

        dialog.appendChild(form);
        return;
      }

      // =====================================================
      // ABA 3: VERIFICAR NÚMERO POR SMS / LIGAÇÃO (OTP)
      // =====================================================
      const activeDisplay = targetPhoneLabel || options.accountData?.displayPhoneNumber || "Número ativo";
      dialog.appendChild(
        el("div", { className: "pin-modal-account-pill", textContent: `Linha alvo: ${activeDisplay}` })
      );

      dialog.appendChild(
        el("p", {
          className: "pin-modal-desc",
          textContent:
            "Confirme a posse do número recebendo um código de 6 dígitos por SMS ou Ligação diretamente pela API da Meta. Depois disso, basta definir o PIN de 6 dígitos.",
        })
      );

      if (otpVerified) {
        dialog.appendChild(
          el("div", { className: "pm-reconcile-box" }, [
            el("div", {
              className: "pm-reconcile-title",
              textContent: "✅ Código confirmado com sucesso na Meta!",
            }),
            el("p", {
              className: "pm-reconcile-desc",
              textContent:
                "Último passo: clique abaixo para informar o PIN de 6 dígitos e ativar o número como CONNECTED na Cloud API.",
            }),
            el("button", {
              type: "button",
              className: "btn btn-primary",
              id: "pm-btn-proceed-pin",
              textContent: "🔐 Definir PIN e Ativar Agora",
              onClick: () => close({ completed: true, switched: true, nextAction: "open_pin_register" }),
            }),
          ])
        );
        return;
      }

      // Seletor SMS vs VOICE + botão Enviar Código
      const methodRow = el("div", { className: "pm-method-row" }, [
        el("button", {
          type: "button",
          className: `pin-modal-tab ${verifyMethod === "SMS" ? "active" : ""}`,
          id: "pm-method-sms",
          textContent: "💬 Receber por SMS",
          onClick: () => {
            if (!busy) {
              verifyMethod = "SMS";
              render();
            }
          },
        }),
        el("button", {
          type: "button",
          className: `pin-modal-tab ${verifyMethod === "VOICE" ? "active" : ""}`,
          id: "pm-method-voice",
          textContent: "📞 Receber por Ligação",
          onClick: () => {
            if (!busy) {
              verifyMethod = "VOICE";
              render();
            }
          },
        }),
        el("button", {
          type: "button",
          className: "btn btn-secondary btn-sm",
          id: "pm-btn-request-otp",
          textContent: busy ? "⏳ Enviando..." : otpSent ? "🔄 Reenviar Código" : "📨 Enviar Código",
          onClick: async () => {
            if (busy || !api || typeof api.requestVerificationCode !== "function") return;
            errorMessage = "";
            infoMessage = "";
            busy = true;
            render();
            try {
              const res = await api.requestVerificationCode({
                codeMethod: verifyMethod,
                language: "pt_BR",
                phoneNumberId: targetPhoneId || null,
              });
              if (res && res.success) {
                otpSent = true;
                infoMessage =
                  verifyMethod === "SMS"
                    ? "📨 Código enviado por SMS! Digite abaixo os 6 dígitos recebidos no aparelho."
                    : "📞 Ligação solicitada! Atenda no aparelho e digite abaixo os 6 dígitos informados.";
                toastSuccess("Código enviado!", infoMessage);
              } else {
                errorMessage = res?.error || "Não foi possível enviar o código de verificação.";
                toastError("Falha ao enviar código", errorMessage);
              }
            } catch (err) {
              errorMessage = err.message || "Erro inesperado ao solicitar código.";
            } finally {
              busy = false;
              if (!isClosed) render();
            }
          },
        }),
      ]);
      dialog.appendChild(methodRow);

      // Campo para digitar código OTP recebido
      const otpInput = el("input", {
        type: "text",
        className: "form-control prompt-input pin-digits-input",
        id: "pm-otp-input",
        inputmode: "numeric",
        maxlength: "6",
        placeholder: "000000",
      });
      otpInput.value = draftOtp;
      otpInput.addEventListener("input", () => {
        draftOtp = otpInput.value.replace(/\D/g, "").slice(0, 6);
        otpInput.value = draftOtp;
      });

      const verifyForm = el("form", { className: "pin-modal-form" }, [
        el("div", { className: "pin-field-group" }, [
          el("label", { for: "pm-otp-input", textContent: "Código de 6 dígitos recebido (SMS/Ligação)" }),
          otpInput,
        ]),
      ]);

      const btnVerify = el("button", {
        type: "submit",
        className: "btn btn-primary",
        id: "pm-btn-verify-otp",
        textContent: busy ? "⏳ Validando..." : "✅ Confirmar Código",
      });
      if (busy) btnVerify.disabled = true;

      verifyForm.appendChild(
        el("div", { className: "modal-buttons" }, [
          el("button", {
            type: "button",
            className: "btn btn-secondary",
            textContent: "Voltar",
            onClick: () => {
              if (!busy) {
                errorMessage = "";
                currentTab = "list";
                render();
              }
            },
          }),
          btnVerify,
        ])
      );

      verifyForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (busy || !api || typeof api.verifyVerificationCode !== "function") return;
        errorMessage = "";
        infoMessage = "";

        if (!/^\d{6}$/.test(draftOtp)) {
          errorMessage = "Digite exatamente os 6 dígitos do código recebido por SMS ou Ligação.";
          render();
          return;
        }

        busy = true;
        render();
        try {
          const res = await api.verifyVerificationCode({
            code: draftOtp,
            phoneNumberId: targetPhoneId || null,
          });
          if (res && res.success) {
            otpVerified = true;
            toastSuccess("Número verificado!", "Agora informe o PIN de 6 dígitos para ativar na Cloud API.");
          } else {
            errorMessage = res?.error || "Código de verificação inválido ou expirado.";
            toastError("Falha na verificação", errorMessage);
          }
        } catch (err) {
          errorMessage = err.message || "Erro inesperado ao confirmar código.";
        } finally {
          busy = false;
          if (!isClosed) render();
        }
      });

      dialog.appendChild(verifyForm);
    }

    // Carrega lista de números ao abrir
    refreshPhonesList();
  });
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { openPhoneManagerModal };
}
