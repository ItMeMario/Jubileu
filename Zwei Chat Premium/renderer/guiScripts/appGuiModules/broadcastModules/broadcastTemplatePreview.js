// renderer/guiScripts/appGuiModules/broadcastModules/broadcastTemplatePreview.js
// Gestão da seleção de templates, mídia de cabeçalho, botões URL dinâmicos e simulador WhatsApp

import { $ } from "../domUtils.js";
import { renderWhatsAppBubble } from "../whatsAppPreviewHelper.js";
import { extractTemplateVariables } from "../templatesModule.js";
import { customAlert } from "../../utils/confirmModal.js";
import {
  getCampaignHeaderMedia,
  setCampaignHeaderMedia,
  getCampaignButtonParams,
  setCampaignButtonParam,
  clearCampaignButtonParams,
} from "./broadcastState.js";

let activeSelectedTemplate = null;

/**
 * Extrai sufixo de prévia amigável para exibição da URL final resolvida no card de botão dinâmico
 * @param {string} rawVal
 * @param {string} templateUrl
 * @returns {string}
 */
function resolvePreviewButtonSuffix(rawVal, templateUrl) {
  const clean = String(rawVal || "").trim();
  if (!clean) return "";
  const baseUrl = String(templateUrl || "").replace(/\{\{1\}\}$/, "");

  if (/^https?:\/\/chat\.whatsapp\.com\/$/i.test(baseUrl)) {
    const match = clean.match(/chat\.whatsapp\.com\/([A-Za-z0-9_-]{8,64})/i);
    if (match) return match[1];
    return clean.replace(/^\/+/, "").split(/[?#]/)[0].trim();
  }

  if (baseUrl && clean.toLowerCase().startsWith(baseUrl.toLowerCase())) {
    return clean.slice(baseUrl.length).trim();
  }

  return clean;
}

/**
 * Atualiza o simulador visual do celular na aba Disparador com a imagem atual (se houver)
 */
function refreshBroadcastSimulator() {
  const media = getCampaignHeaderMedia();
  const headerImageSrc = media?.dataUrl || media?.link || null;

  renderWhatsAppBubble({
    elements: {
      headerEl: $("#bc-sim-bubble-header"),
      bodyEl: $("#bc-sim-bubble-body"),
      footerEl: $("#bc-sim-bubble-footer"),
      buttonsEl: $("#bc-sim-bubble-buttons"),
    },
    data: activeSelectedTemplate,
    headerImageSrc,
  });
}

/**
 * Atualiza rótulos e controles do card de mídia de cabeçalho
 */
function refreshHeaderMediaControls() {
  const media = getCampaignHeaderMedia();
  const fileNameEl = $("#bc-header-image-filename");
  const clearBtn = $("#bc-btn-clear-header-image");
  const urlInput = $("#bc-header-image-url-input");

  if (media?.base64) {
    if (fileNameEl) {
      fileNameEl.textContent = `✅ ${media.fileName || "imagem.jpg"} pronta para upload na Meta`;
    }
    if (clearBtn) clearBtn.style.display = "inline-flex";
    if (urlInput) urlInput.value = "";
  } else if (media?.link) {
    if (fileNameEl) fileNameEl.textContent = "✅ Imagem via URL HTTPS configurada";
    if (clearBtn) clearBtn.style.display = "inline-flex";
  } else {
    if (fileNameEl) fileNameEl.textContent = "Nenhuma imagem carregada";
    if (clearBtn) clearBtn.style.display = "none";
  }

  refreshBroadcastSimulator();
}

/**
 * Renderiza campos para botões URL dinâmicos (`{{1}}`) do template selecionado
 * @param {object|null} template
 */
function renderDynamicButtonsCard(template) {
  const card = $("#bc-campaign-button-params-card");
  const container = $("#bc-dynamic-buttons-inputs");
  if (!card || !container) return;

  container.textContent = "";
  clearCampaignButtonParams();

  const buttons = Array.isArray(template?.components?.buttons) ? template.components.buttons : [];
  const dynamicButtons = buttons
    .map((btn, idx) => ({
      index: btn.index !== undefined ? btn.index : idx,
      type: String(btn.type || "").toUpperCase(),
      text: btn.text || btn.title || `Botão ${idx + 1}`,
      url: String(btn.url || "").trim(),
    }))
    .filter((b) => b.type === "URL" && /\{\{1\}\}/.test(b.url));

  if (dynamicButtons.length === 0) {
    card.style.display = "none";
    return;
  }

  card.style.display = "block";

  dynamicButtons.forEach((btn) => {
    const group = document.createElement("div");
    group.className = "form-group";
    group.style.marginBottom = "0";

    const label = document.createElement("label");
    label.style.fontSize = "12px";
    label.textContent = `Botão "${btn.text}" — URL base: ${btn.url}`;
    group.appendChild(label);

    const input = document.createElement("input");
    input.type = "text";
    input.className = "form-control bc-dynamic-btn-input";
    input.setAttribute("data-btn-index", String(btn.index));
    input.setAttribute("data-btn-url", btn.url);
    input.placeholder = /chat\.whatsapp\.com/i.test(btn.url)
      ? "Cole https://chat.whatsapp.com/CODIGO ou apenas o código do grupo"
      : "Informe o valor dinâmico para {{1}} ou a URL completa";
    group.appendChild(input);

    const resolvedPreview = document.createElement("span");
    resolvedPreview.className = "bc-extra-hint bc-resolved-url-preview";
    resolvedPreview.textContent = "Aguardando link ou código...";
    group.appendChild(resolvedPreview);

    input.addEventListener("input", () => {
      const val = input.value.trim();
      setCampaignButtonParam(btn.index, val);
      const suffix = resolvePreviewButtonSuffix(val, btn.url);
      if (suffix) {
        const finalUrl = btn.url.replace("{{1}}", suffix);
        resolvedPreview.textContent = `🎯 Destino final do botão: ${finalUrl}`;
        resolvedPreview.style.color = "var(--primary)";
      } else {
        resolvedPreview.textContent = "Aguardando link ou código...";
        resolvedPreview.style.color = "";
      }
    });

    container.appendChild(group);
  });
}

/**
 * Gerencia a seleção de templates, imagem de cabeçalho, botões dinâmicos e atualização do balão WhatsApp
 * @param {object|Function} apiOrGetter - Instância da API (ou callback legado getLoadedTemplates)
 * @param {Function} [getLoadedTemplatesArg] - Função para obter templates em cache
 */
export function setupTemplatePreviewHandlers(apiOrGetter, getLoadedTemplatesArg) {
  const api = typeof apiOrGetter === "function" ? null : apiOrGetter;
  const getLoadedTemplates = typeof apiOrGetter === "function" ? apiOrGetter : getLoadedTemplatesArg;

  const select = $("#broadcast-template-select");
  if (!select) return;

  select.addEventListener("change", () => {
    const templateName = select.value;
    const templates = typeof getLoadedTemplates === "function" ? getLoadedTemplates() : [];
    const template = templates.find((t) => t.name === templateName) || null;
    activeSelectedTemplate = template;

    const metaInfo = $("#bc-template-meta-info");
    const badgeStatus = $("#bc-tmpl-badge-status");
    const badgeCat = $("#bc-tmpl-badge-cat");
    const badgeLang = $("#bc-tmpl-badge-lang");
    const varsGuideDesc = $("#bc-template-vars-desc");
    const varsList = $("#bc-template-vars-list");
    const headerMediaCard = $("#bc-campaign-header-media-card");

    if (!template) {
      if (metaInfo) metaInfo.style.display = "none";
      if (headerMediaCard) headerMediaCard.style.display = "none";
      if (varsGuideDesc) varsGuideDesc.textContent = "Selecione um template para visualizar suas variáveis.";
      if (varsList) varsList.innerHTML = "";
      setCampaignHeaderMedia(null);
      renderDynamicButtonsCard(null);
      refreshBroadcastSimulator();
      return;
    }

    if (metaInfo) metaInfo.style.display = "block";
    if (badgeStatus) badgeStatus.textContent = template.status || "APPROVED";
    if (badgeCat) badgeCat.textContent = template.category || "MARKETING";
    if (badgeLang) badgeLang.textContent = template.language || "pt_BR";

    // Exibe card de imagem do cabeçalho quando o template possui HEADER: IMAGE
    const headerFormat = String(template.components?.header?.format || "NONE").toUpperCase();
    const needsImage = headerFormat === "IMAGE";
    if (headerMediaCard) {
      headerMediaCard.style.display = needsImage ? "block" : "none";
    }
    if (!needsImage) {
      setCampaignHeaderMedia(null);
    }

    // Exibe card de botões URL dinâmicos se houver botão com {{1}}
    renderDynamicButtonsCard(template);

    // Extrai e lista as variáveis do corpo
    const vars = extractTemplateVariables(template);
    if (varsList) {
      varsList.innerHTML = "";
      if (vars.length === 0) {
        if (varsGuideDesc) varsGuideDesc.textContent = "Este template não contém variáveis dinâmicas no texto (corpo fixo).";
      } else {
        if (varsGuideDesc) varsGuideDesc.textContent = `Este template requer ${vars.length} variável(is) dinâmica(s) no texto:`;
        vars.forEach((v) => {
          const chip = document.createElement("div");
          chip.style.cssText = "font-size: 12px; color: var(--text-main); display: flex; align-items: center; gap: 6px;";
          const badge = document.createElement("span");
          badge.className = "btn-var-chip";
          badge.textContent = `{{${v}}}`;
          const desc = document.createElement("span");
          desc.textContent = `Variável ${v} (ex: ${v === "1" ? "Nome do Cliente" : `Valor ${v}`})`;
          chip.appendChild(badge);
          chip.appendChild(desc);
          varsList.appendChild(chip);
        });
      }
    }

    refreshHeaderMediaControls();
  });

  // 1. Seletor de arquivo local para imagem do cabeçalho (JPG/PNG até 5 MB)
  const fileInput = $("#bc-header-image-file");
  $("#bc-btn-pick-header-image")?.addEventListener("click", () => fileInput?.click());
  $("#bc-btn-clear-header-image")?.addEventListener("click", () => {
    setCampaignHeaderMedia(null);
    if (fileInput) fileInput.value = "";
    const urlInput = $("#bc-header-image-url-input");
    if (urlInput) urlInput.value = "";
    refreshHeaderMediaControls();
  });

  if (fileInput) {
    fileInput.addEventListener("change", (e) => {
      const file = e.target?.files?.[0];
      if (!file) return;
      if (!["image/jpeg", "image/png"].includes(file.type)) {
        customAlert("Formato inválido. Selecione uma imagem JPG ou PNG.");
        fileInput.value = "";
        return;
      }
      if (file.size > 5 * 1024 * 1024) {
        customAlert("A imagem excede o limite de 5 MB permitido pela Meta.");
        fileInput.value = "";
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result || "");
        const base64 = dataUrl.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/i, "");
        setCampaignHeaderMedia({
          type: "image",
          base64,
          dataUrl,
          fileName: file.name,
          mimeType: file.type,
        });
        refreshHeaderMediaControls();
      };
      reader.readAsDataURL(file);
    });
  }

  // 2. URL pública HTTPS alternativa para imagem do cabeçalho
  const urlInput = $("#bc-header-image-url-input");
  if (urlInput) {
    urlInput.addEventListener("input", () => {
      const val = urlInput.value.trim();
      if (/^https:\/\/.+/i.test(val)) {
        setCampaignHeaderMedia({ type: "image", link: val });
      } else if (!val && getCampaignHeaderMedia()?.link) {
        setCampaignHeaderMedia(null);
      }
      refreshHeaderMediaControls();
    });
  }

  // 3. Puxar foto oficial do Grupo WhatsApp (e preencher automaticamente o botão URL dinâmico!)
  const btnFetchGroup = $("#bc-btn-fetch-group-media");
  if (btnFetchGroup) {
    btnFetchGroup.addEventListener("click", async () => {
      const linkInput = $("#bc-group-link-fetch-input");
      const statusEl = $("#bc-group-fetch-status");
      const linkVal = linkInput?.value?.trim();

      if (!linkVal) {
        await customAlert("Cole o link do grupo do WhatsApp (ex: https://chat.whatsapp.com/...).");
        return;
      }
      if (!api || typeof api.inspectWhatsAppGroupLink !== "function") {
        await customAlert("Função de inspeção de grupo indisponível neste ambiente.");
        return;
      }

      btnFetchGroup.disabled = true;
      btnFetchGroup.textContent = "⏳ Carregando...";
      if (statusEl) {
        statusEl.textContent = "Buscando foto oficial e código do grupo...";
        statusEl.style.color = "";
      }

      try {
        const info = await api.inspectWhatsAppGroupLink(linkVal);
        if (info && info.success) {
          if (info.imageBase64 && info.imageDataUrl) {
            setCampaignHeaderMedia({
              type: "image",
              base64: info.imageBase64,
              dataUrl: info.imageDataUrl,
              fileName: info.imageFileName || "grupo_whatsapp.jpg",
              mimeType: info.imageMimeType || "image/jpeg",
            });
          }

          // Se houver botão dinâmico de grupo (chat.whatsapp.com/{{1}}), preenche automaticamente!
          const dynamicInputs = document.querySelectorAll(".bc-dynamic-btn-input");
          dynamicInputs.forEach((inp) => {
            const btnUrl = inp.getAttribute("data-btn-url") || "";
            if (/chat\.whatsapp\.com/i.test(btnUrl) || !inp.value.trim()) {
              inp.value = info.cleanUrl || info.inviteCode || linkVal;
              inp.dispatchEvent(new Event("input", { bubbles: true }));
            }
          });

          if (statusEl) {
            statusEl.textContent = `✅ Grupo "${info.title || "WhatsApp"}" carregado!${info.imageDataUrl ? " Foto aplicada no cabeçalho." : " (Grupo sem foto pública — escolha uma imagem manualmente.)"}`;
            statusEl.style.color = "var(--primary)";
          }
          refreshHeaderMediaControls();
        } else {
          if (statusEl) {
            statusEl.textContent = `⚠️ ${info?.error || "Não foi possível carregar os dados do grupo."}`;
            statusEl.style.color = "var(--status-yellow)";
          }
        }
      } catch (err) {
        if (statusEl) {
          statusEl.textContent = `❌ Erro: ${err.message}`;
          statusEl.style.color = "var(--status-red)";
        }
      } finally {
        btnFetchGroup.disabled = false;
        btnFetchGroup.textContent = "🔍 Carregar Grupo";
      }
    });
  }
}

// Compatibilidade para testes em ambiente Node.js
if (typeof module !== "undefined" && module.exports) {
  module.exports = { setupTemplatePreviewHandlers, resolvePreviewButtonSuffix };
}
