const crypto = require("crypto");
const axios = require("axios");

let functions;
try {
  functions = require("firebase-functions");
} catch (e) {
  // Fallback quando executado em ambiente de teste ou local sem firebase-functions
  functions = null;
}

let admin;
try {
  admin = require("firebase-admin");
  if (!admin.apps.length) {
    admin.initializeApp();
  }
} catch (e) {
  admin = null;
}

const db = admin ? admin.firestore() : null;

const DEAD_PHONE_STATUSES = new Set(["DELETED", "BANNED", "MIGRATED"]);

/**
 * Seleciona a melhor linha telefônica da WABA ignorando números DELETED/BANNED/MIGRATED
 * e honrando preResolvedPhoneId sempre que estiver ativo/pendente.
 * @param {Array<object>} phones
 * @param {string|null} [preResolvedPhoneId=null]
 * @returns {object|null}
 */
function selectBestPhone(phones = [], preResolvedPhoneId = null) {
  if (!Array.isArray(phones) || phones.length === 0) return null;
  const isAlive = (p) => !DEAD_PHONE_STATUSES.has(String(p?.status || "").toUpperCase());

  if (preResolvedPhoneId) {
    const exact = phones.find((p) => String(p?.id) === String(preResolvedPhoneId));
    if (exact && isAlive(exact)) return exact;
  }

  const alive = phones.filter(isAlive);
  const pool = alive.length > 0 ? alive : phones;

  return (
    pool.find((p) => String(p?.status || "").toUpperCase() === "CONNECTED") ||
    pool.find(
      (p) =>
        String(p?.status || "").toUpperCase() === "PENDING" &&
        String(p?.code_verification_status || "").toUpperCase() === "VERIFIED"
    ) ||
    pool.find((p) => String(p?.code_verification_status || "").toUpperCase() === "VERIFIED") ||
    pool.find((p) => Boolean(p?.verified_name)) ||
    pool[0]
  );
}

/**
 * Validação de Assinatura Criptográfica HMAC-SHA256 da Meta
 * Garante que o payload recebido realmente partiu dos servidores da Meta.
 * @param {Buffer|string} rawBody - Corpo bruto da requisição
 * @param {string} signatureHeader - Header X-Hub-Signature-256
 * @param {string} appSecret - Segredo do Aplicativo Meta (App Secret)
 * @returns {boolean}
 */
