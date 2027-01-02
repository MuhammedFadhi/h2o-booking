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
  const { esc, rpc, dialog, field, opts, badge, empty, head, tableWrap, banner, top, fmtDate, num, val, toastErr, isMaster, moduleState, panelEl, kindLabel } = window.Inventory.kit;
  const UI = window.InvUI;

  const TYPE = {
    GRN: { label: 'GRN', name: 'Goods Received Note', tab: 'GRN', help: 'Goods received into a warehouse. Stock goes up only when the Master Admin has approved the GRN (a Master Admin\'s own GRN is approved when it is submitted), and then it is posted.' },
    GIN: { label: 'GIN', name: 'Goods Issue Note', tab: 'GIN', help: 'Goods issued out of a warehouse to a customer or another party. The Master Admin approves it (a Master Admin\'s own GIN is approved when it is submitted), then it is posted: stock goes down and a delivery note is created.' },
    SR: { label: 'Stock Request', name: 'Stock Request', tab: 'Requests', help: 'One warehouse asks another for stock. Only the Master Admin approves a request (a Master Admin\'s own request is approved when it is submitted). Approving does not move stock: the supplying warehouse dispatches it (stock goes in transit) and the requesting warehouse receives it.' },
    ST: { label: 'Stock Transfer', name: 'Stock Transfer', tab: 'Transfers', help: 'Move stock from one warehouse to another. Only the Master Admin approves (a Master Admin\'s own transfer is approved when it is submitted), then it is dispatched (stock is in transit and still counted) and the receiving warehouse receives it. No delivery note is created for internal transfers.' }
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
  const note = (t) => `<div style="margin-bottom:12px;">${window.InvUI.note('', 'info', t)}</div>`;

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

  // pin = a document type when this is one of the dedicated sidebar pages (panel inv-grn / inv-sr / inv-st); no pin = the combined page with tabs.
  async function showDocs(pin) {
    const type = pin || (D.type === 'GIN' ? 'GRN' : D.type);
    const panel = pin ? 'inv-' + pin.toLowerCase() : 'inv-docs';
    if (D.lastType !== type) { D.status = ''; D.lastType = type; }
    const el = panelEl(panel);
    el.innerHTML = '<div class="card"><div style="padding:24px;color:var(--muted);">Loading…</div></div>';
    let r;
    try { r = await rpc('inv_doc_list', { p_type: type, p_status: D.status || null, p_warehouse_id: null, p_limit: 100 }) || { data: [], users: {} }; }
    catch (e) { el.innerHTML = banner() + `<div class="card"><div style="padding:24px;">${esc(e.hint === 'module_off' || /off/i.test(e.message) ? 'Documents are not available while the inventory module is off. Switch it on in Inventory Settings (isolated test environments only).' : e.message)}</div></div>`; return; }
    const rows = r.data || [], users = r.users || {};
    const t = TYPE[type];
    const ext = type === 'GRN' ? 'Supplier' : type === 'GIN' ? 'Recipient' : null;
    el.innerHTML = top(panel) + `<div class="card">${head(t.name + 's', `<button class="btn p sm" id="inv-d-new">+ New ${esc(t.label)}</button>`)}
      <div style="padding:14px 24px 0;">
        <div class="filter-bar" style="margin-bottom:10px;gap:6px;flex-wrap:wrap;">
          ${pin ? '' : TYPES.filter(k => k !== 'GIN').map(k => `<button type="button" class="btn sm ${k === type ? 'p' : 'q'}" data-tab="${k}">${esc(TYPE[k].tab)}</button>`).join('')}
          <select id="inv-d-status" aria-label="Filter by status" style="margin-left:auto;">${opts([{ v: '', t: 'All statuses' }, ...STATUS_FILTER[type].map(s => ({ v: s, t: (PHASE[s] || [s])[0] }))], D.status)}</select>
        </div>
        ${note(esc(t.help))}
      </div>
      ${rows.length ? tableWrap(`<table><thead><tr><th>Number</th><th>Status</th><th>From</th><th>To</th>${ext ? `<th>${ext}</th>` : ''}<th>Lines</th><th style="text-align:right;">Qty</th><th>Created</th><th></th></tr></thead><tbody>${rows.map(x => `<tr>
        <td><b>${esc(x.doc_no)}</b></td><td>${phaseBadge(x.phase)}</td><td>${esc(x.from_name || '—')}</td><td>${esc(x.to_name || '—')}</td>
        ${ext ? `<td>${esc((type === 'GRN' ? x.supplier_name : x.recipient_name) || '—')}${x.delivery_note ? `<div style="font-size:11px;color:var(--muted);">${esc(x.delivery_note)}</div>` : ''}</td>` : ''}
        <td>${esc(x.lines)}</td><td style="text-align:right;">${esc(num(x.qty))}</td>
        <td style="white-space:nowrap;">${esc(fmtDate(x.created_at))}<div style="font-size:11px;color:var(--muted);">${esc(nameOf(users, x.created_by))}</div></td>
        <td style="text-align:right;"><button class="btn q sm" data-open="${esc(x.id)}">Open</button></td></tr>`).join('')}</tbody></table>`)
        : empty(D.status ? 'No documents with this status.' : `No ${t.name.toLowerCase()}s yet.`)}
    </div>`;
    el.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => { D.type = b.dataset.tab; D.status = ''; showDocs(); });
    el.querySelector('#inv-d-status').onchange = e => { D.status = e.target.value; showDocs(pin); };
    el.querySelector('#inv-d-new').onclick = () => docForm(type, null).catch(toastErr);
    el.querySelectorAll('[data-open]').forEach(b => b.onclick = () => docDetail(b.dataset.open));
  }
  // Redraw whichever page shows this document type (a dedicated page if it is the open one, otherwise the combined page).
  function refreshDocs(ty) {
    const own = panelEl('inv-' + ty.toLowerCase());
    if (own && own.classList.contains('active')) return ty === 'GIN' ? showGin() : showDocPage(ty);
    D.type = ty; return showDocs();
  }

  // ---------- create / edit a draft ---------------------------------------------
  // pre (optional, new documents only): { item_id } puts that item on the first line (used after "Add product" -> "Receive stock (GRN)").
  async function docForm(type, existing, pre) {
    const [whs, items] = await Promise.all([stockWarehouses(true), pickItems(true)]);
    if (!whs.length) { showToast('No warehouse has stock handling enabled yet. Enable it under Inventory Warehouses first.', 'error'); return; }
    if (!items.length && !isMaster()) { showToast('No inventory item is stock-enabled yet. Configure items under Inventory Items first.', 'error'); return; }   // the Master Admin can still open the form and add the first item from it
    const t = TYPE[type], doc = existing ? existing.document : null;
    const itemById = id => items.find(i => i.id === id);
    const pre0 = !existing && pre && pre.item_id ? items.find(i => i.id === pre.item_id) : null;
    const L = existing ? existing.lines.map(l => ({ item_id: l.item_id, qty: l.qty_requested, serial_no: l.serial_no || '', note: l.note || '' })) : [{ item_id: pre0 ? pre0.id : '', qty: pre0 && pre0.tracking === 'serial' ? 1 : '', serial_no: '', note: '' }];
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
    if (type === 'GRN') header = field('Receiving warehouse', `<select class="sel" id="inv-d-to">${whOpts(doc ? doc.to_id : whs[0].id)}</select>`)
      + field('Supplier (optional)', `<input class="inp" id="inv-d-supplier" maxlength="120" value="${esc(doc ? doc.supplier_name || '' : '')}">`)
      + field('Supplier reference, e.g. delivery or invoice number (optional)', `<input class="inp" id="inv-d-sref" maxlength="80" value="${esc(doc ? doc.supplier_ref || '' : '')}">`);
    else if (type === 'GIN') header = field('Issuing warehouse', `<select class="sel" id="inv-d-from">${whOpts(doc ? doc.from_id : whs[0].id)}</select>`)
      + field('Recipient name (required, printed on the delivery note)', `<input class="inp" id="inv-d-rname" maxlength="120" value="${esc(doc ? doc.recipient_name || '' : '')}">`)
      + field('Recipient reference, e.g. booking or phone (optional)', `<input class="inp" id="inv-d-rref" maxlength="80" value="${esc(doc ? doc.recipient_ref || '' : '')}">`);
    else header = field(type === 'SR' ? 'Supplying warehouse (will send the stock)' : 'Sending warehouse', `<select class="sel" id="inv-d-from">${whOpts(doc ? doc.from_id : whs[0].id)}</select>`)
      + field(type === 'SR' ? 'Requesting warehouse (needs the stock)' : 'Receiving warehouse', `<select class="sel" id="inv-d-to">${whOpts(doc ? doc.to_id : (whs[1] || whs[0]).id)}</select>`);
    header += field('Reason / notes (optional)', `<textarea class="inp" id="inv-d-reason" rows="2" maxlength="500" style="resize:vertical;">${esc(doc ? (doc.reason || '').split('\nCancelled:')[0] : '')}</textarea>`);

    const dlg = dialog({
      title: doc ? `Edit ${doc.doc_no}` : `New ${t.name}`, wide: true, okLabel: doc ? 'Save draft' : 'Save as draft',
      body: `${note(esc(t.help))}<div id="inv-d-head">${header}</div><div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin:6px 0;"><span style="font-weight:600;">Lines</span>${type === 'GRN' && isMaster() ? `<button type="button" class="btn q sm" id="inv-d-additem">${UI.ic('plus', 's')}${UI.t('Add missing item', 'إضافة صنف ناقص')}</button>` : ''}</div><div id="inv-d-lines" style="overflow-x:auto;"></div>
        <div style="margin:8px 0;"><button type="button" class="btn q sm" id="inv-d-addline">+ Add line</button></div>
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
        await refreshDocs(type); docDetail(res.id);
      }
    });
    const root = dlg.root;
    const linesEl = root.querySelector('#inv-d-lines');

    function renderLines() {
      const fromWh = () => (root.querySelector('#inv-d-from') || {}).value;
      linesEl.innerHTML = `<table><thead><tr><th>Item</th><th style="width:110px;">Qty</th>${trackedUnits ? '<th>Serial number</th>' : ''}<th>Note</th><th></th></tr></thead><tbody>${L.map((l, i) => {
        const it = itemById(l.item_id), tr = trackedUnits && it && it.tracking === 'serial';
        return `<tr data-i="${i}">
          <td><select class="sel" data-f="item_id" style="min-width:180px;padding:8px 10px;"><option value="">— choose item —</option>${items.map(x => `<option value="${esc(x.id)}"${x.id === l.item_id ? ' selected' : ''}>${esc(x.name)} (${esc(x.sku)})${x.tracking === 'serial' ? ' · serial' : ''}</option>`).join('')}</select></td>
          <td><input class="inp" data-f="qty" type="number" min="0" step="${it && it.tracking === 'serial' ? 1 : 0.001}" value="${tr ? 1 : esc(l.qty)}" ${tr ? 'disabled' : ''} style="padding:8px 10px;"></td>
          ${trackedUnits ? `<td>${tr ? (type === 'GIN' ? `<select class="sel" data-f="serial_no" style="min-width:150px;padding:8px 10px;"><option value="">Loading…</option></select>` : `<input class="inp" data-f="serial_no" value="${esc(l.serial_no)}" maxlength="80" placeholder="Serial number" style="min-width:150px;padding:8px 10px;">`) : '<span style="color:var(--muted);">—</span>'}</td>` : ''}
          <td><input class="inp" data-f="note" value="${esc(l.note)}" maxlength="200" style="min-width:120px;padding:8px 10px;"></td>
          <td><button type="button" class="btn q sm" data-rm="${i}" aria-label="Remove line">✕</button></td></tr>`;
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
    // Master Admin: add an item that is missing from the picker WITHOUT leaving or resetting this form (the Add product dialog opens on top of it).
    const addMissing = root.querySelector('#inv-d-additem');
    if (addMissing) addMissing.onclick = () => window.Inventory.kit.addProduct({ onDone: item => {
      const it = { id: item.id, sku: item.sku, name: item.name, unit: item.unit, tracking: item.tracking, kind: item.kind };
      if (!items.some(x => x.id === it.id)) items.push(it);
      items.sort((a, b) => String(a.name).localeCompare(String(b.name)));
      let tgt = L.find(l => !l.item_id); if (!tgt) { tgt = { item_id: '', qty: '', serial_no: '', note: '' }; L.push(tgt); }
      tgt.item_id = it.id; tgt.serial_no = ''; tgt.qty = it.tracking === 'serial' ? 1 : '';
      renderLines(); renderBulk();
      showToast(UI.t(`${it.name} added and selected on the line`, `أُضيف ${it.name} واختير في السطر`), 'success');
    } });
    const fromSel = root.querySelector('#inv-d-from');
    if (fromSel && type === 'GIN') fromSel.onchange = () => { L.forEach(l => { l.serial_no = ''; }); renderLines(); };

    let bulkKey = '';
    const renderBulk = () => {                                    // paste a list of serial numbers for one serial-tracked item
      if (type !== 'GRN') return;
      const tracked = items.filter(i => i.tracking === 'serial');
      if (tracked.length && tracked.map(i => i.id).join(',') !== bulkKey) {
        bulkKey = tracked.map(i => i.id).join(',');
        const keepText = (root.querySelector('#inv-d-bulk-text') || {}).value || '', keepItem = (root.querySelector('#inv-d-bulk-item') || {}).value;
        root.querySelector('#inv-d-bulk').innerHTML = `<div style="border:1px dashed var(--border,#d4d4d8);border-radius:10px;padding:12px;margin-top:8px;">
          <div style="font-weight:600;margin-bottom:6px;font-size:13px;">Received several serial-numbered units? Paste their serial numbers</div>
          <select class="sel" id="inv-d-bulk-item" style="margin-bottom:8px;">${opts(tracked.map(i => ({ v: i.id, t: `${i.name} (${i.sku})` })), tracked[0].id)}</select>
          <textarea class="inp" id="inv-d-bulk-text" rows="3" placeholder="One serial number per line" style="resize:vertical;"></textarea>
          <button type="button" class="btn q sm" id="inv-d-bulk-add" style="margin-top:8px;">Add these units as lines</button></div>`;
        root.querySelector('#inv-d-bulk-text').value = keepText; if (keepItem && tracked.some(i => i.id === keepItem)) root.querySelector('#inv-d-bulk-item').value = keepItem;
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
    };
    renderBulk();
    renderLines();
  }

  // ---------- detail + actions ------------------------------------------------
  // Chip wording follows the standalone application: a posted goods issue is "Issued".
  const PH = { draft: ['', 'Draft'], submitted: ['amber', 'Waiting for approval'], approved: ['blue', 'Approved'], rejected: ['', 'Rejected'], cancelled: ['', 'Cancelled'], posted: ['green', 'Posted'], reversed: ['', 'Reversed'],
    awaiting_dispatch: ['blue', 'Approved, to dispatch'], in_transit: ['amber', 'In transit'], partially_received: ['amber', 'Partly received'], received: ['green', 'Received'] };
  const docChip = d => {
    if (d.doc_type === 'GIN' && d.status === 'posted') return UI.chip('green', 'Issued');
    if (d.doc_type === 'GIN' && d.status === 'approved') return UI.chip('blue', 'Approved, ready to issue');
    const x = PH[d.phase] || PH[d.status] || ['', d.phase || d.status]; return UI.chip(x[0], x[1]);
  };
  const DOC_ICON = { GRN: 'package-check', GIN: 'package-minus', SR: 'inbox', ST: 'arrow-left-right' };
  const dl = (k, v) => (v == null || v === '' ? '' : `<dt>${esc(k)}</dt><dd>${v}</dd>`);
  const code = v => `<span class="n" dir="ltr">${esc(v)}</span>`;

  async function docDetail(id) {
    let r;
    try { r = await rpc('inv_doc_get', { p_doc_id: id }); } catch (e) { toastErr(e); return; }
    const x = r.data, d = x.document, lines = x.lines || [], can = x.can || {}, users = r.users || {}, t = TYPE[d.doc_type];
    const isMove = d.doc_type === 'SR' || d.doc_type === 'ST';
    const showApproved = lines.some(l => l.qty_approved != null);
    const ap = x.approval;
    const flow = isMove
      ? 'Draft → Submitted → Approved by the Master Admin → Dispatched (in transit) → Received'
      : 'Draft → Submitted → Approved by the Master Admin → Posted' + (d.doc_type === 'GIN' ? ' (delivery note created)' : '');
    const isRev = String(d.source_ref || '').startsWith('Reversal of ');
    const canRevReq = isMaster() && d.status === 'posted' && !isRev && (d.doc_type === 'GRN' || d.doc_type === 'GIN') && (d.source_type === 'manual' || d.source_type === 'installation');
    const waiting = d.status === 'submitted' && !can.approve
      ? `<section>${UI.note('blue', 'info', isMaster() ? 'Waiting for another Master Admin. You created or submitted this document, so you cannot approve it yourself.' : 'Waiting for Master Admin approval. Only the Master Admin can approve or reject a document; a Master Admin\'s own document is approved when they submit it.')}</section>` : '';
    const by = uid_ => esc(nameOf(users, uid_));
    const stamp = (at, who) => esc(fmtDate(at)) + (who ? `<br><span class="small muted">${by(who)}</span>` : '');

    const details = `<section><dl class="dl">
      ${d.doc_type !== 'GRN' ? dl(d.doc_type === 'GIN' ? 'Issued from' : 'From', esc(d.from_name)) : ''}
      ${d.doc_type !== 'GIN' ? dl(d.doc_type === 'GRN' ? 'Warehouse' : 'To', esc(d.to_name)) : ''}
      ${d.doc_type === 'GRN' ? dl('Supplier', esc(d.supplier_name)) + dl('Reference', d.supplier_ref ? code(d.supplier_ref) : '') : ''}
      ${d.doc_type === 'GIN' ? dl('Issued to', esc(d.recipient_name)) + dl('Reference', d.recipient_ref ? code(d.recipient_ref) : '') : ''}
      ${dl('Date', esc(fmtDate(d.posted_at || d.created_at)))}
      ${dl('Prepared by', by(d.created_by))}
      ${d.submitted_at ? dl('Submitted', stamp(d.submitted_at, d.submitted_by)) : ''}
      ${ap ? dl(ap.decision === 'approved' ? (ap.self_approved ? 'Self-approved by' : 'Approved by') : 'Rejected by', by(ap.decided_by) + (ap.comment ? `<br><span class="small muted">${esc(ap.comment)}</span>` : '')) : ''}
      ${d.dispatched_at ? dl('Dispatched', stamp(d.dispatched_at, d.dispatched_by)) : ''}
      ${d.posted_at ? dl(d.doc_type === 'GIN' ? 'Issued' : 'Posted', stamp(d.posted_at, d.posted_by)) : ''}
      ${d.reason ? dl('Reason', esc(d.reason).replace(/\n/g, '<br>')) : ''}
      ${x.delivery_note ? dl('Delivery note', `<button type="button" class="linkish" data-dn="${esc(x.delivery_note.id)}">${code(x.delivery_note.dn_no)}</button>`) : ''}
    </dl><p class="small muted" style="margin-top:10px;">${esc(flow)}</p></section>`;

    const hasSerial = lines.some(z => z.serial_no);
    const linesHtml = tableWrap(`<table><thead><tr><th>#</th><th>Item</th>${hasSerial ? '<th>Serial</th>' : ''}<th class="num">Requested</th>${showApproved ? '<th class="num">Approved</th>' : ''}${isMove ? '<th class="num">Sent</th><th class="num">Received</th>' : ''}<th>Note</th></tr></thead><tbody>${lines.map(l => `<tr>
        <td>${esc(l.line_no)}</td><td>${esc(l.item)}<div class="small muted">${esc(l.sku)}${l.tracking === 'serial' ? ' · serial-tracked' : ''}</div></td>
        ${hasSerial ? `<td>${esc(l.serial_no || '')}</td>` : ''}
        <td class="num">${esc(qty(l.qty_requested))} ${esc(l.unit)}</td>${showApproved ? `<td class="num">${esc(qty(l.qty_approved))}</td>` : ''}
        ${isMove ? `<td class="num">${esc(qty(l.qty_sent))}</td><td class="num">${esc(qty(l.qty_received))}${(l.transit_serials || []).length ? `<div class="small muted">In transit: ${esc(l.transit_serials.join(', '))}</div>` : ''}</td>` : ''}
        <td class="small">${esc(l.note || '')}</td></tr>`).join('')}</tbody></table>`);

    const step = (k, at, who, extra) => at ? `<div class="li"><div class="g"><span class="b">${esc(k)}</span><br><span class="small muted">${esc(fmtDate(at))}${who ? ' · ' + by(who) : ''}${extra ? ' · ' + esc(extra) : ''}</span></div></div>` : '';
    const history = `<div style="margin:0 -20px;">${step('Created', d.created_at, d.created_by)}${step('Submitted for approval', d.submitted_at, d.submitted_by)}${ap ? step(ap.decision === 'approved' ? (ap.self_approved ? 'Approved on submission' : 'Approved') : 'Rejected', ap.decided_at, ap.decided_by, ap.self_approved ? 'Self-approved by the Master Admin on submission' : ap.comment) : ''}${step('Dispatched', d.dispatched_at, d.dispatched_by)}${step(d.doc_type === 'GIN' ? 'Issued' : 'Posted', d.posted_at, d.posted_by)}</div>`
      + ((x.movements || []).length ? `<h3 style="margin-top:14px;">Stock movements created by this document</h3>${tableWrap(`<table><thead><tr><th>Document</th><th>Kind</th><th>Status</th><th>Date</th><th>By</th></tr></thead><tbody>${x.movements.map(m => `<tr><td>${esc(m.doc_no)}</td><td>${m.doc_type === 'GIN' ? 'Sent out (GIN)' : 'Received in (GRN)'}</td><td>${phaseBadge(m.status)}</td><td>${esc(m.posting_date || '')}</td><td>${esc(nameOf(users, m.posted_by))}</td></tr>`).join('')}</tbody></table>`)}` : '');

    const footer = `<button type="button" class="btn" data-print>${UI.ic('printer', 's')}Print</button>
        <div id="inv-d-actions" style="display:flex;gap:8px;flex-wrap:wrap;margin-inline-start:auto;min-height:34px;min-width:1px;">
          ${can.edit ? '<button type="button" class="btn q" data-a="edit">Edit draft</button>' : ''}
          ${can.submit ? `<button type="button" class="btn p" data-a="submit">${UI.ic('send', 's')}${isMaster() ? 'Submit and approve' : 'Submit for approval'}</button>` : ''}
          ${can.approve ? `<button type="button" class="btn p" data-a="approve">${UI.ic('check', 's')}Approve</button><button type="button" class="btn d" data-a="reject">Reject</button>` : ''}
          ${can.post && !isRev ? `<button type="button" class="btn p" data-a="post">Post ${esc(t.label)} — ${d.doc_type === 'GRN' ? 'add to stock' : 'deduct stock'}</button>` : ''}
          ${isRev && d.status === 'approved' && isMaster() ? '<button type="button" class="btn p" data-a="revpost">Post reversal</button>' : ''}
          ${canRevReq ? '<button type="button" class="btn q" data-a="revreq">Request reversal (Master)</button>' : ''}
          ${can.dispatch ? '<button type="button" class="btn p" data-a="dispatch">Dispatch</button>' : ''}
          ${can.receive ? '<button type="button" class="btn p" data-a="receive">Receive</button>' : ''}
          ${can.cancel ? '<button type="button" class="btn d" data-a="cancel">Cancel document</button>' : ''}
        </div>`;

    const dlg = dialog({
      title: d.doc_no, subHtml: esc(t.name) + ', ' + docChip(d), icon: DOC_ICON[d.doc_type] || 'file-text', wide: true, noFooter: true, drawer: true, footer,
      body: `${details}${waiting}
        <section style="padding-block:10px;"><div class="seg sm wrap" role="group"><button type="button" data-dtab="lines" aria-pressed="true">Products</button><button type="button" data-dtab="history" aria-pressed="false">History</button></div></section>
        <section id="inv-d-pane-lines">${linesHtml}</section>
        <section id="inv-d-pane-history" hidden>${history}</section>`
    });
    dlg.root.querySelectorAll('[data-dtab]').forEach(b => b.onclick = () => {
      dlg.root.querySelectorAll('[data-dtab]').forEach(z => z.setAttribute('aria-pressed', String(z === b)));
      dlg.root.querySelector('#inv-d-pane-lines').hidden = b.dataset.dtab !== 'lines';
      dlg.root.querySelector('#inv-d-pane-history').hidden = b.dataset.dtab !== 'history';
    });
    dlg.root.querySelector('[data-print]').onclick = () => printDoc(x, users);
    const reopen = async () => { await refreshDocs(d.doc_type); docDetail(id); };
    const act = {
      edit: () => { dlg.close(); docForm(d.doc_type, x).catch(toastErr); },
      submit: async () => { try { const r2 = await rpc('inv_doc_submit', { p_doc_id: id }); showToast(r2 && r2.self_approved ? 'Submitted and approved (Master Admin)' : 'Submitted for approval', 'success'); dlg.close(); reopen(); } catch (e) { toastErr(e); } },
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

  // ---------- print (an iframe, no popup). Quantities only: no prices, no amounts. ----------
  function printHtml(title, inner, foot) {
    const f = document.createElement('iframe');
    f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;';
    document.body.appendChild(f);
    const w = f.contentWindow;
    w.document.open();
    w.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>
        body{font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#111;margin:24px;}
        table{border-collapse:collapse;width:100%;margin-top:10px;} .dn-lines th,.dn-lines td{border:1px solid #999;padding:6px 8px;text-align:left;} .dn-lines th{background:#eee;}
        .dn-meta td{padding:3px 12px 3px 0;} </style></head><body>${inner}<p style="margin-top:24px;font-size:11px;color:#666;">${esc(foot)}</p></body></html>`);
    w.document.close();
    setTimeout(() => { try { w.focus(); w.print(); } finally { setTimeout(() => f.remove(), 2000); } }, 250);
  }
  function docPaperHtml(x, users) {
    const d = x.document, lines = x.lines || [], ap = x.approval, t = TYPE[d.doc_type];
    const meta = [['Number', d.doc_no], ['Status', (PH[d.phase] || PH[d.status] || [0, d.status])[1]],
      d.doc_type !== 'GRN' ? [d.doc_type === 'GIN' ? 'Issued from' : 'From', d.from_name] : null, d.doc_type !== 'GIN' ? [d.doc_type === 'GRN' ? 'Warehouse' : 'To', d.to_name] : null,
      d.doc_type === 'GRN' ? ['Supplier', [d.supplier_name, d.supplier_ref].filter(Boolean).join(' — ')] : null,
      d.doc_type === 'GIN' ? ['Issued to', [d.recipient_name, d.recipient_ref].filter(Boolean).join(' — ')] : null,
      ['Date', fmtDate(d.posted_at || d.created_at)], ['Prepared by', nameOf(users, d.created_by)], ap ? [ap.decision === 'approved' ? (ap.self_approved ? 'Self-approved by' : 'Approved by') : 'Rejected by', nameOf(users, ap.decided_by)] : null,
      d.reason ? ['Reason', d.reason] : null].filter(Boolean);
    const hasSerial = lines.some(l => l.serial_no);
    return `<h2 style="margin:0 0 10px;">${esc(t.name)} ${esc(d.doc_no)}</h2><table class="dn-meta">${meta.map(m => `<tr><td><b>${esc(m[0])}</b></td><td>${esc(m[1] || '')}</td></tr>`).join('')}</table>
      <table class="dn-lines"><thead><tr><th>#</th><th>SKU</th><th>Item</th>${hasSerial ? '<th>Serial</th>' : ''}<th style="text-align:right;">Quantity</th></tr></thead><tbody>${lines.map(l => `<tr><td>${esc(l.line_no)}</td><td>${esc(l.sku)}</td><td>${esc(l.item)}</td>${hasSerial ? `<td>${esc(l.serial_no || '')}</td>` : ''}<td style="text-align:right;">${esc(num(l.qty_approved != null ? l.qty_approved : l.qty_requested))} ${esc(l.unit || '')}</td></tr>`).join('')}</tbody></table>`;
  }
  function printDoc(x, users) { printHtml(x.document.doc_no, docPaperHtml(x, users), 'This document shows quantities only. It does not move stock.'); }

  function approveDialog(x, id, done) {
    const d = x.document, lines = x.lines || [];
    dialog({
      title: `Approve ${d.doc_no}`, okLabel: 'Approve', wide: true,
      body: note(d.doc_type === 'SR' || d.doc_type === 'ST' ? 'Approving does not move any stock. The supplying warehouse still has to dispatch it.' : 'Approving does not change stock. The document must still be posted.')
        + note('You can approve less than was requested (0 drops a line). Nothing is changed until you press Approve.')
        + tableWrap(`<table><thead><tr><th>Item</th><th style="text-align:right;">Requested</th><th style="width:120px;">Approve</th></tr></thead><tbody>${lines.map(l => `<tr><td>${esc(l.item)}${l.serial_no ? `<div style="font-size:11px;color:var(--muted);">${esc(l.serial_no)}</div>` : ''}</td><td style="text-align:right;">${esc(qty(l.qty_requested))}</td>
          <td><input class="inp" type="number" min="0" max="${esc(l.qty_requested)}" step="${l.tracking === 'serial' ? 1 : 0.001}" data-line="${esc(l.id)}" data-req="${esc(l.qty_requested)}" value="${esc(l.qty_requested)}" style="padding:8px 10px;"></td></tr>`).join('')}</tbody></table>`)
        + field('Comment (optional)', '<input class="inp" id="inv-d-comment" maxlength="300">'),
      onOk: async (root) => {
        const changed = {};
        root.querySelectorAll('[data-line]').forEach(i => { if (Number(i.value) !== Number(i.dataset.req)) changed[i.dataset.line] = Number(i.value); });
        await rpc('inv_doc_decide', { p_doc_id: id, p_decision: 'approved', p_comment: val(root, 'inv-d-comment').trim() || null, p_approved: Object.keys(changed).length ? changed : null });
        showToast('Approved', 'success'); done();
      }
    });
  }
  function rejectDialog(d, id, done) {
    dialog({ title: `Reject ${d.doc_no}`, okLabel: 'Reject', body: field('Reason (required)', '<input class="inp" id="inv-d-comment" maxlength="300">'),
      onOk: async (root) => { const c = val(root, 'inv-d-comment').trim(); if (!c) throw new Error('Give a reason for the rejection.'); await rpc('inv_doc_decide', { p_doc_id: id, p_decision: 'rejected', p_comment: c, p_approved: null }); showToast('Rejected', 'success'); done(); } });
  }
  function cancelDialog(d, id, done) {
    dialog({ title: `Cancel ${d.doc_no}`, okLabel: 'Cancel document', body: note('A cancelled document cannot be reopened. Stock is not affected.') + field('Reason (required)', '<input class="inp" id="inv-d-comment" maxlength="300">'),
      onOk: async (root) => { const c = val(root, 'inv-d-comment').trim(); if (!c) throw new Error('Give a reason.'); await rpc('inv_doc_cancel', { p_doc_id: id, p_reason: c }); showToast('Cancelled', 'success'); done(); } });
  }
  function postDialog(d, id, done) {
    const grn = d.doc_type === 'GRN';
    dialog({
      title: `Post ${d.doc_no}`, okLabel: grn ? 'Post and add stock' : 'Post and deduct stock',
      body: note(grn ? `This <b>adds</b> the approved quantities to <b>${esc(d.to_name)}</b>.` : `This <b>deducts</b> the approved quantities from <b>${esc(d.from_name)}</b> and creates a delivery note for ${esc(d.recipient_name || 'the recipient')}. Stock can never go below zero: if something is not in stock, nothing is posted.`)
        + note('Posting is recorded in the stock ledger and cannot be undone from this screen.')
        + field('Posting date (leave empty for today)', '<input class="inp" id="inv-d-date" type="date">'),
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
        + field('Reason (required)', '<input class="inp" id="inv-d-comment" maxlength="300">'),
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
            <div style="display:flex;gap:8px;align-items:center;margin-top:4px;"><input class="inp" type="number" min="0" max="${esc(max)}" step="0.001" value="${esc(max)}" style="max-width:140px;padding:8px 10px;"> <span style="font-size:13px;color:var(--muted);">of ${esc(num(max))} ${esc(l.unit)} approved</span></div></div>`;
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
            <div style="display:flex;gap:8px;align-items:center;margin-top:4px;"><input class="inp" type="number" min="0" max="${esc(rem)}" step="0.001" value="${esc(rem)}" style="max-width:140px;padding:8px 10px;"> <span style="font-size:13px;color:var(--muted);">of ${esc(num(rem))} ${esc(l.unit)} in transit</span></div></div>`;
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

  // ============================================================ Goods issue (GIN) page
  // Layout of the standalone application's Issues page (page header, "Waiting for a next step", filter pills with counts, search, table,
  // pagination, detail drawer, print), filled from inv_doc_list. Fields the list does not return (purpose, products, reference) are left out.
  const G = { f: 'all', q: '', page: 0, rows: [], users: {} };
  const GPAGE = 25;
  const GIN_GROUP = { waiting: ['draft', 'submitted'], ready: ['approved'], issued: ['posted'], other: ['rejected', 'cancelled', 'reversed'] };
  const ginIn = (d, k) => k === 'all' || (GIN_GROUP[k] || []).includes(d.status);
  const ginCount = k => G.rows.filter(d => ginIn(d, k)).length;
  const ginMatch = d => { const q = G.q.trim().toLowerCase(); return !q || [d.doc_no, d.recipient_name, d.from_name, d.delivery_note].join(' ').toLowerCase().includes(q); };
  const fmtDay = v => { const d = new Date(v); return isNaN(d) ? '' : d.toLocaleDateString(UI.lang() === 'ar' ? 'ar-u-nu-latn-ca-gregory' : 'en-GB', { day: '2-digit', month: 'short', year: 'numeric' }); };
  const WAIT_MAX = 5;
  const plural = (n, one, many, shown) => { const q = shown == null ? n : shown; return UI.t(q + ' ' + (n === 1 ? one : many), q + ' ' + ({ line: 'سطر', unit: 'وحدة' }[one] || one)); };

  function ginTable(el) {
    const R = G.rows.filter(d => ginIn(d, G.f) && ginMatch(d));
    const pages = Math.max(1, Math.ceil(R.length / GPAGE)), pg = Math.min(G.page, pages - 1), shown = R.slice(pg * GPAGE, pg * GPAGE + GPAGE);
    const box = el.querySelector('#inv-g-table');
    box.innerHTML = UI.ch('Goods issue notes') + (shown.length ? tableWrap(`<table><thead><tr><th>Number</th><th>From</th><th>Issued to</th><th>Delivery note</th><th class="num">Quantity</th><th>Responsible</th><th>Status</th><th></th></tr></thead><tbody>${shown.map(x => `<tr class="click" tabindex="0" data-row="${esc(x.id)}">
        <td><button type="button" class="linkish" data-open="${esc(x.id)}"><span class="n" dir="ltr">${esc(x.doc_no)}</span></button><br><span class="small muted">${esc(fmtDay(x.created_at))}</span></td>
        <td>${esc(x.from_name || '—')}</td><td>${esc(x.recipient_name || '—')}</td>
        <td>${x.delivery_note ? `<span class="n" dir="ltr">${esc(x.delivery_note)}</span>` : '<span class="muted">—</span>'}</td>
        <td class="num"><span class="n" dir="ltr">${esc(num(x.qty))}</span><br><span class="small muted">${esc(plural(Number(x.lines), 'line', 'lines'))}</span></td>
        <td>${esc(nameOf(G.users, x.created_by))}</td><td class="nowrap">${ginChip(x)}</td>
        <td class="end"><button type="button" class="btn sm" data-print="${esc(x.id)}">${UI.ic('printer', 's')}Print</button></td></tr>`).join('')}</tbody></table>`)
      : `<div class="cb" style="padding:18px 20px;"><span class="muted">${esc(G.rows.length ? 'No issue matches this filter.' : 'No goods issued yet.')}</span></div>`)
      + (R.length > GPAGE ? `<div class="cb" style="display:flex;gap:8px;align-items:center;justify-content:flex-end;padding:10px 20px 14px;"><span class="small muted"><span dir="ltr">${pg * GPAGE + 1}–${Math.min(R.length, pg * GPAGE + GPAGE)}</span> of <span class="n">${R.length}</span></span>
        <button type="button" class="btn sm" data-pg="-1" ${pg === 0 ? 'disabled' : ''}>Previous</button><button type="button" class="btn sm" data-pg="1" ${pg >= pages - 1 ? 'disabled' : ''}>Next</button></div>` : '');
    UI.finish(box);
    box.querySelectorAll('[data-open]').forEach(b => b.onclick = e => { e.stopPropagation(); docDetail(b.dataset.open); });
    box.querySelectorAll('tr[data-row]').forEach(tr => { tr.onclick = e => { if (!e.target.closest('button')) docDetail(tr.dataset.row); }; tr.onkeydown = e => { if (e.key === 'Enter' && e.target === tr) docDetail(tr.dataset.row); }; });
    box.querySelectorAll('[data-print]').forEach(b => b.onclick = async e => { e.stopPropagation(); try { const r = await rpc('inv_doc_get', { p_doc_id: b.dataset.print }); printDoc(r.data, r.users || {}); } catch (err) { toastErr(err); } });
    box.querySelectorAll('[data-pg]').forEach(b => b.onclick = () => { G.page = pg + Number(b.dataset.pg); ginTable(el); });
  }
  const GIN_CHIP = { draft: ['', 'Draft'], submitted: ['amber', 'Waiting for approval'], approved: ['blue', 'Approved, ready to issue'], posted: ['green', 'Issued'], rejected: ['', 'Rejected'], cancelled: ['', 'Cancelled'], reversed: ['', 'Reversed'] };
  const ginChip = d => { const x = GIN_CHIP[d.status] || ['', d.status]; return UI.chip(x[0], x[1]); };

  async function showGin() {
    const el = panelEl('inv-gin');
    el.innerHTML = '<div class="card"><div style="padding:24px;color:var(--muted);">' + UI.t('Loading…', 'جارٍ التحميل…') + '</div></div>';
    let r;
    try { r = await rpc('inv_doc_list', { p_type: 'GIN', p_status: null, p_warehouse_id: null, p_limit: 200 }) || { data: [], users: {} }; }
    catch (e) { el.innerHTML = banner() + `<div class="card"><div style="padding:24px;">${esc(e.hint === 'module_off' || /off/i.test(e.message) ? 'Documents are not available while the inventory module is off. Switch it on in Inventory Settings (isolated test environments only).' : e.message)}</div></div>`; return; }
    G.rows = r.data || []; G.users = r.users || {}; G.page = 0;
    const active = G.rows.filter(d => ['submitted', 'approved'].includes(d.status));
    el.innerHTML = UI.pageHead({ h: 'Goods issue (GIN)', p: 'Stock leaves a warehouse with a goods issue note. The Master Admin approves it, then it is issued: stock goes down once and the delivery note is created automatically.',
        acts: `<button type="button" class="btn p" id="inv-d-new">${UI.ic('plus', 's')}New goods issue</button>` }) + banner()
      + (active.length ? `<section class="card">${UI.ch('Waiting for a next step', '', 'Approve first, then issue. Stock goes down only when issued.')}${active.slice(0, WAIT_MAX).map(d => `<div class="li"><div class="g"><span class="b"><span class="n" dir="ltr">${esc(d.doc_no)}</span></span> <span class="small muted">${esc(d.from_name || '—')}, ${esc(d.recipient_name || '')}</span><br>
          <span class="small muted">${esc(plural(Number(d.lines), 'line', 'lines'))}, ${esc(plural(Number(d.qty), 'unit', 'units', num(d.qty)))}</span>
          <div class="acts"><button type="button" class="btn sm" data-open="${esc(d.id)}">Review</button></div></div><span class="end">${ginChip(d)}</span></div>`).join('')}${active.length > WAIT_MAX ? `<div class="li"><div class="g small muted">${esc(UI.t(`${active.length - WAIT_MAX} more are waiting. Use the filters below to see them.`, `${active.length - WAIT_MAX} أخرى بانتظارك. استخدم المرشحات أدناه لعرضها.`))}</div></div>` : ''}</section>` : '')
      + UI.pills(G.f, [['all', 'All issues', G.rows.length], ['waiting', 'Waiting for approval', ginCount('waiting')], ['ready', 'Ready to issue', ginCount('ready')], ['issued', 'Issued', ginCount('issued')], ['other', 'Rejected or cancelled', ginCount('other')]],
          `<label><span class="sr">Search</span><input class="inp" type="search" id="inv-g-q" value="${esc(G.q)}" placeholder="Number, issued to, delivery note" style="width:260px;max-width:100%;"></label>`)
      + '<section class="card" id="inv-g-table"></section>'
      + (G.rows.length >= 200 ? '<p class="small muted" style="margin-top:8px;">The latest 200 issue notes are shown.</p>' : '');
    ginTable(el);
    el.querySelector('#inv-d-new').onclick = () => docForm('GIN', null).catch(toastErr);
    el.querySelectorAll('.card [data-open]').forEach(b => { if (!b.closest('#inv-g-table')) b.onclick = () => docDetail(b.dataset.open); });
    el.querySelectorAll('[data-pill]').forEach(b => b.onclick = () => { G.f = b.dataset.pill; G.page = 0; el.querySelectorAll('[data-pill]').forEach(z => z.setAttribute('aria-pressed', String(z === b))); ginTable(el); });
    el.querySelector('#inv-g-q').oninput = e => { G.q = e.target.value; G.page = 0; ginTable(el); };
  }

  // ============================================================ GRN, Stock request and Stock transfer pages
  // The same layout as the GIN page above (page header, "Waiting for a next step", filter pills with counts, search, table, pagination,
  // detail drawer, print), one builder for the three types. Everything is filled from inv_doc_list; nothing is calculated or invented.
  // Standalone columns that inv_doc_list does not return (products list, purchase order, priority, required date, approval chip) are left out.
  const DP = { GRN: { f: 'all', q: '', page: 0, rows: [], users: {} }, SR: { f: 'all', q: '', page: 0, rows: [], users: {} }, ST: { f: 'all', q: '', page: 0, rows: [], users: {} } };
  const DP_PANEL = { GRN: 'inv-grn', SR: 'inv-sr', ST: 'inv-st' };
  const phaseOf = d => d.phase || d.status;
  const DP_GROUP = {
    GRN: { waiting: ['draft', 'submitted'], ready: ['approved'], done: ['posted'], other: ['rejected', 'cancelled', 'reversed'] },
    SR: { waiting: ['draft', 'submitted'], ready: ['awaiting_dispatch'], moving: ['in_transit', 'partially_received'], done: ['received'], other: ['rejected', 'cancelled', 'reversed'] },
    ST: { waiting: ['draft', 'submitted'], ready: ['awaiting_dispatch'], moving: ['in_transit', 'partially_received'], done: ['received'], other: ['rejected', 'cancelled', 'reversed'] }
  };
  const DP_NEXT = { GRN: ['submitted', 'approved'], SR: ['submitted', 'awaiting_dispatch', 'in_transit', 'partially_received'], ST: ['submitted', 'awaiting_dispatch', 'in_transit', 'partially_received'] };
  const refText = s => { const m = /^Reversal of (.+)$/.exec(String(s || '')); return m ? UI.t(s, 'عكس ' + m[1]) : String(s || ''); };
  const dpIn = (type, d, k) => k === 'all' || (DP_GROUP[type][k] || []).includes(phaseOf(d));
  const dpCount = (type, k) => DP[type].rows.filter(d => dpIn(type, d, k)).length;
  const dpMatch = (type, d) => { const q = DP[type].q.trim().toLowerCase(); return !q || [d.doc_no, d.supplier_name, d.recipient_name, d.from_name, d.to_name, d.parent_doc_no, d.delivery_note].join(' ').toLowerCase().includes(q); };
  const dpChip = (type, d) => {
    const t = UI.t, p = phaseOf(d);
    const X = {
      draft: ['', t('Draft', 'مسودة')], submitted: ['amber', t('Waiting for approval', 'بانتظار الموافقة')],
      approved: ['blue', type === 'GRN' ? t('Approved, ready to post', 'معتمد، جاهز للترحيل') : t('Approved', 'معتمد')],
      awaiting_dispatch: ['blue', t('Approved, ready to dispatch', 'معتمد، جاهز للإرسال')], in_transit: ['blue', t('In transit', 'في الطريق')],
      partially_received: ['amber', t('Partly received', 'استلام جزئي')], received: ['green', t('Received', 'تم الاستلام')], posted: ['green', t('Posted', 'مرحّل')],
      rejected: ['red', t('Rejected', 'مرفوض')], cancelled: ['', t('Cancelled', 'ملغى')], reversed: ['', t('Reversed', 'معكوس')]
    }[p] || ['', p];
    return UI.chip(X[0], X[1]);
  };
  const dpCfg = type => {
    const t = UI.t;
    if (type === 'GRN') return {
      h: t('Goods receipt (GRN)', 'استلام البضائع (GRN)'), p: t('Goods received into a warehouse. Stock goes up when the Master Admin has approved it and it is posted.', 'تُستلم البضائع في المستودع. يزيد المخزون بعد أن يعتمدها المشرف العام وتُرحَّل.'),
      newLbl: t('New goods receipt', 'سند استلام جديد'), tableH: t('Receipts', 'الإيصالات'), nextP: t('Approve first, then post. Stock goes up only when posted.', 'الاعتماد أولاً ثم الترحيل، ولا يزيد المخزون إلا عند الترحيل.'),
      pills: [['all', t('All receipts', 'كل الإيصالات')], ['waiting', t('Waiting for approval', 'بانتظار الموافقة')], ['ready', t('Ready to post', 'جاهز للترحيل')], ['done', t('Posted', 'مرحّل')], ['other', t('Rejected or cancelled', 'مرفوض أو ملغى')]],
      search: t('Number, supplier, warehouse', 'الرقم أو المورّد أو المستودع'), none: t('No deliveries received yet.', 'لم تُستلم أي شحنة بعد.'), noMatch: t('No receipt matches this filter.', 'لا يوجد إيصال يطابق هذا الفلتر.'),
      cols: [t('Received into', 'استُلم في'), t('Supplier or source', 'المورّد أو المصدر')],
      cells: x => [esc(x.to_name || '—'), x.supplier_name ? esc(x.supplier_name) : x.from_name ? `<span class="muted">${esc(t('From', 'من'))}</span> ${esc(x.from_name)}` : '<span class="muted">—</span>']
    };
    if (type === 'SR') return {
      h: t('Stock requests', 'طلبات التحويل'), p: t('One warehouse asks another for stock. Approving a request does not move stock: the supplying warehouse dispatches it, then the requesting warehouse receives it.', 'يطلب مستودع مخزوناً من مستودع آخر. موافقة الطلب لا تحرّك المخزون: يرسله المستودع المورِّد ثم يستلمه المستودع الطالب.'),
      newLbl: t('New stock request', 'طلب تحويل جديد'), tableH: t('Requests', 'الطلبات'), nextP: t('Approve, dispatch, then receive. Stock leaves the source on dispatch and arrives on receipt.', 'الموافقة ثم الإرسال ثم الاستلام. يخرج المخزون من المصدر عند الإرسال ويصل عند الاستلام.'),
      pills: [['all', t('All requests', 'كل الطلبات')], ['waiting', t('Waiting for approval', 'بانتظار الموافقة')], ['ready', t('Ready to dispatch', 'جاهز للإرسال')], ['moving', t('In transit', 'في الطريق')], ['done', t('Received', 'تم الاستلام')], ['other', t('Rejected or cancelled', 'مرفوض أو ملغى')]],
      search: t('Number, warehouse', 'الرقم أو المستودع'), none: t('No transfer requests yet.', 'لا توجد طلبات تحويل بعد.'), noMatch: t('No request matches this filter.', 'لا يوجد طلب يطابق هذا الفلتر.'),
      cols: [t('Requested by', 'مقدّم الطلب'), t('Asked from', 'مطلوب من')],
      cells: x => [esc(x.to_name || '—'), esc(x.from_name || '—')]
    };
    return {
      h: t('Stock transfers', 'تحويلات المخزون'), p: t('Stock moves from one warehouse to another: approve, dispatch (in transit, still counted), then the receiving warehouse receives it. No delivery note is made for internal transfers.', 'ينتقل المخزون من مستودع إلى آخر: موافقة ثم إرسال (في الطريق ومحسوب) ثم يستلمه المستودع المستقبل. لا يُنشأ إشعار تسليم للتحويلات الداخلية.'),
      newLbl: t('New stock transfer', 'تحويل جديد'), tableH: t('Transfers', 'التحويلات'), nextP: t('Approve, dispatch, then receive. Stock leaves the source on dispatch and arrives on receipt.', 'الموافقة ثم الإرسال ثم الاستلام. يخرج المخزون من المصدر عند الإرسال ويصل عند الاستلام.'),
      pills: [['all', t('All transfers', 'كل التحويلات')], ['waiting', t('Waiting for approval', 'بانتظار الموافقة')], ['ready', t('Ready to dispatch', 'جاهز للإرسال')], ['moving', t('In transit', 'في الطريق')], ['done', t('Received', 'تم الاستلام')], ['other', t('Rejected or cancelled', 'مرفوض أو ملغى')]],
      search: t('Number, warehouse, request', 'الرقم أو المستودع أو الطلب'), none: t('No stock transfers yet.', 'لا توجد تحويلات بعد.'), noMatch: t('No transfer matches this filter.', 'لا يوجد تحويل يطابق هذا الفلتر.'),
      cols: [t('From', 'من'), t('To', 'إلى')],
      cells: x => [esc(x.from_name || '—'), esc(x.to_name || '—')]
    };
  };

  function dpTable(type, el) {
    const S = DP[type], C = dpCfg(type);
    const R = S.rows.filter(d => dpIn(type, d, S.f) && dpMatch(type, d));
    const pages = Math.max(1, Math.ceil(R.length / GPAGE)), pg = Math.min(S.page, pages - 1), shown = R.slice(pg * GPAGE, pg * GPAGE + GPAGE);
    const box = el.querySelector('#inv-dp-table');
    box.innerHTML = UI.ch(C.tableH) + (shown.length ? tableWrap(`<table><thead><tr><th>${esc(UI.t('Number', 'الرقم'))}</th><th>${esc(C.cols[0])}</th><th>${esc(C.cols[1])}</th><th class="num">${esc(UI.t('Quantity', 'الكمية'))}</th><th>${esc(UI.t('Responsible', 'المسؤول'))}</th><th>${esc(UI.t('Status', 'الحالة'))}</th><th></th></tr></thead><tbody>${shown.map(x => { const c = C.cells(x); return `<tr class="click" tabindex="0" data-row="${esc(x.id)}">
        <td><button type="button" class="linkish" data-open="${esc(x.id)}"><span class="n" dir="ltr">${esc(x.doc_no)}</span></button><br><span class="small muted">${esc(fmtDay(x.created_at))}${x.parent_doc_no ? ` · <span dir="auto">${esc(refText(x.parent_doc_no))}</span>` : ''}</span></td>
        <td>${c[0]}</td><td>${c[1]}</td>
        <td class="num"><span class="n" dir="ltr">${esc(num(x.qty))}</span><br><span class="small muted">${esc(plural(Number(x.lines), 'line', 'lines'))}</span></td>
        <td>${esc(nameOf(S.users, x.created_by))}</td><td class="nowrap">${dpChip(type, x)}</td>
        <td class="end"><button type="button" class="btn sm" data-print="${esc(x.id)}">${UI.ic('printer', 's')}${esc(UI.t('Print', 'طباعة'))}</button></td></tr>`; }).join('')}</tbody></table>`)
      : `<div class="cb" style="padding:18px 20px;"><span class="muted">${esc(S.rows.length ? C.noMatch : C.none)}</span></div>`)
      + (R.length > GPAGE ? `<div class="cb" style="display:flex;gap:8px;align-items:center;justify-content:flex-end;padding:10px 20px 14px;"><span class="small muted"><span dir="ltr">${pg * GPAGE + 1}–${Math.min(R.length, pg * GPAGE + GPAGE)}</span> ${esc(UI.t('of', 'من'))} <span class="n">${R.length}</span></span>
        <button type="button" class="btn sm" data-pg="-1" ${pg === 0 ? 'disabled' : ''}>${esc(UI.t('Previous', 'السابق'))}</button><button type="button" class="btn sm" data-pg="1" ${pg >= pages - 1 ? 'disabled' : ''}>${esc(UI.t('Next', 'التالي'))}</button></div>` : '');
    UI.finish(box);
    box.querySelectorAll('[data-open]').forEach(b => b.onclick = e => { e.stopPropagation(); docDetail(b.dataset.open); });
    box.querySelectorAll('tr[data-row]').forEach(tr => { tr.onclick = e => { if (!e.target.closest('button')) docDetail(tr.dataset.row); }; tr.onkeydown = e => { if (e.key === 'Enter' && e.target === tr) docDetail(tr.dataset.row); }; });
    box.querySelectorAll('[data-print]').forEach(b => b.onclick = async e => { e.stopPropagation(); try { const r = await rpc('inv_doc_get', { p_doc_id: b.dataset.print }); printDoc(r.data, r.users || {}); } catch (err) { toastErr(err); } });
    box.querySelectorAll('[data-pg]').forEach(b => b.onclick = () => { S.page = pg + Number(b.dataset.pg); dpTable(type, el); });
  }

  async function showDocPage(type) {
    const el = panelEl(DP_PANEL[type]), S = DP[type];
    el.innerHTML = '<div class="card"><div style="padding:24px;color:var(--muted);">' + UI.t('Loading…', 'جارٍ التحميل…') + '</div></div>';
    let r;
    try { r = await rpc('inv_doc_list', { p_type: type, p_status: null, p_warehouse_id: null, p_limit: 200 }) || { data: [], users: {} }; }
    catch (e) { el.innerHTML = banner() + `<div class="card"><div style="padding:24px;">${esc(e.hint === 'module_off' || /off/i.test(e.message) ? UI.t('Documents are not available while the inventory module is off. Switch it on in Inventory Settings (isolated test environments only).', 'المستندات غير متاحة أثناء توقف وحدة المخزون. شغّلها من إعدادات المخزون (بيئات الاختبار المعزولة فقط).') : e.message)}</div></div>`; return; }
    S.rows = r.data || []; S.users = r.users || {}; S.page = 0;
    const C = dpCfg(type), active = S.rows.filter(d => DP_NEXT[type].includes(phaseOf(d)));
    const sub = x => type === 'GRN' ? `${esc(x.from_name ? x.from_name + ' → ' : '')}${esc(x.to_name || '—')}${x.supplier_name ? ', ' + esc(x.supplier_name) : ''}` : `${esc(x.from_name || '—')} → ${esc(x.to_name || '—')}`;
    el.innerHTML = UI.pageHead({ h: C.h, p: C.p, acts: `<button type="button" class="btn p" id="inv-d-new">${UI.ic('plus', 's')}${esc(C.newLbl)}</button>` }) + banner()
      + (active.length ? `<section class="card">${UI.ch(UI.t('Waiting for a next step', 'بانتظار الخطوة التالية'), '', C.nextP)}${active.slice(0, WAIT_MAX).map(d => `<div class="li"><div class="g"><span class="b"><span class="n" dir="ltr">${esc(d.doc_no)}</span></span> <span class="small muted">${sub(d)}</span><br>
          <span class="small muted">${esc(plural(Number(d.lines), 'line', 'lines'))}, ${esc(plural(Number(d.qty), 'unit', 'units', num(d.qty)))}</span>
          <div class="acts"><button type="button" class="btn sm" data-open="${esc(d.id)}">${esc(UI.t('Review', 'مراجعة'))}</button></div></div><span class="end">${dpChip(type, d)}</span></div>`).join('')}${active.length > WAIT_MAX ? `<div class="li"><div class="g small muted">${esc(UI.t(`${active.length - WAIT_MAX} more are waiting. Use the filters below to see them.`, `${active.length - WAIT_MAX} أخرى بانتظارك. استخدم المرشحات أدناه لعرضها.`))}</div></div>` : ''}</section>` : '')
      + UI.pills(S.f, C.pills.map(p => [p[0], p[1], p[0] === 'all' ? S.rows.length : dpCount(type, p[0])]),
          `<label><span class="sr">${esc(UI.t('Search', 'بحث'))}</span><input class="inp" type="search" id="inv-dp-q" value="${esc(S.q)}" placeholder="${esc(C.search)}" style="width:260px;max-width:100%;"></label>`)
      + '<section class="card" id="inv-dp-table"></section>'
      + (S.rows.length >= 200 ? `<p class="small muted" style="margin-top:8px;">${esc(UI.t('The latest 200 documents are shown.', 'تُعرض آخر 200 مستند.'))}</p>` : '');
    dpTable(type, el);
    el.querySelector('#inv-d-new').onclick = () => docForm(type, null).catch(toastErr);
    el.querySelectorAll('.card [data-open]').forEach(b => { if (!b.closest('#inv-dp-table')) b.onclick = () => docDetail(b.dataset.open); });
    el.querySelectorAll('[data-pill]').forEach(b => b.onclick = () => { S.f = b.dataset.pill; S.page = 0; el.querySelectorAll('[data-pill]').forEach(z => z.setAttribute('aria-pressed', String(z === b))); dpTable(type, el); });
    el.querySelector('#inv-dp-q').oninput = e => { S.q = e.target.value; S.page = 0; dpTable(type, el); };
  }

  // ============================================================ Stock ledger page
  // Every movement of one warehouse, newest first (inv_ledger, read only). The ledger returns no warehouse name per line, so the page
  // shows one warehouse at a time; the filters are warehouse, item and how many lines.
  const LG = { wh: '', item: '', limit: 100, chosen: false };
  async function showLedger() {
    const el = panelEl('inv-ledger'), t = UI.t;
    el.innerHTML = '<div class="card"><div style="padding:24px;color:var(--muted);">' + t('Loading…', 'جارٍ التحميل…') + '</div></div>';
    const head1 = UI.pageHead({ h: t('Stock ledger', 'سجل المخزون'), p: t('Every movement, newest first. Corrections are new lines, never edits.', 'كل حركة، الأحدث أولاً. التصحيح سطر جديد وليس تعديلاً.') });
    if (moduleState() === 'off') { el.innerHTML = head1 + banner(); return; }
    let whs, items;
    try { [whs, items] = await Promise.all([rpc('inv_list_warehouses'), rpc('inv_list_items')]); } catch (e) { el.innerHTML = head1 + banner() + `<div class="card"><div style="padding:24px;">${esc(e.message)}</div></div>`; return; }
    whs = (whs || []).filter(w => w.is_active && w.stock_enabled); items = (items || []).filter(i => i.is_active && i.stock_enabled).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    if (!whs.length) { el.innerHTML = head1 + banner() + `<div class="card"><div class="cb" style="padding:20px;">${UI.note('blue', 'warehouse', t('No warehouse with stock handling is available to you.', 'لا يوجد مستودع يتعامل مع المخزون متاح لك.'))}</div></div>`; return; }
    if (!whs.some(w => String(w.id) === String(LG.wh))) { LG.wh = String(whs[0].id); LG.chosen = false; }
    // Until the user picks a warehouse, open the one that moved most recently (the first warehouse alone can be empty).
    if (!LG.chosen) {
      try {
        const latest = await Promise.all(whs.slice(0, 40).map(async w => { try { const x = await rpc('inv_ledger', { p_warehouse_id: Number(w.id), p_item_id: null, p_limit: 1 }); const row = x && x.data && x.data[0]; return row ? { id: String(w.id), at: String(row.posted_at || ''), n: Number(row.id || 0) } : null; } catch (_) { return null; } }));
        const best = latest.filter(Boolean).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : b.n - a.n))[0];
        if (best) LG.wh = best.id;
      } catch (_) { /* keep the first warehouse */ }
      LG.chosen = true;
    }
    if (LG.item && !items.some(i => String(i.id) === String(LG.item))) LG.item = '';
    let r;
    try { r = await rpc('inv_ledger', { p_warehouse_id: Number(LG.wh), p_item_id: LG.item || null, p_limit: LG.limit }) || { data: [], users: {} }; }
    catch (e) { r = null; var err = e.message; }
    const rows = (r && r.data) || [], users = (r && r.users) || {};
    const sel = (id, label, optsHtml) => `<label class="small muted" style="display:inline-flex;align-items:center;gap:6px;"><span>${esc(label)}</span><select class="sel" id="${id}" style="min-width:150px;max-width:240px;">${optsHtml}</select></label>`;
    const o = (v, txt, cur) => `<option value="${esc(v)}"${String(v) === String(cur) ? ' selected' : ''}>${esc(txt)}</option>`;
    const filters = `<div style="display:flex;gap:12px;flex-wrap:wrap;align-items:center;">`
      + sel('inv-lg-wh', t('Warehouse', 'المستودع'), whs.map(w => o(w.id, w.name, LG.wh)).join(''))
      + sel('inv-lg-item', t('Item', 'الصنف'), o('', t('All items', 'كل الأصناف'), LG.item) + items.map(i => o(i.id, i.name + ' (' + i.sku + ')', LG.item)).join(''))
      + sel('inv-lg-limit', t('Show', 'عرض'), [50, 100, 200, 500].map(n => o(n, t('Last ' + n, 'آخر ' + n), LG.limit)).join('')) + '</div>';
    el.innerHTML = head1 + banner() + `<section class="card">${UI.ch(t('Stock ledger', 'سجل المخزون'), filters, t('Every movement, newest first', 'كل حركة، الأحدث أولاً'))}
      ${err ? `<div class="cb" style="padding:18px 20px;"><span class="muted">${esc(err)}</span></div>` : rows.length ? tableWrap(`<table><thead><tr><th>${esc(t('When', 'الوقت'))}</th><th>${esc(t('Item', 'الصنف'))}</th><th class="num">${esc(t('Change', 'التغيير'))}</th><th class="num">${esc(t('Balance after', 'الرصيد بعدها'))}</th><th>${esc(t('Stock', 'المخزون'))}</th><th>${esc(t('Document', 'المستند'))}</th><th>${esc(t('By', 'بواسطة'))}</th></tr></thead><tbody>${rows.map(x => `<tr>
        <td class="small muted nowrap">${esc(fmtDate(x.posted_at))}</td>
        <td><b class="b">${esc(x.item)}</b><br><span class="small muted">${esc(x.sku || '')}${x.serial_no ? ` · <span class="n" dir="ltr">${esc(x.serial_no)}</span>` : ''}</span></td>
        <td class="num"><span class="b ${Number(x.qty_change) < 0 ? '' : 'green'}" dir="ltr">${Number(x.qty_change) > 0 ? '+' : ''}${esc(num(x.qty_change))}</span></td>
        <td class="num"><span class="n" dir="ltr">${esc(num(x.balance_after))}</span></td>
        <td>${x.bucket === 'in_transit' ? UI.chip('blue', t('In transit', 'في الطريق')) : UI.chip('', t('Available', 'المتاح'))}</td>
        <td><span class="n" dir="ltr">${esc(x.doc_no)}</span></td><td class="small">${esc(nameOf(users, x.actor) || '—')}</td></tr>`).join('')}</tbody></table>`)
        : `<div class="cb" style="padding:18px 20px;"><span class="muted">${esc(LG.item ? t('No movement matches these filters.', 'لا توجد حركة تطابق هذه المرشحات.') : t('No stock has moved yet.', 'لم تتحرك أي كمية بعد.'))}</span></div>`}
      ${rows.length >= LG.limit ? `<div class="cb" style="padding:8px 20px 14px;"><span class="small muted">${esc(t('The latest ' + LG.limit + ' movements are shown. Raise the limit to see more.', 'تُعرض آخر ' + LG.limit + ' حركة. ارفع الحد لعرض المزيد.'))}</span></div>` : ''}</section>`;
    UI.finish(el);
    el.querySelector('#inv-lg-wh').onchange = e => { LG.wh = e.target.value; LG.chosen = true; showLedger(); };
    el.querySelector('#inv-lg-item').onchange = e => { LG.item = e.target.value; showLedger(); };
    el.querySelector('#inv-lg-limit').onchange = e => { LG.limit = Number(e.target.value); showLedger(); };
  }

  // ============================================================ Delivery Notes
  async function showDn() {
    const el = panelEl('inv-dn');
    el.innerHTML = '<div class="card"><div style="padding:24px;color:var(--muted);">Loading…</div></div>';
    let rows;
    try { rows = (await rpc('inv_dn_list', { p_limit: 100 })) || []; }
    catch (e) { el.innerHTML = banner() + `<div class="card"><div style="padding:24px;">${esc(e.message)}</div></div>`; return; }
    el.innerHTML = top('inv-dn') + `<div class="card">${head('Delivery notes')}
      <div style="padding:12px 24px;">${note('A delivery note is created automatically when an external GIN is posted. It lists what left the warehouse and who received it, shows no prices, and never changes stock. Internal transfers do not create delivery notes.')}</div>
      ${rows.length ? tableWrap(`<table><thead><tr><th>Delivery note</th><th>GIN</th><th>From</th><th>Recipient</th><th>Date</th><th>Lines</th><th></th></tr></thead><tbody>${rows.map(n => `<tr>
        <td><b>${esc(n.dn_no)}</b></td><td>${esc(n.gin_no)}</td><td>${esc(n.from_warehouse_name)}</td><td>${esc(n.recipient_name || '')}</td><td>${esc(n.posting_date || '')}</td><td>${esc(n.lines)}</td>
        <td style="text-align:right;"><button class="btn q sm" data-dn="${esc(n.id)}">Open</button></td></tr>`).join('')}</tbody></table>`) : empty('No delivery notes yet.')}</div>`;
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
      body: `<div id="inv-dn-print">${dnHtml(n, users)}</div><div style="margin-top:16px;"><button type="button" class="btn p sm" id="inv-dn-printbtn">Print</button></div>` });
    dlg.root.querySelector('#inv-dn-printbtn').onclick = () => printHtml(n.dn_no, dnHtml(n, users), 'This document shows quantities only. It does not move stock.');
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
    changed_after_posting: 'The installation report was changed after stock was posted. Stock was not changed again; review it manually.',
    product_not_mapped: 'A product on this booking is not set up as an inventory item. Add it on the Items page (or switch its automatic deduction off), then retry.',
    units_missing: 'The installation report does not list every unit of the booking. Nothing was deducted; the installer or an admin can complete the report, then retry.',
    unit_not_on_booking: 'The installation report lists a unit that is not on this booking. Nothing was deducted.'
  };
  const RECON_AR = {
    serial_missing: 'لا يوجد رقم تسلسلي للوحدة المركّبة في تقرير التركيب.',
    serial_duplicate: 'يتكرر الرقم التسلسلي نفسه أكثر من مرة.',
    units_incomplete: 'الحجز يشمل وحدات أكثر من الأرقام التسلسلية المؤكدة.',
    warehouse_unresolved: 'لا يوجد مستودع مخزون واحد معيّن للفني، لذا مستودع المصدر غير معروف. اخترْه أدناه.',
    warehouse_not_stock: 'المستودع المختار غير مفعّل لإدارة المخزون.',
    serial_unknown: 'هذا الرقم التسلسلي غير معروف في المخزون.',
    serial_not_available: 'هذا الرقم التسلسلي غير متوفر في المستودع.',
    changed_after_posting: 'تغيّر تقرير التركيب بعد ترحيل المخزون. لم يتغير المخزون مرة أخرى؛ راجعه يدوياً.',
    product_not_mapped: 'أحد منتجات هذا الحجز غير معرّف كصنف في المخزون. أضفه في صفحة الأصناف (أو أوقف خصمه التلقائي) ثم أعد المحاولة.',
    units_missing: 'تقرير التركيب لا يذكر كل وحدات الحجز. لم يُخصم شيء؛ يمكن للفني أو المدير استكمال التقرير ثم إعادة المحاولة.',
    unit_not_on_booking: 'يذكر تقرير التركيب وحدة ليست ضمن هذا الحجز. لم يُخصم شيء.'
  };
  const reconText = code => RECON_TEXT[code] ? UI.t(RECON_TEXT[code], RECON_AR[code] || RECON_TEXT[code]) : code;
  const R = { status: 'open' };
  async function showRecon() {
    const el = panelEl('inv-recon');
    el.innerHTML = '<div class="card"><div style="padding:24px;color:var(--muted);">Loading…</div></div>';
    let rows;
    try { rows = (await rpc('inv_recon_list', { p_status: R.status || null, p_limit: 100 })) || []; }
    catch (e) { el.innerHTML = banner() + `<div class="card"><div style="padding:24px;">${esc(e.message)}</div></div>`; return; }
    const master = isMaster();
    let waiting = [];
    try { waiting = (await rpc('inv_installations_unprocessed', { p_limit: 50 })) || []; } catch (_) { waiting = []; }
    const waitingHtml = waiting.length ? `<section class="card" style="margin-bottom:14px;"><div class="ch"><h2>${esc(UI.t('Installations waiting for processing', 'تركيبات بانتظار المعالجة'))}</h2></div>
      <div style="padding:6px 24px 0;" class="small muted">${esc(UI.t('Installed bookings with a submitted installation report whose stock has not been processed yet. Processing creates one approved stock issue, or a record below if something is missing. Older installations are never processed automatically.', 'حجوزات مركّبة لها تقرير تركيب مُرسل ولم يُعالج مخزونها بعد. تنشئ المعالجة إذن صرف واحداً معتمداً أو سجلاً أدناه إن نقص شيء. التركيبات القديمة لا تُعالج تلقائياً.'))}</div>
      ${tableWrap(`<table><thead><tr><th>${esc(UI.t('Installed', 'تاريخ التركيب'))}</th><th>${esc(UI.t('Booking', 'الحجز'))}</th><th>${esc(UI.t('Installer', 'الفني'))}</th><th>${esc(UI.t('Products', 'المنتجات'))}</th><th></th></tr></thead><tbody>${waiting.map(w => `<tr><td style="white-space:nowrap;">${esc(fmtDate(w.installed_at))}</td><td><b>${esc(w.booking_reference || '')}</b></td><td>${esc(w.installer_name || '')}</td><td style="font-size:12px;">${esc(w.products || '')}</td><td style="text-align:end;"><button class="btn p sm" data-process="${esc(w.booking_id)}">${esc(UI.t('Process now', 'عالج الآن'))}</button></td></tr>`).join('')}</tbody></table>`)}</section>` : '';
    el.innerHTML = top('inv-recon') + waitingHtml + `<div class="card">${head('Pending reconciliation')}
      <div style="padding:14px 24px 0;">
        ${note('When an installation is completed but its stock cannot be deducted (for example no serial number, unknown warehouse or not in stock), the installation itself is never blocked. A record appears here instead, and stock is deducted only after you fix the cause and retry. Stock never goes below zero.')}
        <div class="filter-bar" style="margin-bottom:10px;"><select id="inv-r-status" aria-label="Filter by status">${opts([{ v: 'open', t: 'Open' }, { v: 'resolved', t: 'Resolved' }, { v: 'dismissed', t: 'Dismissed' }, { v: '', t: 'All' }], R.status)}</select></div>
      </div>
      ${rows.length ? tableWrap(`<table><thead><tr><th>Opened</th><th>Booking</th><th>Installer</th><th>Warehouse</th><th>Units</th><th>Problem</th><th>Status</th><th></th></tr></thead><tbody>${rows.map(r => `<tr>
        <td style="white-space:nowrap;">${esc(fmtDate(r.opened_at))}</td><td><b>${esc(r.booking_reference || '')}</b></td><td>${esc(r.installer_name || '')}</td><td>${esc(r.warehouse_name || '—')}</td>
        <td style="font-size:12px;">${(r.units || []).map(u => esc((u.model || '') + (u.serial_no ? ' · ' + u.serial_no : ''))).join('<br>') || '—'}</td>
        <td style="font-size:12px;max-width:320px;">${esc(reconText(r.reason_code))}${r.detail ? `<div style="color:var(--muted);">${esc(r.detail)}</div>` : ''}<div style="color:var(--muted);">Attempts: ${esc(r.attempts)}</div></td>
        <td>${r.status === 'open' ? badge('Open', 'status-in_progress') : r.status === 'resolved' ? badge('Resolved', 'status-completed') : badge('Dismissed', 'status-cancelled')}${r.resolution ? `<div style="font-size:11px;color:var(--muted);">${esc(r.resolution)}</div>` : ''}</td>
        <td style="white-space:nowrap;text-align:right;">${r.status === 'open' ? `<button class="btn p sm" data-retry="${esc(r.id)}">Retry</button>${master ? ` <button class="btn q sm" data-dismiss="${esc(r.id)}">Dismiss</button>` : ''}` : ''}</td></tr>`).join('')}</tbody></table>`)
        : empty(R.status === 'open' ? 'Nothing is waiting. Every installation has been posted or nothing has been recorded.' : 'No records.')}</div>`;
    el.querySelector('#inv-r-status').onchange = e => { R.status = e.target.value; showRecon(); };
    const byId = id => rows.find(r => r.id === id);
    el.querySelectorAll('[data-retry]').forEach(b => b.onclick = () => retryDialog(byId(b.dataset.retry)).catch(toastErr));
    el.querySelectorAll('[data-process]').forEach(b => b.onclick = () => processDialog(waiting.find(w => String(w.booking_id) === b.dataset.process)).catch(toastErr));
    el.querySelectorAll('[data-dismiss]').forEach(b => b.onclick = () => dismissDialog(byId(b.dataset.dismiss)));
  }
  async function retryDialog(r) {
    const whs = await stockWarehouses(true);
    dialog({
      title: `Retry installation stock — ${r.booking_reference || ''}`, okLabel: 'Retry posting',
      body: note(esc(reconText(r.reason_code))) + note('Fix the cause first (receive the stock, correct the serial number, assign the warehouse), then retry. The same posting reference is used, so a retry can never deduct stock twice.')
        + field('Source warehouse', `<select class="sel" id="inv-r-wh">${opts([{ v: '', t: '— use the installer’s assigned warehouse —' }, ...whs.map(w => ({ v: w.id, t: whLabel(w) }))], r.warehouse_id == null ? '' : r.warehouse_id)}</select>`)
        + (r.reason_code === 'units_incomplete' ? '<label style="text-transform:none;font-weight:500;display:block;margin-top:8px;"><input type="checkbox" id="inv-r-partial"> Post only the units whose serial numbers are confirmed (I confirm the smaller quantity)</label>' : ''),
      onOk: async (root) => {
        const wh = val(root, 'inv-r-wh');
        const part = root.querySelector('#inv-r-partial');
        const res = await rpc('inv_recon_retry', { p_recon_id: r.id, p_warehouse_id: wh ? parseInt(wh, 10) : null, p_accept_partial: !!(part && part.checked) });
        if (res && res.status === 'posted') showToast(`Posted${res.gin_doc_no ? ' (' + res.gin_doc_no + ')' : ''}`, 'success');
        else showToast('Still pending: ' + ((res && (reconText(res.reason))) || 'see the record'), 'error');
        await showRecon(); window.Inventory.refreshBadge();
      }
    });
  }
  async function processDialog(w) {
    if (!w) return;
    const whs = await stockWarehouses(true);
    dialog({
      title: UI.t('Process installation stock — ', 'معالجة مخزون التركيب — ') + (w.booking_reference || ''), okLabel: UI.t('Process', 'معالجة'),
      body: note(UI.t('This looks at the submitted installation report and the booking, then deducts the installed units from the source warehouse in one approved stock issue. If a product, serial number, warehouse or stock is missing, a record is opened instead and nothing is deducted. It can never deduct twice.', 'يفحص هذا تقرير التركيب المُرسل والحجز ثم يخصم الوحدات المركّبة من مستودع المصدر في إذن صرف معتمد واحد. إن نقص منتج أو رقم تسلسلي أو مستودع أو مخزون يُفتح سجل ولا يُخصم شيء. لا يمكن أن يخصم مرتين.'))
        + field(UI.t('Source warehouse', 'مستودع المصدر'), `<select class="sel" id="inv-p-wh">${opts([{ v: '', t: UI.t('— the booking\'s source or the installer\'s warehouse —', '— مصدر الحجز أو مستودع الفني —') }, ...whs.map(x => ({ v: x.id, t: whLabel(x) }))], w.source_warehouse_id == null ? '' : w.source_warehouse_id)}</select>`),
      onOk: async (root) => {
        const wh = val(root, 'inv-p-wh');
        const res = await rpc('inv_installation_process', { p_booking: w.booking_id, p_warehouse: wh ? parseInt(wh, 10) : null });
        if (res && res.status === 'posted') showToast(UI.t('Posted', 'تم الترحيل') + (res.gin_doc_no ? ' (' + res.gin_doc_no + ')' : ''), 'success');
        else showToast(UI.t('Not posted: ', 'لم يُرحَّل: ') + ((res && reconText(res.reason)) || UI.t('see the reconciliation record', 'راجع سجل التسوية')), 'error');
        await showRecon(); window.Inventory.refreshBadge();
      }
    });
  }
  function dismissDialog(r) {
    dialog({ title: `Dismiss — ${r.booking_reference || ''}`, okLabel: 'Dismiss',
      body: note('Closing a record without posting stock is for the Master Admin only. The physical difference then has to be handled outside inventory. The reason is kept.') + field('Reason (required)', '<input class="inp" id="inv-r-reason" maxlength="300">'),
      onOk: async (root) => { const c = val(root, 'inv-r-reason').trim(); if (!c) throw new Error('Give a reason.'); await rpc('inv_recon_dismiss', { p_recon_id: r.id, p_reason: c }); showToast('Dismissed', 'success'); await showRecon(); window.Inventory.refreshBadge(); } });
  }

  window.Inventory.newGrn = (pre) => docForm('GRN', null, pre).catch(toastErr);   // used by Items > Add product > Receive stock (GRN)
  window.Inventory.register({ 'inv-docs': () => showDocs(), 'inv-grn': () => showDocPage('GRN'), 'inv-gin': showGin, 'inv-sr': () => showDocPage('SR'), 'inv-st': () => showDocPage('ST'), 'inv-ledger': showLedger, 'inv-dn': showDn, 'inv-recon': showRecon });
})();
