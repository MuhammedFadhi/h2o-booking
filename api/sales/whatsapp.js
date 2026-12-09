// /api/sales/whatsapp — read-only conversation list + thread view, and a
// text-reply send, scoped to a sales user's OWN leads only.
// Actions: list-conversations | get-messages | send-message
// Auth: requireSales (same as api/sales/ops.js) — every action re-derives
// the caller's allowed phone set from the session's own user id; nothing
// sent by the browser (conversationId, phone) is ever trusted on its own.
//
// Scope, on purpose: no templates, no media, no assignment, no unread
// counters/mark-read — those are admin-only features and stay untouched in
// api/admin/whatsapp.js. Viewing a conversation here never writes to the
// database (no mark-read call), matching the "view must not change
// read/unread status" requirement.
const { requireSales, sb } = require('./_auth');
const { sendWhatsappText, bad } = require('../_whatsappSend');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A sales user's own leads can exceed Supabase/PostgREST's default 1000-row
// page cap, so this pages through with limit/offset rather than one query.
// phone -> lead name (most-recently-created lead for that phone wins, since
// leads are fetched newest-first).
async function getOwnLeadsPhoneMap(userId) {
  const map = new Map();
  const PAGE = 1000;
  let offset = 0;
  while (true) {
    const rows = await sb('GET',
      `/rest/v1/leads?created_by_user=eq.${encodeURIComponent(userId)}&select=phone,name&order=created_at.desc&limit=${PAGE}&offset=${offset}`);
    if (!rows || !rows.length) break;
    for (const r of rows) { if (r.phone && !map.has(r.phone)) map.set(r.phone, r.name || ''); }
    if (rows.length < PAGE) break;
    offset += PAGE;
  }
  return map;
}

async function listConversations(user) {
  const phoneMap = await getOwnLeadsPhoneMap(user.userId);
  if (!phoneMap.size) return { conversations: [] };
  const inList = [...phoneMap.keys()].map((p) => encodeURIComponent(p)).join(',');
  const rows = await sb('GET',
    `/rest/v1/whatsapp_conversations?phone=in.(${inList})&select=id,phone,contact_name,last_message_at,last_message_preview,last_message_direction&order=last_message_at.desc.nullslast&limit=1000`);
  const conversations = (rows || []).map((c) => ({
    id: c.id,
    phone: c.phone,
    leadName: phoneMap.get(c.phone) || c.contact_name || '',
    lastMessagePreview: c.last_message_preview || '',
    lastMessageAt: c.last_message_at,
    lastMessageDirection: c.last_message_direction || null
  }));
  return { conversations };
}

// Re-derives ownership from the DATABASE every call — never trusts a
// client-supplied phone, and never reuses a result cached from a prior
// list-conversations call (ownership can change if a lead is reassigned).
async function assertOwnConversation(user, conversationId) {
  if (!conversationId || !UUID_RE.test(conversationId)) throw bad(404, 'Conversation not found.');
  const rows = await sb('GET', `/rest/v1/whatsapp_conversations?id=eq.${encodeURIComponent(conversationId)}&select=id,phone,contact_name`);
  const convo = rows && rows[0];
  if (!convo) throw bad(404, 'Conversation not found.');
  const ownRows = await sb('GET',
    `/rest/v1/leads?created_by_user=eq.${encodeURIComponent(user.userId)}&phone=eq.${encodeURIComponent(convo.phone)}&select=id,name&limit=1`);
  const ownLead = ownRows && ownRows[0];
  if (!ownLead) throw bad(403, 'This conversation is not linked to one of your own leads.');
  return { convo, leadName: ownLead.name || convo.contact_name || '' };
}

async function getMessages(user, body) {
  const conversationId = body.conversationId;
  const { leadName, convo } = await assertOwnConversation(user, conversationId);
  // Read-only: deliberately does NOT call the admin mark-read action or
  // touch whatsapp_conversations.unread_count — viewing must not write.
  const rows = await sb('GET',
    `/rest/v1/whatsapp_messages?conversation_id=eq.${encodeURIComponent(conversationId)}&select=id,direction,message_type,body,status,sent_at,wa_message_id&order=sent_at.asc&limit=200`);
  return { messages: rows || [], leadName, phone: convo.phone };
}

async function sendMessage(user, body) {
  const conversationId = body.conversationId;
  const text = String(body.body || '').trim();
  if (!text) throw bad(400, 'Message body required');
  const { convo } = await assertOwnConversation(user, conversationId);
  const message = await sendWhatsappText({
    sb,
    conversationId,
    phone: convo.phone,
    text,
    replyToWaMessageId: body.replyToWaMessageId || null
  });
  return { ok: true, message };
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const user = await requireSales(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    switch (body.action) {
      case 'list-conversations': return res.status(200).json(await listConversations(user));
      case 'get-messages': return res.status(200).json(await getMessages(user, body));
      case 'send-message': return res.status(200).json(await sendMessage(user, body));
      default: return res.status(400).json({ error: 'Unknown action' });
    }
  } catch (e) {
    const code = e.status && e.status >= 400 && e.status < 600 ? e.status : 500;
    if (!e.expose && code === 500) console.error('sales/whatsapp:', e.message);
    return res.status(code).json({ error: e.message || 'Something went wrong. Please try again.' });
  }
};
