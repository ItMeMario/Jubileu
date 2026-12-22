// renderer/guiScripts/appGuiModules/businessProfileModule.js
// Módulo de Interface para Edição do Perfil Comercial do WhatsApp Business (Meta Cloud API)

import { $ } from "./domUtils.js";
import { customConfirm } from "../utils/confirmModal.js";
import { toastSuccess, toastError, toastWarning } from "../utils/toastNotification.js";

const DEFAULT_VERTICAL_OPTIONS = [
  { value: "OTHER", label: "Outros" },
  { value: "PROF_SERVICES", label: "Serviços Profissionais" },
  { value: "RETAIL", label: "Compras e Varejo" },
  { value: "RESTAURANT", label: "Restaurante e Alimentação" },
  { value: "BEAUTY", label: "Beleza, Spa e Salão" },
  { value: "HEALTH", label: "Saúde e Medicina" },
  { value: "EDU", label: "Educação" },
  { value: "AUTO", label: "Automotivo" },
  { value: "APPAREL", label: "Vestuário e Moda" },
  { value: "FINANCE", label: "Finanças e Serviços Bancários" },
  { value: "TRAVEL", label: "Viagens e Transporte" },
  { value: "HOTEL", label: "Hotelaria e Hospedagem" },
  { value: "GROCERY", label: "Supermercado e Mercearia" },
  { value: "ENTERTAIN", label: "Entretenimento" },
  { value: "EVENT_PLAN", label: "Organização de Eventos" },
  { value: "NONPROFIT", label: "Organização sem Fins Lucrativos" },
  { value: "GOVT", label: "Serviço Público / Governo" },
  { value: "ALCOHOL", label: "Bebidas Alcoólicas" },
  { value: "OTC_DRUGS", label: "Farmácia / Medicamentos sem Receita" },
  { value: "MATRIMONY_SERVICE", label: "Serviços de Relacionamento / Matrimônio" },
  { value: "ONLINE_GAMBLING", label: "Jogos e Apostas Online" },
  { value: "PHYSICAL_GAMBLING", label: "Jogos e Apostas Presenciais" },
];

const MAX_RAW_FILE_BYTES = 20 * 1024 * 1024; // 20 MB pré-redimensionamento
const META_PHOTO_MAX_BYTES = 5 * 1024 * 1024; // 5 MB limite oficial da Meta
const TARGET_AVATAR_MAX_PX = 640;
const MIN_RECOMMENDED_PX = 192;

/**
 * Valida se uma URL de imagem é segura para atribuição ao atributo src
 * @param {string} url
 * @returns {boolean}
 */
function isSafeImageSrc(url) {
  if (!url || typeof url !== "string") return false;
  const trimmed = url.trim();
  return (
    trimmed.startsWith("https://") ||
    trimmed.startsWith("data:image/jpeg;base64,") ||
    trimmed.startsWith("data:image/png;base64,") ||
    trimmed.startsWith("blob:")
  );
}

/**
 * Extrai iniciais para fallback do avatar circular
 * @param {string} name
 * @returns {string}
 */
