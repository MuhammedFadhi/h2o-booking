// /api/admin/whatsapp — backs the admin "WhatsApp" sidebar page.
// Actions: list-conversations | get-messages | send-message | mark-read
// A multipart/form-data POST (not JSON) is a media/voice-note send instead
// — see handleSendMedia().
// Auth: caller must present a Bearer token whose email is in admin_emails
// (same as every other /api/admin/* route — see ./_auth).
const { requireAdmin, requirePerm, requireAdminOrStaff, SUPABASE_URL, SERVICE_KEY } = require('./_auth');
const crypto = require('crypto');
const { isDry, logDry } = require('../_dryRun.js');
// _webmToOgg.js (a pure WebM->Ogg Opus remux) is NOT used here — it's
// spec-valid (confirmed byte-exact and CRC-correct against what Meta
// actually served back) but Ogg Opus has poor native decode support on
// iOS specifically, so real voice notes sent that way silently failed to
// play on iPhones while working fine on Android. Left in the repo as a
// reference/fallback for a future provider that only speaks Ogg.

const WHATSAPP_ACCESS_TOKEN = process.env.WHATSAPP_ACCESS_TOKEN || '';
const WHATSAPP_PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID || '';
// Templates are created/listed at the WABA level, not the phone number —
// see create-template/sync-templates below. Find this on Meta's WhatsApp
// Manager (business.facebook.com) or the "Messaging Account ID" shown on
// the app's own WhatsApp API Setup page.
const WHATSAPP_WABA_ID = process.env.WHATSAPP_WABA_ID || '';
const CLOUDCONVERT_API_KEY = process.env.CLOUDCONVERT_API_KEY || '';
const GRAPH_VERSION = 'v21.0';

// Meta's send-message API only accepts these exact audio mime types.
// Chrome's MediaRecorder can only produce audio/webm — not in this list —
// so every browser-recorded voice note needs converting first.
const META_ACCEPTED_AUDIO_TYPES = new Set(['audio/aac', 'audio/mp4', 'audio/mpeg', 'audio/amr', 'audio/ogg', 'audio/opus']);

