// ============================================================
// admin/inventory-docs.js — Inventory documents for the admin dashboard:
//   panel-inv-docs   GRN, GIN, Stock Requests, Stock Transfers (list, create/edit, submit, approve, post, dispatch, receive)
//   panel-inv-dn     Delivery Notes (list, view, print)
//   panel-inv-recon  Pending reconciliation (installation stock that could not be posted)
//
// Built on the helpers exported by admin/inventory.js (Inventory.kit) and registered through Inventory.register().
// Everything goes through the public.inv_* RPC wrappers (v149, v150). No user id or role is ever sent: the database derives the
// actor from the signed-in session and enforces permissions, the approval separation and the stock rules. The buttons shown here
// follow the "can" flags the server returns, but hiding a button is only convenience.
// ============================================================
(function () {
  if (!window.Inventory || !window.Inventory.kit) return;
  const { esc, rpc, dialog, field, opts, badge, empty, head, tableWrap, banner, fmtDate, num, val, toastErr, isMaster, panelEl, kindLabel } = window.Inventory.kit;

  const TYPE = {
    GRN: { label: 'GRN', name: 'Goods Received Note', tab: 'GRN', help: 'Goods received into a warehouse. Stock goes up only when the GRN has been approved by someone other than the person who created or submitted it, and then posted.' },
    GIN: { label: 'GIN', name: 'Goods Issue Note', tab: 'GIN', help: 'Goods issued out of a warehouse to a customer or another party. Approved by a second person, then posted: stock goes down and a delivery note is created.' },
    SR: { label: 'Stock Request', name: 'Stock Request', tab: 'Requests', help: 'One warehouse asks another for stock. Approving a request does not move stock: the supplying warehouse dispatches it (stock goes in transit) and the requesting warehouse receives it.' },
    ST: { label: 'Stock Transfer', name: 'Stock Transfer', tab: 'Transfers', help: 'Move stock from one warehouse to another. Approve, dispatch (stock is in transit and still counted), then the receiving warehouse receives it. No delivery note is created for internal transfers.' }
  };
  const TYPES = ['GRN', 'GIN', 'SR', 'ST'];
  const PHASE = {
    draft: ['Draft', 'status-pending'], submitted: ['Waiting for approval', 'status-in_progress'], approved: ['Approved', 'status-installed'],
    rejected: ['Rejected', 'status-cancelled'], cancelled: ['Cancelled', 'status-cancelled'], posted: ['Posted', 'status-completed'], reversed: ['Reversed', 'status-cancelled'],
    awaiting_dispatch: ['Approved — to dispatch', 'status-installed'], in_transit: ['In transit', 'status-in_progress'],
    partially_received: ['Partly received', 'status-in_progress'], received: ['Received', 'status-completed']
  };
  const phaseBadge = (p) => { const x = PHASE[p] || [p, 'status-pending']; return badge(x[0], x[1]); };
  const uid = () => (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : (Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12));
  const nameOf = (users, id) => { const u = users && users[id]; return u ? (u.name || u.email || '') : ''; };
  const whLabel = w => w.name;
  const qty = n => (n == null || n === '' ? '—' : num(n));
  const kv = (k, v) => `<div><div style="color:var(--muted);font-size:12px;">${esc(k)}</div><div style="font-size:14px;font-weight:600;word-break:break-word;">${v == null || v === '' ? '—' : v}</div></div>`;
  const note = (t) => `<div style="font-size:13px;color:var(--muted);margin-bottom:12px;">${t}</div>`;

  let whCache = null, pickCache = null;
  async function stockWarehouses(fresh) {
    if (fresh || !whCache) whCache = ((await rpc('inv_list_warehouses')) || []).filter(w => w.is_active && w.stock_enabled);
    return whCache;
  }
  async function pickItems(fresh) {
    if (fresh || !pickCache) pickCache = (await rpc('inv_pick_items')) || [];
    return pickCache;
  }

  // ============================================================ Documents
  const D = { type: 'GRN', status: '' };
  const STATUS_FILTER = {
    GRN: ['draft', 'submitted', 'approved', 'posted', 'rejected', 'cancelled'],
    GIN: ['draft', 'submitted', 'approved', 'posted', 'rejected', 'cancelled'],
    SR: ['draft', 'submitted', 'awaiting_dispatch', 'in_transit', 'partially_received', 'received', 'rejected', 'cancelled'],
    ST: ['draft', 'submitted', 'awaiting_dispatch', 'in_transit', 'partially_received', 'received', 'rejected', 'cancelled']
  };

  async function showDocs() {
    const el = panelEl('inv-docs');
    el.innerHTML = '<div class="card"><div style="padding:24px;color:var(--muted);">Loading…</div></div>';
    let r;
    try { r = await rpc('inv_doc_list', { p_type: D.type, p_status: D.status || null, p_warehouse_id: null, p_limit: 100 }) || { data: [], users: {} }; }
    catch (e) { el.innerHTML = banner() + `<div class="card"><div style="padding:24px;">${esc(e.hint === 'module_off' || /off/i.test(e.message) ? 'Documents are not available while the inventory module is off. Switch it on in Inventory Settings (isolated test environments only).' : e.message)}</div></div>`; return; }
    const rows = r.data || [], users = r.users || {};
    const t = TYPE[D.type];
    const ext = D.type === 'GRN' ? 'Supplier' : D.type === 'GIN' ? 'Recipient' : null;
    el.innerHTML = banner() + `<div class="card">${head(t.name + 's', `<button class="btn btn-primary btn-sm" id="inv-d-new">+ New ${esc(t.label)}</button>`)}
      <div style="padding:14px 24px 0;">
        <div class="filter-bar" style="margin-bottom:10px;gap:6px;flex-wrap:wrap;">
          ${TYPES.map(k => `<button type="button" class="btn btn-sm ${k === D.type ? 'btn-primary' : 'btn-ghost'}" data-tab="${k}">${esc(TYPE[k].tab)}</button>`).join('')}
          <select id="inv-d-status" aria-label="Filter by status" style="margin-left:auto;">${opts([{ v: '', t: 'All statuses' }, ...STATUS_FILTER[D.type].map(s => ({ v: s, t: (PHASE[s] || [s])[0] }))], D.status)}</select>
        </div>
        ${note(esc(t.help))}
      </div>
      ${rows.length ? tableWrap(`<table><thead><tr><th>Number</th><th>Status</th><th>From</th><th>To</th>${ext ? `<th>${ext}</th>` : ''}<th>Lines</th><th style="text-align:right;">Qty</th><th>Created</th><th></th></tr></thead><tbody>${rows.map(x => `<tr>
        <td><b>${esc(x.doc_no)}</b></td><td>${phaseBadge(x.phase)}</td><td>${esc(x.from_name || '—')}</td><td>${esc(x.to_name || '—')}</td>
        ${ext ? `<td>${esc((D.type === 'GRN' ? x.supplier_name : x.recipient_name) || '—')}${x.delivery_note ? `<div style="font-size:11px;color:var(--muted);">${esc(x.delivery_note)}</div>` : ''}</td>` : ''}
        <td>${esc(x.lines)}</td><td style="text-align:right;">${esc(num(x.qty))}</td>
        <td style="white-space:nowrap;">${esc(fmtDate(x.created_at))}<div style="font-size:11px;color:var(--muted);">${esc(nameOf(users, x.created_by))}</div></td>
        <td style="text-align:right;"><button class="btn btn-ghost btn-sm" data-open="${esc(x.id)}">Open</button></td></tr>`).join('')}</tbody></table>`)
        : empty(D.status ? 'No documents with this status.' : `No ${t.name.toLowerCase()}s yet.`)}
    </div>`;
    el.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => { D.type = b.dataset.tab; D.status = ''; showDocs(); });
    el.querySelector('#inv-d-status').onchange = e => { D.status = e.target.value; showDocs(); };
    el.querySelector('#inv-d-new').onclick = () => docForm(D.type, null).catch(toastErr);
    el.querySelectorAll('[data-open]').forEach(b => b.onclick = () => docDetail(b.dataset.open));
  }

  // ---------- create / edit a draft ---------------------------------------------
  async function docForm(type, existing) {
    const [whs, items] = await Promise.all([stockWarehouses(true), pickItems(true)]);
    if (!whs.length) { showToast('No warehouse has stock handling enabled yet. Enable it under Inventory Warehouses first.', 'error'); return; }
    if (!items.length) { showToast('No inventory item is stock-enabled yet. Configure items under Inventory Items first.', 'error'); return; }
    const t = TYPE[type], doc = existing ? existing.document : null;
    const itemById = id => items.find(i => i.id === id);
    const L = existing ? existing.lines.map(l => ({ item_id: l.item_id, qty: l.qty_requested, serial_no: l.serial_no || '', note: l.note || '' })) : [{ item_id: '', qty: '', serial_no: '', note: '' }];
    const key = uid();
    const serialsCache = {};
    const serialsFor = async (itemId, whId) => {
      const k = itemId + '|' + whId;
      if (!serialsCache[k]) serialsCache[k] = (await rpc('inv_available_serials', { p_item_id: itemId, p_warehouse_id: parseInt(whId, 10) })) || [];
      return serialsCache[k];
    };
    const whOpts = (sel) => opts(whs.map(w => ({ v: w.id, t: whLabel(w) })), sel);
    const trackedUnits = (type === 'GRN' || type === 'GIN');   // one line per unit, with its serial number

    let header = '';
    if (type === 'GRN') header = field('Receiving warehouse', `<select class="form-input" id="inv-d-to">${whOpts(doc ? doc.to_id : whs[0].id)}</select>`)
      + field('Supplier (optional)', `<input class="form-input" id="inv-d-supplier" maxlength="120" value="${esc(doc ? doc.supplier_name || '' : '')}">`)
      + field('Supplier reference, e.g. delivery or invoice number (optional)', `<input class="form-input" id="inv-d-sref" maxlength="80" value="${esc(doc ? doc.supplier_ref || '' : '')}">`);
    else if (type === 'GIN') header = field('Issuing warehouse', `<select class="form-input" id="inv-d-from">${whOpts(doc ? doc.from_id : whs[0].id)}</select>`)
      + field('Recipient name (required, printed on the delivery note)', `<input class="form-input" id="inv-d-rname" maxlength="120" value="${esc(doc ? doc.recipient_name || '' : '')}">`)
      + field('Recipient reference, e.g. booking or phone (optional)', `<input class="form-input" id="inv-d-rref" maxlength="80" value="${esc(doc ? doc.recipient_ref || '' : '')}">`);
    else header = field(type === 'SR' ? 'Supplying warehouse (will send the stock)' : 'Sending warehouse', `<select class="form-input" id="inv-d-from">${whOpts(doc ? doc.from_id : whs[0].id)}</select>`)
      + field(type === 'SR' ? 'Requesting warehouse (needs the stock)' : 'Receiving warehouse', `<select class="form-input" id="inv-d-to">${whOpts(doc ? doc.to_id : (whs[1] || whs[0]).id)}</select>`);
    header += field('Reason / notes (optional)', `<textarea class="form-input" id="inv-d-reason" rows="2" maxlength="500" style="resize:vertical;">${esc(doc ? (doc.reason || '').split('\nCancelled:')[0] : '')}</textarea>`);

    const dlg = dialog({
      title: doc ? `Edit ${doc.doc_no}` : `New ${t.name}`, wide: true, okLabel: doc ? 'Save draft' : 'Save as draft',
      body: `${note(esc(t.help))}<div id="inv-d-head">${header}</div><div style="font-weight:600;margin:6px 0;">Lines</div><div id="inv-d-lines" style="overflow-x:auto;"></div>
        <div style="margin:8px 0;"><button type="button" class="btn btn-ghost btn-sm" id="inv-d-addline">+ Add line</button></div>
        <div id="inv-d-bulk"></div>`,
      onOk: async (root) => {
        const lines = L.filter(l => l.item_id).map(l => {
          const it = itemById(l.item_id);
          const q = (trackedUnits && it && it.tracking === 'serial') ? 1 : Number(l.qty);
          return { item_id: l.item_id, qty: q, serial_no: (trackedUnits && it && it.tracking === 'serial') ? (l.serial_no || '').trim() : null, note: (l.note || '').trim() || null };
        });
        if (!lines.length) throw new Error('Add at least one line.');
        if (lines.some(l => !(l.qty > 0))) throw new Error('Every line needs a quantity above zero.');
        const h = { reason: val(root, 'inv-d-reason').trim() || null };
        if (type === 'GRN') Object.assign(h, { to_warehouse_id: parseInt(val(root, 'inv-d-to'), 10), supplier_name: val(root, 'inv-d-supplier').trim() || null, supplier_ref: val(root, 'inv-d-sref').trim() || null });
        else if (type === 'GIN') Object.assign(h, { from_warehouse_id: parseInt(val(root, 'inv-d-from'), 10), recipient_name: val(root, 'inv-d-rname').trim() || null, recipient_ref: val(root, 'inv-d-rref').trim() || null });
        else Object.assign(h, { from_warehouse_id: parseInt(val(root, 'inv-d-from'), 10), to_warehouse_id: parseInt(val(root, 'inv-d-to'), 10) });
        const res = await rpc('inv_doc_save', { p_key: key, p_doc_id: doc ? doc.id : null, p_type: type, p_header: h, p_lines: lines });
        showToast(`${res.doc_no} saved as draft`, 'success');
        D.type = type; await showDocs(); docDetail(res.id);
      }
    });
    const root = dlg.root;
    const linesEl = root.querySelector('#inv-d-lines');

    function renderLines() {
      const fromWh = () => (root.querySelector('#inv-d-from') || {}).value;
      linesEl.innerHTML = `<table><thead><tr><th>Item</th><th style="width:110px;">Qty</th>${trackedUnits ? '<th>Serial number</th>' : ''}<th>Note</th><th></th></tr></thead><tbody>${L.map((l, i) => {
        const it = itemById(l.item_id), tr = trackedUnits && it && it.tracking === 'serial';
        return `<tr data-i="${i}">
          <td><select class="form-input" data-f="item_id" style="min-width:180px;padding:8px 10px;"><option value="">— choose item —</option>${items.map(x => `<option value="${esc(x.id)}"${x.id === l.item_id ? ' selected' : ''}>${esc(x.name)} (${esc(x.sku)})${x.tracking === 'serial' ? ' · serial' : ''}</option>`).join('')}</select></td>
          <td><input class="form-input" data-f="qty" type="number" min="0" step="${it && it.tracking === 'serial' ? 1 : 0.001}" value="${tr ? 1 : esc(l.qty)}" ${tr ? 'disabled' : ''} style="padding:8px 10px;"></td>
          ${trackedUnits ? `<td>${tr ? (type === 'GIN' ? `<select class="form-input" data-f="serial_no" style="min-width:150px;padding:8px 10px;"><option value="">Loading…</option></select>` : `<input class="form-input" data-f="serial_no" value="${esc(l.serial_no)}" maxlength="80" placeholder="Serial number" style="min-width:150px;padding:8px 10px;">`) : '<span style="color:var(--muted);">—</span>'}</td>` : ''}
          <td><input class="form-input" data-f="note" value="${esc(l.note)}" maxlength="200" style="min-width:120px;padding:8px 10px;"></td>
          <td><button type="button" class="btn btn-ghost btn-sm" data-rm="${i}" aria-label="Remove line">✕</button></td></tr>`;
      }).join('')}</tbody></table>`;
      linesEl.querySelectorAll('tr[data-i]').forEach(tr => {
        const i = parseInt(tr.dataset.i, 10);
        tr.querySelectorAll('[data-f]').forEach(inp => {
          inp.onchange = inp.oninput = () => {
            L[i][inp.dataset.f] = inp.value;
            if (inp.dataset.f === 'item_id') { L[i].serial_no = ''; if (itemById(inp.value) && itemById(inp.value).tracking === 'serial') L[i].qty = 1; renderLines(); }
          };
        });
        if (type === 'GIN') {                                    // pick the unit from what is really in stock in the issuing warehouse
          const sel = tr.querySelector('select[data-f="serial_no"]'), it = itemById(L[i].item_id);
          if (sel && it) serialsFor(it.id, fromWh()).then(list => {
            const taken = new Set(L.filter((x, j) => j !== i && x.item_id === it.id).map(x => x.serial_no));
            const avail = list.filter(s => !taken.has(s));
            sel.innerHTML = `<option value="">— choose serial —</option>` + avail.map(s => `<option value="${esc(s)}"${s === L[i].serial_no ? ' selected' : ''}>${esc(s)}</option>`).join('');
            if (!avail.length) sel.innerHTML = '<option value="">No serial in stock here</option>';
          }).catch(() => { sel.innerHTML = '<option value="">Could not load serials</option>'; });
        }
      });
      linesEl.querySelectorAll('[data-rm]').forEach(b => b.onclick = () => { L.splice(parseInt(b.dataset.rm, 10), 1); if (!L.length) L.push({ item_id: '', qty: '', serial_no: '', note: '' }); renderLines(); });
    }
    root.querySelector('#inv-d-addline').onclick = () => { L.push({ item_id: '', qty: '', serial_no: '', note: '' }); renderLines(); };
    const fromSel = root.querySelector('#inv-d-from');
    if (fromSel && type === 'GIN') fromSel.onchange = () => { L.forEach(l => { l.serial_no = ''; }); renderLines(); };

    if (type === 'GRN') {                                         // paste a list of serial numbers for one serial-tracked item
      const tracked = items.filter(i => i.tracking === 'serial');
      if (tracked.length) {
        root.querySelector('#inv-d-bulk').innerHTML = `<div style="border:1px dashed var(--border,#d4d4d8);border-radius:10px;padding:12px;margin-top:8px;">
          <div style="font-weight:600;margin-bottom:6px;font-size:13px;">Received several serial-numbered units? Paste their serial numbers</div>
          <select class="form-input" id="inv-d-bulk-item" style="margin-bottom:8px;">${opts(tracked.map(i => ({ v: i.id, t: `${i.name} (${i.sku})` })), tracked[0].id)}</select>
          <textarea class="form-input" id="inv-d-bulk-text" rows="3" placeholder="One serial number per line" style="resize:vertical;"></textarea>
          <button type="button" class="btn btn-ghost btn-sm" id="inv-d-bulk-add" style="margin-top:8px;">Add these units as lines</button></div>`;
        root.querySelector('#inv-d-bulk-add').onclick = () => {
          const itemId = val(root, 'inv-d-bulk-item');
          const seen = new Set();   // serial numbers are case-insensitive in the database, so "sn-1" and "SN-1" are the same unit
          const list = val(root, 'inv-d-bulk-text').split(/[\n,;]+/).map(s => s.trim()).filter(s => { if (!s || seen.has(s.toUpperCase())) return false; seen.add(s.toUpperCase()); return true; });
          if (!list.length) { showToast('Paste at least one serial number.', 'error'); return; }
          const have = new Set(L.filter(l => l.item_id === itemId).map(l => (l.serial_no || '').toUpperCase()));
          const fresh = list.filter(s => !have.has(s.toUpperCase()));
          const blank = L.length === 1 && !L[0].item_id; if (blank) L.length = 0;
          fresh.forEach(s => L.push({ item_id: itemId, qty: 1, serial_no: s, note: '' }));
          root.querySelector('#inv-d-bulk-text').value = '';
          showToast(`${fresh.length} unit(s) added${fresh.length < list.length ? `, ${list.length - fresh.length} duplicate(s) skipped` : ''}`, 'success');
          renderLines();
        };
      }
    }
    renderLines();
  }

  // ---------- detail + actions ------------------------------------------------
  async function docDetail(id) {
    let r;
    try { r = await rpc('inv_doc_get', { p_doc_id: id }); } catch (e) { toastErr(e); return; }
    const x = r.data, d = x.document, lines = x.lines || [], can = x.can || {}, users = r.users || {}, t = TYPE[d.doc_type];
    const isMove = d.doc_type === 'SR' || d.doc_type === 'ST';
    const showApproved = lines.some(l => l.qty_approved != null);
    const ap = x.approval;
    const flow = isMove
      ? 'Draft → Submitted → Approved → Dispatched (in transit) → Received'
      : 'Draft → Submitted → Approved by a second person → Posted' + (d.doc_type === 'GIN' ? ' (delivery note created)' : '');
    const isRev = String(d.source_ref || '').startsWith('Reversal of ');
    const canRevReq = isMaster() && d.status === 'posted' && !isRev && (d.doc_type === 'GRN' || d.doc_type === 'GIN') && (d.source_type === 'manual' || d.source_type === 'installation');
    const waiting = d.status === 'submitted' && !can.approve
      ? note('Waiting for approval by another authorized person. The person who created or submitted a document cannot approve it.') : '';

    const dlg = dialog({
      title: `${d.doc_no} — ${t.name}`, wide: true, noFooter: true,
      body: `<div style="margin-bottom:10px;">${phaseBadge(d.phase)} <span style="font-size:12px;color:var(--muted);margin-left:8px;">${esc(flow)}</span></div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-bottom:14px;">
          ${d.doc_type !== 'GRN' ? kv('From', esc(d.from_name)) : ''}${d.doc_type !== 'GIN' ? kv('To', esc(d.to_name)) : ''}
          ${d.doc_type === 'GRN' ? kv('Supplier', esc(d.supplier_name) + (d.supplier_ref ? `<div style="font-size:12px;font-weight:400;">${esc(d.supplier_ref)}</div>` : '')) : ''}
          ${d.doc_type === 'GIN' ? kv('Recipient', esc(d.recipient_name) + (d.recipient_ref ? `<div style="font-size:12px;font-weight:400;">${esc(d.recipient_ref)}</div>` : '')) : ''}
          ${kv('Created', esc(fmtDate(d.created_at)) + `<div style="font-size:12px;font-weight:400;">${esc(nameOf(users, d.created_by))}</div>`)}
          ${d.submitted_at ? kv('Submitted', esc(fmtDate(d.submitted_at)) + `<div style="font-size:12px;font-weight:400;">${esc(nameOf(users, d.submitted_by))}</div>`) : ''}
          ${ap ? kv(ap.decision === 'approved' ? 'Approved' : 'Rejected', esc(fmtDate(ap.decided_at)) + `<div style="font-size:12px;font-weight:400;">${esc(nameOf(users, ap.decided_by))}${ap.comment ? ' — ' + esc(ap.comment) : ''}</div>`) : ''}
          ${d.dispatched_at ? kv('Dispatched', esc(fmtDate(d.dispatched_at)) + `<div style="font-size:12px;font-weight:400;">${esc(nameOf(users, d.dispatched_by))}</div>`) : ''}
          ${d.posted_at ? kv('Posted', esc(fmtDate(d.posted_at)) + `<div style="font-size:12px;font-weight:400;">${esc(nameOf(users, d.posted_by))}</div>`) : ''}
          ${d.reason ? kv('Notes', esc(d.reason).replace(/\n/g, '<br>')) : ''}
        </div>
        ${waiting}
        ${tableWrap(`<table><thead><tr><th>#</th><th>Item</th>${lines.some(l => l.serial_no) ? '<th>Serial</th>' : ''}<th style="text-align:right;">Requested</th>${showApproved ? '<th style="text-align:right;">Approved</th>' : ''}${isMove ? '<th style="text-align:right;">Sent</th><th style="text-align:right;">Received</th>' : ''}<th>Note</th></tr></thead><tbody>${lines.map(l => `<tr>
          <td>${esc(l.line_no)}</td><td>${esc(l.item)}<div style="font-size:11px;color:var(--muted);">${esc(l.sku)}${l.tracking === 'serial' ? ' · serial-tracked' : ''}</div></td>
          ${lines.some(z => z.serial_no) ? `<td>${esc(l.serial_no || '')}</td>` : ''}
          <td style="text-align:right;">${esc(qty(l.qty_requested))} ${esc(l.unit)}</td>${showApproved ? `<td style="text-align:right;">${esc(qty(l.qty_approved))}</td>` : ''}
          ${isMove ? `<td style="text-align:right;">${esc(qty(l.qty_sent))}</td><td style="text-align:right;">${esc(qty(l.qty_received))}${(l.transit_serials || []).length ? `<div style="font-size:11px;color:var(--muted);">In transit: ${esc(l.transit_serials.join(', '))}</div>` : ''}</td>` : ''}
          <td style="font-size:12px;">${esc(l.note || '')}</td></tr>`).join('')}</tbody></table>`)}
        ${(x.movements || []).length ? `<div style="font-weight:600;margin:14px 0 6px;">Stock movements created by this document</div>${tableWrap(`<table><thead><tr><th>Document</th><th>Kind</th><th>Status</th><th>Date</th><th>By</th></tr></thead><tbody>${x.movements.map(m => `<tr><td>${esc(m.doc_no)}</td><td>${m.doc_type === 'GIN' ? 'Sent out (GIN)' : 'Received in (GRN)'}</td><td>${phaseBadge(m.status)}</td><td>${esc(m.posting_date || '')}</td><td>${esc(nameOf(users, m.posted_by))}</td></tr>`).join('')}</tbody></table>`)}` : ''}
        ${x.delivery_note ? `<div style="margin-top:14px;"><button type="button" class="btn btn-primary btn-sm" data-dn="${esc(x.delivery_note.id)}">Open delivery note ${esc(x.delivery_note.dn_no)}</button></div>` : ''}
        <div id="inv-d-actions" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:16px;padding-top:14px;border-top:1px solid var(--border,#e5e7eb);">
          ${can.edit ? '<button type="button" class="btn btn-ghost btn-sm" data-a="edit">Edit draft</button>' : ''}
          ${can.submit ? '<button type="button" class="btn btn-primary btn-sm" data-a="submit">Submit for approval</button>' : ''}
          ${can.approve ? '<button type="button" class="btn btn-success btn-sm" data-a="approve">Approve</button><button type="button" class="btn btn-danger btn-sm" data-a="reject">Reject</button>' : ''}
          ${can.post && !isRev ? `<button type="button" class="btn btn-primary btn-sm" data-a="post">Post ${esc(t.label)} — ${d.doc_type === 'GRN' ? 'add to stock' : 'deduct stock'}</button>` : ''}
          ${isRev && d.status === 'approved' && isMaster() ? '<button type="button" class="btn btn-primary btn-sm" data-a="revpost">Post reversal</button>' : ''}
          ${canRevReq ? '<button type="button" class="btn btn-ghost btn-sm" data-a="revreq">Request reversal (Master)</button>' : ''}
          ${can.dispatch ? '<button type="button" class="btn btn-primary btn-sm" data-a="dispatch">Dispatch</button>' : ''}
          ${can.receive ? '<button type="button" class="btn btn-primary btn-sm" data-a="receive">Receive</button>' : ''}
          ${can.cancel ? '<button type="button" class="btn btn-ghost btn-sm" data-a="cancel">Cancel document</button>' : ''}
        </div>`
    });
    const reopen = async () => { await showDocs(); docDetail(id); };
    const act = {
      edit: () => { dlg.close(); docForm(d.doc_type, x).catch(toastErr); },
      submit: async () => { try { await rpc('inv_doc_submit', { p_doc_id: id }); showToast('Submitted for approval', 'success'); dlg.close(); reopen(); } catch (e) { toastErr(e); } },
      approve: () => { dlg.close(); approveDialog(x, id, reopen); },
      reject: () => { dlg.close(); rejectDialog(d, id, reopen); },
      post: () => { dlg.close(); postDialog(d, id, reopen); },
      revreq: () => { dlg.close(); reversalRequestDialog(d, id, reopen); },
      revpost: () => { dlg.close(); reversalPostDialog(d, id, reopen); },
      cancel: () => { dlg.close(); cancelDialog(d, id, reopen); },
      dispatch: () => { dlg.close(); dispatchDialog(x, id, reopen).catch(toastErr); },
      receive: () => { dlg.close(); receiveDialog(x, id, reopen); }
    };
    dlg.root.querySelectorAll('[data-a]').forEach(b => b.onclick = act[b.dataset.a]);
    const dnb = dlg.root.querySelector('[data-dn]'); if (dnb) dnb.onclick = () => { dlg.close(); dnDetail(dnb.dataset.dn); };
  }

  function approveDialog(x, id, done) {
    const d = x.document, lines = x.lines || [];
    dialog({
      title: `Approve ${d.doc_no}`, okLabel: 'Approve', wide: true,
      body: note(d.doc_type === 'SR' || d.doc_type === 'ST' ? 'Approving does not move any stock. The supplying warehouse still has to dispatch it.' : 'Approving does not change stock. The document must still be posted.')
        + note('You can approve less than was requested (0 drops a line). Nothing is changed until you press Approve.')
        + tableWrap(`<table><thead><tr><th>Item</th><th style="text-align:right;">Requested</th><th style="width:120px;">Approve</th></tr></thead><tbody>${lines.map(l => `<tr><td>${esc(l.item)}${l.serial_no ? `<div style="font-size:11px;color:var(--muted);">${esc(l.serial_no)}</div>` : ''}</td><td style="text-align:right;">${esc(qty(l.qty_requested))}</td>
          <td><input class="form-input" type="number" min="0" max="${esc(l.qty_requested)}" step="${l.tracking === 'serial' ? 1 : 0.001}" data-line="${esc(l.id)}" data-req="${esc(l.qty_requested)}" value="${esc(l.qty_requested)}" style="padding:8px 10px;"></td></tr>`).join('')}</tbody></table>`)
        + field('Comment (optional)', '<input class="form-input" id="inv-d-comment" maxlength="300">'),
      onOk: async (root) => {
        const changed = {};
        root.querySelectorAll('[data-line]').forEach(i => { if (Number(i.value) !== Number(i.dataset.req)) changed[i.dataset.line] = Number(i.value); });
        await rpc('inv_doc_decide', { p_doc_id: id, p_decision: 'approved', p_comment: val(root, 'inv-d-comment').trim() || null, p_approved: Object.keys(changed).length ? changed : null });
        showToast('Approved', 'success'); done();
      }
    });
  }
  function rejectDialog(d, id, done) {
    dialog({ title: `Reject ${d.doc_no}`, okLabel: 'Reject', body: field('Reason (required)', '<input class="form-input" id="inv-d-comment" maxlength="300">'),
      onOk: async (root) => { const c = val(root, 'inv-d-comment').trim(); if (!c) throw new Error('Give a reason for the rejection.'); await rpc('inv_doc_decide', { p_doc_id: id, p_decision: 'rejected', p_comment: c, p_approved: null }); showToast('Rejected', 'success'); done(); } });
  }
  function cancelDialog(d, id, done) {
    dialog({ title: `Cancel ${d.doc_no}`, okLabel: 'Cancel document', body: note('A cancelled document cannot be reopened. Stock is not affected.') + field('Reason (required)', '<input class="form-input" id="inv-d-comment" maxlength="300">'),
      onOk: async (root) => { const c = val(root, 'inv-d-comment').trim(); if (!c) throw new Error('Give a reason.'); await rpc('inv_doc_cancel', { p_doc_id: id, p_reason: c }); showToast('Cancelled', 'success'); done(); } });
  }
  function postDialog(d, id, done) {
    const grn = d.doc_type === 'GRN';
    dialog({
      title: `Post ${d.doc_no}`, okLabel: grn ? 'Post and add stock' : 'Post and deduct stock',
      body: note(grn ? `This <b>adds</b> the approved quantities to <b>${esc(d.to_name)}</b>.` : `This <b>deducts</b> the approved quantities from <b>${esc(d.from_name)}</b> and creates a delivery note for ${esc(d.recipient_name || 'the recipient')}. Stock can never go below zero: if something is not in stock, nothing is posted.`)
        + note('Posting is recorded in the stock ledger and cannot be undone from this screen.')
        + field('Posting date (leave empty for today)', '<input class="form-input" id="inv-d-date" type="date">'),
      onOk: async (root) => {
        const res = await rpc('inv_doc_post', { p_doc_id: id, p_posting_date: val(root, 'inv-d-date') || null });
        showToast(res && res.delivery_note ? `Posted. Delivery note ${res.delivery_note} created.` : 'Posted', 'success'); done();
      }
    });
  }

  function reversalRequestDialog(d, id, done) {
    dialog({
      title: `Request reversal of ${d.doc_no}`, okLabel: 'Create reversal document',
      body: note(`This creates a <b>reversal document</b> that undoes <b>all</b> of ${esc(d.doc_no)} (${d.doc_type === 'GRN' ? 'removes the received stock' : 'puts the issued stock back'}). The original entries stay in the ledger. The reversal does nothing until a <b>different authorized person approves it</b> and the Master Admin posts it.`)
        + field('Reason (required)', '<input class="form-input" id="inv-d-comment" maxlength="300">'),
      onOk: async (root) => {
        const c = val(root, 'inv-d-comment').trim(); if (!c) throw new Error('Give a reason.');
        const r = await rpc('inv_reversal_request', { p_doc_id: id, p_reason: c });
        showToast('Reversal document created and submitted for approval', 'success'); done(r);
      }
    });
  }
  function reversalPostDialog(d, id, done) {
    dialog({
      title: `Post reversal ${d.doc_no}`, okLabel: 'Post reversal',
      body: note(`This posts the approved reversal (${esc(d.source_ref)}). Stock can never go below zero, and a serial number that has moved since cannot be reversed. If either applies, nothing is posted.`),
      onOk: async () => { await rpc('inv_reversal_post', { p_doc_id: id }); showToast('Reversal posted', 'success'); done(); }
    });
  }

  async function dispatchDialog(x, id, done) {
    const d = x.document, lines = (x.lines || []).filter(l => Number(l.qty_approved == null ? l.qty_requested : l.qty_approved) > 0);
    const serialLists = {};
    await Promise.all(lines.filter(l => l.tracking === 'serial').map(async l => { serialLists[l.id] = (await rpc('inv_available_serials', { p_item_id: l.item_id, p_warehouse_id: d.from_id })) || []; }));
    dialog({
      title: `Dispatch ${d.doc_no}`, okLabel: 'Dispatch', wide: true,
      body: note(`Sends stock from <b>${esc(d.from_name)}</b> to <b>${esc(d.to_name)}</b>. It leaves the sending warehouse now and shows as <b>in transit</b> until the receiving warehouse receives it.`)
        + lines.map(l => {
          const max = Number(l.qty_approved == null ? l.qty_requested : l.qty_approved);
          if (l.tracking === 'serial') {
            const list = serialLists[l.id];
            return `<div style="margin-bottom:14px;" data-ln="${esc(l.id)}" data-kind="serial"><div style="font-weight:600;">${esc(l.item)} — send up to ${esc(num(max))} unit(s)</div>
              ${list.length ? `<div style="max-height:150px;overflow:auto;border:1px solid var(--border,#e5e7eb);border-radius:8px;padding:8px;margin-top:6px;">${list.map(s => `<label style="display:block;text-transform:none;font-weight:500;"><input type="checkbox" value="${esc(s)}"> ${esc(s)}</label>`).join('')}</div>`
                : '<div style="font-size:13px;color:#B91C1C;margin-top:4px;">No serial-numbered unit of this item is in stock in the sending warehouse.</div>'}</div>`;
          }
          return `<div style="margin-bottom:14px;" data-ln="${esc(l.id)}" data-kind="qty" data-max="${esc(max)}"><div style="font-weight:600;">${esc(l.item)}</div>
            <div style="display:flex;gap:8px;align-items:center;margin-top:4px;"><input class="form-input" type="number" min="0" max="${esc(max)}" step="0.001" value="${esc(max)}" style="max-width:140px;padding:8px 10px;"> <span style="font-size:13px;color:var(--muted);">of ${esc(num(max))} ${esc(l.unit)} approved</span></div></div>`;
        }).join(''),
      onOk: async (root) => {
        const out = [];
        root.querySelectorAll('[data-ln]').forEach(div => {
          if (div.dataset.kind === 'serial') {
            const s = Array.from(div.querySelectorAll('input:checked')).map(i => i.value);
            const l = lines.find(z => z.id === div.dataset.ln), max = Number(l.qty_approved == null ? l.qty_requested : l.qty_approved);
            if (s.length > max) throw new Error(`${l.item}: only ${num(max)} unit(s) were approved.`);
            out.push(s.length ? { line_id: div.dataset.ln, serials: s } : { line_id: div.dataset.ln, qty: 0 });
          } else out.push({ line_id: div.dataset.ln, qty: Number(div.querySelector('input').value) });
        });
        if (!out.some(o => o.qty !== 0)) throw new Error('Choose at least one unit to dispatch.');
        const res = await rpc('inv_transfer_dispatch', { p_doc_id: id, p_payload: { lines: out } });
        showToast(`Dispatched (${res.dispatch_doc_no}). Stock is now in transit.`, 'success'); done();
      }
    });
  }

  // A receipt reference is kept until the receipt succeeds, so retrying after a network error can never post it twice.
  const rcptStore = { get: id => { try { return sessionStorage.getItem('inv-rcpt:' + id); } catch (e) { return null; } },
    set: (id, k) => { try { sessionStorage.setItem('inv-rcpt:' + id, k); } catch (e) { /* private mode: key lives only in this dialog */ } },
    clear: id => { try { sessionStorage.removeItem('inv-rcpt:' + id); } catch (e) { /* ignore */ } } };
  function receiveDialog(x, id, done) {
    const d = x.document, lines = (x.lines || []).filter(l => Number(l.qty_sent || 0) - Number(l.qty_received || 0) > 0);
    let memKey = null;
    dialog({
      title: `Receive ${d.doc_no}`, okLabel: 'Receive', wide: true,
      body: note(`Receives stock into <b>${esc(d.to_name)}</b>. You can receive part of it now and the rest later.`)
        + lines.map(l => {
          const rem = Number(l.qty_sent) - Number(l.qty_received || 0);
          if (l.tracking === 'serial') {
            const s = l.transit_serials || [];
            return `<div style="margin-bottom:14px;" data-ln="${esc(l.id)}" data-kind="serial"><div style="font-weight:600;">${esc(l.item)} — ${esc(num(rem))} unit(s) in transit</div>
              <div style="max-height:150px;overflow:auto;border:1px solid var(--border,#e5e7eb);border-radius:8px;padding:8px;margin-top:6px;">${s.map(v => `<label style="display:block;text-transform:none;font-weight:500;"><input type="checkbox" value="${esc(v)}" checked> ${esc(v)}</label>`).join('')}</div></div>`;
          }
          return `<div style="margin-bottom:14px;" data-ln="${esc(l.id)}" data-kind="qty"><div style="font-weight:600;">${esc(l.item)}</div>
            <div style="display:flex;gap:8px;align-items:center;margin-top:4px;"><input class="form-input" type="number" min="0" max="${esc(rem)}" step="0.001" value="${esc(rem)}" style="max-width:140px;padding:8px 10px;"> <span style="font-size:13px;color:var(--muted);">of ${esc(num(rem))} ${esc(l.unit)} in transit</span></div></div>`;
        }).join(''),
      onOk: async (root) => {
        const out = [];
        root.querySelectorAll('[data-ln]').forEach(div => {
          if (div.dataset.kind === 'serial') {
            const s = Array.from(div.querySelectorAll('input:checked')).map(i => i.value);
            out.push(s.length ? { line_id: div.dataset.ln, serials: s } : { line_id: div.dataset.ln, qty: 0 });
          } else out.push({ line_id: div.dataset.ln, qty: Number(div.querySelector('input').value) });
        });
        if (!out.some(o => o.qty !== 0)) throw new Error('Choose at least one unit to receive.');
        let key = rcptStore.get(id) || memKey;
        if (!key) { key = uid(); memKey = key; rcptStore.set(id, key); }
        try {
          const res = await rpc('inv_transfer_receive', { p_doc_id: id, p_receipt_key: key, p_payload: { lines: out } });
          rcptStore.clear(id);
          showToast(res.complete ? 'Received. The transfer is complete.' : 'Received. Part of it is still in transit.', 'success'); done();
        } catch (e) { if (e.hint === 'key_reused') { rcptStore.clear(id); memKey = null; } throw e; }
      }
    });
  }

  // ============================================================ Delivery Notes
  async function showDn() {
    const el = panelEl('inv-dn');
    el.innerHTML = '<div class="card"><div style="padding:24px;color:var(--muted);">Loading…</div></div>';
    let rows;
    try { rows = (await rpc('inv_dn_list', { p_limit: 100 })) || []; }
    catch (e) { el.innerHTML = banner() + `<div class="card"><div style="padding:24px;">${esc(e.message)}</div></div>`; return; }
    el.innerHTML = banner() + `<div class="card">${head('Delivery notes')}
      <div style="padding:12px 24px;">${note('A delivery note is created automatically when an external GIN is posted. It lists what left the warehouse and who received it, shows no prices, and never changes stock. Internal transfers do not create delivery notes.')}</div>
      ${rows.length ? tableWrap(`<table><thead><tr><th>Delivery note</th><th>GIN</th><th>From</th><th>Recipient</th><th>Date</th><th>Lines</th><th></th></tr></thead><tbody>${rows.map(n => `<tr>
        <td><b>${esc(n.dn_no)}</b></td><td>${esc(n.gin_no)}</td><td>${esc(n.from_warehouse_name)}</td><td>${esc(n.recipient_name || '')}</td><td>${esc(n.posting_date || '')}</td><td>${esc(n.lines)}</td>
        <td style="text-align:right;"><button class="btn btn-ghost btn-sm" data-dn="${esc(n.id)}">Open</button></td></tr>`).join('')}</tbody></table>`) : empty('No delivery notes yet.')}</div>`;
    el.querySelectorAll('[data-dn]').forEach(b => b.onclick = () => dnDetail(b.dataset.dn));
  }

  function dnHtml(n, users) {
    const rows = (n.lines || []).map(l => `<tr><td>${esc(l.line_no)}</td><td>${esc(l.sku)}</td><td>${esc(l.item)}</td><td>${esc(l.serial_no || '')}</td><td style="text-align:right;">${esc(num(l.qty))} ${esc(l.unit || '')}</td></tr>`).join('');
    return `<h2 style="margin:0 0 4px;">Delivery Note ${esc(n.dn_no)}</h2>
      <div style="color:#555;margin-bottom:14px;">Issued with ${esc(n.gin_no)} on ${esc(n.posting_date || '')}</div>
      <table class="dn-meta"><tr><td><b>From</b></td><td>${esc(n.from_warehouse_name)}</td></tr>
        <tr><td><b>Recipient</b></td><td>${esc(n.recipient_name || '')}${n.recipient_ref ? ' — ' + esc(n.recipient_ref) : ''}</td></tr>
        <tr><td><b>Issued by</b></td><td>${esc(nameOf(users, n.issued_by))}</td></tr></table>
      <table class="dn-lines"><thead><tr><th>#</th><th>SKU</th><th>Item</th><th>Serial</th><th style="text-align:right;">Quantity</th></tr></thead><tbody>${rows}</tbody></table>`;
  }
  async function dnDetail(id) {
    let r;
    try { r = await rpc('inv_dn_get', { p_id: id }); } catch (e) { toastErr(e); return; }
    const n = r.data, users = r.users || {};
    const dlg = dialog({ title: n.dn_no, wide: true, noFooter: true,
      body: `<div id="inv-dn-print">${dnHtml(n, users)}</div><div style="margin-top:16px;"><button type="button" class="btn btn-primary btn-sm" id="inv-dn-printbtn">Print</button></div>` });
    dlg.root.querySelector('#inv-dn-printbtn').onclick = () => {
      const f = document.createElement('iframe');
      f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;';
      document.body.appendChild(f);
      const w = f.contentWindow;
      w.document.open();
      w.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(n.dn_no)}</title><style>
        body{font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#111;margin:24px;}
        table{border-collapse:collapse;width:100%;margin-top:10px;} .dn-lines th,.dn-lines td{border:1px solid #999;padding:6px 8px;text-align:left;} .dn-lines th{background:#eee;}
        .dn-meta td{padding:3px 12px 3px 0;} </style></head><body>${dnHtml(n, users)}<p style="margin-top:24px;font-size:11px;color:#666;">This document shows quantities only. It does not move stock.</p></body></html>`);
      w.document.close();
      setTimeout(() => { try { w.focus(); w.print(); } finally { setTimeout(() => f.remove(), 2000); } }, 250);
    };
  }

  // ============================================================ Reconciliation
  const RECON_TEXT = {
    serial_missing: 'The installation report has no serial number for the installed unit.',
    serial_duplicate: 'The same serial number appears more than once.',
    units_incomplete: 'The booking covers more units than serial numbers could be confirmed.',
    warehouse_unresolved: 'The installer has no single stock warehouse assigned, so the source warehouse is not known. Choose it below.',
    warehouse_not_stock: 'The chosen warehouse does not have stock handling enabled.',
    serial_unknown: 'This serial number is not known to inventory.',
    serial_not_available: 'This serial number is not in stock in the warehouse.',
    changed_after_posting: 'The installation report was changed after stock was posted. Stock was not changed again; review it manually.'
  };
  const R = { status: 'open' };
  async function showRecon() {
    const el = panelEl('inv-recon');
    el.innerHTML = '<div class="card"><div style="padding:24px;color:var(--muted);">Loading…</div></div>';
    let rows;
    try { rows = (await rpc('inv_recon_list', { p_status: R.status || null, p_limit: 100 })) || []; }
    catch (e) { el.innerHTML = banner() + `<div class="card"><div style="padding:24px;">${esc(e.message)}</div></div>`; return; }
    const master = isMaster();
    el.innerHTML = banner() + `<div class="card">${head('Pending reconciliation')}
      <div style="padding:14px 24px 0;">
        ${note('When an installation is completed but its stock cannot be deducted (for example no serial number, unknown warehouse or not in stock), the installation itself is never blocked. A record appears here instead, and stock is deducted only after you fix the cause and retry. Stock never goes below zero.')}
        <div class="filter-bar" style="margin-bottom:10px;"><select id="inv-r-status" aria-label="Filter by status">${opts([{ v: 'open', t: 'Open' }, { v: 'resolved', t: 'Resolved' }, { v: 'dismissed', t: 'Dismissed' }, { v: '', t: 'All' }], R.status)}</select></div>
      </div>
      ${rows.length ? tableWrap(`<table><thead><tr><th>Opened</th><th>Booking</th><th>Installer</th><th>Warehouse</th><th>Units</th><th>Problem</th><th>Status</th><th></th></tr></thead><tbody>${rows.map(r => `<tr>
        <td style="white-space:nowrap;">${esc(fmtDate(r.opened_at))}</td><td><b>${esc(r.booking_reference || '')}</b></td><td>${esc(r.installer_name || '')}</td><td>${esc(r.warehouse_name || '—')}</td>
        <td style="font-size:12px;">${(r.units || []).map(u => esc((u.model || '') + (u.serial_no ? ' · ' + u.serial_no : ''))).join('<br>') || '—'}</td>
        <td style="font-size:12px;max-width:320px;">${esc(RECON_TEXT[r.reason_code] || r.reason_code)}${r.detail ? `<div style="color:var(--muted);">${esc(r.detail)}</div>` : ''}<div style="color:var(--muted);">Attempts: ${esc(r.attempts)}</div></td>
        <td>${r.status === 'open' ? badge('Open', 'status-in_progress') : r.status === 'resolved' ? badge('Resolved', 'status-completed') : badge('Dismissed', 'status-cancelled')}${r.resolution ? `<div style="font-size:11px;color:var(--muted);">${esc(r.resolution)}</div>` : ''}</td>
        <td style="white-space:nowrap;text-align:right;">${r.status === 'open' ? `<button class="btn btn-primary btn-sm" data-retry="${esc(r.id)}">Retry</button>${master ? ` <button class="btn btn-ghost btn-sm" data-dismiss="${esc(r.id)}">Dismiss</button>` : ''}` : ''}</td></tr>`).join('')}</tbody></table>`)
        : empty(R.status === 'open' ? 'Nothing is waiting. Every installation has been posted or nothing has been recorded.' : 'No records.')}</div>`;
    el.querySelector('#inv-r-status').onchange = e => { R.status = e.target.value; showRecon(); };
    const byId = id => rows.find(r => r.id === id);
    el.querySelectorAll('[data-retry]').forEach(b => b.onclick = () => retryDialog(byId(b.dataset.retry)).catch(toastErr));
    el.querySelectorAll('[data-dismiss]').forEach(b => b.onclick = () => dismissDialog(byId(b.dataset.dismiss)));
  }
  async function retryDialog(r) {
    const whs = await stockWarehouses(true);
    dialog({
      title: `Retry installation stock — ${r.booking_reference || ''}`, okLabel: 'Retry posting',
      body: note(esc(RECON_TEXT[r.reason_code] || r.reason_code)) + note('Fix the cause first (receive the stock, correct the serial number, assign the warehouse), then retry. The same posting reference is used, so a retry can never deduct stock twice.')
        + field('Source warehouse', `<select class="form-input" id="inv-r-wh">${opts([{ v: '', t: '— use the installer’s assigned warehouse —' }, ...whs.map(w => ({ v: w.id, t: whLabel(w) }))], r.warehouse_id == null ? '' : r.warehouse_id)}</select>`)
        + (r.reason_code === 'units_incomplete' ? '<label style="text-transform:none;font-weight:500;display:block;margin-top:8px;"><input type="checkbox" id="inv-r-partial"> Post only the units whose serial numbers are confirmed (I confirm the smaller quantity)</label>' : ''),
      onOk: async (root) => {
        const wh = val(root, 'inv-r-wh');
        const part = root.querySelector('#inv-r-partial');
        const res = await rpc('inv_recon_retry', { p_recon_id: r.id, p_warehouse_id: wh ? parseInt(wh, 10) : null, p_accept_partial: !!(part && part.checked) });
        if (res && res.status === 'posted') showToast(`Posted${res.gin_doc_no ? ' (' + res.gin_doc_no + ')' : ''}`, 'success');
        else showToast('Still pending: ' + ((res && (RECON_TEXT[res.reason] || res.reason)) || 'see the record'), 'error');
        await showRecon(); window.Inventory.refreshBadge();
      }
    });
  }
  function dismissDialog(r) {
    dialog({ title: `Dismiss — ${r.booking_reference || ''}`, okLabel: 'Dismiss',
      body: note('Closing a record without posting stock is for the Master Admin only. The physical difference then has to be handled outside inventory. The reason is kept.') + field('Reason (required)', '<input class="form-input" id="inv-r-reason" maxlength="300">'),
      onOk: async (root) => { const c = val(root, 'inv-r-reason').trim(); if (!c) throw new Error('Give a reason.'); await rpc('inv_recon_dismiss', { p_recon_id: r.id, p_reason: c }); showToast('Dismissed', 'success'); await showRecon(); window.Inventory.refreshBadge(); } });
  }

  window.Inventory.register({ 'inv-docs': showDocs, 'inv-dn': showDn, 'inv-recon': showRecon });
})();
