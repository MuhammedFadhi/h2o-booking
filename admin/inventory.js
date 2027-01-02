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
  const SCOPE_EN = { all: 'All warehouses', assigned: 'Assigned warehouses only', none: 'No access' };
  const ACTION_EN = {
    'warehouse.view': 'View warehouses', 'warehouse.manage': 'Create / edit warehouses', 'route.manage': 'Configure transfer connections', 'warehouse.assign': 'Assign users to warehouses',
    'role.assign': 'Assign the Warehouse Manager role', 'item.manage': 'Configure inventory items', 'settings.manage': 'Inventory settings',
    'permission.manage': 'Change these permissions', 'audit.view': 'View the audit log', 'inventory.view': 'View stock balances', 'stock.view': 'View the stock of every warehouse (read-only)',
    'grn.create': 'GRN: create', 'grn.submit': 'GRN: submit', 'grn.approve': 'GRN: approve', 'grn.post': 'GRN: post',
    'gin.create': 'GIN: create', 'gin.submit': 'GIN: submit', 'gin.approve': 'GIN: approve', 'gin.post': 'GIN: post',
    'request.create': 'Stock request: create', 'request.approve': 'Stock request: approve',
    'transfer.approve': 'Transfer: approve', 'delivery_note.view': 'View delivery notes',
    'transfer.prepare': 'Transfer: prepare', 'transfer.dispatch': 'Transfer: dispatch', 'transfer.receive': 'Transfer: receive',
    'reconciliation.resolve': 'Resolve reconciliation', 'booking.source_select': 'Booking: choose the source warehouse', 'booking.stock_view': 'Booking: view stock', 'reversal.post': 'Reverse a posted document'
  };
  const SCOPE_AR = { all: 'كل المستودعات', assigned: 'المستودعات المخصصة فقط', none: 'بلا وصول' };
  const ACTION_AR = {
    'warehouse.view': 'عرض المستودعات', 'warehouse.manage': 'إنشاء المستودعات وتعديلها', 'route.manage': 'ضبط مسارات التحويل', 'warehouse.assign': 'تخصيص المستخدمين للمستودعات',
    'role.assign': 'منح دور مدير المستودع', 'item.manage': 'إعداد أصناف المخزون', 'settings.manage': 'إعدادات المخزون',
    'permission.manage': 'تغيير هذه الصلاحيات', 'audit.view': 'عرض سجل التدقيق', 'inventory.view': 'عرض أرصدة المخزون', 'stock.view': 'عرض مخزون كل المستودعات (للقراءة فقط)',
    'grn.create': 'استلام البضائع: إنشاء', 'grn.submit': 'استلام البضائع: إرسال', 'grn.approve': 'استلام البضائع: اعتماد', 'grn.post': 'استلام البضائع: ترحيل',
    'gin.create': 'صرف البضائع: إنشاء', 'gin.submit': 'صرف البضائع: إرسال', 'gin.approve': 'صرف البضائع: اعتماد', 'gin.post': 'صرف البضائع: ترحيل',
    'request.create': 'طلب المخزون: إنشاء', 'request.approve': 'طلب المخزون: موافقة',
    'transfer.approve': 'التحويل: موافقة', 'delivery_note.view': 'عرض إشعارات التسليم',
    'transfer.prepare': 'التحويل: تجهيز', 'transfer.dispatch': 'التحويل: إرسال', 'transfer.receive': 'التحويل: استلام',
    'reconciliation.resolve': 'معالجة التسويات', 'booking.source_select': 'الحجز: اختيار مستودع المصدر', 'booking.stock_view': 'الحجز: عرض المخزون', 'reversal.post': 'عكس مستند مرحّل'
  };
  // the English wording, or the Arabic one while the Inventory screens are in Arabic (read when used, so a language switch is picked up)
  const bilingual = (en, ar) => new Proxy(en, { get: (t, k) => (typeof k === 'string' && window.InvUI && window.InvUI.lang() === 'ar' && ar[k] ? ar[k] : t[k]) });
  const ACTION_LABEL = bilingual(ACTION_EN, ACTION_AR), SCOPE_LABEL = bilingual(SCOPE_EN, SCOPE_AR);
  const fmtDate = s => { if (!s) return ''; const d = new Date(s); return isNaN(d) ? '' : d.toLocaleString(window.InvUI && window.InvUI.lang() === 'ar' ? 'ar-u-nu-latn-ca-gregory' : 'en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }); };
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
    if (st === 'on') return '';   // no notice while the module is working normally; OFF and READ-ONLY (and errors) are still shown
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
    'inv-warehouses': ['Warehouses', 'Create warehouses, choose which ones hold stock, and set the connections stock can move along.', 'المستودعات', 'أنشئ المستودعات، وحدّد أيها يحتفظ بالمخزون، واضبط المسارات التي ينتقل عبرها المخزون.'],
    'inv-products': ['Items', 'The items that can be stocked, with their unit and serial tracking.', 'الأصناف', 'الأصناف التي يمكن تخزينها، مع وحدتها وتتبعها بالأرقام التسلسلية.'],
    'inv-managers': ['Warehouse Managers', 'Accounts that hold the Warehouse Manager role.', 'مديرو المستودعات', 'الحسابات التي تحمل دور مدير المستودع.'],
    'inv-access': ['User warehouse access', 'Which warehouses each person can work in, and what they may do.', 'وصول المستخدمين إلى المستودعات', 'المستودعات التي يعمل فيها كل شخص، وما يُسمح له بفعله.'],
    'inv-stock': ['Warehouse stock', 'What each warehouse holds, and every stock movement.', 'مخزون المستودع', 'ما يحتفظ به كل مستودع، وكل حركة مخزون.'],
    'inv-docs': ['GRN, GIN and transfers', 'Goods received, goods issued, stock requests and transfers.'],
    'inv-grn': ['Goods receipt (GRN)', 'Goods received into a warehouse. Stock goes up when the Master Admin has approved it and it is posted.'],
    'inv-gin': ['Goods issue (GIN)', 'Stock leaves a warehouse with a goods issue note.'],
    'inv-sr': ['Stock requests', 'One warehouse asks another for stock. The supplying warehouse dispatches it and the requesting warehouse receives it.'],
    'inv-st': ['Stock transfers', 'Move stock from one warehouse to another, through transit.'],
    'inv-dn': ['Delivery notes', 'Created automatically when an external GIN is posted.'],
    'inv-recon': ['Pending reconciliation', 'Installations whose stock could not be deducted automatically.'],
    'inv-settings': ['Inventory settings', 'Module state, and the audit log of every change.', 'إعدادات المخزون', 'حالة الوحدة وسجل التدقيق لكل تغيير.']
  };
  function top(key, tiles, acts) { const x = TITLES[key] || ['Inventory', '']; return UI.pageHead({ h: UI.t(x[0], x[2] || x[0]), p: UI.t(x[1], x[3] || x[1]), acts }) + banner() + (tiles ? UI.tiles(tiles) : ''); }
  const panelEl = name => document.getElementById('panel-' + name);
  const T = UI.t;
  const searchBox = (id, v, ph) => `<label><span class="sr">Search</span><input class="inp" type="search" id="${id}" value="${esc(v)}" placeholder="${esc(ph)}" style="width:210px;max-width:100%;"></label>`;
  const infoNote = html => `<div class="cb" style="padding-bottom:0">${UI.note('blue', 'info', html)}</div>`;

  function head(title, rightHtml) { return UI.ch(title, rightHtml || ''); }
  const tableWrap = html => `<div class="tw">${html}</div>`;

  // ---------- 1. Warehouses -----------------------------------------------------
  // Layout of the standalone Warehouses page: title row with Tree / List and the add button, filter pills with search, one card.
  // Warehouses are generic (no Main / Sub / Van type, no parent), so there is no Type or "Belongs to" column.
  const W = { rows: [], routes: [], q: '', f: 'all', view: (() => { try { return sessionStorage.getItem('inv-wh-view') === 'list' ? 'list' : 'tree'; } catch (e) { return 'tree'; } })(), sel: null, tab: 'stock', det: null };
  const whStatus = w => (w.is_active ? UI.chip('green', 'Active') : UI.chip('', 'Inactive'));
  const whStock = w => (w.stock_enabled ? UI.chip('blue', 'Enabled') : UI.chip('', 'Off'));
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
    const bySearch = w => !q || (w.name + ' ' + (w.code || '')).toLowerCase().includes(q);
    const cnt = { all: W.rows.length, stock: W.rows.filter(w => w.is_active && w.stock_enabled).length, nostock: W.rows.filter(w => w.is_active && !w.stock_enabled).length, inactive: W.rows.filter(w => !w.is_active).length };
    const byPill = w => W.f === 'all' || (W.f === 'inactive' ? !w.is_active : w.is_active && (W.f === 'stock' ? w.stock_enabled : !w.stock_enabled));
    const acts = `<div class="seg" role="group" aria-label="View"><button type="button" data-view="tree" aria-pressed="${W.view === 'tree'}">Tree</button><button type="button" data-view="list" aria-pressed="${W.view === 'list'}">List</button></div>` + (master ? '<button class="btn p" id="inv-wh-new">' + UI.ic('plus', 's') + 'Add warehouse</button>' : '');
    let main;
    if (W.view === 'tree') main = treeHtml(W.rows.filter(bySearch));
    else {
      const rows = W.rows.filter(w => byPill(w) && bySearch(w));
      main = UI.pills(W.f, [['all', T('All', 'الكل'), cnt.all], ['stock', T('Holds stock', 'يحتفظ بالمخزون'), cnt.stock], ['nostock', T('No stock handling', 'بلا تعامل مع المخزون'), cnt.nostock], ['inactive', T('Inactive', 'غير نشط'), cnt.inactive]], searchBox('inv-wh-q', W.q, T('Name or code', 'الاسم أو الرمز')))
        + `<section class="card">${rows.length ? tableWrap(`<table><thead><tr><th>Warehouse</th><th class="num">People</th><th>Status</th><th>Stock handling</th><th></th></tr></thead><tbody>${rows.map(w => `<tr>
        <td><b class="b">${esc(w.name)}</b>${w.code ? `<br><span class="small muted n" dir="ltr">${esc(w.code)}</span>` : ''}</td>
        <td class="num">${esc(w.assignments)}</td>
        <td>${whStatus(w)}</td><td>${whStock(w)}</td>
        <td style="white-space:nowrap;text-align:end;">
          <button class="btn q sm" data-act="view" data-id="${w.id}">View</button>
          ${master ? `<button class="btn q sm" data-act="edit" data-id="${w.id}">Edit</button>
          <button class="btn q sm" data-act="stock" data-id="${w.id}">${w.stock_enabled ? 'Stock off' : 'Stock on'}</button>
          <button class="btn ${w.is_active ? 'd' : ''} sm" data-act="active" data-id="${w.id}">${w.is_active ? 'Deactivate' : 'Activate'}</button>` : ''}
        </td></tr>`).join('')}</tbody></table>`) : empty(W.rows.length ? T('No warehouse matches.', 'لا يوجد مستودع مطابق.') : T('No warehouses are visible to you.', 'لا توجد مستودعات ظاهرة لك.'))}</section>`;
    }
    el.innerHTML = top('inv-warehouses', null, acts) + main + `
    <section class="card" id="inv-routes-card">${UI.ch(T('Transfer connections', 'مسارات التحويل'), master ? '<button class="btn p sm" id="inv-rt-new">' + UI.ic('plus', 's') + 'New connection</button>' : '')}
      ${infoNote(T('A Stock Request or Stock Transfer can only run from one warehouse to another along a connection that is <b>switched on</b> here. A connection works in one direction only (sender → receiver). Receiving stock that is already in transit is never blocked. No connection exists until the Master Admin creates it.', 'لا يعمل طلب المخزون أو تحويله إلا من مستودع إلى آخر عبر مسار <b>مفعّل</b> هنا. المسار باتجاه واحد فقط (المرسل ← المستلم). استلام مخزون في الطريق لا يُمنع أبداً. لا يوجد مسار حتى ينشئه المشرف العام.'))}
      ${W.routes.length ? tableWrap(`<table><thead><tr><th>From (sends)</th><th>To (receives)</th><th>Status</th><th>Reason</th>${master ? '<th></th>' : ''}</tr></thead><tbody>${W.routes.map(r => `<tr>
        <td><b class="b">${esc(r.from_name)}</b></td><td><b class="b">${esc(r.to_name)}</b></td><td>${r.enabled ? UI.chip('green', 'On') : UI.chip('', 'Off')}</td><td class="small">${esc(r.reason || '')}</td>
        ${master ? `<td style="text-align:end;white-space:nowrap;"><button class="btn ${r.enabled ? 'd' : ''} sm" data-rt="${esc(r.id)}">${r.enabled ? 'Switch off' : 'Switch on'}</button></td>` : ''}</tr>`).join('')}</tbody></table>`) : empty(T('No transfer connections have been set up yet.', 'لم يُنشأ أي مسار تحويل بعد.'))}
    </section>`;
    el.querySelector('#inv-wh-q').oninput = e => { W.q = e.target.value; const pos = e.target.selectionStart; renderWarehouses(); const i = el.querySelector('#inv-wh-q'); i.focus(); i.setSelectionRange(pos, pos); };
    el.querySelectorAll('[data-pill]').forEach(b => b.onclick = () => { W.f = b.dataset.pill; renderWarehouses(); });
    const nw = el.querySelector('#inv-wh-new'); if (nw) nw.onclick = () => warehouseForm(null);
    const rn = el.querySelector('#inv-rt-new'); if (rn) rn.onclick = () => routeForm();
    el.querySelectorAll('[data-rt]').forEach(b => b.onclick = () => {
      const r = W.routes.find(x => String(x.id) === b.dataset.rt); if (!r) return; const to = !r.enabled;
      dialog({ title: T(`${to ? 'Switch on' : 'Switch off'}: ${r.from_name} → ${r.to_name}`, `${to ? 'تشغيل' : 'إيقاف'}: ${r.from_name} ← ${r.to_name}`), okLabel: to ? 'Switch on' : 'Switch off',
        body: `<p style="font-size:14px;margin-bottom:14px;">${to ? 'Transfers and requests can run along this connection again.' : 'New transfers and requests along this connection are refused, and approved ones cannot be dispatched until it is switched on again. Stock already in transit can still be received.'}</p>`,
        onOk: async (root) => { await rpc('inv_set_route', { p_from: r.from_warehouse_id, p_to: r.to_warehouse_id, p_enabled: to, p_reason: 'Connection ' + (to ? 'switched on' : 'switched off') + ' from Warehouses' }); showToast('Connection ' + (to ? 'switched on' : 'switched off'), 'success'); await showWarehouses(); } });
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
    const items = rows.map(w => `<button type="button" class="k" data-wh="${esc(w.id)}" aria-pressed="${String(w.id) === String(W.sel)}"><span class="mini"><i style="height:${w.stock_enabled && w.is_active ? 100 : 0}%;opacity:.35"></i></span><span><span class="b">${esc(w.name)}</span><br><span class="small muted">${w.is_active ? (w.code ? `<span class="n" dir="ltr">${esc(w.code)}</span>` : esc(w.stock_enabled ? 'Stock handling on' : 'Stock handling off')) : 'Inactive'}</span></span>${Number(w.assignments) ? `<span class="cnt">${esc(w.assignments)}</span>` : ''}</button>`).join('');
    return `<div class="grid g2r"><nav class="card tree" style="padding:10px;align-self:start;max-height:74vh;overflow:auto;" aria-label="Warehouses"><div style="padding:0 2px 8px;"><input id="inv-wh-q" class="inp" type="search" placeholder="${esc(T('Search warehouses', 'ابحث في المستودعات'))}" value="${esc(W.q)}" style="width:100%;"></div>${items || empty(T('No warehouse matches.', 'لا يوجد مستودع مطابق.'))}</nav><div class="stack" id="inv-wh-detail">${W.rows.length ? '' : `<div class="card">${empty(T('No warehouses are visible to you.', 'لا توجد مستودعات ظاهرة لك.'))}</div>`}</div></div>`;
  }
  async function loadWhDetail() {
    const box = panelEl('inv-warehouses').querySelector('#inv-wh-detail'); if (!box || W.sel == null) return;
    const id = W.sel;
    box.innerHTML = '<div class="card"><div class="cb" style="padding:20px;"><span class="muted">Loading…</span></div></div>';
    let d, stock = null, serr = '';
    try { d = await rpc('inv_warehouse_detail', { p_id: id }); } catch (e) { box.innerHTML = `<div class="card">${empty(e.message)}</div>`; return; }
    try { stock = (await rpc('inv_stock', { p_warehouse_id: parseInt(id, 10) })) || []; } catch (e) { serr = e.hint === 'module_off' || /off/i.test(e.message) ? T('Stock is not available while the inventory module is off.', 'المخزون غير متاح أثناء توقف وحدة المخزون.') : e.message; }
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
      const who = a => a.user ? `<b class="b">${esc(a.user.name || a.user.email)}</b><br><span class="small muted" dir="ltr">${esc(a.user.email || '')}</span>` : esc(a.user_id);
      const liveIds = (d.assignments || []).filter(a => !a.ended_at).map(a => String(a.user_id));
      body = `<div class="ch"><h2>People assigned to this warehouse</h2>${master ? `<button class="btn p sm" id="inv-wh-people">${UI.ic('plus', 's')}${T('Add or remove people', 'إضافة أشخاص أو إزالتهم')}</button>` : ''}</div>` + ((d.assignments || []).length ? tableWrap(`<table><thead><tr><th>User</th><th>Since</th><th>Status</th><th>Reason</th>${master ? '<th></th>' : ''}</tr></thead><tbody>${d.assignments.map(a => `<tr><td>${who(a)}</td><td class="small">${esc(fmtDate(a.assigned_at))}</td><td>${a.ended_at ? UI.chip('', T('Ended ' + fmtDate(a.ended_at), 'انتهى ' + fmtDate(a.ended_at))) : UI.chip('green', 'Current')}</td><td class="small">${esc(a.reason || '')}</td>${master ? `<td style="text-align:end;">${a.ended_at ? '' : `<button class="btn d sm" data-rm-person="${esc(a.user_id)}">${T('Remove', 'إزالة')}</button>`}</td>` : ''}</tr>`).join('')}</tbody></table>`) : empty(T('Nobody is assigned to this warehouse.', 'لم يُخصص أحد لهذا المستودع.')));
      W.liveIds = liveIds;
    } else if (W.tab === 'details') {
      body = `<div class="ch"><h2>Details</h2></div><div class="cb"><dl class="dl"><dt>Code</dt><dd>${esc(w.code || '—')}</dd><dt>Status</dt><dd>${w.is_active ? 'Active' : 'Inactive'}</dd><dt>Stock handling</dt><dd>${w.stock_enabled ? 'Enabled' : 'Off'}</dd><dt>Created</dt><dd>${esc(fmtDate(w.created_at))}</dd><dt>Stock history</dt><dd>${w.has_history ? 'Has stock history (cannot be deleted)' : 'None'}</dd></dl></div>`;
    } else {
      body = `<div class="ch"><h2>Stock at this warehouse</h2>${stock ? `<p>${T(`${stock.length} line${stock.length === 1 ? '' : 's'}`, `${stock.length} سطر`)}</p>` : ''}</div>` + (serr ? `<div class="cb" style="padding:16px 20px;">${UI.note('blue', 'info', esc(serr))}</div>` : stock.length ? tableWrap(`<table><thead><tr><th>Item</th><th>SKU</th><th>Bucket</th><th class="num">Quantity</th></tr></thead><tbody>${stock.map(r => `<tr><td><b class="b">${esc(r.item)}</b></td><td class="small muted">${esc(r.sku)}</td><td>${r.bucket === 'in_transit' ? UI.chip('blue', 'In transit') : UI.chip('green', 'Available')}</td><td class="num">${esc(num(r.on_hand))}</td></tr>`).join('')}</tbody></table>`) : empty(T('No stock recorded at this warehouse.', 'لا يوجد مخزون مسجل في هذا المستودع.')));
    }
    box.innerHTML = `<section class="card"><div class="ch" style="align-items:flex-start;"><div><h2 style="font-size:19px;">${esc(w.name)} ${w.is_active ? '' : UI.chip('', 'Inactive')}</h2><p>${esc(w.code || '')}${w.code ? T(', ', '، ') : ''}${T(w.stock_enabled ? 'stock handling on' : 'stock handling off', w.stock_enabled ? 'التعامل مع المخزون مفعّل' : 'التعامل مع المخزون متوقف')}</p></div><div class="x">${master ? `<button class="btn sm" data-act="edit" data-id="${esc(w.id)}">${UI.ic('pencil', 's')}Edit</button><button class="btn sm" data-act="stock" data-id="${esc(w.id)}">${w.stock_enabled ? 'Stock off' : 'Stock on'}</button><button class="btn sm ${w.is_active ? 'd' : ''}" data-act="active" data-id="${esc(w.id)}">${w.is_active ? 'Deactivate' : 'Activate'}</button>` : ''}</div></div><dl class="strip">${fig('People assigned', esc(people))}${fig('Available', esc(num(st.available)))}${fig('In transit', esc(num(st.in_transit)))}${fig('Stock lines', esc(st.lines || 0))}</dl><div class="cb" style="padding-top:10px;"><div class="seg sm" role="group">${tabs.map(x => `<button type="button" data-tab="${x[0]}" aria-pressed="${W.tab === x[0]}">${x[1]}</button>`).join('')}</div></div></section><section class="card">${body}</section>`;
    wireActs(box);
    const pb = box.querySelector('#inv-wh-people'); if (pb) pb.onclick = () => editPeople(w.id, w.name, W.liveIds || []);
    box.querySelectorAll('[data-rm-person]').forEach(b => b.onclick = async () => {
      try { await rpc('inv_end_warehouse_assignment', { p_user: b.dataset.rmPerson, p_warehouse_id: w.id, p_reason: 'Removed from ' + w.name + ' from Warehouses' }); showToast(T('Removed from this warehouse', 'أُزيل من هذا المستودع'), 'success'); await loadWhDetail(); } catch (e) { toastErr(e); }
    });
    box.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => { W.tab = b.dataset.tab; renderWhDetail(); });
  }
  function routeForm() {
    const act = W.rows.filter(w => w.is_active && w.stock_enabled).map(w => ({ v: w.id, t: w.name }));
    dialog({ title: 'New transfer connection', okLabel: 'Switch on',
      body: (act.length < 2 ? `<div style="font-size:13px;color:#9A3412;margin-bottom:12px;">${T('At least two active, stock-enabled warehouses are needed.', 'يلزم مستودعان نشطان على الأقل يتعاملان مع المخزون.')}</div>` : '')
        + field('From (sends the stock)', `<select class="sel" id="inv-r-from">${opts(act, '')}</select>`)
        + field('To (receives the stock)', `<select class="sel" id="inv-r-to">${opts(act, act[1] ? act[1].v : '')}</select>`, 'One direction only. Create the opposite connection separately if stock may also move back.'),
      onOk: async (root) => { await rpc('inv_set_route', { p_from: parseInt(val(root, 'inv-r-from'), 10), p_to: parseInt(val(root, 'inv-r-to'), 10), p_enabled: true, p_reason: 'Connection created from Warehouses' }); showToast('Connection created', 'success'); await showWarehouses(); } });
  }
  // ---- people on a warehouse (v157): many people per warehouse, many warehouses per person --------------------------
  // Candidates are admins, staff and active installers (inv_list_candidates). Installers work in their assigned warehouses with no extra role.
  // Admins and staff need the Warehouse Manager role to MANAGE a warehouse; without it they can still see all stock (read-only).
  const typeLabel = c => c.type === 'admin' ? T('Admin', 'مشرف') : c.type === 'installer' ? T('Installer', 'فني') : T('Staff', 'موظف');
  async function loadPeople() {
    const [cands, asg] = await Promise.all([rpc('inv_list_candidates'), rpc('inv_list_assignments')]);
    const roles = new Set(((asg && asg.roles) || []).filter(r => !r.ended_at && r.role === 'warehouse_manager').map(r => String(r.user_id)));
    return { cands: cands || [], roles, asg: asg || { roles: [], warehouses: [] } };
  }
  function peopleField(P, before) {
    const rows = P.cands.map(c => {
      const has = c.type === 'installer' || P.roles.has(String(c.id));
      return `<label style="display:flex;gap:8px;align-items:center;padding:6px 0;text-transform:none;font-weight:500;border-bottom:1px solid var(--line,#EEF0F3);">
        <input type="checkbox" data-p="${esc(c.id)}" ${before.has(String(c.id)) ? 'checked' : ''}>
        <span style="flex:1;min-width:0;"><b class="b">${esc(c.name || c.email)}</b> <span class="small muted" dir="ltr">${esc(c.email || '')}</span></span>
        <span class="small muted">${esc(typeLabel(c))}${has ? '' : ' · ' + T('no Warehouse Manager role', 'بلا دور مدير مستودع')}</span></label>`;
    }).join('');
    const needRole = P.cands.some(c => c.type !== 'installer' && !P.roles.has(String(c.id)));
    return field(T('People', 'الأشخاص'), P.cands.length ? `<div id="inv-ppl" style="max-height:230px;overflow:auto;border:1px solid var(--line,#E5E7EB);border-radius:10px;padding:0 12px;">${rows}</div>` : `<div class="muted small">${T('No eligible admin, staff or installer accounts found.', 'لا توجد حسابات مؤهلة.')}</div>`,
      T('Pick any number of people. They can work in this warehouse; everyone with access can still see the stock of all warehouses.', 'اختر أي عدد من الأشخاص. يمكنهم العمل في هذا المستودع، ويستطيع كل من لديه وصول رؤية مخزون كل المستودعات.'))
      + (needRole ? `<div class="f"><label style="text-transform:none;font-weight:500;"><input type="checkbox" id="inv-ppl-role" onchange="document.getElementById('inv-ppl-reason-box').style.display=this.checked?'':'none'"> ${T('Also give the selected admins and staff the Warehouse Manager role (needed to manage a warehouse)', 'منح المشرفين والموظفين المحددين دور مدير المستودع أيضاً (لازم لإدارة المستودع)')}</label>
        <div id="inv-ppl-reason-box" style="display:none;margin-top:8px;">${reasonField()}</div></div>` : '');
  }
  // Applies the picked set against what was there before: adds the new ones, ends the unticked ones. Returns a short summary.
  async function applyPeople(root, whId, P, before, whName) {
    const grant = !!(root.querySelector('#inv-ppl-role') && root.querySelector('#inv-ppl-role').checked);
    const roleReason = grant ? needReason(root) : '';
    let added = 0, removed = 0, noRole = 0;
    for (const cb of root.querySelectorAll('#inv-ppl [data-p]')) {
      const id = cb.dataset.p, was = before.has(id), c = P.cands.find(x => String(x.id) === id);
      if (cb.checked && !was) {
        if (grant && c && c.type !== 'installer' && !P.roles.has(id)) { await rpc('inv_assign_role', { p_user: id, p_role: 'warehouse_manager', p_reason: roleReason }); P.roles.add(id); }
        await rpc('inv_assign_warehouse', { p_user: id, p_warehouse_id: whId, p_reason: 'Assigned to ' + (whName || 'the warehouse') + ' from Warehouses' });
        added++; if (c && c.type !== 'installer' && !P.roles.has(id)) noRole++;
      } else if (!cb.checked && was) {
        await rpc('inv_end_warehouse_assignment', { p_user: id, p_warehouse_id: whId, p_reason: 'Removed from ' + (whName || 'the warehouse') + ' from Warehouses' });
        removed++;
      }
    }
    return { added, removed, noRole };
  }
  function peopleToast(r) {
    const parts = [];
    if (r.added) parts.push(T(r.added + ' added', 'أُضيف ' + r.added));
    if (r.removed) parts.push(T(r.removed + ' removed', 'أُزيل ' + r.removed));
    if (r.noRole) parts.push(T(r.noRole + ' without the Warehouse Manager role can view but not manage it', r.noRole + ' بلا دور مدير مستودع: يمكنهم العرض لا الإدارة'));
    showToast(parts.length ? parts.join(' · ') : T('No changes', 'لا تغييرات'), 'success');
  }
  async function editPeople(whId, whName, currentIds) {
    let P; try { P = await loadPeople(); } catch (e) { toastErr(e); return; }
    const before = new Set(currentIds.map(String));
    dialog({ title: T('People — ' + whName, 'الأشخاص — ' + whName), okLabel: T('Save', 'حفظ'), body: peopleField(P, before),
      onOk: async (root) => { const r = await applyPeople(root, whId, P, before, whName); peopleToast(r); await loadWhDetail(); await showWarehouses(); } });
  }
  async function warehouseForm(w) {
    const editing = !!w;
    let P = null;
    if (!editing && isMaster()) { try { P = await loadPeople(); } catch (e) { P = null; } }
    dialog({
      title: editing ? T(`Edit warehouse — ${w.name}`, `تعديل المستودع — ${w.name}`) : 'New warehouse', okLabel: editing ? 'Save changes' : 'Create warehouse',
      body: field('Name', `<input class="inp" id="inv-f-name" maxlength="60" value="${esc(w ? w.name : '')}">`, 'The name is also what the invoice warehouse list shows. Old invoices keep the name they were saved with.')
        + field('Code (optional)', `<input class="inp" id="inv-f-code" maxlength="20" value="${esc(w ? (w.code || '') : '')}">`)
        + (editing ? '' : field('Stock handling', `<label style="text-transform:none;font-weight:500;"><input type="checkbox" id="inv-f-stock"> ${T('Enable stock handling', 'تفعيل التعامل مع المخزون')}</label>`))
        + (P ? peopleField(P, new Set()) : ''),
      onOk: async (root) => {
        const reason = editing ? 'Warehouse details changed from Warehouses' : 'Warehouse created from Warehouses';
        if (editing) await rpc('inv_edit_warehouse', { p_id: w.id, p_name: val(root, 'inv-f-name'), p_kind: null, p_parent_id: null, p_code: val(root, 'inv-f-code'), p_reason: reason });
        else {
          if (P && root.querySelector('#inv-ppl-role') && root.querySelector('#inv-ppl-role').checked) needReason(root); // ask for the reason BEFORE anything is created
          const newId = await rpc('inv_create_warehouse', { p_name: val(root, 'inv-f-name'), p_kind: null, p_parent_id: null, p_code: val(root, 'inv-f-code'), p_stock_enabled: !!root.querySelector('#inv-f-stock').checked, p_reason: reason });
          if (P && root.querySelector('#inv-ppl [data-p]:checked')) { const r = await applyPeople(root, newId, P, new Set(), val(root, 'inv-f-name')); showToast(T('Warehouse created', 'أُنشئ المستودع') + ' · ' + T(r.added + ' people assigned', 'عُيّن ' + r.added + ' أشخاص') + (r.noRole ? ' · ' + T(r.noRole + ' without the Warehouse Manager role can view but not manage it', r.noRole + ' بلا دور مدير مستودع: يمكنهم العرض لا الإدارة') : ''), 'success'); await showWarehouses(); return; }
        }
        showToast(editing ? T('Warehouse updated', 'تم تحديث المستودع') : T('Warehouse created', 'أُنشئ المستودع'), 'success');
        await showWarehouses();
      }
    });
  }
  function toggleActive(w) {
    const to = !w.is_active;
    dialog({
      title: T(`${to ? 'Activate' : 'Deactivate'} ${w.name}`, `${to ? 'تفعيل' : 'إيقاف'} ${w.name}`), okLabel: to ? 'Activate' : 'Deactivate',
      body: `<p style="font-size:14px;margin-bottom:14px;">${to ? 'The warehouse becomes usable again.' : 'Deactivating also switches stock handling off. A warehouse that still holds stock (or units in transit), or has open documents, cannot be deactivated. Nothing is deleted and history is kept.'}</p>`,
      onOk: async (root) => { await rpc('inv_set_warehouse_active', { p_id: w.id, p_active: to, p_reason: to ? 'Warehouse activated from Warehouses' : 'Warehouse deactivated from Warehouses' }); showToast('Warehouse ' + (to ? 'activated' : 'deactivated'), 'success'); await showWarehouses(); }
    });
  }
  function toggleStock(w) {
    const to = !w.stock_enabled;
    dialog({
      title: T(`Stock handling — ${w.name}`, `التعامل مع المخزون — ${w.name}`), okLabel: to ? 'Enable' : 'Disable',
      body: `<p style="font-size:14px;margin-bottom:14px;">${to ? 'Enable stock handling for this warehouse. It must be active.' : 'Disable stock handling. Not possible while the warehouse holds stock.'}</p>`,
      onOk: async (root) => { await rpc('inv_set_warehouse_stock', { p_id: w.id, p_enabled: to, p_reason: to ? 'Stock handling enabled from Warehouses' : 'Stock handling disabled from Warehouses' }); showToast('Stock handling ' + (to ? 'enabled' : 'disabled'), 'success'); await showWarehouses(); }
    });
  }
  async function warehouseDetail(id) {
    let d;
    try { d = await rpc('inv_warehouse_detail', { p_id: id }); } catch (e) { toastErr(e); return; }
    const w = d.warehouse, st = d.stock || {};
    const who = a => a.user ? `<b class="b">${esc(a.user.name || a.user.email)}</b><div class="small muted" dir="ltr">${esc(a.user.email || '')}</div>` : esc(a.user_id);
    dialog({
      title: w.name, wide: true, noFooter: true, drawer: true,
      body: `<dl class="strip" style="margin:0 0 16px;"><div><dt>Code</dt><dd><b>${esc(w.code || '—')}</b></dd></div><div><dt>Status</dt><dd>${whStatus(w)}</dd></div><div><dt>Stock handling</dt><dd>${whStock(w)}</dd></div><div><dt>Created</dt><dd><b>${esc(fmtDate(w.created_at))}</b></dd></div></dl>
        <p class="small muted" style="margin-bottom:16px;">${T(`${st.lines || 0} stock line(s) · available ${num(st.available)} · in transit ${num(st.in_transit)}${w.has_history ? ' · has stock history (cannot be deleted)' : ''}`, `${st.lines || 0} سطر مخزون · المتاح ${num(st.available)} · في الطريق ${num(st.in_transit)}${w.has_history ? ' · له سجل مخزون (لا يمكن حذفه)' : ''}`)}</p>
        <div class="ch" style="padding:0 0 8px;"><h2>People assigned to this warehouse</h2></div>
        ${(d.assignments || []).length ? tableWrap(`<table><thead><tr><th>User</th><th>Since</th><th>Status</th><th>Reason</th></tr></thead><tbody>${d.assignments.map(a => `<tr><td>${who(a)}</td><td class="small">${esc(fmtDate(a.assigned_at))}</td><td>${a.ended_at ? UI.chip('', T('Ended ' + fmtDate(a.ended_at), 'انتهى ' + fmtDate(a.ended_at))) : UI.chip('green', 'Active')}</td><td class="small">${esc(a.reason || '')}${a.end_reason ? '<br>' + esc(T('Ended: ', 'سبب الإنهاء: ') + a.end_reason) : ''}</td></tr>`).join('')}</tbody></table>`) : `<div class="small muted">${T('Nobody is assigned.', 'لم يُخصص أحد.')}</div>`}`
    });
  }

  // ---------- 2. Items (inventory item configuration) ---------------------------
  const IT = { items: [], q: '', f: 'all' };
  async function showProducts() {
    const el = panelEl('inv-products');
    el.innerHTML = '<div class="card"><div style="padding:24px;color:var(--muted);">Loading…</div></div>';
    try { IT.items = await rpc('inv_list_items') || []; } catch (e) { el.innerHTML = `<div class="card"><div style="padding:24px;">${esc(e.message)}</div></div>`; return; }
    renderItems();
  }
  // Automatic deduction applies only to H2O products that are serial-tracked (the engine's own rule); the Master Admin switches it.
  const canAuto = i => i.kind === 'product' && i.tracking === 'serial' && i.is_active && i.stock_enabled;
  const autoCell = i => i.kind !== 'product' || i.tracking !== 'serial' ? '<span class="muted">—</span>' : (i.auto_install_deduct ? UI.chip('green', T('On', 'مفعّل')) : UI.chip('', T('Off', 'متوقف')));
  function itemAuto(i) {
    const to = !i.auto_install_deduct;
    dialog({ title: T((to ? 'Turn on' : 'Turn off') + ' automatic deduction for ' + i.sku, (to ? 'تفعيل' : 'إيقاف') + ' الخصم التلقائي للصنف ' + i.sku), okLabel: to ? T('Turn on', 'تفعيل') : T('Turn off', 'إيقاف'),
      body: `<p class="small muted" style="margin:0 0 12px;">${esc(to ? T('When an installer submits an installation report for a booking that includes this product, one stock issue is created and approved automatically from the booking\'s source warehouse, using the serial numbers the installer entered.', 'عند إرسال الفني تقرير تركيب لحجز يتضمن هذا المنتج، يُنشأ إذن صرف واحد ويُعتمد تلقائياً من مستودع المصدر للحجز بالأرقام التسلسلية التي أدخلها الفني.')
        : T('Installations of this product will no longer deduct stock automatically and will not appear as problems. You can still issue stock by hand.', 'لن تخصم تركيبات هذا المنتج المخزون تلقائياً ولن تظهر كمشكلات. يمكنك صرف المخزون يدوياً.'))}</p>`,
      onOk: async (root) => { await rpc('inv_set_item_auto_deduct', { p_item_id: i.id, p_enabled: to, p_reason: to ? 'Automatic deduction turned on from Items' : 'Automatic deduction turned off from Items' }); showToast(to ? T('Automatic deduction is on', 'الخصم التلقائي مفعّل') : T('Automatic deduction is off', 'الخصم التلقائي متوقف'), 'success'); await showProducts(); } });
  }
  function renderItems() {
    const el = panelEl('inv-products'), master = isMaster(), items = IT.items;
    const q = IT.q.trim().toLowerCase();
    const live = i => i.is_active, has = i => Number(i.on_hand) > 0;
    const cnt = { all: items.length, in: items.filter(i => live(i) && has(i)).length, out: items.filter(i => live(i) && !has(i)).length, off: items.filter(i => !live(i)).length };
    const byPill = i => IT.f === 'all' || (IT.f === 'off' ? !live(i) : live(i) && (IT.f === 'in' ? has(i) : !has(i)));
    const rows = items.filter(i => byPill(i) && (!q || (i.sku + ' ' + i.name + ' ' + (i.product_name || '')).toLowerCase().includes(q)));
    // Products are created in ONE place: Units & Sales > Products (v156). This page only lists and manages the items.
    const canCreate = typeof can === 'function' && can('__products__');
    const acts = '';
    el.innerHTML = top('inv-products', null, acts)
      + `<p class="small muted" style="margin:0 0 4px;">${T('Items reuse the existing H2O product list. Prices, warranty and invoicing stay on the Products page and are not copied here.', 'تعيد الأصناف استخدام قائمة منتجات H2O الحالية. تبقى الأسعار والضمان والفوترة في صفحة المنتجات ولا تُنسخ هنا.')} ${T('New products and their stock settings are created under Units &amp; Sales → Products.', 'تُنشأ المنتجات الجديدة وإعدادات مخزونها من الوحدات والمبيعات ← المنتجات.')}${canCreate ? ` <a href="#" id="inv-it-central">${T('Open Products', 'فتح المنتجات')}</a>` : ''}</p>`
      + UI.pills(IT.f, [['all', T('All', 'الكل'), cnt.all], ['in', T('In stock', 'في المخزون'), cnt.in], ['out', T('Out of stock', 'نفد المخزون'), cnt.out], ['off', T('Inactive', 'غير نشط'), cnt.off]], searchBox('inv-it-q', IT.q, T('Name, SKU or H2O product', 'الاسم أو الرمز أو منتج H2O')))
      + `<section class="card">${rows.length ? tableWrap(`<table><thead><tr><th>Item</th><th>H2O product</th><th>Kind</th><th>Serial tracking</th><th>${T('Auto deduction', 'الخصم التلقائي')}</th><th>Stock handling</th><th class="num">On hand</th><th>Status</th><th></th></tr></thead><tbody>${rows.map(i => `<tr>
        <td><span class="prod"><span class="ph" aria-hidden="true">${UI.ic('package')}</span><span><b>${esc(i.name)}</b><small class="n" dir="ltr">${esc(i.sku)}</small></span></span></td>
        <td>${i.product_name ? esc(i.product_name) : '<span class="muted">—</span>'}</td><td>${esc(ITEM_KIND[i.kind] || i.kind)}</td>
        <td>${i.tracking === 'serial' ? 'Serial' : '<span class="muted">None</span>'}</td><td>${autoCell(i)}</td><td>${i.stock_enabled ? UI.chip('blue', 'Enabled') : UI.chip('', 'Off')}</td>
        <td class="num"><span class="n" dir="ltr">${esc(num(i.on_hand))}</span> <span class="muted small">${esc(i.unit)}</span></td><td>${i.is_active ? UI.chip('green', 'Active') : UI.chip('', 'Inactive')}</td>
        <td style="white-space:nowrap;text-align:end;">${master ? `${canAuto(i) ? `<button class="btn q sm" data-auto="${esc(i.id)}">${i.auto_install_deduct ? T('Turn auto deduction off', 'إيقاف الخصم التلقائي') : T('Turn auto deduction on', 'تفعيل الخصم التلقائي')}</button> ` : ''}<button class="btn q sm" data-edit="${esc(i.id)}">Edit</button>
          <button class="btn ${i.is_active ? 'd' : ''} sm" data-active="${esc(i.id)}">${i.is_active ? 'Deactivate' : 'Activate'}</button>` : ''}</td></tr>`).join('')}</tbody></table>`) : empty(items.length ? T('No item matches.', 'لا يوجد صنف مطابق.') : T('No items are configured yet.', 'لم تُضف أصناف بعد.') + (master ? T(' Use “Add product” to add one.', ' استخدم «إضافة منتج» لإضافة صنف.') : ''))}</section>`;
    const byId = id => items.find(i => i.id === id);
    el.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => itemEdit(byId(b.dataset.edit)));
    el.querySelectorAll('[data-auto]').forEach(b => b.onclick = () => itemAuto(byId(b.dataset.auto)));
    el.querySelectorAll('[data-active]').forEach(b => b.onclick = () => itemActive(byId(b.dataset.active)));
    el.querySelectorAll('[data-pill]').forEach(b => b.onclick = () => { IT.f = b.dataset.pill; renderItems(); });
    el.querySelector('#inv-it-q').oninput = e => { IT.q = e.target.value; const pos = e.target.selectionStart; renderItems(); const i = el.querySelector('#inv-it-q'); i.focus(); i.setSelectionRange(pos, pos); };
    const central = el.querySelector('#inv-it-central');
    if (central) central.onclick = ev => { ev.preventDefault(); const nav = document.querySelector('.nav-item[onclick*="showPanel(\'products\'"]'); if (nav) nav.click(); };
  }
  function itemEdit(i) {
    const lock = i.has_history ? ' disabled' : '';
    dialog({
      title: T(`Edit item — ${i.sku}`, `تعديل الصنف — ${i.sku}`), okLabel: 'Save changes',
      body: (i.has_history ? `<div style="font-size:12px;color:var(--muted);margin-bottom:12px;">${T('This item has stock history, so its SKU, unit and serial tracking are locked. The name can still change.', 'لهذا الصنف سجل مخزون، لذلك يُقفل رمزه ووحدته وتتبعه بالأرقام التسلسلية. يمكن تغيير الاسم فقط.')}</div>` : '')
        + field('Name', `<input class="inp" id="inv-i-name" maxlength="120" value="${esc(i.name)}">`)
        + field('SKU / inventory code', `<input class="inp" id="inv-i-sku" maxlength="40" value="${esc(i.sku)}"${lock}>`)
        + field('Unit', `<input class="inp" id="inv-i-unit" maxlength="20" value="${esc(i.unit)}"${lock}>`)
        + field('Serial tracking', `<select class="sel" id="inv-i-track"${lock}>${opts([{ v: 'none', t: 'No serial numbers' }, { v: 'serial', t: 'Every unit has a serial number' }], i.tracking)}</select>`)
        + field('Stock handling', `<select class="sel" id="inv-i-stock">${opts([{ v: 'true', t: 'Enabled' }, { v: 'false', t: 'Off (cannot be posted)' }], String(i.stock_enabled))}</select>`, 'Cannot be switched off while the item has stock.'),
      onOk: async (root) => {
        const reason = 'Item details changed from Items';
        const diff = (id, old) => { const v = val(root, id); return v !== String(old) ? v : null; };
        await rpc('inv_update_item', { p_item_id: i.id, p_name: diff('inv-i-name', i.name), p_unit: i.has_history ? null : diff('inv-i-unit', i.unit), p_sku: i.has_history ? null : diff('inv-i-sku', i.sku),
          p_tracking: i.has_history ? null : diff('inv-i-track', i.tracking), p_stock_enabled: (val(root, 'inv-i-stock') === 'true') !== i.stock_enabled ? val(root, 'inv-i-stock') === 'true' : null, p_reason: reason });
        showToast('Item updated', 'success'); await showProducts();
      }
    });
  }
  function itemActive(i) {
    const to = !i.is_active;
    dialog({ title: T(`${to ? 'Activate' : 'Deactivate'} ${i.sku}`, `${to ? 'تفعيل' : 'إيقاف'} ${i.sku}`), okLabel: to ? 'Activate' : 'Deactivate', body: `<p style="font-size:14px;margin-bottom:14px;">${to ? 'The item can be used on new documents again.' : 'The item can no longer be used on new documents. Its history is kept.'}</p>`,
      onOk: async (root) => { await rpc('inv_set_item_active', { p_item_id: i.id, p_active: to, p_reason: to ? 'Item activated from Items' : 'Item deactivated from Items' }); showToast('Item ' + (to ? 'activated' : 'deactivated'), 'success'); await showProducts(); } });
  }

  // ---------- 3. Warehouse managers ---------------------------------------------
  const MG = { f: 'people' };
  async function showManagers() {
    const el = panelEl('inv-managers');
    el.innerHTML = '<div class="card"><div style="padding:24px;color:var(--muted);">Loading…</div></div>';
    let cands, asg;
    try { [cands, asg] = await Promise.all([rpc('inv_list_candidates'), rpc('inv_list_assignments')]); } catch (e) { el.innerHTML = `<div class="card"><div style="padding:24px;">${esc(e.message)}</div></div>`; return; }
    cands = (cands || []).filter(c => c.type !== 'installer'); asg = asg || { roles: [], warehouses: [] }; // installers work through the installer role, never the Warehouse Manager role
    const activeRole = new Set((asg.roles || []).filter(r => !r.ended_at && r.role === 'warehouse_manager').map(r => r.user_id));
    const whCount = {}; (asg.warehouses || []).filter(a => !a.ended_at).forEach(a => { whCount[a.user_id] = (whCount[a.user_id] || 0) + 1; });
    const roles = asg.roles || [];
    const people = `<section class="card">${cands.length ? tableWrap(`<table><thead><tr><th>User</th><th>Account type</th><th>Warehouse Manager</th><th class="num">Warehouses</th><th></th></tr></thead><tbody>${cands.map(c => { const on = activeRole.has(c.id); return `<tr>
        <td><b class="b">${esc(c.name || c.email)}</b><br><span class="small muted" dir="ltr">${esc(c.email || '')}</span></td><td>${c.type === 'admin' ? 'Admin' : 'Staff'}</td>
        <td>${on ? UI.chip('green', 'Active') : UI.chip('', 'Not assigned')}</td><td class="num">${on ? esc(whCount[c.id] || 0) : '<span class="muted">—</span>'}</td>
        <td style="text-align:end;white-space:nowrap;"><button class="btn ${on ? 'd' : 'p'} sm" data-user="${esc(c.id)}" data-on="${on ? '1' : ''}">${on ? 'Remove role' : 'Make Warehouse Manager'}</button></td></tr>`; }).join('')}</tbody></table>`) : empty(T('No eligible admin or staff accounts found.', 'لا توجد حسابات إدارية أو موظفين مؤهلة.'))}</section>`;
    const history = `<section class="card">${UI.ch(T('Role history', 'سجل الأدوار'), '', T('Every role given or ended, with who did it and why', 'كل دور مُنح أو أُنهي، ومن فعل ذلك ولماذا'))}
      ${roles.length ? tableWrap(`<table><thead><tr><th>User</th><th>Assigned</th><th>By</th><th>Reason</th><th>Status</th></tr></thead><tbody>${roles.map(r => `<tr>
        <td><b class="b">${esc(r.user ? (r.user.name || r.user.email) : r.user_id)}</b></td><td class="small">${esc(fmtDate(r.assigned_at))}</td><td>${esc(r.assigned_by_user ? (r.assigned_by_user.name || r.assigned_by_user.email) : '')}</td><td class="small">${esc(r.reason || '')}</td>
        <td>${r.ended_at ? UI.chip('', T('Ended ' + fmtDate(r.ended_at), 'انتهى ' + fmtDate(r.ended_at))) + `<div class="small muted">${esc(r.end_reason || '')}</div>` : UI.chip('green', 'Active')}</td></tr>`).join('')}</tbody></table>`) : empty(T('No role changes yet.', 'لا توجد تغييرات في الأدوار بعد.'))}</section>`;
    el.innerHTML = top('inv-managers')
      + `<div style="margin-bottom:12px;">${UI.note('blue', 'info', T('Any active admin or staff account can be made a Warehouse Manager. The role alone gives no warehouse access: assign warehouses under “User Warehouse Access”. Technicians are not given inventory ownership.', 'يمكن منح أي حساب إداري أو موظف نشط دور مدير المستودع. الدور وحده لا يمنح وصولاً إلى أي مستودع: خصّص المستودعات من «وصول المستخدمين إلى المستودعات». لا يُمنح الفنيون ملكية المخزون.'))}</div>`
      + UI.pills(MG.f, [['people', T('People', 'الأشخاص'), cands.length], ['history', T('Role history', 'سجل الأدوار'), roles.length]], `<span class="small muted">${T(`${activeRole.size} hold the role`, `${activeRole.size} يحملون الدور`)}</span>`)
      + (MG.f === 'people' ? people : history);
    el.querySelectorAll('[data-pill]').forEach(b => b.onclick = () => { MG.f = b.dataset.pill; showManagers(); });
    el.querySelectorAll('[data-user]').forEach(b => b.onclick = () => {
      const c = cands.find(x => x.id === b.dataset.user); const on = !!b.dataset.on;
      dialog({ title: T(`${on ? 'Remove Warehouse Manager role from' : 'Make Warehouse Manager:'} ${c.name || c.email}`, `${on ? 'إزالة دور مدير المستودع من' : 'جعله مدير مستودع:'} ${c.name || c.email}`), okLabel: on ? 'Remove role' : 'Assign role',
        body: (on ? `<p style="font-size:14px;margin-bottom:14px;">${T('Their warehouse assignments stay on record but stop working while they have no role.', 'تبقى تخصيصات مستودعاتهم مسجلة لكنها تتوقف عن العمل ما دام لا دور لديهم.')}</p>` : '') + reasonField(),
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
    const nm = a => `<b class="b">${esc(a.user ? (a.user.name || a.user.email) : a.user_id)}</b>`;
    const mgr = rules.filter(r => r.role === 'warehouse_manager');
    const liveOvr = ovr.filter(o => !o.ended_at);
    const addBtn = (id, label) => managers.length ? `<button class="btn p sm" id="${id}">${UI.ic('plus', 's')}${label}</button>` : '';
    el.innerHTML = top('inv-access', null, '') + `
    <section class="card">${UI.ch(T('User warehouse access', 'وصول المستخدمين إلى المستودعات'), addBtn('inv-ac-add', 'Assign warehouse'), T('A user can have many warehouses and a warehouse can have many users.', 'يمكن أن يكون للمستخدم عدة مستودعات وللمستودع عدة مستخدمين.'))}
      ${managers.length ? '' : infoNote(T('<b>No Warehouse Managers yet</b> — assign the role first under “Warehouse Managers”.', '<b>لا يوجد مديرو مستودعات بعد</b> — امنح الدور أولاً من «مديرو المستودعات».'))}
      ${active.length ? tableWrap(`<table><thead><tr><th>User</th><th>Warehouse</th><th>Since</th><th>Reason</th><th></th></tr></thead><tbody>${active.map(a => `<tr>
        <td>${nm(a)}</td><td>${esc(a.warehouse_name)}</td><td class="small">${esc(fmtDate(a.assigned_at))}</td><td class="small">${esc(a.reason || '')}</td>
        <td style="text-align:end;"><button class="btn d sm" data-revoke="${esc(a.user_id)}" data-wh="${esc(a.warehouse_id)}">Revoke</button></td></tr>`).join('')}</tbody></table>`) : empty(T('No warehouse assignments.', 'لا توجد تخصيصات مستودعات.'))}
    </section>
    <section class="card">${UI.ch(T('What a Warehouse Manager may do', 'ما يُسمح لمدير المستودع بفعله'))}
      ${infoNote(T('These defaults are <b>proposed</b> and pending management confirmation. The Master Admin always has full access. “Fixed” rows cannot be changed. A document can never be approved by the person who created or submitted it, whatever these rules say.', 'هذه الإعدادات الافتراضية <b>مقترحة</b> وبانتظار تأكيد الإدارة. للمشرف العام وصول كامل دائماً. الصفوف «الثابتة» لا تتغير. لا يمكن اعتماد مستند من الشخص الذي أنشأه أو أرسله مهما كانت هذه القواعد.'))}
      ${tableWrap(`<table><thead><tr><th>Action</th><th>Warehouse Manager</th></tr></thead><tbody>${mgr.map(r => `<tr><td>${esc(ACTION_LABEL[r.action] || r.action)}<div class="small muted n" dir="ltr">${esc(r.action)}</div></td>
        <td>${r.configurable ? `<select class="sel" style="max-width:260px;padding:8px 10px;" data-rule="${esc(r.action)}" data-old="${esc(r.scope)}">${opts((r.allowed_scopes || []).map(s => ({ v: s, t: SCOPE_LABEL[s] || s })), r.scope)}</select>` : `${esc(SCOPE_LABEL[r.scope] || r.scope)} ${UI.chip('', 'Fixed')}`}</td></tr>`).join('')}</tbody></table>`)}
    </section>
    <section class="card">${UI.ch(T('Permissions for one person at one warehouse', 'صلاحيات شخص واحد في مستودع واحد'), addBtn('inv-ov-add', 'Add'))}
      ${infoNote(T('Refine the defaults above for ONE person at ONE warehouse and ONE action. <b>Deny</b> always wins. <b>Allow</b> adds an action the default does not give, and only works while the person is assigned to that warehouse. Fixed rules cannot be overridden, and nobody can ever approve a document they created or submitted.', 'عدّل الإعدادات الافتراضية أعلاه لشخص واحد في مستودع واحد ولإجراء واحد. <b>المنع</b> هو الغالب دائماً. <b>السماح</b> يضيف إجراءً لا يمنحه الافتراضي، ولا يعمل إلا ما دام الشخص مخصصاً لذلك المستودع. لا تُلغى القواعد الثابتة، ولا يمكن لأحد اعتماد مستند أنشأه أو أرسله.'))}
      ${liveOvr.length ? tableWrap(`<table><thead><tr><th>User</th><th>Warehouse</th><th>Action</th><th>Effect</th><th>Since</th><th>Reason</th><th></th></tr></thead><tbody>${liveOvr.map(o => `<tr>
        <td><b class="b">${esc(o.user ? (o.user.name || o.user.email) : o.user_id)}</b></td><td>${esc(o.warehouse_name)}</td><td>${esc(ACTION_LABEL[o.action] || o.action)}</td>
        <td>${o.effect === 'deny' ? UI.chip('red', 'Deny') : UI.chip('green', 'Allow')}</td><td class="small">${esc(fmtDate(o.assigned_at))}</td><td class="small">${esc(o.reason || '')}</td>
        <td style="text-align:end;"><button class="btn q sm" data-ov-clear="${esc(o.id)}">Back to default</button></td></tr>`).join('')}</tbody></table>`) : empty(T('No overrides: everybody follows the defaults above.', 'لا توجد استثناءات: الجميع يتبع الإعدادات الافتراضية أعلاه.'))}
    </section>
    <section class="card">${UI.ch(T('Assignment history', 'سجل التخصيص'), '', T('Who was given access, until when, and why it ended', 'من مُنح الوصول وحتى متى ولماذا انتهى'))}
      ${ended.length ? tableWrap(`<table><thead><tr><th>User</th><th>Warehouse</th><th>From</th><th>Ended</th><th>Reason ended</th></tr></thead><tbody>${ended.map(a => `<tr><td>${nm(a)}</td><td>${esc(a.warehouse_name)}</td><td class="small">${esc(fmtDate(a.assigned_at))}</td><td class="small">${esc(fmtDate(a.ended_at))}</td><td class="small">${esc(a.end_reason || '')}</td></tr>`).join('')}</tbody></table>`) : empty(T('No ended assignments.', 'لا توجد تخصيصات منتهية.'))}
    </section>`;
    const add = el.querySelector('#inv-ac-add');
    if (add) add.onclick = () => dialog({ title: 'Assign a warehouse', okLabel: 'Assign',
      body: field('Warehouse Manager', `<select class="sel" id="inv-a-user">${opts(managers.map(m => ({ v: m.user_id, t: m.user ? (m.user.name || m.user.email) : m.user_id })), '')}</select>`)
        + field('Warehouse', `<select class="sel" id="inv-a-wh">${opts(whs.filter(w => w.is_active).map(w => ({ v: w.id, t: w.name })), '')}</select>`),
      onOk: async (root) => { await rpc('inv_assign_warehouse', { p_user: val(root, 'inv-a-user'), p_warehouse_id: parseInt(val(root, 'inv-a-wh'), 10), p_reason: 'Warehouse assigned from Warehouse access' }); showToast('Warehouse assigned', 'success'); await showAccess(); } });
    const ovAdd = el.querySelector('#inv-ov-add');
    if (ovAdd) ovAdd.onclick = () => dialog({ title: 'Permission for one person at one warehouse', okLabel: 'Save',
      body: field('Warehouse Manager', `<select class="sel" id="inv-o-user">${opts(managers.map(m => ({ v: m.user_id, t: m.user ? (m.user.name || m.user.email) : m.user_id })), '')}</select>`)
        + field('Warehouse', `<select class="sel" id="inv-o-wh">${opts(whs.filter(w => w.is_active).map(w => ({ v: w.id, t: w.name })), '')}</select>`)
        + field('Action', `<select class="sel" id="inv-o-act">${opts(mgr.filter(r => r.configurable).map(r => ({ v: r.action, t: ACTION_LABEL[r.action] || r.action })), '')}</select>`)
        + field('Effect', `<select class="sel" id="inv-o-eff">${opts([{ v: 'deny', t: 'Deny (always wins)' }, { v: 'allow', t: 'Allow (only while assigned to that warehouse)' }], 'deny')}</select>`) + reasonField(),
      onOk: async (root) => { await rpc('inv_set_user_permission', { p_user: val(root, 'inv-o-user'), p_warehouse: parseInt(val(root, 'inv-o-wh'), 10), p_action: val(root, 'inv-o-act'), p_effect: val(root, 'inv-o-eff'), p_reason: needReason(root) }); showToast('Permission saved', 'success'); await showAccess(); } });
    el.querySelectorAll('[data-ov-clear]').forEach(b => b.onclick = () => {
      const o = ovr.find(x => String(x.id) === b.dataset.ovClear); if (!o) return;
      dialog({ title: 'Back to the default', okLabel: 'Restore default', body: `<p style="font-size:14px;margin-bottom:14px;">${T(`${o.user ? (o.user.name || o.user.email) : ''} · ${o.warehouse_name} · ${ACTION_LABEL[o.action] || o.action} follows the default again.`, `${o.user ? (o.user.name || o.user.email) : ''} · ${o.warehouse_name} · ${ACTION_AR[o.action] || o.action} يتبع الإعداد الافتراضي من جديد.`)}</p>` + reasonField(),
        onOk: async (root) => { await rpc('inv_set_user_permission', { p_user: o.user_id, p_warehouse: o.warehouse_id, p_action: o.action, p_effect: 'clear', p_reason: needReason(root) }); showToast('Default restored', 'success'); await showAccess(); } });
    });
    el.querySelectorAll('[data-revoke]').forEach(b => b.onclick = () => dialog({ title: 'Revoke warehouse access', okLabel: 'Revoke', body: `<p style="font-size:14px;margin-bottom:14px;">${T('They will no longer be able to manage stock in this warehouse. The assignment stays in the history.', 'لن يتمكن من إدارة المخزون في هذا المستودع. يبقى التخصيص في السجل.')}</p>`,
      onOk: async (root) => { await rpc('inv_end_warehouse_assignment', { p_user: b.dataset.revoke, p_warehouse_id: parseInt(b.dataset.wh, 10), p_reason: 'Warehouse access removed from Warehouse access' }); showToast('Access revoked', 'success'); await showAccess(); } }));
    el.querySelectorAll('[data-rule]').forEach(sel => sel.onchange = () => {
      const old = sel.dataset.old, to = sel.value;
      dialog({ title: T(`Change “${ACTION_LABEL[sel.dataset.rule] || sel.dataset.rule}”`, `تغيير «${ACTION_AR[sel.dataset.rule] || sel.dataset.rule}»`), okLabel: 'Change',
        body: `<p style="font-size:14px;margin-bottom:14px;">${T(`Warehouse Manager scope: <b>${esc(SCOPE_LABEL[old] || old)}</b> → <b>${esc(SCOPE_LABEL[to] || to)}</b>`, `نطاق مدير المستودع: <b>${esc(SCOPE_AR[old] || old)}</b> ← <b>${esc(SCOPE_AR[to] || to)}</b>`)}</p>` + reasonField(),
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
    if (!ST.wh || !whs.some(w => String(w.id) === String(ST.wh))) { const own = myWarehouseIds(); ST.wh = ((own && whs.find(w => own.has(String(w.id)))) || whs[0] || {}).id || null; }   // open on the person's own warehouse when they have one
    el.innerHTML = top('inv-stock', [{ l: T('Stock-enabled warehouses', 'مستودعات تتعامل مع المخزون'), v: whs.length, s: T('you can view', 'يمكنك عرضها'), i: 'warehouse' }]) + `<div class="card">${head('Warehouse stock')}
      <div style="padding:16px 24px 0;"><div class="filter-bar" style="margin-bottom:8px;"><select id="inv-st-wh" ${whs.length ? '' : 'disabled'}>${whs.length ? opts(whs.map(w => ({ v: w.id, t: w.name })), ST.wh) : '<option>No stock-enabled warehouse</option>'}</select></div></div>
      <div id="inv-st-body"></div></div>
      <div class="card" style="margin-top:20px;">${head('Recent stock movements')}<div id="inv-led-body"></div></div>`;
    const body = el.querySelector('#inv-st-body');
    const ledBody = el.querySelector('#inv-led-body');
    const loadLedger = async () => {
      if (!ST.wh) { ledBody.innerHTML = empty('No warehouse selected.'); return; }
      { const own = myWarehouseIds(); if (own && !own.has(String(ST.wh))) { ledBody.innerHTML = empty(T('You can view the stock of every warehouse. The movement history is shown for the warehouses assigned to you.', 'يمكنك عرض مخزون كل المستودعات. يظهر سجل الحركة للمستودعات المخصصة لك فقط.')); return; } }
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
        const [stockRows, allItems] = await Promise.all([rpc('inv_stock', { p_warehouse_id: parseInt(ST.wh, 10) }), rpc('inv_list_items').catch(() => null)]);
        const rows0 = stockRows || [], seen = new Set(rows0.filter(r => r.bucket !== 'in_transit').map(r => String(r.sku)));
        // an active, stock-enabled item that has no balance in this warehouse yet is shown with quantity 0 (it was just added, or nothing was received)
        const zero = (allItems || []).filter(i => i.is_active && i.stock_enabled && !seen.has(String(i.sku))).map(i => ({ item: i.name, sku: i.sku, bucket: 'available', on_hand: 0, unit: i.unit }));
        const rows = rows0.concat(zero).sort((a, b) => String(a.item).localeCompare(String(b.item)) || (a.bucket === 'in_transit') - (b.bucket === 'in_transit'));
        body.innerHTML = `<p class="small muted" style="padding:0 24px 8px;margin:0;">${T('Quantities change only through posted documents (goods receipt, goods issue, transfers). An item with no stock here shows 0.', 'تتغير الكميات فقط عبر المستندات المرحّلة (سند الاستلام، سند الصرف، التحويلات). الصنف الذي لا مخزون له هنا يظهر بكمية 0.')}</p>` + (rows.length ? tableWrap(`<table><thead><tr><th>Item</th><th>SKU</th><th>Bucket</th><th style="text-align:right;">Quantity</th></tr></thead><tbody>${rows.map(r => `<tr><td>${esc(r.item)}</td><td>${esc(r.sku)}</td><td>${r.bucket === 'in_transit' ? badge('In transit', 'status-in_progress') : badge('Available', 'status-completed')}</td><td style="text-align:right;">${esc(num(r.on_hand))}${r.unit ? ` <span class="muted small">${esc(r.unit)}</span>` : ''}</td></tr>`).join('')}</tbody></table>`) : empty(T('No stock recorded in this warehouse.', 'لا يوجد مخزون مسجل في هذا المستودع.')));
      } catch (e) { body.innerHTML = empty(e.hint === 'module_off' || /off/i.test(e.message) ? 'Stock is not available while the inventory module is off.' : e.message); }
    };
    sel.onchange = () => { ST.wh = sel.value; load(); loadLedger(); };
    load(); loadLedger();
  }

  // ---------- 6. Settings ---------------------------------------------------------
  // Standalone Settings layout: the module card with the On / Read only / Off switch, then the rest. Changing the state still goes through
  // the same dialog (reason required) and the same RPC. Automatic installation GIN shows the real database setting (ON or OFF), read only, with no control at all.
  const STATE_NAME = { off: ['OFF', 'متوقف'], read_only: ['READ-ONLY', 'للقراءة فقط'], on: ['ON', 'يعمل'] };
  const STATE_CHIP = { on: ['green', 'On'], read_only: ['amber', 'Read only'], off: ['', 'Off'] };
  async function showSettings() {
    const el = panelEl('inv-settings');
    el.innerHTML = '<div class="card"><div style="padding:24px;color:var(--muted);">Loading…</div></div>';
    let s, log;
    try { [s, log] = await Promise.all([rpc('inv_get_settings'), rpc('inv_audit_log', { p_limit: 50, p_table: null })]); } catch (e) { el.innerHTML = `<div class="card"><div style="padding:24px;">${esc(e.message)}</div></div>`; return; }
    const c = s.counts || {};
    const ag = typeof s.install_auto_gin === 'boolean' ? s.install_auto_gin : null;   // the real database setting, shown read-only
    const sn = STATE_NAME[s.state] || [s.state, s.state], sc = STATE_CHIP[s.state] || ['', s.state];
    const fig = (l, v) => `<div><dt>${esc(l)}</dt><dd><b>${v}</b></dd></div>`;
    const stateBtn = (k, ic, label) => `<button type="button" data-st="${k}" aria-pressed="${s.state === k}">${ic ? UI.ic(ic, 's') + ' ' : ''}${label}</button>`;
    el.innerHTML = top('inv-settings') + `
    <section class="card"><div class="ch" style="align-items:flex-start;"><div><h2>Inventory module</h2><p>${T('Only the Master Admin can switch it. Data is always kept, whatever the setting.', 'المشرف العام فقط يستطيع تغييره. البيانات محفوظة دائماً مهما كان الإعداد.')}</p></div><div class="x">${UI.chip(sc[0], sc[1])}</div></div>
      <div class="cb" style="display:flex;gap:14px;flex-wrap:wrap;align-items:center;">
        <div class="seg" role="group" aria-label="Module state">${stateBtn('on', 'power', 'On')}${stateBtn('read_only', 'lock', 'Read only')}${stateBtn('off', '', 'Off')}</div>
        <button class="btn sm" id="inv-se-change" type="button">Change module state</button>
        <span class="small muted">${T(`Module state: ${sn[0]}`, `حالة الوحدة: ${sn[1]}`)}</span>
      </div>
      <dl class="strip"><div><dt>Warehouses</dt><dd><b>${esc(c.warehouses == null ? 0 : c.warehouses)}</b> <span class="small muted">${T(`(${c.stock_enabled || 0} stock-enabled)`, `(${c.stock_enabled || 0} تتعامل مع المخزون)`)}</span></dd></div>${fig('Items', esc(c.items == null ? 0 : c.items))}${fig('Active managers', esc(c.managers == null ? 0 : c.managers))}${fig('Warehouse assignments', esc(c.assignments == null ? 0 : c.assignments))}</dl>
    </section>
    <section class="card" id="inv-se-autogin"><div class="ch"><h2>${T('Automatic installation GIN', 'إذن الصرف التلقائي للتركيب')}</h2><p>${T('Read only', 'للعرض فقط')}</p><div class="x">${UI.ic('lock')}</div></div>
      <div class="cb"><b style="font-size:16px;" id="inv-se-autogin-state" data-autogin="${ag === true ? 'on' : ag === false ? 'off' : 'unknown'}">${ag === true ? T('ON', 'يعمل') : ag === false ? T('OFF', 'متوقف') : T('Unavailable', 'غير متاح')}</b>
        <p class="small muted" style="margin-top:6px;">${ag === true
          ? T('When an installer submits the inspection report, the goods issue for the installed products is created, approved and posted automatically from the booking\'s source warehouse. Anything that cannot be posted goes to Pending Reconciliation.', 'عند تسليم الفني لتقرير الفحص، يُنشأ إذن صرف المنتجات المركّبة ويُعتمد ويُرحَّل تلقائياً من مستودع المصدر للحجز. وأي حالة لا يمكن ترحيلها تنتقل إلى «التسوية المعلقة».')
          : ag === false ? T('Goods issues for installations are not created automatically.', 'لا يُنشأ إذن صرف التركيب تلقائياً.')
          : T('The setting could not be read.', 'تعذّرت قراءة الإعداد.')}
          ${T('This page only shows the setting; it cannot be changed here.', 'هذه الصفحة تعرض الإعداد فقط ولا يمكن تغييره منها.')}</p></div>
    </section>
    <section class="card">${UI.ch(T('Audit history', 'سجل التدقيق'), '', T('Recent changes, with who made them and why', 'آخر التغييرات، ومن أجراها ولماذا'))}
      ${(log || []).length ? tableWrap(`<table><thead><tr><th>When</th><th>Who</th><th>What</th><th>Reason</th></tr></thead><tbody>${log.map(a => `<tr><td class="small" style="white-space:nowrap;">${esc(fmtDate(a.at))}</td><td>${esc(a.actor_user ? (a.actor_user.name || a.actor_user.email) : (a.actor_email || ''))}</td><td><span class="n" dir="ltr">${esc(a.action)} · ${esc(a.table_name)}</span></td><td class="small">${esc(a.reason || '')}</td></tr>`).join('')}</tbody></table>`) : empty(T('No changes recorded yet.', 'لم تُسجَّل تغييرات بعد.'))}
    </section>`;
    const change = (pre) => dialog({ title: 'Change module state', okLabel: 'Save',
      body: field('State', `<select class="sel" id="inv-s-state">${opts([{ v: 'off', t: 'OFF — no stock operations' }, { v: 'read_only', t: 'READ-ONLY — stock can be viewed' }, { v: 'on', t: 'ON' }], pre)}</select>`, 'Turning the module on does not change any existing H2O behaviour: bookings, PIRs and invoices never touch inventory in this release.') + reasonField(),
      onOk: async (root) => { await rpc('inv_set_state', { p_state: val(root, 'inv-s-state'), p_install_auto_gin: null, p_reason: needReason(root) }); showToast('Module state saved', 'success'); await loadAccess(); if (window.applyPermissionUI) window.applyPermissionUI(); await showSettings(); } });
    el.querySelector('#inv-se-change').onclick = () => change(s.state);
    el.querySelectorAll('[data-st]').forEach(b => b.onclick = () => { if (b.dataset.st !== s.state) change(b.dataset.st); });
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
  const myWarehouseIds = () => isMaster() ? null : new Set(((S.acc && S.acc.warehouses) || []).map(w => String(w.id)));   // null = every warehouse (Master Admin); otherwise the assigned ones
  const kit = { myWarehouseIds, esc, rpc, dialog, field, opts, badge, empty, head, tableWrap, banner, top, fmtDate, num, val, toastErr, isMaster, moduleState, panelEl, kindLabel, reasonField, needReason, ACTION_LABEL };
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
  // mode.auto = true: opened right after an installer was assigned. Then it only appears when there is something to decide (the person may pick a source
  // warehouse and at least one product is tracked or unmapped), it never blocks, and "Skip" just closes it.
  async function openBookingStock(bookingId, mode) {
    mode = mode || {};
    if (!(window.INV_ACCESS && window.INV_ACCESS.visible)) return;
    let d;
    try { d = await rpc('inv_booking_stock', { p_booking: bookingId }); } catch (e) { if (!mode.auto) toastErr(e); return; }
    const lines = (d && d.lines) || [];
    const relevant = lines.filter(l => l.class !== 'ignore');
    if (mode.auto && !((d && d.can_select) && relevant.some(l => l.tracked || l.class === 'unmapped'))) return;
    const whMap = new Map();
    lines.forEach(l => (l.warehouses || []).forEach(w => whMap.set(w.warehouse_id, w.name)));
    const mine = ((d && d.installer_warehouse_ids) || []).filter(id => whMap.has(id));
    let sel = d && d.selected_warehouse_id;
    const preset = (!sel && mine.length === 1) ? mine[0] : null;   // the installer's own van, suggested only; nothing is saved until OK
    const cls = l => l.class === 'eligible' ? badge(T('Deducts automatically', 'يخصم تلقائياً'), 'status-completed')
      : l.class === 'off' ? badge(T('Automatic deduction off', 'الخصم التلقائي متوقف'), 'status-pending')
      : l.class === 'unmapped' ? badge(T('Not set up in inventory', 'غير مُعدّ في المخزون'), 'status-cancelled')
      : badge(T('Not tracked', 'غير متتبع'), 'status-pending');
    const body = `<div style="font-size:13px;margin-bottom:10px;color:var(--muted);">${esc(T('Information only. Nothing is reserved and nothing here blocks the booking or the installer assignment.', 'للاطلاع فقط. لا يُحجز شيء ولا يمنع هذا الحجز أو تعيين الفني.'))}</div>
      ${lines.length ? tableWrap(`<table><thead><tr><th>${esc(T('Product', 'المنتج'))}</th><th>${esc(T('Needed', 'المطلوب'))}</th><th>${esc(T('In stock (your warehouses)', 'المتوفر (مستودعاتك)'))}</th><th>${esc(T('Status', 'الحالة'))}</th></tr></thead><tbody>${lines.map(l => {
        const whs = (l.warehouses || []).map(w => `${esc(w.name)}: <b>${num(w.available)}</b>${(sel ? w.selected : Number(w.warehouse_id) === Number(preset)) ? ' ' + esc(T('(selected)', '(المحدد)')) : ''}`).join('<br>') || '—';
        const short = l.tracked && Number(l.shortage) > 0 ? '<div class="small" style="margin-top:4px;color:#b91c1c;">' + esc(T('Short by ' + num(l.shortage) + ' in the warehouses you can see', 'العجز ' + num(l.shortage) + ' في المستودعات التي تراها')) + '</div>' : '';
        const hint = l.class === 'unmapped' ? '<div class="small muted" style="margin-top:4px;">' + esc(T('Add this product on the Items page, or the installation will be flagged for follow-up.', 'أضف هذا المنتج في صفحة الأصناف، وإلا سيُسجَّل التركيب للمتابعة.')) + '</div>' : '';
        return `<tr><td>${esc(l.item_name || l.model)}${l.serial_tracked ? ' <span style="font-size:11px;color:var(--muted);">' + esc(T('(serial tracked)', '(بأرقام تسلسلية)')) + '</span>' : ''}</td><td>${num(l.required)}</td><td>${whs}</td><td>${cls(l)}${short}${hint}</td></tr>`;
      }).join('')}</tbody></table>`) : empty(T('This booking has no product to check.', 'لا يوجد منتج للتحقق منه في هذا الحجز.'))}
      ${d && d.can_select ? field(T('Source warehouse for this booking', 'مستودع المصدر لهذا الحجز'), `<select class="sel" id="inv-bs-wh"><option value="">${esc(T('— none selected —', '— لم يُحدد —'))}</option>${opts([...whMap.entries()].map(([v, t]) => ({ v, t })), sel || preset)}</select>`,
        T('Used by the automatic stock issue when the installer submits the installation report. A shortage does not stop you assigning the installer.', 'يستخدمه صرف المخزون التلقائي عند إرسال الفني تقرير التركيب. العجز لا يمنع تعيين الفني.')) : ''}`;
    dialog({
      title: T('Stock for booking ', 'المخزون للحجز ') + ((d && d.booking && d.booking.reference) || ''), wide: true, body,
      okLabel: d && d.can_select ? T('Save source warehouse', 'حفظ مستودع المصدر') : T('Close', 'إغلاق'), noFooter: false,
      onOk: async root => {
        if (!(d && d.can_select)) return;
        const v = val(root, 'inv-bs-wh');
        if (String(v || '') === String(sel || '')) return;
        const reason = 'Source warehouse chosen from the booking';
        await rpc('inv_set_booking_source', { p_booking: bookingId, p_warehouse: v ? Number(v) : null, p_reason: reason });
        showToast(T('Source warehouse saved', 'تم حفظ مستودع المصدر'), 'success');
      }
    });
  }

  // ---------- Warehouse module access, shown inside the existing Manage Access dialogs (Admin Permissions, Staff Edit) ----------
  // It is the SAME switch as Warehouse Managers > "Make Warehouse Manager" / "Remove role": the warehouse_manager role in inventory.role_assignment.
  // The database already enforces it on every call (inventory.can / has_any) and only the Master Admin may change it (role.assign), with a reason and history.
  // Master Admins always have full access and are never listed here. Nothing about warehouse assignments or document approval is touched.
  const WA = { id: null, initial: false, ready: false };
  function accessHtml() {
    if (!(window.INV_ACCESS && window.INV_ACCESS.master)) return '';
    WA.id = null; WA.initial = false; WA.ready = false;
    return `<div class="form-group" id="wh-access-row" style="border-top:1px solid var(--border);padding-top:10px;margin-top:8px;"><label style="display:flex;gap:10px;align-items:flex-start;cursor:pointer;">
      <input type="checkbox" id="wh-access-cb" disabled style="margin-top:3px;width:auto;"><span style="font-size:13px;"><b>${esc(T('Warehouse module', 'وحدة المستودعات'))}</b> — ${esc(T('Inventory sidebar, stock and documents for the warehouses they are assigned to', 'قائمة المخزون والمخزون والمستندات للمستودعات المعيّنة لهم'))}<br>
      <span id="wh-access-hint" class="small muted" style="font-size:12px;">${esc(T('Checking…', 'جارٍ التحقق…'))}</span></span></label></div>`;
  }
  async function accessHydrate(who) {
    const cb = document.getElementById('wh-access-cb'), hint = document.getElementById('wh-access-hint');
    if (!cb) return;
    try {
      const [cands, asg] = await Promise.all([rpc('inv_list_candidates'), rpc('inv_list_assignments')]);
      const em = String((who && who.email) || '').trim().toLowerCase();
      const c = (cands || []).find(x => (who && who.userId && String(x.id) === String(who.userId)) || (em && String(x.email || '').trim().toLowerCase() === em));
      if (!c) { hint.textContent = T('This account cannot hold warehouse access (it must be an active admin or staff account).', 'لا يمكن منح هذا الحساب صلاحية المستودعات (يجب أن يكون حساب مدير أو موظف نشطاً).'); return; }
      WA.id = c.id; WA.initial = (asg && asg.roles || []).some(r => !r.ended_at && r.role === 'warehouse_manager' && String(r.user_id) === String(c.id)); WA.ready = true;
      cb.checked = WA.initial; cb.disabled = false;
      hint.textContent = (window.INV_ACCESS.module_state === 'off' ? T('The Warehouse module is currently switched off; this takes effect when it is switched on. ', 'وحدة المستودعات متوقفة حالياً؛ يسري هذا عند تشغيلها. ') : '')
        + T('Warehouses are still assigned on the Warehouse Managers page. Document approval stays with the Master Admin.', 'يبقى تعيين المستودعات في صفحة مديري المستودعات. ويبقى اعتماد المستندات للمشرف العام.');
    } catch (e) { hint.textContent = T('Could not load warehouse access: ', 'تعذّر تحميل صلاحية المستودعات: ') + (e && e.message || e); }
  }
  // Call after the person's other changes were saved. Returns true when the access was changed. Throws (with the server's message) when it could not be.
  async function accessApply() {
    const cb = document.getElementById('wh-access-cb');
    if (!cb || !WA.ready || cb.disabled || cb.checked === WA.initial) return false;
    const on = cb.checked;
    await rpc(on ? 'inv_assign_role' : 'inv_end_role', { p_user: WA.id, p_role: 'warehouse_manager', p_reason: on ? 'Warehouse access granted from Manage Access' : 'Warehouse access revoked from Manage Access' });
    WA.initial = on;
    if (window.Inventory && window.Inventory.refreshBadge) window.Inventory.refreshBadge();
    return true;
  }

  window.Inventory = { loadAccess, show, kit, register, refreshBadge, openBookingStock, access: { html: accessHtml, hydrate: accessHydrate, apply: accessApply } };
})();