function getInitials(name) {
  const clean = String(name || "").trim();
  if (!clean) return "WA";
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

/**
 * Formata bytes em KB/MB legível
 * @param {number} bytes
 * @returns {string}
 */
function formatFileSize(bytes) {
  if (!bytes || bytes <= 0) return "0 KB";
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * Estima o tamanho real em bytes de uma Data URL base64
 * @param {string} dataUrl
 * @returns {number}
 */
function estimateBase64Bytes(dataUrl) {
  const commaIdx = dataUrl.indexOf(",");
  const b64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

/**
 * Recorta a imagem selecionada no centro (1:1) e normaliza via <canvas> para RGB/RGBA 8-bit
 * dentro dos limites oficiais da Meta (máx. 640×640 px, <= 5 MB, JPEG ou PNG).
 * @param {File} file
 * @returns {Promise<{ base64: string, fileName: string, mimeType: string, width: number, height: number, byteLength: number, wasSmallWarning: boolean }>}
 */
function processProfileImageFile(file) {
  return new Promise((resolve, reject) => {
    if (!file) {
      reject(new Error("Nenhum arquivo selecionado."));
      return;
    }

    const nameLower = String(file.name || "").toLowerCase();
    const isJpeg =
      file.type === "image/jpeg" || nameLower.endsWith(".jpg") || nameLower.endsWith(".jpeg");
    const isPng = file.type === "image/png" || nameLower.endsWith(".png");

    if (!isJpeg && !isPng) {
      reject(new Error("Formato não suportado. Selecione uma imagem JPEG (.jpg/.jpeg) ou PNG (.png)."));
      return;
    }

    if (file.size > MAX_RAW_FILE_BYTES) {
      reject(new Error("Arquivo muito grande (acima de 20 MB). Escolha uma imagem menor."));
      return;
    }

    const objectUrl = URL.createObjectURL(file);
    const img = new Image();

    img.onload = () => {
      try {
        const naturalW = img.naturalWidth || img.width;
        const naturalH = img.naturalHeight || img.height;

        if (!naturalW || !naturalH) {
          URL.revokeObjectURL(objectUrl);
          reject(new Error("Não foi possível ler as dimensões da imagem selecionada."));
          return;
        }

        const wasSmallWarning = naturalW < MIN_RECOMMENDED_PX || naturalH < MIN_RECOMMENDED_PX;
        const squareSize = Math.min(naturalW, naturalH);
        const sx = Math.floor((naturalW - squareSize) / 2);
        const sy = Math.floor((naturalH - squareSize) / 2);

        // Mantém qualidade sem ampliar excessivamente, respeitando 192..640 px
        let targetPx = squareSize;
        if (targetPx > TARGET_AVATAR_MAX_PX) targetPx = TARGET_AVATAR_MAX_PX;
        if (targetPx < MIN_RECOMMENDED_PX) targetPx = MIN_RECOMMENDED_PX;

        const canvas = document.createElement("canvas");
        canvas.width = targetPx;
        canvas.height = targetPx;
        const ctx = canvas.getContext("2d");

        if (!ctx) {
          URL.revokeObjectURL(objectUrl);
          reject(new Error("Contexto gráfico indisponível para processar a imagem."));
          return;
        }

        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";

        // Sempre preenche fundo branco e exporta em JPEG baseline sRGB compacto:
        // evita rejeições de canal alfa/PNG e evita arquivos > 1 MB que geram múltiplos handles no Resumable Upload.
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, targetPx, targetPx);

        ctx.drawImage(img, sx, sy, squareSize, squareSize, 0, 0, targetPx, targetPx);

        const outputMime = "image/jpeg";
        let dataUrl = canvas.toDataURL("image/jpeg", 0.92);
        let byteLength = estimateBase64Bytes(dataUrl);

        // Reduz qualidade JPEG progressivamente caso ainda exceda o limite da Meta
        let quality = 0.85;
        while (byteLength > META_PHOTO_MAX_BYTES && quality >= 0.45) {
          dataUrl = canvas.toDataURL("image/jpeg", quality);
          byteLength = estimateBase64Bytes(dataUrl);
          quality -= 0.1;
        }

        URL.revokeObjectURL(objectUrl);

        if (byteLength > META_PHOTO_MAX_BYTES) {
          reject(new Error("A imagem continua acima de 5 MB mesmo após otimização. Escolha outro arquivo."));
          return;
        }

        const baseName =
          String(file.name || "profile")
            .replace(/\.[^.]+$/, "")
            .replace(/[^a-zA-Z0-9_-]/g, "_")
            .slice(0, 36) || "profile";

        resolve({
          base64: dataUrl,
          fileName: `${baseName}.jpg`,
          mimeType: outputMime,
          width: targetPx,
          height: targetPx,
          byteLength,
          wasSmallWarning,
        });
      } catch (err) {
        URL.revokeObjectURL(objectUrl);
        reject(err);
      }
    };

    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error("Arquivo de imagem inválido ou corrompido."));
    };

    img.src = objectUrl;
  });
}

/**
 * Cria e inicializa o controlador do Perfil Comercial do WhatsApp na aba Configurações
 * @param {object} api - window.zweiPremiumApi
 * @param {object} [callbacks={}]
 * @param {Function} [callbacks.onRequestActivatePhone] - Callback para abrir o modal de ativação/PIN quando PENDING/DISCONNECTED
 * @param {Function} [callbacks.onRequestManagePhones] - Callback para abrir o Gerenciador de Números quando DELETED/BANNED
 * @param {Function} [callbacks.onRequestVerifyPhone] - Callback para abrir verificação OTP SMS/Ligação quando UNVERIFIED
 */