function verifyMetaSignature(rawBody, signatureHeader, appSecret) {
  if (!signatureHeader || !appSecret) {
    return false;
  }

  const [algorithm, signatureHash] = signatureHeader.split("=");
  if (algorithm !== "sha256" || !signatureHash) {
    return false;
  }

  const expectedHash = crypto
    .createHmac("sha256", appSecret)
    .update(rawBody)
    .digest("hex");

  const signatureBuffer = Buffer.from(signatureHash, "hex");
  const expectedBuffer = Buffer.from(expectedHash, "hex");

  if (signatureBuffer.length !== expectedBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(signatureBuffer, expectedBuffer);
}

/**
 * Normaliza o payload de uma mensagem de entrada da Meta para o formato interno do Zwei Chat
 * @param {object} message - Objeto de mensagem individual do payload da Meta
 * @param {object} contact - Objeto de contato correspondente (se disponível)
 * @param {object} metadata - Metadados da conta (phone_number_id, display_phone_number)
 * @returns {object} Mensagem normalizada
 */
function normalizeIncomingMessage(message, contact, metadata) {
  const normalized = {
    id: message.id,
    from: message.from,
    timestamp: parseInt(message.timestamp, 10) * 1000 || Date.now(),
    type: message.type,
    senderName: contact?.profile?.name || message.from,
    recipientPhoneNumberId: metadata?.phone_number_id || null,
    displayPhoneNumber: metadata?.display_phone_number || null,
    direction: "inbound",
    status: "received",
    createdAt: admin?.firestore?.FieldValue
      ? admin.firestore.FieldValue.serverTimestamp()
      : new Date(),
  };

  switch (message.type) {
    case "text":
      normalized.body = message.text?.body || "";
      break;

    case "interactive":
      // Botão de Resposta Rápida (Quick Reply)
      if (message.interactive?.type === "button_reply") {
        normalized.interactiveType = "button_reply";
        normalized.buttonReply = {
          id: message.interactive.button_reply.id,
          title: message.interactive.button_reply.title,
        };
        normalized.body = message.interactive.button_reply.title;
      }
      // Resposta de Menu/Lista (List Reply)
      else if (message.interactive?.type === "list_reply") {
        normalized.interactiveType = "list_reply";
        normalized.listReply = {
          id: message.interactive.list_reply.id,
          title: message.interactive.list_reply.title,
          description: message.interactive.list_reply.description || "",
        };
        normalized.body = message.interactive.list_reply.title;
      }
      break;

    case "image":
      normalized.body = message.image?.caption || "[Imagem]";
      normalized.media = {
        id: message.image.id,
        mimeType: message.image.mime_type,
        sha256: message.image.sha256,
        caption: message.image.caption || null,
      };
      break;

    case "audio":
      normalized.body = "[Áudio]";
      normalized.media = {
        id: message.audio.id,
        mimeType: message.audio.mime_type,
        voice: message.audio.voice || false,
      };
      break;

    case "document":
      normalized.body = message.document?.filename || "[Documento]";
      normalized.media = {
        id: message.document.id,
        filename: message.document.filename || null,
        mimeType: message.document.mime_type,
        caption: message.document.caption || null,
      };
      break;

    case "video":
      normalized.body = message.video?.caption || "[Vídeo]";
      normalized.media = {
        id: message.video.id,
        mimeType: message.video.mime_type,
        caption: message.video.caption || null,
      };
      break;

    case "location":
      normalized.body = `[Localização: ${message.location.latitude}, ${message.location.longitude}]`;
      normalized.location = {
        latitude: message.location.latitude,
        longitude: message.location.longitude,
        name: message.location.name || null,
        address: message.location.address || null,
      };
      break;

    case "reaction":
      normalized.body = message.reaction?.emoji || "";
      normalized.reaction = {
        messageId: message.reaction.message_id,
        emoji: message.reaction.emoji,
      };
      break;

    default:
      normalized.body = `[Mensagem do tipo: ${message.type}]`;
      normalized.raw = message;
      break;
  }

  return normalized;
}

/**
 * Processa atualizações de status de mensagens enviadas (sent, delivered, read, failed)
 * @param {object} statusUpdate - Objeto de status do payload da Meta
 * @param {string} [tenantId=null] - Identificador único do tenant para isolamento
 */
async function processStatusUpdate(statusUpdate, tenantId = null) {
  const messageId = statusUpdate.id;
  const recipientId = statusUpdate.recipient_id;
  const status = statusUpdate.status; // 'sent' | 'delivered' | 'read' | 'failed'
  const timestamp = parseInt(statusUpdate.timestamp, 10) * 1000 || Date.now();

  const updateData = {
    status: status,
    [`statusTimestamps.${status}`]: timestamp,
    updatedAt: admin?.firestore?.FieldValue
      ? admin.firestore.FieldValue.serverTimestamp()
      : new Date(),
  };

  if (statusUpdate.errors && statusUpdate.errors.length > 0) {
    updateData.errors = statusUpdate.errors;
  }

  // 1. Grava na subcoleção isolada do Tenant (/tenants/{tenantId}/...)
  if (tenantId && db) {
    const tenantMessageRef = db.collection("tenants").doc(tenantId).collection("messages").doc(messageId);
    await tenantMessageRef.set(updateData, { merge: true });

    await db.collection("tenants").doc(tenantId).collection("status_logs").add({
      messageId,
      recipientId,
      status,
      timestamp,
      errors: statusUpdate.errors || null,
      createdAt: admin?.firestore?.FieldValue
        ? admin.firestore.FieldValue.serverTimestamp()
        : new Date(),
    });
  }

  // 2. Grava na coleção raiz para manter compatibilidade
  if (db) {
    const messageRef = db.collection("messages").doc(messageId);
    await messageRef.set(updateData, { merge: true });

    await db.collection("status_logs").add({
      messageId,
      recipientId,
      status,
      timestamp,
      errors: statusUpdate.errors || null,
      createdAt: admin?.firestore?.FieldValue
        ? admin.firestore.FieldValue.serverTimestamp()
        : new Date(),
    });
  }
}

async function handleWebhookRequest(req, res) {
  // 1. Handshake de Verificação (GET)
  if (req.method === "GET") {
    const mode = req.query?.["hub.mode"] || req.query?.mode;
    const token = req.query?.["hub.verify_token"] || req.query?.verify_token;
    const challenge = req.query?.["hub.challenge"] || req.query?.challenge;

    const verifyToken = process.env.META_VERIFY_TOKEN || (functions?.config?.()?.meta?.verify_token);

    if (mode === "subscribe" && token === verifyToken) {
      console.log("✅ Webhook da Meta verificado com sucesso!");
      return res.status(200).send(challenge);
    } else {
      console.warn("⚠️ Falha na verificação do Webhook da Meta. Token inválido.");
      return res.status(403).send("Forbidden");
    }
  }

  // 2. Recepção de Notificações e Mensagens (POST)
  if (req.method === "POST") {
    const appSecret = process.env.META_APP_SECRET || (functions?.config?.()?.meta?.app_secret);
    const signature = req.headers?.["x-hub-signature-256"];

    // Se houver App Secret configurado, valida a assinatura criptográfica
    if (appSecret && !verifyMetaSignature(req.rawBody || JSON.stringify(req.body), signature, appSecret)) {
      console.error("❌ Assinatura HMAC inválida no Webhook da Meta.");
      return res.status(401).send("Invalid Signature");
    }

    const body = req.body;

    // Confirma que é uma notificação do WhatsApp Business
    if (!body || body.object !== "whatsapp_business_account") {
      return res.status(404).send("Not a WhatsApp event");
    }

    try {
      const entries = body.entry || [];

      for (const entry of entries) {
        const entryWabaId = entry.id;
        const changes = entry.changes || [];

        for (const change of changes) {
          if (change.field !== "messages") continue;

          const value = change.value;
          if (!value) continue;

          const metadata = value.metadata;
          const contacts = value.contacts || [];
          const tenantId = entryWabaId || metadata?.phone_number_id || null;

          // 2.1 Processa Mensagens Recebidas (Inbound)
          if (value.messages && value.messages.length > 0) {
            for (const message of value.messages) {
              const contact = contacts.find((c) => c.wa_id === message.from) || contacts[0];
              const normalizedMessage = normalizeIncomingMessage(message, contact, metadata);

              if (db) {
                // Gravação com isolamento estrito Multi-Tenant (/tenants/{tenantId}/...)
                if (tenantId) {
                  await db
                    .collection("tenants")
                    .doc(tenantId)
                    .collection("messages")
                    .doc(normalizedMessage.id)
                    .set(normalizedMessage, { merge: true });

                  const tenantConvRef = db
                    .collection("tenants")
                    .doc(tenantId)
                    .collection("conversations")
                    .doc(message.from);

                  await tenantConvRef.set(
                    {
                      contactPhone: message.from,
                      contactName: contact?.profile?.name || message.from,
                      lastMessage: normalizedMessage.body,
                      lastMessageType: normalizedMessage.type,
                      lastInteractionTimestamp: normalizedMessage.timestamp,
                      lastDirection: "inbound",
                      unreadCount: admin ? admin.firestore.FieldValue.increment(1) : 1,
                      updatedAt: admin?.firestore?.FieldValue
                        ? admin.firestore.FieldValue.serverTimestamp()
                        : new Date(),
                    },
                    { merge: true }
                  );
                }

                // Idempotência: Grava a mensagem usando o próprio ID da Meta na raiz para compatibilidade
                await db.collection("messages").doc(normalizedMessage.id).set(normalizedMessage, { merge: true });

                // Atualiza / Cria a Conversa no Firestore
                const conversationRef = db.collection("conversations").doc(message.from);
                await conversationRef.set(
                  {
                    contactPhone: message.from,
                    contactName: contact?.profile?.name || message.from,
                    lastMessage: normalizedMessage.body,
                    lastMessageType: normalizedMessage.type,
                    lastInteractionTimestamp: normalizedMessage.timestamp,
                    lastDirection: "inbound",
                    unreadCount: admin ? admin.firestore.FieldValue.increment(1) : 1,
                    updatedAt: admin?.firestore?.FieldValue ? admin.firestore.FieldValue.serverTimestamp() : new Date(),
                  },
                  { merge: true }
                );
              }

              console.log(`📩 Mensagem recebida de ${message.from} (Tenant: ${tenantId || "Global"}): [${normalizedMessage.type}] ${normalizedMessage.body}`);
            }
          }

          // 2.2 Processa Atualizações de Status (Sent, Delivered, Read, Failed)
          if (value.statuses && value.statuses.length > 0) {
            for (const statusUpdate of value.statuses) {
              if (db) {
                await processStatusUpdate(statusUpdate, tenantId);
              }
              console.log(`📊 Status da mensagem ${statusUpdate.id}: ${statusUpdate.status} (Tenant: ${tenantId || "Global"})`);
            }
          }
        }
      }

      // A Meta exige resposta 200 OK imediata para não reenviar eventos
      return res.status(200).send("EVENT_RECEIVED");
    } catch (error) {
      console.error("❌ Erro ao processar payload do Webhook da Meta:", error);
      // Retorna 200 para a Meta evitar loops de repetição em caso de erro interno
      return res.status(200).send("ERROR_HANDLED");
    }
  }

  // Qualquer outro método HTTP
  return res.status(405).send("Method Not Allowed");
}

/**
 * Endpoint de Troca Segura de Código OAuth da Meta (Embedded Signup)
 * Isola o META_APP_SECRET 100% no servidor/Cloud Function, impedindo sua distribuição no cliente.
 * Recebe { code, redirectUri } e troca por access_token e dados da conta WABA.
 * @param {object} req - Objeto de requisição HTTP (Express / Cloud Functions)
 * @param {object} res - Objeto de resposta HTTP
 */
async function handleOAuthExchangeRequest(req, res) {
  // 1. Cabeçalhos de Segurança e CORS
  if (typeof res.set === "function") {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  } else if (typeof res.setHeader === "function") {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  }

  if (req.method === "OPTIONS") {
    return res.status(204).send("");
  }

  if (req.method !== "POST") {
    return res.status(405).json({
      success: false,
      error: "Método não permitido. Utilize POST.",
    });
  }

  try {
    let body = req.body;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch (e) {
        return res.status(400).json({ success: false, error: "Corpo da requisição JSON inválido." });
      }
    }

    const { code, redirectUri, preResolvedWabaId, preResolvedPhoneId, preResolvedBusinessId } = body || {};

    if (!code || typeof code !== "string" || !code.trim()) {
      return res.status(400).json({
        success: false,
        error: "Parâmetro 'code' é obrigatório para a troca OAuth.",
      });
    }

    const appId =
      process.env.META_APP_ID ||
      (functions?.config?.()?.meta?.app_id) ||
      "1824502742321385";

    const appSecret =
      process.env.META_APP_SECRET ||
      (functions?.config?.()?.meta?.app_secret);

    if (!appSecret) {
      console.error("❌ META_APP_SECRET não configurado nas variáveis de ambiente da Cloud Function.");
      return res.status(500).json({
        success: false,
        error: "Configuração de servidor incompleta: META_APP_SECRET ausente na nuvem.",
      });
    }

    const apiVersion = process.env.META_GRAPH_API_VERSION || "v21.0";
    const targetRedirectUri =
      redirectUri ||
      process.env.META_REDIRECT_URI ||
      "https://zwei-chat-c9d1f.firebaseapp.com/__/auth/handler";

    // 2. Troca o authorization code pelo user access token diretamente na Graph API
    const tokenResponse = await axios.get(
      `https://graph.facebook.com/${apiVersion}/oauth/access_token`,
      {
        params: {
          client_id: appId,
          client_secret: appSecret,
          code: code.trim(),
          redirect_uri: targetRedirectUri,
        },
        timeout: 15000,
      }
    );

    const tokenData = tokenResponse.data || {};
    const userAccessToken = tokenData.access_token;

    if (!userAccessToken) {
      return res.status(400).json({
        success: false,
        error: "Resposta da Meta não continha um access_token válido.",
      });
    }

    // 3. Inspeção e Resolução de WABA multi-nível (no servidor seguro)
    let wabaId = preResolvedWabaId ? String(preResolvedWabaId).trim() : null;
    let businessId = preResolvedBusinessId ? String(preResolvedBusinessId).trim() : null;
    let primaryPhone = null;

    if (wabaId) {
      console.log(`⚡ [Cloud OAuthExchange] Usando WABA ID pré-resolvido: ${wabaId}`);
    }

    // NÍVEL 1: Inspeciona debug_token com App Secret (escopos granulares estendidos)
    if (!wabaId) {
      try {
        console.log("🔍 [Cloud OAuthExchange] Nível 1: Inspecionando debug_token com appSecret...");
        const debugRes = await axios.get(
          `https://graph.facebook.com/${apiVersion}/debug_token`,
          {
            params: {
              input_token: userAccessToken,
              access_token: `${appId}|${appSecret}`,
            },
            timeout: 10000,
          }
        );

        const granularScopes = debugRes.data?.data?.granular_scopes || [];
        const wabaScopeNames = [
          "whatsapp_business_management",
          "whatsapp_business_messaging",
        ];

        for (const scopeName of wabaScopeNames) {
          const match = granularScopes.find((s) => s.scope === scopeName);
          if (match && Array.isArray(match.target_ids) && match.target_ids.length > 0) {
            wabaId = match.target_ids[0];
            console.log(`✅ [Cloud OAuthExchange] WABA ID encontrado via debug_token (${scopeName}): ${wabaId}`);
            break;
          }
        }

        // Se o debug_token trouxe Business IDs em business_management, consulta as WABAs desse portfólio
        if (!wabaId) {
          const bizScope = granularScopes.find((s) => s.scope === "business_management");
          const bizIds = Array.isArray(bizScope?.target_ids) ? bizScope.target_ids : [];
          for (const bizId of bizIds) {
            try {
              const ownedRes = await axios.get(
                `https://graph.facebook.com/${apiVersion}/${bizId}/owned_whatsapp_business_accounts`,
                {
                  params: {
                    access_token: userAccessToken,
                    fields: "id,name,phone_numbers{id,display_phone_number,verified_name,quality_rating,code_verification_status,status,platform_type}",
                  },
                  timeout: 10000,
                }
              );
              const ownedList = ownedRes.data?.data || [];
              if (ownedList.length > 0) {
                wabaId = ownedList[0].id;
                if (!businessId && bizId) businessId = String(bizId);
                console.log(`✅ [Cloud OAuthExchange] WABA ID encontrado via business_management (${bizId}): ${wabaId}`);
                const phones = ownedList[0].phone_numbers?.data || [];
                if (phones.length > 0) {
                  primaryPhone = selectBestPhone(phones, preResolvedPhoneId);
                }
                break;
              }
            } catch (bizOwnedErr) {
              console.warn(`Aviso ao consultar WABAs do business ${bizId}:`, bizOwnedErr.message);
            }
          }
        }
      } catch (debugErr) {
        console.warn("⚠️ [Cloud OAuthExchange] Nível 1 (debug_token) falhou:", debugErr.response?.data?.error?.message || debugErr.message);
      }
    }

    // NÍVEL 2: Portfólio de Negócios (/me?fields=businesses...)
    if (!wabaId) {
      try {
        console.log("🔍 [Cloud OAuthExchange] Nível 2: Consultando portfólio de negócios (/me?fields=businesses)...");
        const businessesRes = await axios.get(
          `https://graph.facebook.com/${apiVersion}/me`,
          {
            params: {
              access_token: userAccessToken,
              fields: "id,name,businesses{id,name,owned_whatsapp_business_accounts{id,name,currency,timezone_id,phone_numbers{id,display_phone_number,verified_name,quality_rating,code_verification_status,status,platform_type}},client_whatsapp_business_accounts{id,name,phone_numbers{id,display_phone_number,verified_name,status,platform_type}}}",
            },
            timeout: 10000,
          }
        );

        const businesses = businessesRes.data?.businesses?.data || [];
        console.log(`🔍 [Cloud OAuthExchange] Nível 2: ${businesses.length} empresa(s) retornada(s).`);

        for (const b of businesses) {
          const ownedAccounts = b.owned_whatsapp_business_accounts?.data || [];
          if (ownedAccounts.length > 0) {
            wabaId = ownedAccounts[0].id;
            if (!businessId && b.id) businessId = String(b.id);
            console.log(`✅ [Cloud OAuthExchange] WABA ID encontrado via businesses.owned (${b.name || b.id}): ${wabaId}`);

            const phones = ownedAccounts[0].phone_numbers?.data || [];
            if (phones.length > 0) {
              primaryPhone = selectBestPhone(phones, preResolvedPhoneId);
              console.log(`📱 [Cloud OAuthExchange] Linha primária identificada: ${primaryPhone.display_phone_number || primaryPhone.id}`);
            }
            break;
          }

          const clientAccounts = b.client_whatsapp_business_accounts?.data || [];
          if (clientAccounts.length > 0) {
            wabaId = clientAccounts[0].id;
            if (!businessId && b.id) businessId = String(b.id);
            console.log(`✅ [Cloud OAuthExchange] WABA ID encontrado via businesses.client (${b.name || b.id}): ${wabaId}`);

            const phones = clientAccounts[0].phone_numbers?.data || [];
            if (phones.length > 0) {
              primaryPhone = selectBestPhone(phones, preResolvedPhoneId);
            }
            break;
          }
        }
      } catch (bizErr) {
        console.warn("⚠️ [Cloud OAuthExchange] Nível 2 falhou, tentando fallback iterativo:", bizErr.response?.data?.error?.message || bizErr.message);

        try {
          const rawBizRes = await axios.get(
            `https://graph.facebook.com/${apiVersion}/me/businesses`,
            {
              params: { access_token: userAccessToken, fields: "id,name" },
              timeout: 10000,
            }
          );

          const rawBusinesses = rawBizRes.data?.data || [];
          for (const b of rawBusinesses) {
            try {
              const ownedRes = await axios.get(
                `https://graph.facebook.com/${apiVersion}/${b.id}/owned_whatsapp_business_accounts`,
                {
                  params: {
                    access_token: userAccessToken,
                    fields: "id,name,phone_numbers{id,display_phone_number,verified_name,quality_rating,code_verification_status,status,platform_type}",
                  },
                  timeout: 10000,
                }
              );

              const ownedList = ownedRes.data?.data || [];
              if (ownedList.length > 0) {
                wabaId = ownedList[0].id;
                if (!businessId && b.id) businessId = String(b.id);
                console.log(`✅ [Cloud OAuthExchange] WABA ID encontrado via iterativo (${b.name || b.id}): ${wabaId}`);
                const phones = ownedList[0].phone_numbers?.data || [];
                if (phones.length > 0) {
                  primaryPhone = selectBestPhone(phones, preResolvedPhoneId);
                }
                break;
              }
            } catch (innerErr) {
              console.warn(`Aviso ao consultar WABAs da empresa ${b.id}:`, innerErr.message);
            }
          }
        } catch (rawBizErr) {
          console.warn("Aviso ao buscar /me/businesses iterativo:", rawBizErr.message);
        }
      }
    }

    // NÍVEL 3: Contas atribuídas/delegadas (/me/assigned_whatsapp_business_accounts)
    if (!wabaId) {
      try {
        console.log("🔍 [Cloud OAuthExchange] Nível 3: Consultando contas atribuídas (/me/assigned_whatsapp_business_accounts)...");
        const sharedWabaRes = await axios.get(
          `https://graph.facebook.com/${apiVersion}/me/assigned_whatsapp_business_accounts`,
          {
            params: {
              access_token: userAccessToken,
              fields: "id,name,phone_numbers{id,display_phone_number,verified_name,quality_rating,code_verification_status,status,platform_type}",
            },
            timeout: 10000,
          }
        );

        const accounts = sharedWabaRes.data?.data || [];
        if (accounts.length > 0) {
          wabaId = accounts[0].id;
          console.log(`✅ [Cloud OAuthExchange] WABA ID encontrado via assigned_whatsapp_business_accounts: ${wabaId}`);
          const phones = accounts[0].phone_numbers?.data || [];
          if (phones.length > 0) {
            primaryPhone = selectBestPhone(phones, preResolvedPhoneId);
          }
        }
      } catch (fallbackErr) {
        console.warn("⚠️ [Cloud OAuthExchange] Nível 3 falhou:", fallbackErr.response?.data?.error?.message || fallbackErr.message);
      }
    }

    // NÍVEL 4: Borda direta de contas (/me/whatsapp_business_accounts)
    if (!wabaId) {
      try {
        console.log("🔍 [Cloud OAuthExchange] Nível 4: Consultando borda direta (/me/whatsapp_business_accounts)...");
        const directWabaRes = await axios.get(
          `https://graph.facebook.com/${apiVersion}/me/whatsapp_business_accounts`,
          {
            params: {
              access_token: userAccessToken,
              fields: "id,name,phone_numbers{id,display_phone_number,verified_name,quality_rating,code_verification_status,status,platform_type}",
            },
            timeout: 10000,
          }
        );

        const directAccounts = directWabaRes.data?.data || [];
        if (directAccounts.length > 0) {
          wabaId = directAccounts[0].id;
          console.log(`✅ [Cloud OAuthExchange] WABA ID encontrado via direct_whatsapp_business_accounts: ${wabaId}`);
          const phones = directAccounts[0].phone_numbers?.data || [];
          if (phones.length > 0) {
            primaryPhone = selectBestPhone(phones, preResolvedPhoneId);
          }
        }
      } catch (directErr) {
        console.warn("⚠️ [Cloud OAuthExchange] Nível 4 falhou:", directErr.response?.data?.error?.message || directErr.message);
      }
    }

    // 5. Busca dados do número primário se wabaId estiver disponível e primaryPhone ainda não foi resolvido
    if (wabaId && !primaryPhone) {
      try {
        console.log(`📱 [Cloud OAuthExchange] Consultando números para o WABA ${wabaId}...`);
        const phoneRes = await axios.get(
          `https://graph.facebook.com/${apiVersion}/${wabaId}/phone_numbers`,
          {
            params: {
              access_token: userAccessToken,
              fields: "id,display_phone_number,verified_name,quality_rating,code_verification_status,status,platform_type",
            },
            timeout: 10000,
          }
        );

        const phones = phoneRes.data?.data || [];
        if (phones.length > 0) {
          primaryPhone = selectBestPhone(phones, preResolvedPhoneId);
          console.log(`📱 [Cloud OAuthExchange] Linha primária selecionada: ${primaryPhone.display_phone_number || primaryPhone.id} (ID: ${primaryPhone.id}, status: ${primaryPhone.status || "UNKNOWN"})`);
        }
      } catch (phoneErr) {
        console.warn("⚠️ [Cloud OAuthExchange] Aviso ao buscar dados do telefone no servidor:", phoneErr.response?.data?.error?.message || phoneErr.message);
      }
    }

    // Fallback direto pelo Phone Number ID pré-resolvido do Embedded Signup caso a listagem da WABA não retorne
    if (!primaryPhone && preResolvedPhoneId) {
      try {
        const singlePhoneRes = await axios.get(
          `https://graph.facebook.com/${apiVersion}/${preResolvedPhoneId}`,
          {
            params: {
              access_token: userAccessToken,
              fields: "id,display_phone_number,verified_name,quality_rating,code_verification_status,status,platform_type",
            },
            timeout: 10000,
          }
        );
        if (singlePhoneRes.data && singlePhoneRes.data.id) {
          primaryPhone = singlePhoneRes.data;
        }
      } catch (singleErr) {
        primaryPhone = { id: String(preResolvedPhoneId).trim() };
      }
    }

    // 6. Emite Custom Token do Firebase para autenticação multi-tenant no Firestore
    let firebaseCustomToken = null;
    if (admin && admin.auth) {
      try {
        const tenantIdentifier = wabaId || primaryPhone?.id || `tenant_${Date.now()}`;
        firebaseCustomToken = await admin.auth().createCustomToken(tenantIdentifier, {
          tenantId: tenantIdentifier,
          wabaId: wabaId || null,
          phoneNumberId: primaryPhone?.id || null,
        });
        console.log(`🔐 [OAuth Exchange] Custom Token do Firebase gerado para o Tenant: ${tenantIdentifier}`);
      } catch (authErr) {
        console.warn("Aviso ao gerar Firebase Custom Token na Cloud Function:", authErr.message);
      }
    }

    // Retorna credenciais e metadados ao cliente SEM NUNCA revelar o META_APP_SECRET
    return res.status(200).json({
      success: true,
      accessToken: userAccessToken,
      tokenType: tokenData.token_type || "bearer",
      expiresIn: tokenData.expires_in || null,
      wabaId: wabaId || null,
      businessId: businessId || null,
      phone: primaryPhone || null,
      firebaseCustomToken: firebaseCustomToken || null,
    });
  } catch (error) {
    const metaErrorMsg =
      error.response?.data?.error?.message ||
      error.message ||
      "Falha interna na troca do código OAuth.";
    const status = error.response?.status && error.response.status >= 400 && error.response.status < 600
      ? error.response.status
      : 500;

    console.error("❌ Erro ao processar oauthExchange na Cloud Function:", metaErrorMsg);
    return res.status(status).json({
      success: false,
      error: `Erro Meta OAuth: ${metaErrorMsg}`,
    });
  }
}

const metaWebhook = functions?.https?.onRequest
  ? functions.https.onRequest(handleWebhookRequest)
  : handleWebhookRequest;

const oauthExchange = functions?.https?.onRequest
  ? functions.https.onRequest(handleOAuthExchangeRequest)
  : handleOAuthExchangeRequest;

module.exports = {
  metaWebhook,
  oauthExchange,
  handleWebhookRequest,
  handleOAuthExchangeRequest,
  verifyMetaSignature,
  normalizeIncomingMessage,
  processStatusUpdate,
  selectBestPhone,
};
