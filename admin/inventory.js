// ============================================================
// admin/inventory.js — Inventory & Warehouse Management section of the admin dashboard.
// Warehouse management, warehouse managers, permissions, item configuration, stock view (with the movement
// ledger) and settings. The document screens (GRN, GIN, requests, transfers, delivery notes, reconciliation)
// live in admin/inventory-docs.js and register themselves through Inventory.register().
//
// Every call goes through the public.inv_* RPC wrappers (migrations v145, v146, v148, v149, v150). The wrappers derive
// the actor from the signed-in session on the server; nothing here sends a user id or a role, and the
// inventory tables are not reachable from the browser. Hiding a menu item here is only convenience:
// the database refuses everything the caller is not allowed to do.
//
// Uses the dashboard's globals: dbAdmin, showToast.
// Panels: panel-inv-warehouses, -products, -managers, -access, -stock, -settings (empty divs in dashboard.html).
// ============================================================
(function () {
  const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // Warehouses are generic (v151): there is no Main / Sub / Van type any more. Kept as a no-op so older callers still work.
  const kindLabel = () => '';
  const ITEM_KIND = { product: 'Product', spare_part: 'Spare part', filter: 'Filter', consumable: 'Consumable' };
  const SCOPE_LABEL = { all: 'All warehouses', assigned: 'Assigned warehouses only', none: 'No access' };
  const ACTION_LABEL = {
    'warehouse.view': 'View warehouses', 'warehouse.manage': 'Create / edit warehouses', 'route.manage': 'Configure transfer connections', 'warehouse.assign': 'Assign users to warehouses',
    'role.assign': 'Assign the Warehouse Manager role', 'item.manage': 'Configure inventory items', 'settings.manage': 'Inventory settings',
    'permission.manage': 'Change these permissions', 'audit.view': 'View the audit log', 'inventory.view': 'View stock balances',
    'grn.create': 'GRN: create', 'grn.submit': 'GRN: submit', 'grn.approve': 'GRN: approve', 'grn.post': 'GRN: post',
    'gin.create': 'GIN: create', 'gin.submit': 'GIN: submit', 'gin.approve': 'GIN: approve', 'gin.post': 'GIN: post',
    'request.create': 'Stock request: create', 'request.approve': 'Stock request: approve',
    'transfer.approve': 'Transfer: approve', 'delivery_note.view': 'View delivery notes',
    'transfer.prepare': 'Transfer: prepare', 'transfer.dispatch': 'Transfer: dispatch', 'transfer.receive': 'Transfer: receive',
    'reconciliation.resolve': 'Resolve reconciliation'
  };
  const fmtDate = s => { if (!s) return ''; const d = new Date(s); return isNaN(d) ? '' : d.toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }); };
  const num = n => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 3 });

  const S = { acc: null, loaded: false, lastPanel: null };

  async function rpc(fn, args) {
    const { data, error } = await dbAdmin.rpc(fn, args || {});
    if (error) { const e = new Error(error.message || 'Request failed'); e.hint = error.hint; throw e; }
    return data;
  }
  const toastErr = e => showToast(e && e.message ? e.message : 'Something went wrong', 'error');
  const isMaster = () => !!(S.acc && S.acc.role === 'master_admin');
  const moduleState = () => (S.acc && S.acc.module_state) || 'off';

  // ---------- access -----------------------------------------------------------
  // Called once after sign-in. Never throws: if the RPC is missing (migrations not applied on this
  // database) or the caller has no inventory role, the section simply stays hidden.
  async function loadAccess() {
    window.INV_ACCESS = { visible: false, master: false };
    try {
      const acc = await rpc('inv_my_access');
      S.acc = acc || null;
      const role = acc && acc.role;
      const master = role === 'master_admin';
      const manager = role === 'warehouse_manager';
      window.INV_ACCESS = { visible: master || (manager && acc.module_state !== 'off'), master, role, module_state: acc && acc.module_state };
    } catch (e) { /* module not installed or not signed in as an inventory user: stay hidden */ }
    setTimeout(() => { if (window.Inventory && window.Inventory.refreshBadge) window.Inventory.refreshBadge(); }, 0);
    return window.INV_ACCESS;
  }

  // ---------- small UI kit -----------------------------------------------------
  const UI = window.InvUI;
  function banner() {
    const st = moduleState();
    const T = UI.t;
    const txt = st === 'off' ? T('The inventory module is <b>OFF</b>. You can configure warehouses, people and items; stock cannot be viewed or posted until it is switched on in Inventory Settings.', 'وحدة المخزون <b>متوقفة</b>. يمكنك إعداد المستودعات والأشخاص والأصناف، ولا يمكن عرض المخزون أو ترحيله حتى يُشغَّل من إعدادات المخزون.')
      : st === 'read_only' ? T('The inventory module is <b>READ-ONLY</b>: stock can be viewed, not posted.', 'وحدة المخزون <b>للقراءة فقط</b>: يمكن عرض المخزون ولا يمكن ترحيله.')
      : T('The inventory module is <b>ON</b>.', 'وحدة المخزون <b>تعمل</b>.');
    return `<div style="margin-bottom:14px">${UI.note(st === 'on' ? 'green' : 'amber', st === 'on' ? 'circle-check' : 'info', txt)}</div>`;
  }
  const badge = (text, cls) => UI.chip(/completed|posted|approved|received|success/.test(cls) ? 'green' : /cancel|reject|fail/.test(cls) ? 'red' : /pending|submitted|partial/.test(cls) ? 'amber' : /installed|progress|transit|dispatch/.test(cls) ? 'blue' : '', text);
  const empty = (msg) => `<div class="cb" style="padding:20px;"><span class="muted">${esc(msg)}</span></div>`;
  const field = (label, html, hint) => `<div class="f"><span>${esc(label)}</span>${html}${hint ? `<span class="muted small">${esc(hint)}</span>` : ''}</div>`;
  const reasonField = () => field('Reason (required, kept in the audit log)', '<input class="inp" id="inv-m-reason" maxlength="300" placeholder="Why are you making this change?">');
  const opts = (list, sel) => list.map(o => `<option value="${esc(o.v)}"${String(o.v) === String(sel) ? ' selected' : ''}>${esc(o.t)}</option>`).join('');

  // One reusable dialog. onOk(root) returns a promise; the dialog stays open if it rejects.
  function dialog({ title, sub, subHtml, icon, footer, body, okLabel, onOk, wide, noFooter, drawer }) {
    return UI.overlay({ title, sub, subHtml, icon, footer, body, okLabel, onOk, wide, noFooter, drawer: drawer !== undefined ? drawer : !!(wide && noFooter), onError: toastErr });
  }
  const val = (root, id) => { const el = root.querySelector('#' + id); return el ? el.value : ''; };
  function needReason(root) {
    const r = val(root, 'inv-m-reason').trim();
    if (!r) throw new Error('Give a reason.');
    return r;
  }
  const TITLES = {
    'inv-overview': ['Overview', 'Stock, movements and what is waiting for you.'],
    'inv-warehouses': ['Warehouses', 'Create warehouses, choose which ones hold stock, and set the connections stock can move along.'],
    'inv-products': ['Inventory items', 'The items that can be stocked, with their unit and serial tracking.'],
    'inv-managers': ['Warehouse Managers', 'Accounts that hold the Warehouse Manager role.'],
    'inv-access': ['User warehouse access', 'Which warehouses each person can work in, and what they may do.'],
    'inv-stock': ['Warehouse stock', 'What each warehouse holds, and every stock movement.'],
    'inv-docs': ['GRN, GIN and transfers', 'Goods received, goods issued, stock requests and transfers.'],
    'inv-grn': ['Goods receipt (GRN)', 'Goods received into a warehouse. Stock goes up when a second person has approved it and it is posted.'],
    'inv-gin': ['Goods issue (GIN)', 'Stock leaves a warehouse with a goods issue note.'],
    'inv-sr': ['Stock requests', 'One warehouse asks another for stock. The supplying warehouse dispatches it and the requesting warehouse receives it.'],
    'inv-st': ['Stock transfers', 'Move stock from one warehouse to another, through transit.'],
    'inv-dn': ['Delivery notes', 'Created automatically when an external GIN is posted.'],
    'inv-recon': ['Pending reconciliation', 'Installations whose stock could not be deducted automatically.'],
    'inv-settings': ['Inventory settings', 'Module state, and the audit log of every change.']
  };
  function top(key, tiles, acts) { const x = TITLES[key] || ['Inventory', '']; return UI.pageHead({ h: x[0], p: x[1], acts }) + banner() + (tiles ? UI.tiles(tiles) : ''); }
  const panelEl = name => document.getElementById('panel-' + name);

  function head(title, rightHtml) { return UI.ch(title, rightHtml || ''); }
  const tableWrap = html => `<div class="tw">${html}</div>`;

  // ---------- 1. Warehouses -----------------------------------------------------
  const W = { rows: [], routes: [], q: '', view: (() => { try { return sessionStorage.getItem('inv-wh-view') === 'list' ? 'list' : 'tree'; } catch (e) { return 'tree'; } })(), sel: null, tab: 'stock', det: null };
  async function showWarehouses() {
    const el = panelEl('inv-warehouses');
    el.innerHTML = '<div class="card"><div style="padding:24px;color:var(--muted);">Loading…</div></div>';
    try { [W.rows, W.routes] = await Promise.all([rpc('inv_list_warehouses'), rpc('inv_list_routes')]); W.rows = W.rows || []; W.routes = W.routes || []; } catch (e) { el.innerHTML = `<div class="card"><div style="padding:24px;">${esc(e.message)}</div></div>`; return; }
    renderWarehouses();
  }
  function renderWarehouses() {
    const el = panelEl('inv-warehouses');
    const master = isMaster();
    const q = W.q.trim().toLowerCase();
    const rows = W.rows.filter(w => !q || (w.name + ' ' + (w.code || '')).toLowerCase().includes(q));
    const acts = `<div class="seg" role="group" aria-label="View"><button type="button" data-view="tree" aria-pressed="${W.view === 'tree'}">Tree</button><button type="button" data-view="list" aria-pressed="${W.view === 'list'}">List</button></div>` + (master && W.view === 'tree' ? '<button class="btn p" id="inv-wh-new">' + UI.ic('plus', 's') + 'New warehouse</button>' : '');
    el.innerHTML = top('inv-warehouses', [{ l: 'Warehouses', v: W.rows.length, s: 'visible to you', i: 'building-2' }, { l: 'Active', v: W.rows.filter(w => w.is_active).length, s: 'in use', i: 'circle-check' }, { l: 'Stock handling on', v: W.rows.filter(w => w.stock_enabled).length, s: 'hold stock', i: 'package-check' }, { l: 'Connections on', v: W.routes.filter(r => r.enabled).length, s: 'of ' + W.routes.length, i: 'cable' }], acts) + (W.view === 'tree' ? treeHtml(rows) : `<div class="card">${head('Warehouses', master ? '<button class="btn p sm" id="inv-wh-new">+ New warehouse</button>' : '')}
      <div style="padding:16px 24px 0;">
        <div class="filter-bar" style="margin-bottom:12px;"><input id="inv-wh-q" placeholder="Search warehouses" value="${esc(W.q)}" style="min-width:220px;"></div>
      </div>
      ${rows.length ? tableWrap(`<table><thead><tr><th>Name</th><th>Code</th><th>Status</th><th>Stock handling</th><th>Managers</th><th></th></tr></thead><tbody>${rows.map(w => `<tr>
        <td><b>${esc(w.name)}</b></td><td>${esc(w.code || '')}</td>
        <td>${w.is_active ? badge('Active', 'status-completed') : badge('Inactive', 'status-cancelled')}</td>
        <td>${w.stock_enabled ? badge('Enabled', 'status-installed') : badge('Off', 'status-pending')}</td>
        <td>${esc(w.assignments)}</td>
        <td style="white-space:nowrap;text-align:right;">
          <button class="btn q sm" data-act="view" data-id="${w.id}">View</button>
          ${master ? `<button class="btn q sm" data-act="edit" data-id="${w.id}">Edit</button>
          <button class="btn q sm" data-act="stock" data-id="${w.id}">${w.stock_enabled ? 'Stock off' : 'Stock on'}</button>
          <button class="btn ${w.is_active ? 'd' : ''} sm" data-act="active" data-id="${w.id}">${w.is_active ? 'Deactivate' : 'Activate'}</button>` : ''}
        </td></tr>`).join('')}</tbody></table>`) : empty(W.rows.length ? 'No warehouse matches your search.' : 'No warehouses are visible to you.')}
    </div>`) + `
    <div class="card" style="margin-top:20px;" id="inv-routes-card">${head('Transfer connections', master ? '<button class="btn p sm" id="inv-rt-new">+ New connection</button>' : '')}
      <div style="padding:12px 24px;font-size:13px;color:var(--muted);">A Stock Request or Stock Transfer can only run from one warehouse to another along a connection that is <b>switched on</b> here. A connection works in one direction only (sender → receiver). Receiving stock that is already in transit is never blocked. No connection exists until the Master Admin creates it.</div>
      ${W.routes.length ? tableWrap(`<table><thead><tr><th>From (sends)</th><th>To (receives)</th><th>Status</th><th>Reason</th>${master ? '<th></th>' : ''}</tr></thead><tbody>${W.routes.map(r => `<tr>
        <td><b>${esc(r.from_name)}</b></td><td><b>${esc(r.to_name)}</b></td><td>${r.enabled ? badge('On', 'status-completed') : badge('Off', 'status-cancelled')}</td><td style="font-size:12px;">${esc(r.reason || '')}</td>
        ${master ? `<td style="text-align:right;white-space:nowrap;"><button class="btn ${r.enabled ? 'd' : ''} sm" data-rt="${esc(r.id)}">${r.enabled ? 'Switch off' : 'Switch on'}</button></td>` : ''}</tr>`).join('')}</tbody></table>`) : empty('No transfer connections have been set up yet.')}
    </div>`;
    el.querySelector('#inv-wh-q').oninput = e => { W.q = e.target.value; const pos = e.target.selectionStart; renderWarehouses(); const i = el.querySelector('#inv-wh-q'); i.focus(); i.setSelectionRange(pos, pos); };
    const nw = el.querySelector('#inv-wh-new'); if (nw) nw.onclick = () => warehouseForm(null);
    const rn = el.querySelector('#inv-rt-new'); if (rn) rn.onclick = () => routeForm();
    el.querySelectorAll('[data-rt]').forEach(b => b.onclick = () => {
      const r = W.routes.find(x => String(x.id) === b.dataset.rt); if (!r) return; const to = !r.enabled;
      dialog({ title: `${to ? 'Switch on' : 'Switch off'}: ${r.from_name} → ${r.to_name}`, okLabel: to ? 'Switch on' : 'Switch off',
        body: `<p style="font-size:14px;margin-bottom:14px;">${to ? 'Transfers and requests can run along this connection again.' : 'New transfers and requests along this connection are refused, and approved ones cannot be dispatched until it is switched on again. Stock already in transit can still be received.'}</p>` + reasonField(),
        onOk: async (root) => { await rpc('inv_set_route', { p_from: r.from_warehouse_id, p_to: r.to_warehouse_id, p_enabled: to, p_reason: needReason(root) }); showToast('Connection ' + (to ? 'switched on' : 'switched off'), 'success'); await showWarehouses(); } });
    });
    wireActs(el);
    el.querySelectorAll('[data-view]').forEach(b => b.onclick = () => { W.view = b.dataset.view; try { sessionStorage.setItem('inv-wh-view', W.view); } catch (e) { /* private mode */ } renderWarehouses(); });
    if (W.view === 'tree') {
      el.querySelectorAll('[data-wh]').forEach(b => b.onclick = () => { W.sel = b.dataset.wh; W.tab = 'stock'; el.querySelectorAll('[data-wh]').forEach(x => x.setAttribute('aria-pressed', String(x === b))); loadWhDetail(); });
      loadWhDetail();
    }
  }
  function wireActs(root) {
    root.querySelectorAll('[data-act]').forEach(b => b.onclick = () => {
      const w = W.rows.find(x => String(x.id) === b.dataset.id); if (!w) return;
      ({ view: () => warehouseDetail(w.id), edit: () => warehouseForm(w), stock: () => toggleStock(w), active: () => toggleActive(w) })[b.dataset.act]();
    });
  }

  // Master / detail layout of the standalone Warehouses page: the list on the left, the selected warehouse on the right.
  function treeHtml(rows) {
    if (!W.sel || !W.rows.some(w => String(w.id) === String(W.sel))) W.sel = (rows[0] || W.rows[0] || {}).id;
    const items = rows.map(w => `<button type="button" class="k" data-wh="${esc(w.id)}" aria-pressed="${String(w.id) === String(W.sel)}">${UI.ic('warehouse', 's')}<span><span class="b">${esc(w.name)}</span><br><span class="small muted">${w.is_active ? esc(w.code || (w.stock_enabled ? 'Stock handling on' : 'Stock handling off')) : 'Inactive'}</span></span>${Number(w.assignments) ? `<span class="cnt">${esc(w.assignments)}</span>` : ''}</button>`).join('');
    return `<div class="grid g2r"><nav class="card tree" style="padding:10px;align-self:start;max-height:74vh;overflow:auto;" aria-label="Warehouses"><div style="padding:0 2px 8px;"><input id="inv-wh-q" class="inp" type="search" placeholder="Search warehouses" value="${esc(W.q)}" style="width:100%;"></div>${items || empty('No warehouse matches your search.')}</nav><div class="stack" id="inv-wh-detail">${W.rows.length ? '' : `<div class="card">${empty('No warehouses are visible to you.')}</div>`}</div></div>`;
  }
  async function loadWhDetail() {
    const box = panelEl('inv-warehouses').querySelector('#inv-wh-detail'); if (!box || W.sel == null) return;
    const id = W.sel;
    box.innerHTML = '<div class="card"><div class="cb" style="padding:20px;"><span class="muted">Loading…</span></div></div>';
    let d, stock = null, serr = '';
    try { d = await rpc('inv_warehouse_detail', { p_id: id }); } catch (e) { box.innerHTML = `<div class="card">${empty(e.message)}</div>`; return; }
    try { stock = (await rpc('inv_stock', { p_warehouse_id: parseInt(id, 10) })) || []; } catch (e) { serr = e.hint === 'module_off' || /off/i.test(e.message) ? 'Stock is not available while the inventory module is off.' : e.message; }
    if (String(id) !== String(W.sel)) return;
    W.det = { d, stock, serr }; renderWhDetail();
  }
  function renderWhDetail() {
    const box = panelEl('inv-warehouses').querySelector('#inv-wh-detail'); if (!box || !W.det) return;
    const { d, stock, serr } = W.det; const w = d.warehouse, st = d.stock || {}; const master = isMaster();
    const fig = (l, v) => `<div><dt>${esc(l)}</dt><dd><b>${v}</b></dd></div>`;
    const people = (d.assignments || []).filter(a => !a.ended_at).length;
    const tabs = [['stock', 'Stock'], ['people', 'People'], ['details', 'Details']];
    let body;
    if (W.tab === 'people') {
      const who = a => a.user ? `<b class="b">${esc(a.user.name || a.user.email)}</b><br><span class="small muted">${esc(a.user.email || '')}</span>` : esc(a.user_id);
      body = `<div class="ch"><h2>People assigned to this warehouse</h2></div>` + ((d.assignments || []).length ? tableWrap(`<table><thead><tr><th>User</th><th>Since</th><th>Status</th><th>Reason</th></tr></thead><tbody>${d.assignments.map(a => `<tr><td>${who(a)}</td><td class="small">${esc(fmtDate(a.assigned_at))}</td><td>${a.ended_at ? UI.chip('', 'Ended ' + fmtDate(a.ended_at)) : UI.chip('green', 'Current')}</td><td class="small">${esc(a.reason || '')}</td></tr>`).join('')}</tbody></table>`) : empty('Nobody is assigned to this warehouse.'));
    } else if (W.tab === 'details') {
      body = `<div class="ch"><h2>Details</h2></div><div class="cb"><dl class="dl"><dt>Code</dt><dd>${esc(w.code || '—')}</dd><dt>Status</dt><dd>${w.is_active ? 'Active' : 'Inactive'}</dd><dt>Stock handling</dt><dd>${w.stock_enabled ? 'Enabled' : 'Off'}</dd><dt>Created</dt><dd>${esc(fmtDate(w.created_at))}</dd><dt>Stock history</dt><dd>${w.has_history ? 'Has stock history (cannot be deleted)' : 'None'}</dd></dl></div>`;
    } else {
      body = `<div class="ch"><h2>Stock at this warehouse</h2>${stock ? `<p>${stock.length} line${stock.length === 1 ? '' : 's'}</p>` : ''}</div>` + (serr ? `<div class="cb" style="padding:16px 20px;">${UI.note('blue', 'info', esc(serr))}</div>` : stock.length ? tableWrap(`<table><thead><tr><th>Item</th><th>SKU</th><th>Bucket</th><th class="num">Quantity</th></tr></thead><tbody>${stock.map(r => `<tr><td><b class="b">${esc(r.item)}</b></td><td class="small muted">${esc(r.sku)}</td><td>${r.bucket === 'in_transit' ? UI.chip('blue', 'In transit') : UI.chip('green', 'Available')}</td><td class="num">${esc(num(r.on_hand))}</td></tr>`).join('')}</tbody></table>`) : empty('No stock recorded at this warehouse.'));
    }
    box.innerHTML = `<section class="card"><div class="ch" style="align-items:flex-start;"><div><h2 style="font-size:19px;">${esc(w.name)} ${w.is_active ? '' : UI.chip('', 'Inactive')}</h2><p>${esc(w.code || '')}${w.code ? ', ' : ''}${w.stock_enabled ? 'stock handling on' : 'stock handling off'}</p></div><div class="x">${master ? `<button class="btn sm" data-act="edit" data-id="${esc(w.id)}">${UI.ic('pencil', 's')}Edit</button><button class="btn sm" data-act="stock" data-id="${esc(w.id)}">${w.stock_enabled ? 'Stock off' : 'Stock on'}</button><button class="btn sm ${w.is_active ? 'd' : ''}" data-act="active" data-id="${esc(w.id)}">${w.is_active ? 'Deactivate' : 'Activate'}</button>` : ''}</div></div><dl class="strip">${fig('People assigned', esc(people))}${fig('Available', esc(num(st.available)))}${fig('In transit', esc(num(st.in_transit)))}${fig('Stock lines', esc(st.lines || 0))}</dl><div class="cb" style="padding-top:10px;"><div class="seg sm" role="group">${tabs.map(x => `<button type="button" data-tab="${x[0]}" aria-pressed="${W.tab === x[0]}">${x[1]}</button>`).join('')}</div></div></section><section class="card">${body}</section>`;
    wireActs(box);
    box.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => { W.tab = b.dataset.tab; renderWhDetail(); });
  }
  function routeForm() {
    const act = W.rows.filter(w => w.is_active && w.stock_enabled).map(w => ({ v: w.id, t: w.name }));
    dialog({ title: 'New transfer connection', okLabel: 'Switch on',
      body: (act.length < 2 ? '<div style="font-size:13px;color:#9A3412;margin-bottom:12px;">At least two active, stock-enabled warehouses are needed.</div>' : '')
        + field('From (sends the stock)', `<select class="sel" id="inv-r-from">${opts(act, '')}</select>`)
        + field('To (receives the stock)', `<select class="sel" id="inv-r-to">${opts(act, act[1] ? act[1].v : '')}</select>`, 'One direction only. Create the opposite connection separately if stock may also move back.')
        + reasonField(),
      onOk: async (root) => { await rpc('inv_set_route', { p_from: parseInt(val(root, 'inv-r-from'), 10), p_to: parseInt(val(root, 'inv-r-to'), 10), p_enabled: true, p_reason: needReason(root) }); showToast('Connection created', 'success'); await showWarehouses(); } });
  }
  function warehouseForm(w) {
    const editing = !!w;
    dialog({
      title: editing ? `Edit warehouse — ${w.name}` : 'New warehouse', okLabel: editing ? 'Save changes' : 'Create warehouse',
      body: field('Name', `<input class="inp" id="inv-f-name" maxlength="60" value="${esc(w ? w.name : '')}">`, 'The name is also what the invoice warehouse list shows. Old invoices keep the name they were saved with.')
        + field('Code (optional)', `<input class="inp" id="inv-f-code" maxlength="20" value="${esc(w ? (w.code || '') : '')}">`)
        + (editing ? '' : field('Stock handling', '<label style="text-transform:none;font-weight:500;"><input type="checkbox" id="inv-f-stock"> Enable stock handling</label>'))
        + reasonField(),
      onOk: async (root) => {
        const reason = needReason(root);
        if (editing) await rpc('inv_edit_warehouse', { p_id: w.id, p_name: val(root, 'inv-f-name'), p_kind: null, p_parent_id: null, p_code: val(root, 'inv-f-code'), p_reason: reason });
        else await rpc('inv_create_warehouse', { p_name: val(root, 'inv-f-name'), p_kind: null, p_parent_id: null, p_code: val(root, 'inv-f-code'), p_stock_enabled: !!root.querySelector('#inv-f-stock').checked, p_reason: reason });
        showToast(editing ? 'Warehouse updated' : 'Warehouse created', 'success');
        await showWarehouses();
      }
    });
  }
  function toggleActive(w) {
    const to = !w.is_active;
    dialog({
      title: `${to ? 'Activate' : 'Deactivate'} ${w.name}`, okLabel: to ? 'Activate' : 'Deactivate',
      body: `<p style="font-size:14px;margin-bottom:14px;">${to ? 'The warehouse becomes usable again.' : 'Deactivating also switches stock handling off. A warehouse that still holds stock (or units in transit), or has open documents, cannot be deactivated. Nothing is deleted and history is kept.'}</p>` + reasonField(),
      onOk: async (root) => { await rpc('inv_set_warehouse_active', { p_id: w.id, p_active: to, p_reason: needReason(root) }); showToast('Warehouse ' + (to ? 'activated' : 'deactivated'), 'success'); await showWarehouses(); }
    });
  }
  function toggleStock(w) {
    const to = !w.stock_enabled;
    dialog({
      title: `Stock handling — ${w.name}`, okLabel: to ? 'Enable' : 'Disable',
      body: `<p style="font-size:14px;margin-bottom:14px;">${to ? 'Enable stock handling for this warehouse. It must be active.' : 'Disable stock handling. Not possible while the warehouse holds stock.'}</p>` + reasonField(),
      onOk: async (root) => { await rpc('inv_set_warehouse_stock', { p_id: w.id, p_enabled: to, p_reason: needReason(root) }); showToast('Stock handling ' + (to ? 'enabled' : 'disabled'), 'success'); await showWarehouses(); }
    });
  }
  async function warehouseDetail(id) {
    let d;
    try { d = await rpc('inv_warehouse_detail', { p_id: id }); } catch (e) { toastErr(e); return; }
    const w = d.warehouse, st = d.stock || {};
    const who = a => a.user ? `${esc(a.user.name || a.user.email)}<div style="font-size:12px;color:var(--muted);">${esc(a.user.email || '')}</div>` : esc(a.user_id);
    dialog({
      title: w.name, wide: true, noFooter: true,
      body: `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:16px;font-size:13px;">
        <div><div style="color:var(--muted)">Code</div><b>${esc(w.code || '—')}</b></div>
        <div><div style="color:var(--muted)">Status</div><b>${w.is_active ? 'Active' : 'Inactive'}</b></div>
        <div><div style="color:var(--muted)">Stock handling</div><b>${w.stock_enabled ? 'Enabled' : 'Off'}</b></div>
        <div><div style="color:var(--muted)">Created</div><b>${esc(fmtDate(w.created_at))}</b></div></div>
        <div style="font-size:13px;margin-bottom:16px;"><b>Stock:</b> ${esc(st.lines || 0)} line(s) · available ${esc(num(st.available))} · in transit ${esc(num(st.in_transit))}${w.has_history ? ' · has stock history (cannot be deleted)' : ''}</div>
        <div style="font-weight:600;margin-bottom:6px;">People assigned to this warehouse</div>
        ${(d.assignments || []).length ? tableWrap(`<table><thead><tr><th>User</th><th>Since</th><th>Status</th><th>Reason</th></tr></thead><tbody>${d.assignments.map(a => `<tr><td>${who(a)}</td><td>${esc(fmtDate(a.assigned_at))}</td><td>${a.ended_at ? badge('Ended ' + fmtDate(a.ended_at), 'status-cancelled') : badge('Active', 'status-completed')}</td><td style="font-size:12px;">${esc(a.reason || '')}${a.end_reason ? '<br>Ended: ' + esc(a.end_reason) : ''}</td></tr>`).join('')}</tbody></table>`) : '<div style="font-size:13px;color:var(--muted);">Nobody is assigned.</div>'}`
    });
  }

  // ---------- 2. Product / item configuration ----------------------------------
  async function showProducts() {
    const el = panelEl('inv-products');
    el.innerHTML = '<div class="card"><div style="padding:24px;color:var(--muted);">Loading…</div></div>';
    let items;
    try { items = await rpc('inv_list_items') || []; } catch (e) { el.innerHTML = `<div class="card"><div style="padding:24px;">${esc(e.message)}</div></div>`; return; }
    const master = isMaster();
    el.innerHTML = top('inv-products', [{ l: 'Items', v: items.length, s: 'configured', i: 'package' }, { l: 'Active', v: items.filter(i => i.is_active).length, s: 'in use', i: 'circle-check' }, { l: 'Serial tracked', v: items.filter(i => i.tracking === 'serial').length, s: 'one serial per unit', i: 'scan-line' }, { l: 'Stock handling on', v: items.filter(i => i.stock_enabled).length, s: 'hold stock', i: 'package-check' }]) + `<div class="card">${head('Inventory items', master ? '<button class="btn p sm" id="inv-it-map">+ Map H2O product</button><button class="btn q sm" id="inv-it-other">+ Other item</button>' : '')}
      <div style="padding:12px 24px;font-size:13px;color:var(--muted);">Items reuse the existing H2O product list — prices, warranty and invoicing stay in the Products page and are not copied here.</div>
      ${items.length ? tableWrap(`<table><thead><tr><th>SKU</th><th>Name</th><th>H2O product</th><th>Type</th><th>Unit</th><th>Serial tracking</th><th>Stock</th><th>On hand</th><th>Status</th><th></th></tr></thead><tbody>${items.map(i => `<tr>
        <td><b>${esc(i.sku)}</b></td><td>${esc(i.name)}</td><td>${esc(i.product_name || '—')}</td><td>${esc(ITEM_KIND[i.kind] || i.kind)}</td><td>${esc(i.unit)}</td>
        <td>${i.tracking === 'serial' ? 'Serial' : 'None'}</td><td>${i.stock_enabled ? badge('Enabled', 'status-installed') : badge('Off', 'status-pending')}</td>
        <td>${esc(num(i.on_hand))}</td><td>${i.is_active ? badge('Active', 'status-completed') : badge('Inactive', 'status-cancelled')}</td>
        <td style="white-space:nowrap;text-align:right;">${master ? `<button class="btn q sm" data-edit="${esc(i.id)}">Edit</button>
          <button class="btn ${i.is_active ? 'd' : ''} sm" data-active="${esc(i.id)}">${i.is_active ? 'Deactivate' : 'Activate'}</button>` : ''}</td></tr>`).join('')}</tbody></table>`) : empty('No items are configured yet.' + (master ? ' Use “Map H2O product” to add one.' : ''))}
    </div>`;
    const byId = id => items.find(i => i.id === id);
    el.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => itemEdit(byId(b.dataset.edit)));
    el.querySelectorAll('[data-active]').forEach(b => b.onclick = () => itemActive(byId(b.dataset.active)));
    const m = el.querySelector('#inv-it-map'); if (m) m.onclick = itemMap;
    const o = el.querySelector('#inv-it-other'); if (o) o.onclick = itemOther;
  }
  const unitField = (v) => field('Unit of measurement', `<input class="inp" id="inv-i-unit" maxlength="20" value="${esc(v || 'pcs')}">`);
  const trackField = (v) => field('Serial tracking', `<select class="sel" id="inv-i-track">${opts([{ v: 'none', t: 'No serial numbers' }, { v: 'serial', t: 'Every unit has a serial number' }], v || 'none')}</select>`, 'Serial numbers are never invented: serial-tracked stock needs real serials when it is received or used.');
  async function itemMap() {
    let list;
    try { list = await rpc('inv_unmapped_products') || []; } catch (e) { toastErr(e); return; }
    if (!list.length) { showToast('Every H2O product is already mapped.'); return; }
    dialog({
      title: 'Map an H2O product', okLabel: 'Map product',
      body: field('H2O product', `<select class="sel" id="inv-i-prod">${opts(list.map(p => ({ v: p.id, t: p.name })), list[0].id)}</select>`)
        + field('SKU / inventory code', '<input class="inp" id="inv-i-sku" maxlength="40">')
        + field('Inventory name', `<input class="inp" id="inv-i-name" maxlength="120" value="${esc(list[0].name)}">`)
        + unitField('pcs') + trackField(list[0].is_serialized ? 'serial' : 'none') + reasonField(),
      onOk: async (root) => {
        const reason = needReason(root);
        await rpc('inv_save_item', { p_product_model_id: val(root, 'inv-i-prod'), p_kind: 'product', p_sku: val(root, 'inv-i-sku'), p_name: val(root, 'inv-i-name'), p_unit: val(root, 'inv-i-unit'), p_tracking: val(root, 'inv-i-track'), p_auto_install_deduct: null, p_reason: reason });
        showToast('Product mapped', 'success'); await showProducts();
      }
    }).root.querySelector('#inv-i-prod').onchange = (e) => {
      const p = list.find(x => x.id === e.target.value); if (!p) return;
      const r = e.target.closest('.dialog');
      r.querySelector('#inv-i-name').value = p.name; r.querySelector('#inv-i-track').value = p.is_serialized ? 'serial' : 'none';
    };
  }
  function itemOther() {
    dialog({
      title: 'Add another inventory item', okLabel: 'Add item',
      body: field('Kind', `<select class="sel" id="inv-i-kind">${opts([{ v: 'spare_part', t: 'Spare part' }, { v: 'filter', t: 'Filter' }, { v: 'consumable', t: 'Consumable' }], 'spare_part')}</select>`)
        + field('SKU / inventory code', '<input class="inp" id="inv-i-sku" maxlength="40">') + field('Name', '<input class="inp" id="inv-i-name" maxlength="120">')
        + unitField('pcs') + trackField('none') + reasonField(),
      onOk: async (root) => {
        const reason = needReason(root);
        await rpc('inv_save_item', { p_product_model_id: null, p_kind: val(root, 'inv-i-kind'), p_sku: val(root, 'inv-i-sku'), p_name: val(root, 'inv-i-name'), p_unit: val(root, 'inv-i-unit'), p_tracking: val(root, 'inv-i-track'), p_auto_install_deduct: null, p_reason: reason });
        showToast('Item added', 'success'); await showProducts();
      }
    });
  }
  function itemEdit(i) {
    const lock = i.has_history ? ' disabled' : '';
    dialog({
      title: `Edit item — ${i.sku}`, okLabel: 'Save changes',
      body: (i.has_history ? '<div style="font-size:12px;color:var(--muted);margin-bottom:12px;">This item has stock history, so its SKU, unit and serial tracking are locked. The name can still change.</div>' : '')
        + field('Name', `<input class="inp" id="inv-i-name" maxlength="120" value="${esc(i.name)}">`)
        + field('SKU / inventory code', `<input class="inp" id="inv-i-sku" maxlength="40" value="${esc(i.sku)}"${lock}>`)
        + field('Unit', `<input class="inp" id="inv-i-unit" maxlength="20" value="${esc(i.unit)}"${lock}>`)
        + field('Serial tracking', `<select class="sel" id="inv-i-track"${lock}>${opts([{ v: 'none', t: 'No serial numbers' }, { v: 'serial', t: 'Every unit has a serial number' }], i.tracking)}</select>`)
        + field('Stock handling', `<select class="sel" id="inv-i-stock">${opts([{ v: 'true', t: 'Enabled' }, { v: 'false', t: 'Off (cannot be posted)' }], String(i.stock_enabled))}</select>`, 'Cannot be switched off while the item has stock.')
        + reasonField(),
      onOk: async (root) => {
        const reason = needReason(root);
        const diff = (id, old) => { const v = val(root, id); return v !== String(old) ? v : null; };
        await rpc('inv_update_item', { p_item_id: i.id, p_name: diff('inv-i-name', i.name), p_unit: i.has_history ? null : diff('inv-i-unit', i.unit), p_sku: i.has_history ? null : diff('inv-i-sku', i.sku),
          p_tracking: i.has_history ? null : diff('inv-i-track', i.tracking), p_stock_enabled: (val(root, 'inv-i-stock') === 'true') !== i.stock_enabled ? val(root, 'inv-i-stock') === 'true' : null, p_reason: reason });
        showToast('Item updated', 'success'); await showProducts();
      }
    });
  }
  function itemActive(i) {
    const to = !i.is_active;
    dialog({ title: `${to ? 'Activate' : 'Deactivate'} ${i.sku}`, okLabel: to ? 'Activate' : 'Deactivate', body: reasonField(),
      onOk: async (root) => { await rpc('inv_set_item_active', { p_item_id: i.id, p_active: to, p_reason: needReason(root) }); showToast('Item ' + (to ? 'activated' : 'deactivated'), 'success'); await showProducts(); } });
  }

  // ---------- 3. Warehouse managers ---------------------------------------------
  async function showManagers() {
    const el = panelEl('inv-managers');
    el.innerHTML = '<div class="card"><div style="padding:24px;color:var(--muted);">Loading…</div></div>';
    let cands, asg;
    try { [cands, asg] = await Promise.all([rpc('inv_list_candidates'), rpc('inv_list_assignments')]); } catch (e) { el.innerHTML = `<div class="card"><div style="padding:24px;">${esc(e.message)}</div></div>`; return; }
    cands = cands || []; asg = asg || { roles: [], warehouses: [] };
    const activeRole = new Set((asg.roles || []).filter(r => !r.ended_at && r.role === 'warehouse_manager').map(r => r.user_id));
    const whCount = {}; (asg.warehouses || []).filter(a => !a.ended_at).forEach(a => { whCount[a.user_id] = (whCount[a.user_id] || 0) + 1; });
    el.innerHTML = top('inv-managers', [{ l: 'Warehouse Managers', v: activeRole.size, s: 'hold the role', i: 'users' }, { l: 'Eligible accounts', v: cands.length, s: 'admin or staff', i: 'user-plus' }]) + `<div class="card">${head('Warehouse Managers')}
      <div style="padding:12px 24px;font-size:13px;color:var(--muted);">Any active admin or staff account can be made a Warehouse Manager. The role alone gives no warehouse access: assign warehouses under “User Warehouse Access”. Technicians are not given inventory ownership.</div>
      ${cands.length ? tableWrap(`<table><thead><tr><th>User</th><th>Account type</th><th>Warehouse Manager</th><th>Warehouses</th><th></th></tr></thead><tbody>${cands.map(c => { const on = activeRole.has(c.id); return `<tr>
        <td><b>${esc(c.name || c.email)}</b><div style="font-size:12px;color:var(--muted);">${esc(c.email || '')}</div></td><td>${esc(c.type === 'admin' ? 'Admin' : 'Staff')}</td>
        <td>${on ? badge('Active', 'status-completed') : badge('Not assigned', 'status-pending')}</td><td>${on ? esc(whCount[c.id] || 0) : '—'}</td>
        <td style="text-align:right;"><button class="btn ${on ? 'd' : 'p'} sm" data-user="${esc(c.id)}" data-on="${on ? '1' : ''}">${on ? 'Remove role' : 'Make Warehouse Manager'}</button></td></tr>`; }).join('')}</tbody></table>`) : empty('No eligible admin or staff accounts found.')}
    </div>
    <div class="card" style="margin-top:20px;">${head('Role history')}
      ${(asg.roles || []).length ? tableWrap(`<table><thead><tr><th>User</th><th>Assigned</th><th>By</th><th>Reason</th><th>Status</th></tr></thead><tbody>${asg.roles.map(r => `<tr>
        <td>${esc(r.user ? (r.user.name || r.user.email) : r.user_id)}</td><td>${esc(fmtDate(r.assigned_at))}</td><td>${esc(r.assigned_by_user ? (r.assigned_by_user.name || r.assigned_by_user.email) : '')}</td><td style="font-size:12px;">${esc(r.reason || '')}</td>
        <td>${r.ended_at ? badge('Ended ' + fmtDate(r.ended_at), 'status-cancelled') + `<div style="font-size:12px;color:var(--muted);">${esc(r.end_reason || '')}</div>` : badge('Active', 'status-completed')}</td></tr>`).join('')}</tbody></table>`) : empty('No role changes yet.')}
    </div>`;
    el.querySelectorAll('[data-user]').forEach(b => b.onclick = () => {
      const c = cands.find(x => x.id === b.dataset.user); const on = !!b.dataset.on;
      dialog({ title: `${on ? 'Remove Warehouse Manager role from' : 'Make Warehouse Manager:'} ${c.name || c.email}`, okLabel: on ? 'Remove role' : 'Assign role',
        body: (on ? '<p style="font-size:14px;margin-bottom:14px;">Their warehouse assignments stay on record but stop working while they have no role.</p>' : '') + reasonField(),
        onOk: async (root) => {
          const reason = needReason(root);
          if (on) await rpc('inv_end_role', { p_user: c.id, p_role: 'warehouse_manager', p_reason: reason });
          else await rpc('inv_assign_role', { p_user: c.id, p_role: 'warehouse_manager', p_reason: reason });
          showToast(on ? 'Role removed' : 'Role assigned', 'success'); await showManagers();
        } });
    });
  }

  // ---------- 4. User-to-warehouse permissions ------------------------------------
  async function showAccess() {
    const el = panelEl('inv-access');
    el.innerHTML = '<div class="card"><div style="padding:24px;color:var(--muted);">Loading…</div></div>';
    let asg, rules, whs, ovr;
    try { [asg, rules, whs, ovr] = await Promise.all([rpc('inv_list_assignments'), rpc('inv_list_permission_rules'), rpc('inv_list_warehouses'), rpc('inv_list_user_permissions')]); } catch (e) { el.innerHTML = `<div class="card"><div style="padding:24px;">${esc(e.message)}</div></div>`; return; }
    asg = asg || { roles: [], warehouses: [] }; rules = rules || []; whs = whs || []; ovr = ovr || [];
    const managers = (asg.roles || []).filter(r => !r.ended_at && r.role === 'warehouse_manager');
    const active = (asg.warehouses || []).filter(a => !a.ended_at), ended = (asg.warehouses || []).filter(a => a.ended_at);
    const nm = a => esc(a.user ? (a.user.name || a.user.email) : a.user_id);
    const mgr = rules.filter(r => r.role === 'warehouse_manager');
    el.innerHTML = top('inv-access', [{ l: 'Warehouse Managers', v: managers.length, s: 'active', i: 'users' }, { l: 'Warehouse assignments', v: active.length, s: 'current', i: 'key-round' }]) + `<div class="card">${head('User warehouse access', managers.length ? '<button class="btn p sm" id="inv-ac-add">+ Assign warehouse</button>' : '')}
      <div style="padding:12px 24px;font-size:13px;color:var(--muted);">A user can have many warehouses and a warehouse can have many users. ${managers.length ? '' : '<b>No Warehouse Managers yet</b> — assign the role first under “Warehouse Managers”.'}</div>
      ${active.length ? tableWrap(`<table><thead><tr><th>User</th><th>Warehouse</th><th>Since</th><th>Reason</th><th></th></tr></thead><tbody>${active.map(a => `<tr>
        <td>${nm(a)}</td><td>${esc(a.warehouse_name)}</td><td>${esc(fmtDate(a.assigned_at))}</td><td style="font-size:12px;">${esc(a.reason || '')}</td>
        <td style="text-align:right;"><button class="btn d sm" data-revoke="${esc(a.user_id)}" data-wh="${esc(a.warehouse_id)}">Revoke</button></td></tr>`).join('')}</tbody></table>`) : empty('No warehouse assignments.')}
    </div>
    <div class="card" style="margin-top:20px;">${head('What a Warehouse Manager may do')}
      <div style="padding:12px 24px;font-size:13px;color:var(--muted);">These defaults are <b>proposed</b> and pending management confirmation. The Master Admin always has full access. “Fixed” rows cannot be changed. A document can never be approved by the person who created or submitted it, whatever these rules say.</div>
      ${tableWrap(`<table><thead><tr><th>Action</th><th>Warehouse Manager</th></tr></thead><tbody>${mgr.map(r => `<tr><td>${esc(ACTION_LABEL[r.action] || r.action)}<div style="font-size:11px;color:var(--muted);">${esc(r.action)}</div></td>
        <td>${r.configurable ? `<select class="sel" style="max-width:260px;padding:8px 10px;" data-rule="${esc(r.action)}" data-old="${esc(r.scope)}">${opts((r.allowed_scopes || []).map(s => ({ v: s, t: SCOPE_LABEL[s] || s })), r.scope)}</select>` : `${esc(SCOPE_LABEL[r.scope] || r.scope)} ${badge('Fixed', 'status-pending')}`}</td></tr>`).join('')}</tbody></table>`)}
    </div>
    <div class="card" style="margin-top:20px;">${head('Permissions for one person at one warehouse', managers.length ? '<button class="btn p sm" id="inv-ov-add">+ Add</button>' : '')}
      <div style="padding:12px 24px;font-size:13px;color:var(--muted);">Refine the defaults above for ONE person at ONE warehouse and ONE action. <b>Deny</b> always wins. <b>Allow</b> adds an action the default does not give, and only works while the person is assigned to that warehouse. Fixed rules cannot be overridden, and nobody can ever approve a document they created or submitted.</div>
      ${ovr.filter(o => !o.ended_at).length ? tableWrap(`<table><thead><tr><th>User</th><th>Warehouse</th><th>Action</th><th>Effect</th><th>Since</th><th>Reason</th><th></th></tr></thead><tbody>${ovr.filter(o => !o.ended_at).map(o => `<tr>
        <td>${esc(o.user ? (o.user.name || o.user.email) : o.user_id)}</td><td>${esc(o.warehouse_name)}</td><td>${esc(ACTION_LABEL[o.action] || o.action)}</td>
        <td>${o.effect === 'deny' ? badge('Deny', 'status-cancelled') : badge('Allow', 'status-completed')}</td><td>${esc(fmtDate(o.assigned_at))}</td><td style="font-size:12px;">${esc(o.reason || '')}</td>
        <td style="text-align:right;"><button class="btn q sm" data-ov-clear="${esc(o.id)}">Back to default</button></td></tr>`).join('')}</tbody></table>`) : empty('No overrides: everybody follows the defaults above.')}
    </div>
    <div class="card" style="margin-top:20px;">${head('Assignment history')}
      ${ended.length ? tableWrap(`<table><thead><tr><th>User</th><th>Warehouse</th><th>From</th><th>Ended</th><th>Reason ended</th></tr></thead><tbody>${ended.map(a => `<tr><td>${nm(a)}</td><td>${esc(a.warehouse_name)}</td><td>${esc(fmtDate(a.assigned_at))}</td><td>${esc(fmtDate(a.ended_at))}</td><td style="font-size:12px;">${esc(a.end_reason || '')}</td></tr>`).join('')}</tbody></table>`) : empty('No ended assignments.')}
    </div>`;
    const add = el.querySelector('#inv-ac-add');
    if (add) add.onclick = () => dialog({ title: 'Assign a warehouse', okLabel: 'Assign',
      body: field('Warehouse Manager', `<select class="sel" id="inv-a-user">${opts(managers.map(m => ({ v: m.user_id, t: m.user ? (m.user.name || m.user.email) : m.user_id })), '')}</select>`)
        + field('Warehouse', `<select class="sel" id="inv-a-wh">${opts(whs.filter(w => w.is_active).map(w => ({ v: w.id, t: w.name })), '')}</select>`) + reasonField(),
      onOk: async (root) => { await rpc('inv_assign_warehouse', { p_user: val(root, 'inv-a-user'), p_warehouse_id: parseInt(val(root, 'inv-a-wh'), 10), p_reason: needReason(root) }); showToast('Warehouse assigned', 'success'); await showAccess(); } });
    const ovAdd = el.querySelector('#inv-ov-add');
    if (ovAdd) ovAdd.onclick = () => dialog({ title: 'Permission for one person at one warehouse', okLabel: 'Save',
      body: field('Warehouse Manager', `<select class="sel" id="inv-o-user">${opts(managers.map(m => ({ v: m.user_id, t: m.user ? (m.user.name || m.user.email) : m.user_id })), '')}</select>`)
        + field('Warehouse', `<select class="sel" id="inv-o-wh">${opts(whs.filter(w => w.is_active).map(w => ({ v: w.id, t: w.name })), '')}</select>`)
        + field('Action', `<select class="sel" id="inv-o-act">${opts(mgr.filter(r => r.configurable).map(r => ({ v: r.action, t: ACTION_LABEL[r.action] || r.action })), '')}</select>`)
        + field('Effect', `<select class="sel" id="inv-o-eff">${opts([{ v: 'deny', t: 'Deny (always wins)' }, { v: 'allow', t: 'Allow (only while assigned to that warehouse)' }], 'deny')}</select>`) + reasonField(),
      onOk: async (root) => { await rpc('inv_set_user_permission', { p_user: val(root, 'inv-o-user'), p_warehouse: parseInt(val(root, 'inv-o-wh'), 10), p_action: val(root, 'inv-o-act'), p_effect: val(root, 'inv-o-eff'), p_reason: needReason(root) }); showToast('Permission saved', 'success'); await showAccess(); } });
    el.querySelectorAll('[data-ov-clear]').forEach(b => b.onclick = () => {
      const o = ovr.find(x => String(x.id) === b.dataset.ovClear); if (!o) return;
      dialog({ title: 'Back to the default', okLabel: 'Restore default', body: `<p style="font-size:14px;margin-bottom:14px;">${esc(o.user ? (o.user.name || o.user.email) : '')} · ${esc(o.warehouse_name)} · ${esc(ACTION_LABEL[o.action] || o.action)} follows the default again.</p>` + reasonField(),
        onOk: async (root) => { await rpc('inv_set_user_permission', { p_user: o.user_id, p_warehouse: o.warehouse_id, p_action: o.action, p_effect: 'clear', p_reason: needReason(root) }); showToast('Default restored', 'success'); await showAccess(); } });
    });
    el.querySelectorAll('[data-revoke]').forEach(b => b.onclick = () => dialog({ title: 'Revoke warehouse access', okLabel: 'Revoke', body: reasonField(),
      onOk: async (root) => { await rpc('inv_end_warehouse_assignment', { p_user: b.dataset.revoke, p_warehouse_id: parseInt(b.dataset.wh, 10), p_reason: needReason(root) }); showToast('Access revoked', 'success'); await showAccess(); } }));
    el.querySelectorAll('[data-rule]').forEach(sel => sel.onchange = () => {
      const old = sel.dataset.old, to = sel.value;
      dialog({ title: `Change “${ACTION_LABEL[sel.dataset.rule] || sel.dataset.rule}”`, okLabel: 'Change',
        body: `<p style="font-size:14px;margin-bottom:14px;">Warehouse Manager scope: <b>${esc(SCOPE_LABEL[old] || old)}</b> → <b>${esc(SCOPE_LABEL[to] || to)}</b></p>` + reasonField(),
        onOk: async (root) => { await rpc('inv_set_permission_rule', { p_action: sel.dataset.rule, p_role: 'warehouse_manager', p_scope: to, p_reason: needReason(root) }); showToast('Permission updated', 'success'); await showAccess(); } })
        .root.querySelector('[data-x]').addEventListener('click', () => { sel.value = old; });
    });
  }

  // ---------- 5. Warehouse stock view --------------------------------------------
  const ST = { wh: null };
  async function showStock() {
    const el = panelEl('inv-stock');
    el.innerHTML = '<div class="card"><div style="padding:24px;color:var(--muted);">Loading…</div></div>';
    let whs;
    try { whs = (await rpc('inv_list_warehouses')) || []; } catch (e) { el.innerHTML = `<div class="card"><div style="padding:24px;">${esc(e.message)}</div></div>`; return; }
    whs = whs.filter(w => w.stock_enabled);
    if (!ST.wh || !whs.some(w => String(w.id) === String(ST.wh))) ST.wh = whs[0] ? whs[0].id : null;
    el.innerHTML = top('inv-stock', [{ l: 'Stock-enabled warehouses', v: whs.length, s: 'you can view', i: 'warehouse' }]) + `<div class="card">${head('Warehouse stock')}
      <div style="padding:16px 24px 0;"><div class="filter-bar" style="margin-bottom:8px;"><select id="inv-st-wh" ${whs.length ? '' : 'disabled'}>${whs.length ? opts(whs.map(w => ({ v: w.id, t: w.name })), ST.wh) : '<option>No stock-enabled warehouse</option>'}</select></div></div>
      <div id="inv-st-body"></div></div>
      <div class="card" style="margin-top:20px;">${head('Recent stock movements')}<div id="inv-led-body"></div></div>`;
    const body = el.querySelector('#inv-st-body');
    const ledBody = el.querySelector('#inv-led-body');
    const loadLedger = async () => {
      if (!ST.wh) { ledBody.innerHTML = empty('No warehouse selected.'); return; }
      ledBody.innerHTML = '<div style="padding:24px;color:var(--muted);">Loading…</div>';
      try {
        const r = await rpc('inv_ledger', { p_warehouse_id: parseInt(ST.wh, 10), p_item_id: null, p_limit: 100 }) || { data: [], users: {} };
        const who = id => { const u = (r.users || {})[id]; return u ? (u.name || u.email) : ''; };
        const rows = r.data || [];
        ledBody.innerHTML = rows.length ? tableWrap(`<table><thead><tr><th>When</th><th>Document</th><th>Item</th><th>Serial</th><th>Bucket</th><th style="text-align:right;">Change</th><th style="text-align:right;">Balance</th><th>By</th></tr></thead><tbody>${rows.map(x => `<tr>
          <td style="white-space:nowrap;">${esc(fmtDate(x.posted_at))}</td><td>${esc(x.doc_no)}</td><td>${esc(x.item)}<div style="font-size:11px;color:var(--muted);">${esc(x.sku)}</div></td><td>${esc(x.serial_no || '')}</td>
          <td>${x.bucket === 'in_transit' ? badge('In transit', 'status-in_progress') : badge('Available', 'status-completed')}</td>
          <td style="text-align:right;color:${Number(x.qty_change) < 0 ? '#B91C1C' : '#166534'};font-weight:600;">${Number(x.qty_change) > 0 ? '+' : ''}${esc(num(x.qty_change))}</td><td style="text-align:right;">${esc(num(x.balance_after))}</td><td>${esc(who(x.actor))}</td></tr>`).join('')}</tbody></table>`) : empty('No movements recorded in this warehouse yet.');
      } catch (e) { ledBody.innerHTML = empty(e.hint === 'module_off' || /off/i.test(e.message) ? 'Movements are not available while the inventory module is off.' : e.message); }
    };
    const sel = el.querySelector('#inv-st-wh');
    const load = async () => {
      if (!ST.wh) { body.innerHTML = empty(isMaster() ? 'No warehouse has stock handling enabled yet. Enable it under Warehouses.' : 'You have no stock-enabled warehouse assigned.'); return; }
      body.innerHTML = '<div style="padding:24px;color:var(--muted);">Loading…</div>';
      try {
        const rows = await rpc('inv_stock', { p_warehouse_id: parseInt(ST.wh, 10) }) || [];
        body.innerHTML = rows.length ? tableWrap(`<table><thead><tr><th>Item</th><th>SKU</th><th>Bucket</th><th style="text-align:right;">Quantity</th></tr></thead><tbody>${rows.map(r => `<tr><td>${esc(r.item)}</td><td>${esc(r.sku)}</td><td>${r.bucket === 'in_transit' ? badge('In transit', 'status-in_progress') : badge('Available', 'status-completed')}</td><td style="text-align:right;">${esc(num(r.on_hand))}</td></tr>`).join('')}</tbody></table>`) : empty('No stock recorded in this warehouse.');
      } catch (e) { body.innerHTML = empty(e.hint === 'module_off' || /off/i.test(e.message) ? 'Stock is not available while the inventory module is off.' : e.message); }
    };
    sel.onchange = () => { ST.wh = sel.value; load(); loadLedger(); };
    load(); loadLedger();
  }

  // ---------- 6. Settings ---------------------------------------------------------
  async function showSettings() {
    const el = panelEl('inv-settings');
    el.innerHTML = '<div class="card"><div style="padding:24px;color:var(--muted);">Loading…</div></div>';
    let s, log;
    try { [s, log] = await Promise.all([rpc('inv_get_settings'), rpc('inv_audit_log', { p_limit: 50, p_table: null })]); } catch (e) { el.innerHTML = `<div class="card"><div style="padding:24px;">${esc(e.message)}</div></div>`; return; }
    const c = s.counts || {};
    el.innerHTML = top('inv-settings', [{ l: 'Module state', v: ({ off: 'OFF', read_only: 'READ-ONLY', on: 'ON' }[s.state] || s.state), s: 'switched in Settings', i: 'power' }, { l: 'Warehouses', v: c.warehouses == null ? 0 : c.warehouses, s: (c.stock_enabled || 0) + ' stock-enabled', i: 'building-2' }, { l: 'Items', v: c.items == null ? 0 : c.items, s: 'configured', i: 'package' }, { l: 'Active managers', v: c.managers == null ? 0 : c.managers, s: (c.assignments || 0) + ' assignments', i: 'users' }]) + `<div class="card">${head('Inventory settings', '<button class="btn p sm" id="inv-se-change">Change module state</button>')}
      <div style="padding:20px 24px;display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:16px;font-size:13px;">
        <div><div style="color:var(--muted)">Module state</div><b style="font-size:16px;">${esc({ off: 'OFF', read_only: 'READ-ONLY', on: 'ON' }[s.state] || s.state)}</b></div>
        <div><div style="color:var(--muted)">Automatic installation GIN</div><b style="font-size:16px;">OFF</b><div style="font-size:12px;color:var(--muted);">Locked. It stays off until the booking security hardening is applied, tested and verified, and management approves it. It cannot be switched on from this page.</div></div>
        <div><div style="color:var(--muted)">Warehouses</div><b>${esc(c.warehouses)}</b> <span style="color:var(--muted)">(${esc(c.stock_enabled)} stock-enabled)</span></div>
        <div><div style="color:var(--muted)">Items / active managers / assignments</div><b>${esc(c.items)} / ${esc(c.managers)} / ${esc(c.assignments)}</b></div>
      </div></div>
    <div class="card" style="margin-top:20px;">${head('Recent changes (audit log)')}
      ${(log || []).length ? tableWrap(`<table><thead><tr><th>When</th><th>Who</th><th>What</th><th>Reason</th></tr></thead><tbody>${log.map(a => `<tr><td style="white-space:nowrap;">${esc(fmtDate(a.at))}</td><td>${esc(a.actor_user ? (a.actor_user.name || a.actor_user.email) : (a.actor_email || ''))}</td><td>${esc(a.action)} · ${esc(a.table_name)}</td><td style="font-size:12px;">${esc(a.reason || '')}</td></tr>`).join('')}</tbody></table>`) : empty('No changes recorded yet.')}
    </div>`;
    el.querySelector('#inv-se-change').onclick = () => dialog({ title: 'Change module state', okLabel: 'Save',
      body: field('State', `<select class="sel" id="inv-s-state">${opts([{ v: 'off', t: 'OFF — no stock operations' }, { v: 'read_only', t: 'READ-ONLY — stock can be viewed' }, { v: 'on', t: 'ON' }], s.state)}</select>`, 'Turning the module on does not change any existing H2O behaviour: bookings, PIRs and invoices never touch inventory in this release.') + reasonField(),
      onOk: async (root) => { await rpc('inv_set_state', { p_state: val(root, 'inv-s-state'), p_install_auto_gin: null, p_reason: needReason(root) }); showToast('Module state saved', 'success'); await loadAccess(); if (window.applyPermissionUI) window.applyPermissionUI(); await showSettings(); } });
  }

  const SCREENS = { 'inv-warehouses': showWarehouses, 'inv-products': showProducts, 'inv-managers': showManagers, 'inv-access': showAccess, 'inv-stock': showStock, 'inv-settings': showSettings };
  async function show(name) {
    const fn = SCREENS[name]; if (!fn) return;
    S.lastPanel = name;
    if (!S.acc) await loadAccess();
    try { await fn(); } catch (e) { const el = panelEl(name); if (el) el.innerHTML = `<div class="card"><div style="padding:24px;">${esc(e.message)}</div></div>`; }
  }

  // On phones the dashboard turns every table into cards and takes each cell's caption from its data-label. Our tables are built
  // from strings, so stamp data-label from the column headers whenever an inventory panel or dialog is (re)drawn.
  function labelTables(root) {
    root.querySelectorAll('table').forEach(t => {
      const heads = Array.from(t.querySelectorAll('thead th')).map(h => h.textContent.trim());
      if (!heads.length) return;
      t.querySelectorAll('tbody tr').forEach(tr => Array.from(tr.children).forEach((td, i) => { if (td.tagName === 'TD' && !td.hasAttribute('data-label')) td.setAttribute('data-label', heads[i] || ''); }));
    });
  }
  function watchTables() {
    const mo = new MutationObserver(muts => { const seen = new Set(); muts.forEach(m => { const el = m.target.closest ? m.target.closest('[id^="panel-inv-"], .inv-ov[data-inv]') : null; if (el) seen.add(el); }); seen.forEach(el => { UI.finish(el); labelTables(el); }); });
    document.querySelectorAll('[id^="panel-inv-"]').forEach(p => mo.observe(p, { childList: true, subtree: true }));
    // dialogs are appended to <body> already filled in, so label them on arrival and watch them from then on
    new MutationObserver(ms => ms.forEach(m => m.addedNodes.forEach(n => { if (n.nodeType === 1 && n.matches && n.matches('.inv-ov[data-inv]')) { mo.observe(n, { childList: true, subtree: true }); labelTables(n); } }))).observe(document.body, { childList: true });
  }
  document.addEventListener('inv-lang', () => { if (S.lastPanel) show(S.lastPanel); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watchTables); else watchTables();

  // Shared helpers for admin/inventory-docs.js (documents, delivery notes, reconciliation). That file registers its own screens here.
  const kit = { esc, rpc, dialog, field, opts, badge, empty, head, tableWrap, banner, top, fmtDate, num, val, toastErr, isMaster, moduleState, panelEl, kindLabel, reasonField, needReason, ACTION_LABEL };
  function register(screens) { Object.assign(SCREENS, screens); }
  // Reconciliation count badge in the sidebar (the server returns 0 unless the caller may resolve reconciliations).
  async function refreshBadge() {
    const b = document.getElementById('inv-recon-navcount'); if (!b) return;
    let n = 0;
    try { if (window.INV_ACCESS && window.INV_ACCESS.visible) n = Number(await rpc('inv_recon_count')) || 0; } catch (e) { /* not available: no badge */ }
    b.textContent = n > 99 ? '99+' : String(n); b.style.display = n ? '' : 'none';
  }

  // ---------- Booking stock check + source warehouse (used from the Bookings table) ----------
  // Information only: nothing is reserved and nothing here blocks a booking or an installer assignment.
  async function openBookingStock(bookingId) {
    if (!(window.INV_ACCESS && window.INV_ACCESS.visible)) return;
    let d;
    try { d = await rpc('inv_booking_stock', { p_booking: bookingId }); } catch (e) { toastErr(e); return; }
    const lines = (d && d.lines) || [];
    const sel = d && d.selected_warehouse_id;
    const whMap = new Map();
    lines.forEach(l => (l.warehouses || []).forEach(w => whMap.set(w.warehouse_id, w.name)));
    const body = `<div style="font-size:13px;margin-bottom:10px;color:var(--muted);">${esc((d && d.note) || '')}</div>
      ${lines.length ? tableWrap(`<table><thead><tr><th>Product</th><th>Needed</th><th>In stock (your warehouses)</th><th>Status</th></tr></thead><tbody>${lines.map(l => {
        const whs = (l.warehouses || []).map(w => `${esc(w.name)}: <b>${num(w.available)}</b>${w.selected ? ' (selected)' : ''}`).join('<br>') || '—';
        const st = !l.tracked ? badge('Not tracked in inventory', 'status-pending')
          : Number(l.shortage) > 0 ? badge('Short by ' + num(l.shortage), 'status-cancelled')
          : badge('Enough in stock', 'status-completed');
        return `<tr><td>${esc(l.item_name || l.model)}${l.serial_tracked ? ' <span style="font-size:11px;color:var(--muted);">(serial tracked)</span>' : ''}</td><td>${num(l.required)}</td><td>${whs}</td><td>${st}</td></tr>`;
      }).join('')}</tbody></table>`) : empty('This booking has no product to check.')}
      ${d && d.can_select ? field('Source warehouse for this booking', `<select class="sel" id="inv-bs-wh"><option value="">— none selected —</option>${opts([...whMap.entries()].map(([v, t]) => ({ v, t })), sel)}</select>`,
        'Used by the installation stock record when the PIR is submitted. A shortage does not stop you assigning the installer.') + reasonField() : ''}`;
    dialog({
      title: 'Stock for booking ' + ((d && d.booking && d.booking.reference) || ''), wide: true, body,
      okLabel: d && d.can_select ? 'Save source warehouse' : 'Close', noFooter: false,
      onOk: async root => {
        if (!(d && d.can_select)) return;
        const v = val(root, 'inv-bs-wh');
        if (String(v || '') === String(sel || '')) return;
        const reason = needReason(root);
        await rpc('inv_set_booking_source', { p_booking: bookingId, p_warehouse: v ? Number(v) : null, p_reason: reason });
        showToast('Source warehouse saved', 'success');
      }
    });
  }

  window.Inventory = { loadAccess, show, kit, register, refreshBadge, openBookingStock };
})();