export function initBusinessProfile(api, callbacks = {}) {
  const card = $("#card-business-profile");
  const form = $("#form-business-profile");
  const statusBanner = $("#profile-status-banner");
  const dirtyBadge = $("#profile-dirty-badge");
  const btnReload = $("#btn-reload-business-profile");

  // Foto de perfil
  const dropzone = $("#profile-photo-dropzone");
  const photoInput = $("#profile-photo-input");
  const btnSelectPhoto = $("#btn-select-profile-photo");
  const btnCancelPhoto = $("#btn-cancel-profile-photo");
  const avatarImg = $("#profile-avatar-img");
  const avatarFallback = $("#profile-avatar-fallback");
  const avatarPendingDot = $("#profile-avatar-pending-dot");
  const photoPendingInfo = $("#profile-photo-pending-info");

  // Campos de formulário
  const verifiedNameInput = $("#profile-verified-name-input");
  const aboutInput = $("#profile-about");
  const verticalSelect = $("#profile-vertical");
  const descriptionInput = $("#profile-description");
  const addressInput = $("#profile-address");
  const emailInput = $("#profile-email");
  const website1Input = $("#profile-website-1");
  const website2Input = $("#profile-website-2");

  // Contadores de caracteres
  const aboutCounter = $("#profile-about-counter");
  const descriptionCounter = $("#profile-description-counter");
  const addressCounter = $("#profile-address-counter");
  const emailCounter = $("#profile-email-counter");

  // Ações de formulário
  const formFeedback = $("#profile-form-feedback");
  const btnDiscard = $("#btn-discard-profile-changes");
  const btnSave = $("#btn-save-business-profile");

  // Prévia ao vivo WhatsApp
  const previewAvatarImg = $("#preview-profile-avatar-img");
  const previewAvatarFallback = $("#preview-profile-avatar-fallback");
  const previewName = $("#preview-profile-name");
  const previewPhone = $("#preview-profile-phone");
  const previewAbout = $("#preview-profile-about");
  const previewDescription = $("#preview-profile-description");
  const previewVertical = $("#preview-profile-vertical");
  const previewRowAddress = $("#preview-row-address");
  const previewAddress = $("#preview-profile-address");
  const previewRowEmail = $("#preview-row-email");
  const previewEmail = $("#preview-profile-email");
  const previewRowWebsites = $("#preview-row-websites");
  const previewWebsites = $("#preview-profile-websites");

  // Estado interno
  const state = {
    isConnected: false,
    isLoading: false,
    isSaving: false,
    accountMeta: {
      phoneNumberId: "",
      verifiedName: "",
      displayPhoneNumber: "",
      phoneStatus: "",
      phoneState: "",
      phoneDeleted: false,
      platformType: "",
    },
    verticalOptions: [...DEFAULT_VERTICAL_OPTIONS],
    savedSnapshot: {
      about: "",
      description: "",
      vertical: "OTHER",
      address: "",
      email: "",
      websites: ["", ""],
      profilePictureUrl: "",
    },
    pendingPicture: null,
  };

  function populateVerticalOptions(optionsList, currentValue = "OTHER") {
    if (!verticalSelect) return;

    const list = Array.isArray(optionsList) && optionsList.length > 0
      ? optionsList
      : DEFAULT_VERTICAL_OPTIONS;

    state.verticalOptions = [...list];
    verticalSelect.innerHTML = "";

    const knownValues = new Set();
    for (const opt of list) {
      const optionEl = document.createElement("option");
      optionEl.value = opt.value;
      optionEl.textContent = opt.label;
      verticalSelect.appendChild(optionEl);
      knownValues.add(opt.value);
    }

    const normalizedCurrent = String(currentValue || "OTHER").trim().toUpperCase();
    if (normalizedCurrent && !knownValues.has(normalizedCurrent)) {
      const legacyOpt = document.createElement("option");
      legacyOpt.value = normalizedCurrent;
      legacyOpt.textContent = `${normalizedCurrent} (Categoria atual na Meta)`;
      verticalSelect.appendChild(legacyOpt);
    }

    verticalSelect.value = normalizedCurrent || "OTHER";
  }

  function getVerticalLabel(value) {
    const upper = String(value || "OTHER").toUpperCase();
    const match = state.verticalOptions.find((o) => o.value === upper);
    return match ? match.label : upper;
  }

  function setStatusBanner(message = "", type = "info", action = null) {
    if (!statusBanner) return;
    statusBanner.innerHTML = "";
    if (!message) {
      statusBanner.style.display = "none";
      statusBanner.textContent = "";
      statusBanner.className = "profile-status-banner";
      return;
    }
    statusBanner.className = `profile-status-banner banner-${type}`;
    if (action && typeof action.onClick === "function" && action.label) {
      const row = document.createElement("div");
      row.className = "profile-banner-action-row";

      const msgSpan = document.createElement("span");
      msgSpan.textContent = message;
      row.appendChild(msgSpan);

      const actionBtn = document.createElement("button");
      actionBtn.type = "button";
      actionBtn.className = "btn btn-primary btn-sm";
      actionBtn.id = "btn-profile-banner-activate-phone";
      actionBtn.textContent = action.label;
      actionBtn.addEventListener("click", action.onClick);
      row.appendChild(actionBtn);

      statusBanner.appendChild(row);
    } else {
      statusBanner.textContent = message;
    }
    statusBanner.style.display = "block";
  }

  function setFormFeedback(message = "", type = "error") {
    if (!formFeedback) return;
    if (!message) {
      formFeedback.textContent = "";
      formFeedback.className = "profile-form-feedback";
      return;
    }
    formFeedback.className = `profile-form-feedback feedback-${type}`;
    formFeedback.textContent = message;
  }

  function updateCounter(inputEl, counterEl, max) {
    if (!inputEl || !counterEl) return;
    const len = (inputEl.value || "").length;
    counterEl.textContent = `${len}/${max}`;
    counterEl.classList.toggle("near-limit", len >= Math.floor(max * 0.85) && len <= max);
    counterEl.classList.toggle("over-limit", len > max);
  }

  function updateAllCounters() {
    updateCounter(aboutInput, aboutCounter, 139);
    updateCounter(descriptionInput, descriptionCounter, 512);
    updateCounter(addressInput, addressCounter, 256);
    updateCounter(emailInput, emailCounter, 128);
  }

  function getCurrentFormValues() {
    return {
      about: (aboutInput?.value || "").trim(),
      description: (descriptionInput?.value || "").trim(),
      vertical: (verticalSelect?.value || "OTHER").trim().toUpperCase(),
      address: (addressInput?.value || "").trim(),
      email: (emailInput?.value || "").trim(),
      websites: [
        (website1Input?.value || "").trim(),
        (website2Input?.value || "").trim(),
      ],
    };
  }

  function hasUnsavedChanges() {
    if (state.pendingPicture) return true;
    const curr = getCurrentFormValues();
    const snap = state.savedSnapshot;
    const currSites = curr.websites.filter(Boolean);
    const snapSites = (snap.websites || []).filter(Boolean);
    const websitesChanged =
      currSites.length !== snapSites.length ||
      currSites.some((site, idx) => site !== snapSites[idx]);

    return (
      curr.about !== snap.about ||
      curr.description !== snap.description ||
      curr.vertical !== snap.vertical ||
      curr.address !== snap.address ||
      curr.email !== snap.email ||
      websitesChanged
    );
  }

  function applyAvatarElement(imgEl, fallbackEl, srcUrl, initials) {
    if (fallbackEl) fallbackEl.textContent = initials;

    if (imgEl && isSafeImageSrc(srcUrl)) {
      imgEl.onload = () => {
        imgEl.style.display = "block";
        if (fallbackEl) fallbackEl.style.display = "none";
      };
      imgEl.onerror = () => {
        imgEl.style.display = "none";
        if (fallbackEl) fallbackEl.style.display = "flex";
      };
      if (imgEl.src !== srcUrl) {
        imgEl.src = srcUrl;
      } else if (imgEl.complete && imgEl.naturalWidth > 0) {
        imgEl.style.display = "block";
        if (fallbackEl) fallbackEl.style.display = "none";
      }
    } else {
      if (imgEl) {
        imgEl.removeAttribute("src");
        imgEl.style.display = "none";
      }
      if (fallbackEl) fallbackEl.style.display = "flex";
    }
  }

  function renderAvatars() {
    const initials = getInitials(state.accountMeta.verifiedName);
    const activeSrc = state.pendingPicture
      ? state.pendingPicture.base64
      : state.savedSnapshot.profilePictureUrl;

    applyAvatarElement(avatarImg, avatarFallback, activeSrc, initials);
    applyAvatarElement(previewAvatarImg, previewAvatarFallback, activeSrc, initials);

    const hasPending = Boolean(state.pendingPicture);
    if (btnCancelPhoto) btnCancelPhoto.style.display = hasPending ? "inline-flex" : "none";
    if (avatarPendingDot) avatarPendingDot.style.display = hasPending ? "inline-flex" : "none";

    if (photoPendingInfo) {
      if (hasPending) {
        const p = state.pendingPicture;
        photoPendingInfo.textContent = `Nova foto pronta (${p.width}×${p.height} px • ${formatFileSize(p.byteLength)}) — clique em "Salvar Perfil no WhatsApp" para aplicar.`;
        photoPendingInfo.style.display = "block";
      } else {
        photoPendingInfo.textContent = "";
        photoPendingInfo.style.display = "none";
      }
    }
  }

  function renderLivePreview() {
    const curr = getCurrentFormValues();
    const displayName = state.accountMeta.verifiedName || "Sua Empresa";
    const displayPhone = state.accountMeta.displayPhoneNumber || "Número comercial conectado";

    if (verifiedNameInput) verifiedNameInput.value = displayName;
    if (previewName) previewName.textContent = displayName;
    if (previewPhone) previewPhone.textContent = displayPhone;

    if (previewAbout) {
      previewAbout.textContent = curr.about || "Nenhum recado definido";
      previewAbout.classList.toggle("is-placeholder", !curr.about);
    }

    if (previewDescription) {
      previewDescription.textContent =
        curr.description ||
        "Adicione uma descrição comercial para apresentar sua empresa aos clientes.";
      previewDescription.classList.toggle("is-placeholder", !curr.description);
    }

    if (previewVertical) {
      previewVertical.textContent = getVerticalLabel(curr.vertical);
    }

    if (previewRowAddress && previewAddress) {
      previewRowAddress.style.display = curr.address ? "flex" : "none";
      previewAddress.textContent = curr.address;
    }

    if (previewRowEmail && previewEmail) {
      previewRowEmail.style.display = curr.email ? "flex" : "none";
      previewEmail.textContent = curr.email;
    }

    const activeSites = curr.websites.filter(Boolean);
    if (previewRowWebsites && previewWebsites) {
      previewRowWebsites.style.display = activeSites.length > 0 ? "flex" : "none";
      previewWebsites.innerHTML = "";
      for (const site of activeSites) {
        const span = document.createElement("span");
        span.className = "wa-preview-link-item";
        span.textContent = site;
        previewWebsites.appendChild(span);
      }
    }

    renderAvatars();
  }

  function syncActionButtons() {
    const dirty = hasUnsavedChanges();
    if (dirtyBadge) dirtyBadge.style.display = dirty ? "inline-flex" : "none";

    const busy = state.isLoading || state.isSaving;
    if (btnDiscard) btnDiscard.disabled = busy || !dirty;
    if (btnSave) btnSave.disabled = busy || !dirty;
    if (btnReload) btnReload.disabled = busy;
    if (btnSelectPhoto) btnSelectPhoto.disabled = busy;
    if (btnCancelPhoto) btnCancelPhoto.disabled = busy;
  }

  function applySnapshotToForm(snapshot) {
    if (aboutInput) aboutInput.value = snapshot.about || "";
    if (descriptionInput) descriptionInput.value = snapshot.description || "";
    populateVerticalOptions(state.verticalOptions, snapshot.vertical || "OTHER");
    if (addressInput) addressInput.value = snapshot.address || "";
    if (emailInput) emailInput.value = snapshot.email || "";
    if (website1Input) website1Input.value = snapshot.websites?.[0] || "";
    if (website2Input) website2Input.value = snapshot.websites?.[1] || "";

    updateAllCounters();
    renderLivePreview();
    syncActionButtons();
  }

  function clearPendingPhoto() {
    state.pendingPicture = null;
    if (photoInput) photoInput.value = "";
    renderAvatars();
    syncActionButtons();
  }

  function validateFormBeforeSubmit() {
    const curr = getCurrentFormValues();

    if (curr.about.length === 0 && state.savedSnapshot.about.length > 0) {
      return "O campo Recado / Status do Perfil não pode ficar vazio (a Meta exige entre 1 e 139 caracteres).";
    }
    if (curr.about.length > 139) {
      return "O Recado / Status do Perfil não pode exceder 139 caracteres.";
    }
    if (curr.description.length > 512) {
      return "A descrição da empresa não pode exceder 512 caracteres.";
    }
    if (curr.address.length > 256) {
      return "O endereço comercial não pode exceder 256 caracteres.";
    }
    if (curr.email.length > 128) {
      return "O e-mail comercial não pode exceder 128 caracteres.";
    }
    if (curr.email.length > 0 && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(curr.email)) {
      return "Informe um endereço de e-mail válido (ex: contato@suaempresa.com.br).";
    }

    const activeSites = curr.websites.filter(Boolean);
    for (const site of activeSites) {
      if (site.length > 256) {
        return "Cada URL de website pode ter no máximo 256 caracteres.";
      }
      if (!/^https?:\/\/.+/i.test(site)) {
        return `URL inválida: "${site}". Inclua http:// ou https:// no início do endereço.`;
      }
      try {
        const parsed = new URL(site);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          return `Protocolo não suportado em "${site}". Use http:// ou https://.`;
        }
      } catch (_err) {
        return `Website inválido: "${site}". Verifique o endereço digitado.`;
      }
    }

    return null;
  }

  async function handleSelectedFile(file) {
    if (!file || state.isSaving) return;
    setFormFeedback("");

    try {
      const processed = await processProfileImageFile(file);
      state.pendingPicture = processed;
      renderAvatars();
      syncActionButtons();

      if (processed.wasSmallWarning) {
        toastWarning(
          "Resolução baixa detectada",
          "A imagem escolhida tem menos de 192×192 px. Ela foi ajustada, mas recomendamos uma imagem quadrada de pelo menos 640×640 px para máxima nitidez."
        );
      }
    } catch (err) {
      if (photoInput) photoInput.value = "";
      setFormFeedback(err.message || "Não foi possível processar a imagem.", "error");
      toastError("Foto inválida", err.message || "Selecione um arquivo JPG ou PNG válido.");
    }
  }

  async function loadProfile({ forceRefresh = false } = {}) {
    if (!state.isConnected || !api || typeof api.getBusinessProfile !== "function") {
      return;
    }

    const platformType = String(state.accountMeta.platformType || "").toUpperCase();
    const phoneState = String(state.accountMeta.phoneState || state.accountMeta.phoneStatus || "").toUpperCase();
    if (state.accountMeta.phoneDeleted || phoneState === "DELETED") {
      setStatusBanner(
        "⚠️ Este Phone Number ID foi removido/deletado na Meta. Sincronize com o novo ID recadastrado ou cadastre o número novamente para editar o perfil.",
        "error",
        typeof callbacks.onRequestManagePhones === "function"
          ? {
              label: "📱 Trocar / Recadastrar Número",
              onClick: () => callbacks.onRequestManagePhones(),
            }
          : null
      );
      return;
    }

    state.isLoading = true;
    setFormFeedback("");
    setStatusBanner("Carregando perfil comercial diretamente da Meta...", "info");
    syncActionButtons();

    try {
      const res = await api.getBusinessProfile({ forceRefresh });

      if (res && res.success && res.profile) {
        if (Array.isArray(res.verticals) && res.verticals.length > 0) {
          state.verticalOptions = res.verticals;
        }

        const p = res.profile;
        state.savedSnapshot = {
          about: p.about || "",
          description: p.description || "",
          vertical: p.vertical || "OTHER",
          address: p.address || "",
          email: p.email || "",
          websites: [p.websites?.[0] || "", p.websites?.[1] || ""],
          profilePictureUrl: p.profilePictureUrl || "",
        };

        state.pendingPicture = null;
        if (photoInput) photoInput.value = "";

        applySnapshotToForm(state.savedSnapshot);
        if (platformType === "SMB") {
          setStatusBanner(
            "⚠️ Este número está em modo Coexistência (vinculado ao app WhatsApp Business no celular). A Meta pode restringir ou ignorar alterações de perfil feitas via API — se ocorrer erro, edite foto e descrição diretamente no celular.",
            "info"
          );
        } else if (phoneState === "UNVERIFIED") {
          setStatusBanner(
            "⚠️ Este número ainda precisa confirmar o código SMS ou Ligação na Meta antes de ativar o PIN e editar o perfil.",
            "info",
            typeof callbacks.onRequestVerifyPhone === "function"
              ? {
                  label: "📲 Verificar SMS / Ligação",
                  onClick: () => callbacks.onRequestVerifyPhone(),
                }
              : null
          );
        } else if (phoneState === "PENDING" || phoneState === "DISCONNECTED") {
          setStatusBanner(
            `⚠️ Este número aparece como ${phoneState} na Meta Cloud API. Ative o número com seu PIN de 6 dígitos para liberar alterações no perfil.`,
            "info",
            typeof callbacks.onRequestActivatePhone === "function"
              ? {
                  label: "🔐 Ativar Número Agora",
                  onClick: () => callbacks.onRequestActivatePhone(),
                }
              : null
          );
        } else {
          setStatusBanner("");
        }
      } else {
        const errMsg = res?.error || "Não foi possível carregar o perfil comercial da Meta.";
        setStatusBanner(`⚠️ ${errMsg}`, "error");
      }
    } catch (err) {
      setStatusBanner(`⚠️ Erro ao consultar perfil na Meta: ${err.message}`, "error");
    } finally {
      state.isLoading = false;
      syncActionButtons();
    }
  }

  function setConnectionState({
    isConnected,
    phoneNumberId = "",
    verifiedName = "",
    displayPhoneNumber = "",
    phoneStatus = "",
    phoneState = "",
    phoneDeleted = false,
    platformType = "",
  }) {
    const wasConnected = state.isConnected;
    const prevPhoneId = state.accountMeta.phoneNumberId;
    const accountChanged = Boolean(phoneNumberId && prevPhoneId && phoneNumberId !== prevPhoneId);

    state.isConnected = Boolean(isConnected);
    state.accountMeta = {
      phoneNumberId: phoneNumberId || "",
      verifiedName: verifiedName || "",
      displayPhoneNumber: displayPhoneNumber || "",
      phoneStatus: phoneStatus || "",
      phoneState: phoneState || phoneStatus || "",
      phoneDeleted: Boolean(phoneDeleted),
      platformType: platformType || "",
    };

    if (!card) return;

    if (state.isConnected) {
      card.style.display = "block";
      renderLivePreview();

      // Não sobrescreve edições pendentes ao apenas atualizar diagnóstico da mesma linha
      if (wasConnected && !accountChanged && hasUnsavedChanges()) {
        return;
      }

      loadProfile({ forceRefresh: accountChanged });
    } else {
      card.style.display = "none";
      state.pendingPicture = null;
      state.savedSnapshot = {
        about: "",
        description: "",
        vertical: "OTHER",
        address: "",
        email: "",
        websites: ["", ""],
        profilePictureUrl: "",
      };
      if (photoInput) photoInput.value = "";
      setStatusBanner("");
      setFormFeedback("");
      applySnapshotToForm(state.savedSnapshot);
    }
  }

  // ====================================================
  // EVENT LISTENERS
  // ====================================================

  populateVerticalOptions(DEFAULT_VERTICAL_OPTIONS, "OTHER");

  const liveFields = [
    aboutInput,
    verticalSelect,
    descriptionInput,
    addressInput,
    emailInput,
    website1Input,
    website2Input,
  ];

  for (const field of liveFields) {
    if (!field) continue;
    const evt = field.tagName === "SELECT" ? "change" : "input";
    field.addEventListener(evt, () => {
      setFormFeedback("");
      updateAllCounters();
      renderLivePreview();
      syncActionButtons();
    });
  }

  // Botão de seleção de foto
  if (btnSelectPhoto && photoInput) {
    btnSelectPhoto.addEventListener("click", () => {
      photoInput.click();
    });

    photoInput.addEventListener("change", async (e) => {
      const file = e.target?.files?.[0];
      if (file) {
        await handleSelectedFile(file);
      }
    });
  }

  // Cancelar foto pendente
  if (btnCancelPhoto) {
    btnCancelPhoto.addEventListener("click", () => {
      clearPendingPhoto();
      setFormFeedback("");
    });
  }

  // Suporte a arrastar e soltar foto (drag & drop)
  if (dropzone) {
    const preventDefaults = (e) => {
      e.preventDefault();
      e.stopPropagation();
    };

    ["dragenter", "dragover", "dragleave", "drop"].forEach((eventName) => {
      dropzone.addEventListener(eventName, preventDefaults);
    });

    ["dragenter", "dragover"].forEach((eventName) => {
      dropzone.addEventListener(eventName, () => {
        if (!state.isSaving) dropzone.classList.add("is-dragover");
      });
    });

    ["dragleave", "drop"].forEach((eventName) => {
      dropzone.addEventListener(eventName, () => {
        dropzone.classList.remove("is-dragover");
      });
    });

    dropzone.addEventListener("drop", async (e) => {
      const file = e.dataTransfer?.files?.[0];
      if (file) {
        await handleSelectedFile(file);
      }
    });
  }

  // Botão Recarregar da Meta
  if (btnReload) {
    btnReload.addEventListener("click", async () => {
      if (hasUnsavedChanges()) {
        const proceed = await customConfirm(
          "Existem alterações não salvas no perfil comercial. Recarregar os dados da Meta descartará essas mudanças. Deseja continuar?",
          "Descartar alterações pendentes?",
          "Sim, Recarregar",
          "Voltar",
          "btn-danger"
        );
        if (!proceed) return;
      }
      await loadProfile({ forceRefresh: true });
    });
  }

  // Botão Descartar Alterações
  if (btnDiscard) {
    btnDiscard.addEventListener("click", () => {
      clearPendingPhoto();
      setFormFeedback("");
      applySnapshotToForm(state.savedSnapshot);
    });
  }

  // Submissão consolidada ("Salvar Perfil no WhatsApp")
  if (form) {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (state.isSaving || !hasUnsavedChanges()) return;

      const validationError = validateFormBeforeSubmit();
      if (validationError) {
        setFormFeedback(validationError, "error");
        toastWarning("Verifique os dados do perfil", validationError);
        return;
      }

      const curr = getCurrentFormValues();
      const snap = state.savedSnapshot;
      const hadPendingPhoto = Boolean(state.pendingPicture);

      // Envia exclusivamente os campos que realmente mudaram (evita enviar campos vazios/intocados)
      const payload = {};
      if (curr.about !== snap.about) {
        payload.about = curr.about;
      }
      if (curr.description !== snap.description) {
        payload.description = curr.description;
      }
      if (curr.vertical !== snap.vertical) {
        payload.vertical = curr.vertical;
      }
      if (curr.address !== snap.address) {
        payload.address = curr.address;
      }
      if (curr.email !== snap.email) {
        payload.email = curr.email;
      }
      const currSites = curr.websites.filter(Boolean);
      const snapSites = (snap.websites || []).filter(Boolean);
      const websitesChanged =
        currSites.length !== snapSites.length ||
        currSites.some((site, idx) => site !== snapSites[idx]);
      if (websitesChanged) {
        payload.websites = currSites;
      }

      if (state.pendingPicture) {
        payload.picture = {
          base64: state.pendingPicture.base64,
          fileName: state.pendingPicture.fileName,
          mimeType: state.pendingPicture.mimeType,
        };
      }

      state.isSaving = true;
      setFormFeedback("");
      if (btnSave) {
        btnSave.textContent = hadPendingPhoto
          ? "⏳ Enviando foto e salvando..."
          : "⏳ Salvando na Meta...";
      }
      syncActionButtons();

      try {
        const res = await api.updateBusinessProfile(payload);

        if (res && res.success) {
          if (res.profile) {
            const p = res.profile;
            state.savedSnapshot = {
              about: p.about || "",
              description: p.description || "",
              vertical: p.vertical || "OTHER",
              address: p.address || "",
              email: p.email || "",
              websites: [p.websites?.[0] || "", p.websites?.[1] || ""],
              profilePictureUrl: p.profilePictureUrl || state.savedSnapshot.profilePictureUrl,
            };
          } else {
            state.savedSnapshot = {
              ...state.savedSnapshot,
              about: curr.about,
              description: curr.description,
              vertical: curr.vertical,
              address: curr.address,
              email: curr.email,
              websites: [...curr.websites],
              profilePictureUrl: state.pendingPicture
                ? state.pendingPicture.base64
                : state.savedSnapshot.profilePictureUrl,
            };
          }

          state.pendingPicture = null;
          if (photoInput) photoInput.value = "";
          applySnapshotToForm(state.savedSnapshot);

          if (res.warning) {
            toastWarning("Perfil salvo com aviso", res.warning);
            setFormFeedback(res.warning, "error");
          } else {
            toastSuccess(
              "Perfil atualizado no WhatsApp!",
              hadPendingPhoto
                ? "Foto e informações comerciais atualizadas com sucesso na Meta."
                : "As informações do seu perfil comercial foram salvas na Meta."
            );
            setFormFeedback("Alterações sincronizadas com o WhatsApp Business.", "success");
          }
        } else {
          const errMsg = res?.error || "Não foi possível salvar o perfil comercial na Meta.";
          setFormFeedback(errMsg, "error");
          toastError("Erro ao salvar perfil", errMsg);
        }
      } catch (err) {
        const errMsg = err.message || "Falha inesperada ao comunicar com a Meta.";
        setFormFeedback(errMsg, "error");
        toastError("Erro ao salvar perfil", errMsg);
      } finally {
        state.isSaving = false;
        if (btnSave) {
          btnSave.textContent = "💾 Salvar Perfil no WhatsApp";
        }
        syncActionButtons();
      }
    });
  }

  return {
    setConnectionState,
    loadProfile,
    hasUnsavedChanges,
  };
}

// Compatibilidade para testes em ambiente Node.js
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    initBusinessProfile,
    DEFAULT_VERTICAL_OPTIONS,
    isSafeImageSrc,
    getInitials,
  };
}