async function sb(method, path, body, extraHeaders) {
  const r = await fetch(SUPABASE_URL + path, {
    method,
    headers: { apikey: SERVICE_KEY, Authorization: 'Bearer ' + SERVICE_KEY, 'Content-Type': 'application/json', ...(extraHeaders || {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const txt = await r.text();
  if (!r.ok) { const e = new Error(txt || r.statusText); e.status = r.status; throw e; }
  return txt ? JSON.parse(txt) : null;
}

function bad(status, message) { const e = new Error(message); e.status = status; return e; }

async function uploadToStorage(path, buffer, contentType) {
  const r = await fetch(`${SUPABASE_URL}/storage/v1/object/whatsapp-media/${path}`, {
    method: 'POST',
    headers: { apikey: SERVICE_KEY, Authorization: 'Bearer ' + SERVICE_KEY, 'Content-Type': contentType || 'application/octet-stream', 'x-upsert': 'true' },
    body: buffer
  });
  if (!r.ok) throw bad(r.status, await r.text());
  return `${SUPABASE_URL}/storage/v1/object/public/whatsapp-media/${path}`;
}

// WhatsApp message "type" buckets — audio/image/video get their own object
// kind on the send; anything else (PDFs, etc.) is sent as "document".
function waTypeForMime(mime) {
  if (/^image\//.test(mime)) return 'image';
  if (/^audio\//.test(mime)) return 'audio';
  if (/^video\//.test(mime)) return 'video';
  return 'document';
}

// Converts an unsupported audio file (webm from browser recording, almost
// always) to AAC via CloudConvert. A pure container remux to Ogg Opus was
// tried first (see _webmToOgg.js) and is spec-valid — confirmed byte-exact
// and CRC-correct against what Meta actually served back — but Ogg Opus
// has poor native decode support on iOS specifically, so real voice notes
// sent that way silently failed to play on iPhones while working fine on
// Android. AAC is directly on Meta's accepted mime list and is what
// WhatsApp's own voice notes use, so this needs genuine transcoding
// (decode + re-encode), not just repackaging — hence back to an external
// conversion service. Targets m4a (AAC-in-MP4), not bare/raw .aac (ADTS) —
// confirmed live that ffmpeg's raw-ADTS writer rejects this source's
// codec parameters ("Could not write header incorrect codec parameters"),
// while m4a is both more broadly compatible and what WhatsApp's own voice
// notes actually use. import/base64 keeps this to one job-creation call
// rather than a separate upload step; short voice notes convert in a few
// seconds, so polling (not a webhook) is fine here.
async function convertAudioToAac(buffer, filename) {
  if (!CLOUDCONVERT_API_KEY) throw bad(500, 'Server not configured (CLOUDCONVERT_API_KEY missing) — needed to convert this audio format for WhatsApp.');

  const jobRes = await fetch('https://api.cloudconvert.com/v2/jobs', {
    method: 'POST',
    headers: { Authorization: `Bearer ${CLOUDCONVERT_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tasks: {
        'import-1': { operation: 'import/base64', file: buffer.toString('base64'), filename: filename || 'voice-note.webm' },
        'convert-1': { operation: 'convert', input: 'import-1', output_format: 'm4a' },
        'export-1': { operation: 'export/url', input: 'convert-1' }
      }
    })
  });
  const jobJson = await jobRes.json().catch(() => ({}));
  if (!jobRes.ok) throw bad(jobRes.status, jobJson?.message || 'CloudConvert job creation failed.');
  let job = jobJson?.data;
  if (!job?.id) throw bad(502, 'CloudConvert did not return a job id.');

  for (let i = 0; i < 20 && job.status !== 'finished' && job.status !== 'error'; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const pollRes = await fetch(`https://api.cloudconvert.com/v2/jobs/${job.id}`, {
      headers: { Authorization: `Bearer ${CLOUDCONVERT_API_KEY}` }
    });
    const pollJson = await pollRes.json().catch(() => ({}));
    job = pollJson?.data || job;
  }
  if (job.status !== 'finished') {
    // Prefer the task that failed for its OWN reason over one that's just
    // cascading "my input failed" — e.g. convert-1 reporting
    // INPUT_TASK_FAILED when the real problem is on import-1 upstream.
    const failedTasks = (job.tasks || []).filter((t) => t.status === 'error');
    const rootTask = failedTasks.find((t) => t.code !== 'INPUT_TASK_FAILED') || failedTasks[0];
    throw bad(504, rootTask ? `Audio conversion failed (${rootTask.name}): ${rootTask.code || ''} ${rootTask.message || ''}`.trim() : 'Audio conversion timed out.');
  }

  const exportTask = (job.tasks || []).find((t) => t.operation === 'export/url' && t.status === 'finished');
  const fileInfo = exportTask?.result?.files?.[0];
  if (!fileInfo?.url) throw bad(502, 'CloudConvert did not return a converted file.');

  const convertedRes = await fetch(fileInfo.url);
  if (!convertedRes.ok) throw bad(502, 'Could not download the converted audio.');
  return {
    buffer: Buffer.from(await convertedRes.arrayBuffer()),
    mimeType: 'audio/mp4',
    filename: fileInfo.filename || 'voice-note.m4a'
  };
}

// A small JPG of a PDF's first page, for the chat bubble thumbnail (see
// v97) — same CloudConvert job/poll shape as convertAudioToAac above, just
// a different conversion. Never throws past the caller's own try/catch:
// a thumbnail is a nice-to-have, never worth failing or even slowing down
// the actual send over.
async function pdfFirstPageThumbnail(buffer, filename) {
  if (!CLOUDCONVERT_API_KEY) { console.error('[wa pdf thumb] CLOUDCONVERT_API_KEY missing'); return null; }
  const jobRes = await fetch('https://api.cloudconvert.com/v2/jobs', {
    method: 'POST',
    headers: { Authorization: `Bearer ${CLOUDCONVERT_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tasks: {
        'import-1': { operation: 'import/base64', file: buffer.toString('base64'), filename: filename || 'document.pdf' },
        'convert-1': { operation: 'convert', input: 'import-1', output_format: 'jpg', pages: '1', filename: 'page-1.jpg' },
        'export-1': { operation: 'export/url', input: 'convert-1' }
      }
    })
  });
  const jobJson = await jobRes.json().catch(() => ({}));
  if (!jobRes.ok) { console.error('[wa pdf thumb] job creation failed:', jobRes.status, JSON.stringify(jobJson)); return null; }
  let job = jobJson?.data;
  if (!job?.id) { console.error('[wa pdf thumb] no job id in response:', JSON.stringify(jobJson)); return null; }

  for (let i = 0; i < 20 && job.status !== 'finished' && job.status !== 'error'; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const pollRes = await fetch(`https://api.cloudconvert.com/v2/jobs/${job.id}`, {
      headers: { Authorization: `Bearer ${CLOUDCONVERT_API_KEY}` }
    });
    const pollJson = await pollRes.json().catch(() => ({}));
    job = pollJson?.data || job;
  }
  if (job.status !== 'finished') {
    const failedTasks = (job.tasks || []).filter((t) => t.status === 'error');
    console.error('[wa pdf thumb] job did not finish, status:', job.status, 'failed tasks:', JSON.stringify(failedTasks));
    return null;
  }

  const exportTask = (job.tasks || []).find((t) => t.operation === 'export/url' && t.status === 'finished');
  const fileInfo = exportTask?.result?.files?.[0];
  if (!fileInfo?.url) { console.error('[wa pdf thumb] no exported file url, tasks:', JSON.stringify(job.tasks)); return null; }

  const imgRes = await fetch(fileInfo.url);
  if (!imgRes.ok) { console.error('[wa pdf thumb] download of converted image failed:', imgRes.status); return null; }
  return Buffer.from(await imgRes.arrayBuffer());
}

// Shared by the file-attach/voice-note path and the quick-reply-with-image
// path: upload to Meta's media endpoint (the message-send API takes a
// media id, not an inline file), send referencing that id, then re-host
// our own permanent copy (nothing guarantees Meta's media stays fetchable
// by id indefinitely — same reasoning as the webhook's inbound handling).
async function sendMediaMessage({ conversationId, buffer, mimeType, filename, caption, replyToWaMessageId }) {
  const convo = (await sb('GET', `/rest/v1/whatsapp_conversations?id=eq.${encodeURIComponent(conversationId)}&select=phone`))?.[0];
  if (!convo) throw bad(404, 'Conversation not found.');

  const baseMime = mimeType.split(';')[0].trim().toLowerCase();
  if (baseMime.startsWith('audio/') && !META_ACCEPTED_AUDIO_TYPES.has(baseMime)) {
    const converted = await convertAudioToAac(buffer, filename);
    buffer = converted.buffer;
    mimeType = converted.mimeType;
    filename = converted.filename;
  }

  const waType = waTypeForMime(mimeType);

  // The re-host to our own storage used to only start AFTER both the Meta
  // upload and the send-message call finished — two full sequential
  // uploads of the same buffer (once to Meta, once to Supabase Storage),
  // which doubled the wait for a large file (video especially). Its
  // filename used to be built from Meta's media id, but that's only known
  // once the Meta upload itself resolves; a standalone id generated up
  // front removes that dependency, so the two uploads can run concurrently.
  const ext = (mimeType.split('/')[1] || '').split(';')[0] || waType;
  const safeName = filename ? String(filename).replace(/[^a-zA-Z0-9._-]/g, '_') : null;
  const reuploadId = crypto.randomUUID();
  const storagePath = safeName ? `${reuploadId}_${safeName}` : `${reuploadId}.${ext}`;

  let metaMediaId, mediaUrl, sendJson, thumbnailUrl = null;
  if (isDry('WHATSAPP')) {
    logDry('WHATSAPP', { to: convo.phone, type: waType, filename, caption });
    metaMediaId = 'DRYRUN.' + crypto.randomUUID();
    try { mediaUrl = await uploadToStorage(storagePath, buffer, mimeType); }
    catch (err) { mediaUrl = null; console.error('whatsapp outbound media re-host failed:', err.message); }
    sendJson = { messages: [{ id: 'wamid.DRYRUN.' + Date.now() }] };
    // Thumbnail generation calls paid CloudConvert — skip it in dry-run too,
    // it's purely cosmetic and not part of the send itself.
  } else {
    const uploadForm = new FormData();
    uploadForm.append('messaging_product', 'whatsapp');
    uploadForm.append('file', new Blob([buffer], { type: mimeType }), filename || 'upload');
    const [metaUpload, storageUpload] = await Promise.allSettled([
      fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${WHATSAPP_PHONE_NUMBER_ID}/media`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${WHATSAPP_ACCESS_TOKEN}` },
        body: uploadForm
      }).then(async (r) => ({ ok: r.ok, status: r.status, json: await r.json().catch(() => ({})) })),
      uploadToStorage(storagePath, buffer, mimeType)
    ]);

    if (metaUpload.status === 'rejected') throw bad(502, metaUpload.reason?.message || 'WhatsApp media upload failed.');
    const { ok: uploadOk, status: uploadStatus, json: uploadJson } = metaUpload.value;
    if (!uploadOk || !uploadJson?.id) throw bad(uploadStatus || 502, uploadJson?.error?.message || 'WhatsApp media upload failed.');
    metaMediaId = uploadJson.id;

    mediaUrl = null;
    if (storageUpload.status === 'fulfilled') mediaUrl = storageUpload.value;
    else console.error('whatsapp outbound media re-host failed:', storageUpload.reason?.message);

    const mediaObject = { id: metaMediaId };
    if (caption && waType !== 'audio') mediaObject.caption = String(caption); // audio has no caption field in the API
    if (waType === 'document' && filename) mediaObject.filename = String(filename); // shown to the recipient as the file's name

    const sendBody = { messaging_product: 'whatsapp', to: convo.phone.replace('+', ''), type: waType, [waType]: mediaObject };
    if (replyToWaMessageId) sendBody.context = { message_id: String(replyToWaMessageId) };

    const sendRes = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${WHATSAPP_PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${WHATSAPP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(sendBody)
    });
    sendJson = await sendRes.json().catch(() => ({}));
    if (!sendRes.ok) throw bad(sendRes.status, sendJson?.error?.message || 'WhatsApp send failed.');

    if (baseMime === 'application/pdf') {
      try {
        const thumbBuffer = await pdfFirstPageThumbnail(buffer, filename);
        if (thumbBuffer) thumbnailUrl = await uploadToStorage(`${metaMediaId}_thumb.jpg`, thumbBuffer, 'image/jpeg');
      } catch (err) { console.error('whatsapp outbound PDF thumbnail failed:', err.message); }
    }
  }

  const waMessageId = sendJson?.messages?.[0]?.id || null;
  const sentAt = new Date().toISOString();
  const inserted = await sb('POST', '/rest/v1/whatsapp_messages', {
    conversation_id: conversationId,
    wa_message_id: waMessageId,
    direction: 'outbound',
    message_type: waType,
    body: caption ? String(caption) : null,
    media_id: metaMediaId,
    media_url: mediaUrl,
    thumbnail_url: thumbnailUrl,
    reply_to_wa_message_id: replyToWaMessageId ? String(replyToWaMessageId) : null,
    status: 'sent',
    sent_at: sentAt
  }, { Prefer: 'return=representation' });
  await sb('PATCH', `/rest/v1/whatsapp_conversations?id=eq.${conversationId}`, {
    last_message_at: sentAt,
    last_message_preview: caption ? String(caption).slice(0, 200) : `[${waType}]`,
    last_message_direction: 'outbound',
    last_message_status: 'sent'
  });
  return inserted?.[0];
}

// A multipart/form-data POST is always a media/voice-note send — distinct
// from the JSON actions below. Fields: conversationId, file, caption
// (optional; WhatsApp's audio type doesn't support one, silently ignored).
async function handleSendMedia(req, res) {
  await requireAdminOrStaff(req, ['whatsapp']);
  const form = req.body; // FormData, parsed by worker/index.js's MULTIPART_ROUTES branch
  const conversationId = form.get('conversationId');
  const file = form.get('file');
  const caption = form.get('caption');
  const replyToWaMessageId = form.get('replyToWaMessageId') || null;
  if (!conversationId) return res.status(400).json({ error: 'conversationId required' });
  if (!file || typeof file === 'string') return res.status(400).json({ error: 'file required' });

  const buffer = Buffer.from(await file.arrayBuffer());
  const message = await sendMediaMessage({
    conversationId, buffer, mimeType: file.type || 'application/octet-stream', filename: file.name, caption, replyToWaMessageId
  });
  if (isDry('WHATSAPP')) res.setHeader('x-dry-run', '1');
  return res.status(200).json({ ok: true, message });
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  // This used to gate EVERY action, including pure reads of our own tables
  // (list-conversations, status-counts, get-automation-config, quick
  // replies — none of which ever call graph.facebook.com) and sends in
  // dry-run mode, which already stub out the real Graph API call below and
  // never need a real token either. Only block when an action is about to
  // make a real, non-dry-run-aware call to Meta's API without one configured.
  // sync-templates/create-template have no dry-run branch at all (they
  // always hit Meta for real), so they're gated regardless of WHATSAPP_DRY_RUN.
  const ALWAYS_NEEDS_REAL_WHATSAPP_CREDS = new Set(['sync-templates', 'create-template']);
  const DRY_RUN_AWARE_SEND_ACTIONS = new Set(['send-message', 'send-quick-reply-media', 'send-template-message']);
  const requestedAction = (req.body || {}).action;
  const needsRealCreds = ALWAYS_NEEDS_REAL_WHATSAPP_CREDS.has(requestedAction)
    || (!isDry('WHATSAPP') && DRY_RUN_AWARE_SEND_ACTIONS.has(requestedAction));
  if (needsRealCreds && (!WHATSAPP_ACCESS_TOKEN || !WHATSAPP_PHONE_NUMBER_ID)) {
    return res.status(500).json({ error: 'Server not configured (WHATSAPP_ACCESS_TOKEN/WHATSAPP_PHONE_NUMBER_ID missing)' });
  }

  try {
    const contentType = req.headers['content-type'] || '';
    if (contentType.includes('multipart/form-data')) {
      return await handleSendMedia(req, res);
    }

    // Chat actions a staff member with the WhatsApp section may use. Anything
    // that configures the integration is not on this list, so staff get 403.
    const STAFF_CHAT_ACTIONS = ['list-conversations', 'status-counts', 'get-messages', 'send-message', 'mark-read',
      'toggle-ai-pause', 'list-quick-replies', 'send-quick-reply-media', 'list-templates', 'send-template-message'];
    const ctx = STAFF_CHAT_ACTIONS.includes(requestedAction)
      ? await requireAdminOrStaff(req, ['whatsapp'])
      : await requireAdmin(req);
    const { action, conversationId, body, limit, mediaUrl, quickReply, replyToWaMessageId, automationConfig, aiPaused, search, status } = req.body || {};
    // Chat actions stay open to every admin; only automation/template
    // management (settings for the WhatsApp integration itself) needs 'integrations'.
    if (['save-automation-config', 'create-template', 'sync-templates'].includes(action)) {
      requirePerm(ctx, 'integrations');
    }

    if (action === 'list-conversations') {
      // The default (unfiltered) list is capped at 200, newest-active
      // first — plenty for everyday use, but it silently hides any older
      // conversation from both search and a status tab whenever the real
      // table has more than 200 rows (e.g. a "Converted" conversation
      // nobody's reopened since converting). A non-empty `search` or
      // `status` instead runs a real server-side match/filter against the
      // whole table, with a much higher cap — the admin asked to see
      // everything matching, not just the newest slice.
      let path = `/rest/v1/whatsapp_conversations?select=*&order=last_message_at.desc.nullslast&limit=${Number(limit) || 200}`;
      const filters = [];
      if (search && String(search).trim()) {
        const term = String(search).trim().replace(/[,()]/g, '');
        const pattern = encodeURIComponent(`*${term}*`);
        filters.push(`or=(phone.ilike.${pattern},contact_name.ilike.${pattern})`);
      }
      if (status && String(status).trim()) {
        filters.push(`status=eq.${encodeURIComponent(String(status).trim())}`);
      }
      if (filters.length) {
        path = `/rest/v1/whatsapp_conversations?select=*&${filters.join('&')}&order=last_message_at.desc.nullslast&limit=1000`;
      }
      const rows = await sb('GET', path);
      return res.status(200).json({ conversations: rows || [] });
    }

    // Lightweight true counts per status across the WHOLE table (not just
    // the capped default list above) — select=status alone keeps this cheap
    // even with thousands of rows, powering the filter bar's chip counts.
    if (action === 'status-counts') {
      const rows = await sb('GET', '/rest/v1/whatsapp_conversations?select=status');
      const counts = {};
      for (const r of (rows || [])) { const s = r.status || 'unassigned'; counts[s] = (counts[s] || 0) + 1; }
      return res.status(200).json({ counts });
    }

    // Singleton row (see v108_whatsapp_bot.sql) — llm_api_key is masked on
    // the way out (never re-displayed once saved) and only overwritten on
    // save if a new, non-empty value was actually typed.
    if (action === 'get-automation-config') {
      const rows = await sb('GET', '/rest/v1/whatsapp_automation_configs?select=*&limit=1');
      const config = rows?.[0] || null;
      if (config) {
        config.has_api_key = !!config.llm_api_key; delete config.llm_api_key;
        config.has_fallback_api_key = !!config.llm_api_key_fallback; delete config.llm_api_key_fallback;
      }
      return res.status(200).json({ config });
    }

    if (action === 'save-automation-config') {
      const existing = (await sb('GET', '/rest/v1/whatsapp_automation_configs?select=id&limit=1'))?.[0];
      if (!existing) return res.status(500).json({ error: 'No automation config row found — run the v108 migration first.' });
      const patch = {
        enabled: !!automationConfig?.enabled,
        auto_reply: !!automationConfig?.auto_reply,
        system_prompt: automationConfig?.system_prompt != null ? String(automationConfig.system_prompt) : null,
        signature_suffix: automationConfig?.signature_suffix != null ? String(automationConfig.signature_suffix) : null,
        business_hours_enabled: !!automationConfig?.business_hours_enabled,
        business_hours_start: automationConfig?.business_hours_start || null,
        business_hours_end: automationConfig?.business_hours_end || null,
        business_hours_timezone: automationConfig?.business_hours_timezone || 'Asia/Riyadh',
        out_of_hours_message: automationConfig?.out_of_hours_message != null ? String(automationConfig.out_of_hours_message) : null,
        updated_at: new Date().toISOString()
      };
      // Blank/omitted means "leave the existing key alone" — the Settings UI
      // never re-displays the real value, so an empty field is never an
      // intentional "clear my key", just the field's normal masked state.
      if (automationConfig?.llm_api_key) patch.llm_api_key = String(automationConfig.llm_api_key).trim();
      if (automationConfig?.llm_api_key_fallback) patch.llm_api_key_fallback = String(automationConfig.llm_api_key_fallback).trim();
      const saved = await sb('PATCH', `/rest/v1/whatsapp_automation_configs?id=eq.${existing.id}`, patch, { Prefer: 'return=representation' });
      const config = saved?.[0];
      if (config) {
        config.has_api_key = !!config.llm_api_key; delete config.llm_api_key;
        config.has_fallback_api_key = !!config.llm_api_key_fallback; delete config.llm_api_key_fallback;
      }
      return res.status(200).json({ ok: true, config });
    }

    // ── Real Meta message templates (v109) — the only way to message a
    // customer once the 24h free-form window has closed. Separate from the
    // "quick-reply templates" above those are just our own canned text
    // shortcuts, not reviewed by Meta, and can't bypass that restriction.
    if (action === 'list-templates') {
      const rows = await sb('GET', '/rest/v1/whatsapp_message_templates?select=*&order=created_at.desc');
      return res.status(200).json({ templates: rows || [] });
    }

    if (action === 'create-template') {
      if (!WHATSAPP_WABA_ID) return res.status(500).json({ error: 'Server not configured (WHATSAPP_WABA_ID missing)' });
      const name = String(req.body?.template?.name || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '_');
      const category = String(req.body?.template?.category || '').trim().toUpperCase();
      const language = String(req.body?.template?.language || 'en_US').trim();
      const templateBody = String(req.body?.template?.body || '').trim();
      if (!name) return res.status(400).json({ error: 'Template name required.' });
      if (!['MARKETING', 'UTILITY', 'AUTHENTICATION'].includes(category)) return res.status(400).json({ error: 'Category must be MARKETING, UTILITY, or AUTHENTICATION.' });
      if (!templateBody) return res.status(400).json({ error: 'Template body required.' });
      // Meta requires {{1}}, {{2}}, ... numbered sequentially from 1 — the
      // highest number referenced is how many variables the UI needs to
      // collect when actually sending this template later.
      const numbers = [...templateBody.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
      const variableCount = numbers.length ? Math.max(...numbers) : 0;

      const metaRes = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${WHATSAPP_WABA_ID}/message_templates`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${WHATSAPP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, category, language, components: [{ type: 'BODY', text: templateBody }] })
      });
      const metaJson = await metaRes.json().catch(() => ({}));
      if (!metaRes.ok) throw bad(metaRes.status, metaJson?.error?.message || 'Meta rejected the template.');

      const saved = await sb('POST', '/rest/v1/whatsapp_message_templates', {
        meta_template_id: metaJson.id || null, name, category, language, body: templateBody,
        variable_count: variableCount, status: metaJson.status || 'PENDING'
      }, { Prefer: 'return=representation' });
      return res.status(200).json({ ok: true, template: saved?.[0] });
    }

    // Approval happens on Meta's own side, asynchronously (minutes to a
    // day or two) — this re-fetches every template's current status and
    // also picks up any template created directly in Meta's own WhatsApp
    // Manager rather than through this app, so it shows up here too.
    if (action === 'sync-templates') {
      if (!WHATSAPP_WABA_ID) return res.status(500).json({ error: 'Server not configured (WHATSAPP_WABA_ID missing)' });
      const metaRes = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${WHATSAPP_WABA_ID}/message_templates?fields=id,name,category,language,status,rejected_reason,components&limit=200`, {
        headers: { Authorization: `Bearer ${WHATSAPP_ACCESS_TOKEN}` }
      });
      const metaJson = await metaRes.json().catch(() => ({}));
      if (!metaRes.ok) throw bad(metaRes.status, metaJson?.error?.message || 'Could not fetch templates from Meta.');

      for (const t of metaJson.data || []) {
        const bodyComponent = (t.components || []).find((c) => c.type === 'BODY');
        const templateBody = bodyComponent?.text || '';
        const numbers = [...templateBody.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
        const row = {
          meta_template_id: t.id, name: t.name, category: t.category, language: t.language,
          body: templateBody, variable_count: numbers.length ? Math.max(...numbers) : 0,
          status: t.status, rejected_reason: t.rejected_reason || null, updated_at: new Date().toISOString()
        };
        await sb('POST', '/rest/v1/whatsapp_message_templates?on_conflict=name,language', row, { Prefer: 'resolution=merge-duplicates' })
          .catch((err) => console.error('template sync upsert failed:', t.name, err.message));
      }
      const rows = await sb('GET', '/rest/v1/whatsapp_message_templates?select=*&order=created_at.desc');
      return res.status(200).json({ ok: true, templates: rows || [] });
    }

    // Quick-reply templates are global, not tied to any one conversation —
    // handled before the conversationId requirement below.
    if (action === 'list-quick-replies') {
      const rows = await sb('GET', '/rest/v1/whatsapp_quick_replies?select=*&order=shortcut.asc');
      return res.status(200).json({ quickReplies: rows || [] });
    }

    if (action === 'save-quick-reply') {
      const shortcut = String(quickReply?.shortcut || '').trim().toLowerCase();
      const message = String(quickReply?.message || '').trim();
      const qrMediaUrl = quickReply?.mediaUrl ? String(quickReply.mediaUrl).trim() : null;
      if (!shortcut) return res.status(400).json({ error: 'Shortcut required' });
      if (!message) return res.status(400).json({ error: 'Message required' });
      const row = { shortcut, message, media_url: qrMediaUrl, updated_at: new Date().toISOString() };
      const saved = quickReply?.id
        ? await sb('PATCH', `/rest/v1/whatsapp_quick_replies?id=eq.${encodeURIComponent(quickReply.id)}`, row, { Prefer: 'return=representation' })
        : await sb('POST', '/rest/v1/whatsapp_quick_replies', row, { Prefer: 'return=representation' });
      return res.status(200).json({ ok: true, quickReply: saved?.[0] });
    }

    if (action === 'delete-quick-reply') {
      if (!quickReply?.id) return res.status(400).json({ error: 'quickReply.id required' });
      await sb('DELETE', `/rest/v1/whatsapp_quick_replies?id=eq.${encodeURIComponent(quickReply.id)}`);
      return res.status(200).json({ ok: true });
    }

    if (!conversationId) return res.status(400).json({ error: 'conversationId required' });

    if (action === 'get-messages') {
      const rows = await sb('GET', `/rest/v1/whatsapp_messages?conversation_id=eq.${encodeURIComponent(conversationId)}&select=*&order=sent_at.asc&limit=${Number(limit) || 200}`);
      return res.status(200).json({ messages: rows || [] });
    }

    if (action === 'send-message') {
      const text = String(body || '').trim();
      if (!text) return res.status(400).json({ error: 'Message body required' });

      const convo = (await sb('GET', `/rest/v1/whatsapp_conversations?id=eq.${encodeURIComponent(conversationId)}&select=phone`))?.[0];
      if (!convo) throw bad(404, 'Conversation not found.');

      // preview_url makes WhatsApp fetch and render a rich card (thumbnail,
      // title, address) for the first link in the body — same as the native
      // app does when you paste a link — instead of sending it as plain text.
      const sendBody = { messaging_product: 'whatsapp', to: convo.phone.replace('+', ''), type: 'text', text: { body: text, preview_url: true } };
      if (replyToWaMessageId) sendBody.context = { message_id: String(replyToWaMessageId) };

      let sendJson;
      if (isDry('WHATSAPP')) {
        logDry('WHATSAPP', { to: convo.phone, type: 'text', body: text });
        sendJson = { messages: [{ id: 'wamid.DRYRUN.' + Date.now() }] };
      } else {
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
      }, { Prefer: 'return=representation' });
      await sb('PATCH', `/rest/v1/whatsapp_conversations?id=eq.${conversationId}`, {
        last_message_at: sentAt,
        last_message_preview: text.slice(0, 200),
        last_message_direction: 'outbound',
        last_message_status: 'sent'
      });
      if (isDry('WHATSAPP')) res.setHeader('x-dry-run', '1');
      return res.status(200).json({ ok: true, message: inserted?.[0] });
    }

    if (action === 'mark-read') {
      await sb('PATCH', `/rest/v1/whatsapp_conversations?id=eq.${conversationId}`, { unread_count: 0 });
      return res.status(200).json({ ok: true });
    }

    // Per-conversation human takeover — lets an admin pause the bot for one
    // chat without touching the global enabled/auto_reply toggles.
    if (action === 'toggle-ai-pause') {
      await sb('PATCH', `/rest/v1/whatsapp_conversations?id=eq.${conversationId}`, { ai_paused: !!aiPaused });
      return res.status(200).json({ ok: true });
    }

    // A quick-reply template with its own media_url: fetched server-side
    // and sent through the same path as a manual attach.
    if (action === 'send-quick-reply-media') {
      const url = String(mediaUrl || '').trim();
      if (!url) return res.status(400).json({ error: 'mediaUrl required' });
      const fileRes = await fetch(url);
      if (!fileRes.ok) throw bad(502, "Could not fetch the template's attachment.");
      const buffer = Buffer.from(await fileRes.arrayBuffer());
      const mimeType = fileRes.headers.get('content-type') || 'application/octet-stream';
      const filename = new URL(url).pathname.split('/').pop() || 'attachment';
      const message = await sendMediaMessage({ conversationId, buffer, mimeType, filename, caption: body, replyToWaMessageId });
      if (isDry('WHATSAPP')) res.setHeader('x-dry-run', '1');
      return res.status(200).json({ ok: true, message });
    }

    // Sends an APPROVED message template — the only way to reach a
    // customer once the 24h free-form window has closed. variables is a
    // plain array of strings, one per {{n}} placeholder in template order.
    if (action === 'send-template-message') {
      const templateId = req.body?.templateId;
      const variables = Array.isArray(req.body?.variables) ? req.body.variables : [];
      if (!templateId) return res.status(400).json({ error: 'templateId required' });

      const tmpl = (await sb('GET', `/rest/v1/whatsapp_message_templates?id=eq.${encodeURIComponent(templateId)}&select=*`))?.[0];
      if (!tmpl) throw bad(404, 'Template not found.');
      if (tmpl.status !== 'APPROVED') throw bad(400, `This template is ${tmpl.status.toLowerCase()}, not approved yet — it can't be sent.`);
      if (variables.length !== tmpl.variable_count) throw bad(400, `This template needs ${tmpl.variable_count} variable(s), got ${variables.length}.`);

      const convo = (await sb('GET', `/rest/v1/whatsapp_conversations?id=eq.${encodeURIComponent(conversationId)}&select=phone`))?.[0];
      if (!convo) throw bad(404, 'Conversation not found.');

      const sendBody = {
        messaging_product: 'whatsapp', to: convo.phone.replace('+', ''), type: 'template',
        template: {
          name: tmpl.name, language: { code: tmpl.language },
          components: variables.length ? [{ type: 'body', parameters: variables.map((v) => ({ type: 'text', text: String(v) })) }] : []
        }
      };
      let sendJson;
      if (isDry('WHATSAPP')) {
        logDry('WHATSAPP', { to: convo.phone, type: 'template', template: tmpl.name });
        sendJson = { messages: [{ id: 'wamid.DRYRUN.' + Date.now() }] };
      } else {
        const sendRes = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${WHATSAPP_PHONE_NUMBER_ID}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${WHATSAPP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(sendBody)
        });
        sendJson = await sendRes.json().catch(() => ({}));
        if (!sendRes.ok) throw bad(sendRes.status, sendJson?.error?.message || 'WhatsApp template send failed.');
      }

      // Stored with the placeholders actually filled in, not the raw
      // {{1}}/{{2}} template text — so the chat view reads like any other
      // sent message instead of showing literal placeholder syntax.
      let filledBody = tmpl.body;
      variables.forEach((v, i) => { filledBody = filledBody.replaceAll(`{{${i + 1}}}`, String(v)); });

      const waMessageId = sendJson?.messages?.[0]?.id || null;
      const sentAt = new Date().toISOString();
      const inserted = await sb('POST', '/rest/v1/whatsapp_messages', {
        conversation_id: conversationId, wa_message_id: waMessageId, direction: 'outbound',
        message_type: 'text', body: filledBody, status: 'sent', sent_at: sentAt
      }, { Prefer: 'return=representation' });
      await sb('PATCH', `/rest/v1/whatsapp_conversations?id=eq.${conversationId}`, {
        last_message_at: sentAt, last_message_preview: filledBody.slice(0, 200),
        last_message_direction: 'outbound', last_message_status: 'sent'
      });
      if (isDry('WHATSAPP')) res.setHeader('x-dry-run', '1');
      return res.status(200).json({ ok: true, message: inserted?.[0] });
    }

    return res.status(400).json({ error: `Unknown action "${action}"` });
  } catch (err) {
    const status = err.status && err.status < 500 ? err.status : 500;
    return res.status(status).json({ error: err.status ? err.message : 'Server error' });
  }
};
