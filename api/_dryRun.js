// Opt-in local test mode. When <KIND>_DRY_RUN=1, the call sites below skip
// the actual third-party provider request (SMS relay, WhatsApp Graph API,
// LLM) and log what would have been sent instead. Every validation step and
// database write stays exactly where it was — only the final provider call
// is swapped for a logged no-op, so the flags being unset leaves the code
// path byte-identical to before.
function isDry(kind) {
  return process.env[kind + '_DRY_RUN'] === '1';
}

// Keeps the last few digits so a tester can still tell which record a log
// line belongs to, without the full number ending up in logs.
function maskPhone(phone) {
  const s = String(phone || '');
  return s.length > 3 ? '*'.repeat(s.length - 3) + s.slice(-3) : s;
}

function logDry(kind, info) {
  const out = {};
  for (const k in info) {
    let v = info[k];
    if (v == null) continue;
    if (k === 'to' || k === 'phone') v = maskPhone(v);
    else if (typeof v === 'string') v = v.slice(0, 80);
    out[k] = v;
  }
  console.log('[DRY-RUN ' + kind + ']', JSON.stringify(out));
}

module.exports = { isDry, logDry, maskPhone };
