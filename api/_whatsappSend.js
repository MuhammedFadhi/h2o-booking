// Shared WhatsApp text-send logic, copied from api/admin/whatsapp.js's
// 'send-message' action (that file is left untouched — this is a new,
// standalone copy so the Sales WhatsApp module can reuse the exact same
// send behaviour, including WHATSAPP_DRY_RUN, without editing admin code).
// Text-only: no templates, no media — matches the Sales module's scope.
const { isDry, logDry } = require('./_dryRun.js');

const WHATSAPP_ACCESS_TOKEN = process.env.WHATSAPP_ACCESS_TOKEN || '';
const WHATSAPP_PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID || '';
const GRAPH_VERSION = 'v21.0';

function bad(status, message) { const e = new Error(message); e.status = status; return e; }

// sb(): same tiny REST helper shape used by api/admin/whatsapp.js and
// api/sales/_auth.js — passed in by the caller so this file has no direct
// dependency on either's module scope.
async function sendWhatsappText({ sb, conversationId, phone, text, replyToWaMessageId }) {
  const sendBody = { messaging_product: 'whatsapp', to: phone.replace('+', ''), type: 'text', text: { body: text, preview_url: true } };
  if (replyToWaMessageId) sendBody.context = { message_id: String(replyToWaMessageId) };

  let sendJson;
  if (isDry('WHATSAPP')) {
    logDry('WHATSAPP', { to: phone, type: 'text', body: text });
    sendJson = { messages: [{ id: 'wamid.DRYRUN.' + Date.now() }] };
  } else {
    if (!WHATSAPP_ACCESS_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) {
      throw bad(500, 'Server not configured (WHATSAPP_ACCESS_TOKEN/WHATSAPP_PHONE_NUMBER_ID missing)');
    }
    const sendRes = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${WHATSAPP_PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${WHATSAPP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(sendBody)
    });
    sendJson = await sendRes.json().catch(() => ({}));
    if (!sendRes.ok) throw bad(sendRes.status, sendJson?.error?.message || 'WhatsApp send failed.');
  }

  const waMessageId = sendJson?.messages?.[0]?.id || null;
  const sentAt = new Date().toISOString();
  const inserted = await sb('POST', '/rest/v1/whatsapp_messages', {
    conversation_id: conversationId,
    wa_message_id: waMessageId,
    direction: 'outbound',
    message_type: 'text',
    body: text,
    reply_to_wa_message_id: replyToWaMessageId ? String(replyToWaMessageId) : null,
    status: 'sent',
    sent_at: sentAt
  }, null, { Prefer: 'return=representation' });
  await sb('PATCH', `/rest/v1/whatsapp_conversations?id=eq.${conversationId}`, {
    last_message_at: sentAt,
    last_message_preview: text.slice(0, 200),
    last_message_direction: 'outbound',
    last_message_status: 'sent'
  });
  return inserted?.[0];
}

module.exports = { sendWhatsappText, bad };
