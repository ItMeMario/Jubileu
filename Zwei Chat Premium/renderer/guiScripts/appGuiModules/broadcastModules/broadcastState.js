// renderer/guiScripts/appGuiModules/broadcastModules/broadcastState.js
// Estado centralizado e reativo para o Disparador Oficial (Broadcast) do Zwei Chat Premium

let currentRecipients = [];
let broadcastIntervalSelector = null;
let broadcastIsActive = false;
let campaignHeaderMedia = null; // { type: 'image', base64?, dataUrl?, fileName?, link? } | null
let campaignButtonParams = {}; // { [buttonIndex]: string }

/**
 * Retorna a lista atual de destinatários na fila
 * @returns {Array<object>}
 */
export function getCurrentRecipients() {
  return currentRecipients;
}

/**
 * Define a lista atual de destinatários na fila
 * @param {Array<object>} recipients
 */
export function setCurrentRecipients(recipients) {
  currentRecipients = Array.isArray(recipients) ? recipients : [];
}

/**
 * Retorna a instância do seletor de cadência/intervalo
 * @returns {object|null}
 */
export function getBroadcastIntervalSelector() {
  return broadcastIntervalSelector;
}

/**
 * Define a instância do seletor de cadência/intervalo
 * @param {object|null} selector
 */
export function setBroadcastIntervalSelector(selector) {
  broadcastIntervalSelector = selector;
}

/**
 * Retorna se o disparo está atualmente ativo
 * @returns {boolean}
 */
export function getBroadcastIsActive() {
  return broadcastIsActive;
}

/**
 * Define se o disparo está atualmente ativo
 * @param {boolean} isActive
 */
export function setBroadcastIsActive(isActive) {
  broadcastIsActive = !!isActive;
}

/**
 * Retorna a mídia de cabeçalho configurada para a campanha atual
 * @returns {object|null}
 */
export function getCampaignHeaderMedia() {
  return campaignHeaderMedia;
}

/**
 * Define a mídia de cabeçalho da campanha atual
 * @param {object|null} media
 */
export function setCampaignHeaderMedia(media) {
  campaignHeaderMedia = media && typeof media === "object" ? { ...media } : null;
}

/**
 * Retorna os parâmetros de botões URL dinâmicos da campanha atual
 * @returns {Record<string, string>}
 */
export function getCampaignButtonParams() {
  return { ...campaignButtonParams };
}

/**
 * Define o valor de um botão URL dinâmico específico por índice
 * @param {number|string} index
 * @param {string} value
 */
export function setCampaignButtonParam(index, value) {
  const key = String(index);
  const clean = String(value || "").trim();
  if (clean) {
    campaignButtonParams[key] = clean;
  } else {
    delete campaignButtonParams[key];
  }
}

/**
 * Limpa os parâmetros de botões dinâmicos da campanha
 */
export function clearCampaignButtonParams() {
  campaignButtonParams = {};
}

/**
 * Reseta o estado interno do disparador
 */
export function resetBroadcastState() {
  currentRecipients = [];
  broadcastIntervalSelector = null;
  broadcastIsActive = false;
  campaignHeaderMedia = null;
  campaignButtonParams = {};
}

// Compatibilidade para testes em ambiente Node.js
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    getCurrentRecipients,
    setCurrentRecipients,
    getBroadcastIntervalSelector,
    setBroadcastIntervalSelector,
    getBroadcastIsActive,
    setBroadcastIsActive,
    getCampaignHeaderMedia,
    setCampaignHeaderMedia,
    getCampaignButtonParams,
    setCampaignButtonParam,
    clearCampaignButtonParams,
    resetBroadcastState,
  };
}
