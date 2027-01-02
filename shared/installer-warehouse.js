// Warehouse section of the Installer app (v157), English and Arabic (right-to-left).
// Every installer can SEE the stock of every warehouse (read-only). An installer MANAGES only the warehouses assigned to them
// (for example their van): they can ask for stock and receive stock that is on its way to one of those warehouses.
// Nothing here is a permission: every call goes through the inventory functions, which check the same rules on the server.
//
//   await InstallerWarehouse.probe()            true when this installer may open the section (inventory module on, installer role)
//   InstallerWarehouse.render(element)          draw the section into a page element
//
// Language: the same choice as the admin Inventory screens (localStorage "sada-inv-lang"), switchable here with the EN / العربية buttons.
// The Arabic wording is written for this integration and is to be reviewed by a native Arabic speaker.
(function () {
  const S = { acc: null, whs: [], sel: null, stock: [], moves: [], tab: 'stock', el: null };
  let L = 'en';
  try { L = localStorage.getItem('sada-inv-lang') === 'ar' ? 'ar' : 'en'; } catch (e) { /* private mode */ }
  const t = (en, ar) => (L === 'ar' ? ar : en);
  const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = n => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 3 });
  const uid = () => (window.crypto && crypto.randomUUID ? crypto.randomUUID() : 'k' + Date.now() + Math.random().toString(16).slice(2));
  const rpc = async (fn, args) => {
    const { data, error } = await window.db.rpc(fn, args || {});
    if (error) { const e = new Error(error.message || t('Request failed', 'فشل الطلب')); e.hint = error.hint; throw e; }
    return data;
  };
  const mine = () => new Set(((S.acc && S.acc.warehouses) || []).map(w => String(w.id)));
  const isMine = id => mine().has(String(id));

  const css = `
    .iw-card { background:#fff; border-radius:10px; padding:18px; box-shadow:0 3px 12px rgba(47,43,61,.08); margin-bottom:14px; }
    .iw-head { display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; margin-bottom:12px; }
    .iw-head h2 { margin:0; font-size:18px; }
    .iw-sel { padding:8px 10px; border:1.5px solid #d5dde3; border-radius:9px; font-size:14px; background:#fff; color:inherit; max-width:100%; }
    .iw-tabs { display:flex; gap:6px; margin-bottom:12px; }
    .iw-tabs button { flex:1; padding:8px; border:1.5px solid #d5dde3; background:#fff; border-radius:9px; font-weight:600; font-size:13px; cursor:pointer; color:inherit; }
    .iw-tabs button.on { background:#0F3B6E; border-color:#0F3B6E; color:#fff; }
    .iw-lang { display:inline-flex; gap:0; border:1.5px solid #d5dde3; border-radius:9px; overflow:hidden; }
    .iw-lang button { border:0; background:#fff; padding:5px 10px; font-size:12px; font-weight:700; cursor:pointer; color:inherit; }
    .iw-lang button[aria-pressed="true"] { background:#0F3B6E; color:#fff; }
    .iw-row { display:flex; justify-content:space-between; align-items:center; gap:10px; padding:10px 2px; border-bottom:1px solid #EEF1F4; font-size:14px; }
    .iw-row:last-child { border-bottom:0; }
    .iw-sku { font-size:12px; color:#64748B; }
    .iw-qty { font-weight:700; font-size:16px; white-space:nowrap; }
    .iw-chip { display:inline-block; padding:2px 8px; border-radius:999px; font-size:11px; font-weight:700; background:#EEF2F7; color:#475569; }
    .iw-chip.mine { background:#DCFCE7; color:#166534; } .iw-chip.ro { background:#FEF3C7; color:#92400E; }
    .iw-note { font-size:13px; color:#475569; background:#F1F5F9; border-radius:9px; padding:10px 12px; margin-bottom:12px; }
    .iw-btn { padding:9px 14px; border:0; border-radius:9px; background:#0F3B6E; color:#fff; font-weight:700; font-size:13px; cursor:pointer; }
    .iw-btn[disabled] { opacity:.55; cursor:default; }
    .iw-field { display:block; margin-bottom:10px; font-size:12px; font-weight:600; color:#475569; }
    .iw-field .iw-sel, .iw-field input { display:block; width:100%; margin-top:4px; box-sizing:border-box; }
    .iw-field input { padding:8px 10px; border:1.5px solid #d5dde3; border-radius:9px; font-size:14px; }
    .iw-empty { padding:18px 4px; color:#64748B; font-size:13px; text-align:center; }
    .iw-err { color:#B91C1C; font-size:13px; margin:8px 0; }
    .iw-ok { color:#166534; font-size:13px; margin:8px 0; }
    [dir="rtl"] .iw-qty, [dir="rtl"] .iw-sku { unicode-bidi:plaintext; }
    [dir="rtl"] input[type="number"] { text-align:right; }
  `;
  function ensureCss() { if (document.getElementById('iw-css')) return; const s = document.createElement('style'); s.id = 'iw-css'; s.textContent = css; document.head.appendChild(s); }

  // The section is for active installers while the inventory module is on (read-only still counts as "on" for viewing).
  async function probe() {
    try {
      const acc = await rpc('inv_my_access');
      S.acc = acc || null;
      return !!(acc && acc.role === 'installer' && acc.module_state !== 'off' && acc.can_view_stock);
    } catch (e) { return false; }
  }

  async function load() {
    const [acc, whs] = await Promise.all([rpc('inv_my_access'), rpc('inv_list_warehouses')]);
    S.acc = acc; S.whs = (whs || []).filter(w => w.is_active && w.stock_enabled);
    if (!S.sel || !S.whs.some(w => String(w.id) === String(S.sel))) {
      const m = mine(); const own = S.whs.find(w => m.has(String(w.id)));
      S.sel = (own || S.whs[0] || {}).id || null;
    }
    await loadStock();
    if (S.acc.module_state === 'on' && isOwnAny()) await loadMoves(); else S.moves = [];
  }
  const isOwnAny = () => S.whs.some(w => isMine(w.id));
  async function loadStock() { S.stock = S.sel ? ((await rpc('inv_stock', { p_warehouse_id: parseInt(S.sel, 10) })) || []) : []; }
  // Stock on its way to one of MY warehouses (transfers and stock requests that were dispatched).
  async function loadMoves() {
    const out = [];
    for (const w of S.whs.filter(x => isMine(x.id))) {
      const r = await rpc('inv_doc_list', { p_type: null, p_status: null, p_warehouse_id: w.id, p_limit: 50 });
      ((r && r.data) || []).forEach(d => { if ((d.doc_type === 'SR' || d.doc_type === 'ST') && (d.status === 'in_transit' || d.status === 'partially_received') && String(d.to_id) === String(w.id) && !out.some(o => o.id === d.id)) out.push(d); });
    }
    S.moves = out;
  }

  function stockHtml() {
    if (!S.whs.length) return `<div class="iw-empty">${t('No warehouse holds stock yet.', 'لا يوجد مستودع يحتفظ بمخزون بعد.')}</div>`;
    const w = S.whs.find(x => String(x.id) === String(S.sel));
    const opts = S.whs.map(x => `<option value="${esc(x.id)}"${String(x.id) === String(S.sel) ? ' selected' : ''}>${esc(x.name)}${isMine(x.id) ? ' ★' : ''}</option>`).join('');
    const avail = S.stock.filter(r => r.bucket === 'available'), transit = S.stock.filter(r => r.bucket !== 'available');
    const line = r => `<div class="iw-row"><div><div>${esc(r.item)}</div><div class="iw-sku">${esc(r.sku || '')}${r.bucket !== 'available' ? ' · ' + t('in transit', 'في الطريق') : ''}</div></div><div class="iw-qty">${esc(num(r.on_hand))}</div></div>`;
    return `<div class="iw-head"><select class="iw-sel" id="iw-wh" aria-label="${t('Warehouse', 'المستودع')}">${opts}</select>
        ${w ? (isMine(w.id) ? `<span class="iw-chip mine">${t('Your warehouse', 'مستودعك')}</span>` : `<span class="iw-chip ro">${t('View only', 'عرض فقط')}</span>`) : ''}</div>`
      + (avail.length ? avail.map(line).join('') : `<div class="iw-empty">${t('No stock available in this warehouse.', 'لا يوجد مخزون متاح في هذا المستودع.')}</div>`)
      + (transit.length ? `<div class="iw-sku" style="margin:14px 0 2px;font-weight:700;">${t('Coming in', 'قادم في الطريق')}</div>${transit.map(line).join('')}` : '');
  }

  function requestHtml() {
    const own = S.whs.filter(w => isMine(w.id));
    if (!own.length) return `<div class="iw-empty">${t('You are not assigned to a warehouse yet, so you cannot request stock. Ask the Master Admin to assign your van or warehouse to you. You can still see everyone\'s stock under “Stock”.', 'لم يُخصص لك مستودع بعد، لذلك لا يمكنك طلب مخزون. اطلب من المشرف العام تخصيص سيارتك أو مستودعك لك. يمكنك مع ذلك رؤية مخزون الجميع ضمن «المخزون».')}</div>`;
    return `<div class="iw-note">${t('Ask another warehouse to send you stock. A Master Admin approves the request, then the supplying warehouse dispatches it and you receive it here.', 'اطلب من مستودع آخر إرسال مخزون إليك. يوافق المشرف العام على الطلب، ثم يرسله المستودع المورّد وتستلمه هنا.')}</div>
      <label class="iw-field">${t('Your warehouse (receives the stock)', 'مستودعك (يستلم المخزون)')}<select class="iw-sel" id="iw-r-to">${own.map(w => `<option value="${esc(w.id)}">${esc(w.name)}</option>`).join('')}</select></label>
      <label class="iw-field">${t('Ask this warehouse to send it', 'اطلب من هذا المستودع إرساله')}<select class="iw-sel" id="iw-r-from">${S.whs.map(w => `<option value="${esc(w.id)}">${esc(w.name)}</option>`).join('')}</select></label>
      <label class="iw-field">${t('Item', 'الصنف')}<select class="iw-sel" id="iw-r-item"><option value="">${t('Loading items…', 'جارٍ تحميل الأصناف…')}</option></select></label>
      <label class="iw-field">${t('Quantity', 'الكمية')}<input id="iw-r-qty" type="number" min="1" step="1" value="1" inputmode="numeric"></label>
      <div id="iw-r-msg"></div>
      <button class="iw-btn" id="iw-r-go" type="button">${t('Send request', 'إرسال الطلب')}</button>`;
  }

  function movesHtml() {
    if (!isOwnAny()) return `<div class="iw-empty">${t('You are not assigned to a warehouse, so nothing can be received here.', 'لم يُخصص لك مستودع، لذلك لا يمكن استلام شيء هنا.')}</div>`;
    if (!S.moves.length) return `<div class="iw-empty">${t('Nothing is on its way to your warehouse.', 'لا يوجد شيء في الطريق إلى مستودعك.')}</div>`;
    return S.moves.map(d => `<div class="iw-row"><div><div><b dir="ltr">${esc(d.doc_no)}</b> · ${esc(d.from_name || '')} ${L === 'ar' ? '←' : '→'} ${esc(d.to_name || '')}</div><div class="iw-sku">${d.status === 'partially_received' ? t('Partly received', 'استُلم جزء منه') : t('In transit', 'في الطريق')}</div></div>
      <button class="iw-btn" type="button" data-recv="${esc(d.id)}">${t('Receive all', 'استلام الكل')}</button></div>`).join('') + '<div id="iw-m-msg"></div>';
  }

  function paint() {
    const el = S.el; if (!el) return;
    el.setAttribute('dir', L === 'ar' ? 'rtl' : 'ltr'); el.setAttribute('lang', L);
    const own = S.whs.filter(w => isMine(w.id));
    const tabs = [['stock', t('Stock', 'المخزون')], ['request', t('Request stock', 'طلب مخزون')], ['moves', t('Receive', 'استلام') + (S.moves.length ? ' (' + S.moves.length + ')' : '')]];
    el.innerHTML = `<div class="iw-card"><div class="iw-head"><h2>${t('Warehouse', 'المستودع')}</h2>
        <span class="iw-lang" role="group" aria-label="${t('Language', 'اللغة')}"><button type="button" data-lang="en" aria-pressed="${L === 'en'}">EN</button><button type="button" data-lang="ar" aria-pressed="${L === 'ar'}">العربية</button></span></div>
      <div class="iw-head"><span class="iw-chip">${own.length ? t('Your warehouses: ', 'مستودعاتك: ') + esc(own.map(w => w.name).join(L === 'ar' ? '، ' : ', ')) : t('No warehouse assigned', 'لا يوجد مستودع مخصص')}</span></div>
      <div class="iw-note">${t('You can see the stock of every warehouse. You can only request and receive stock for the warehouses assigned to you.', 'يمكنك رؤية مخزون كل المستودعات. يمكنك طلب المخزون واستلامه للمستودعات المخصصة لك فقط.')}</div>
      <div class="iw-tabs">${tabs.map(([k, l]) => `<button type="button" data-t="${k}" class="${S.tab === k ? 'on' : ''}">${esc(l)}</button>`).join('')}</div>
      <div id="iw-body">${S.tab === 'stock' ? stockHtml() : S.tab === 'request' ? requestHtml() : movesHtml()}</div></div>`;
    el.querySelectorAll('[data-lang]').forEach(b => b.onclick = () => { L = b.dataset.lang === 'ar' ? 'ar' : 'en'; try { localStorage.setItem('sada-inv-lang', L); } catch (e) { /* private mode */ } syncTab(); paint(); });
    el.querySelectorAll('[data-t]').forEach(b => b.onclick = () => { S.tab = b.dataset.t; paint(); });
    const sel = el.querySelector('#iw-wh');
    if (sel) sel.onchange = async () => { S.sel = sel.value; try { await loadStock(); } catch (e) { S.stock = []; } paint(); };
    el.querySelectorAll('[data-recv]').forEach(b => b.onclick = () => receiveAll(b.dataset.recv, b));
    const go = el.querySelector('#iw-r-go'); if (go) go.onclick = sendRequest;
    if (S.tab === 'request') fillItems();
  }

  async function fillItems() {
    const sel = document.getElementById('iw-r-item'); if (!sel) return;
    try {
      const items = (await rpc('inv_pick_items')) || [];
      sel.innerHTML = items.length ? items.map(i => `<option value="${esc(i.id || i.item_id)}">${esc(i.name || i.item)}${i.sku ? ' (' + esc(i.sku) + ')' : ''}</option>`).join('') : `<option value="">${t('No items', 'لا توجد أصناف')}</option>`;
    } catch (e) { sel.innerHTML = `<option value="">${t('Items are not available to you', 'الأصناف غير متاحة لك')}</option>`; }
  }

  async function sendRequest() {
    const msg = document.getElementById('iw-r-msg'), go = document.getElementById('iw-r-go');
    const to = parseInt(document.getElementById('iw-r-to').value, 10), from = parseInt(document.getElementById('iw-r-from').value, 10);
    const item = document.getElementById('iw-r-item').value, qty = Number(document.getElementById('iw-r-qty').value);
    msg.innerHTML = '';
    if (!item) { msg.innerHTML = `<div class="iw-err">${t('Choose an item.', 'اختر صنفاً.')}</div>`; return; }
    if (!(qty > 0)) { msg.innerHTML = `<div class="iw-err">${t('Enter a quantity.', 'أدخل كمية.')}</div>`; return; }
    if (to === from) { msg.innerHTML = `<div class="iw-err">${t('Choose a different warehouse to supply the stock.', 'اختر مستودعاً آخر لتوريد المخزون.')}</div>`; return; }
    go.disabled = true;
    try {
      const saved = await rpc('inv_doc_save', { p_key: uid(), p_doc_id: null, p_type: 'SR', p_header: { from_warehouse_id: from, to_warehouse_id: to, reason: 'Requested from the Installer app' }, p_lines: [{ item_id: item, qty }] });
      const id = saved && (saved.id || (saved.document && saved.document.id));
      if (id) await rpc('inv_doc_submit', { p_doc_id: id });
      msg.innerHTML = `<div class="iw-ok">${t('Request sent. It now waits for approval.', 'أُرسل الطلب. وهو الآن بانتظار الموافقة.')}</div>`;
    } catch (e) { msg.innerHTML = '<div class="iw-err">' + esc(e.message) + '</div>'; }
    go.disabled = false;
  }

  // Receives everything that is still on its way (every serial in transit, or the remaining quantity), the same call the admin screen makes.
  async function receiveAll(id, btn) {
    const msg = document.getElementById('iw-m-msg'); btn.disabled = true; if (msg) msg.innerHTML = '';
    try {
      const r = await rpc('inv_doc_get', { p_doc_id: id });
      const x = (r && r.data) || r || {};   // the function answers { data: { document, lines, ... }, users }
      const lines = (x.lines || []).filter(l => Number(l.qty_sent || 0) - Number(l.qty_received || 0) > 0).map(l => {
        const rem = Number(l.qty_sent) - Number(l.qty_received || 0);
        return l.tracking === 'serial' ? { line_id: l.id, serials: l.transit_serials || [] } : { line_id: l.id, qty: rem };
      });
      if (!lines.length) throw new Error(t('Nothing is left to receive.', 'لا يوجد ما تبقى لاستلامه.'));
      const key = 'iw-rcpt:' + id; let k = null; try { k = sessionStorage.getItem(key); } catch (e) { /* private mode */ }
      if (!k) { k = uid(); try { sessionStorage.setItem(key, k); } catch (e) { /* private mode */ } }
      try { await rpc('inv_transfer_receive', { p_doc_id: id, p_receipt_key: k, p_payload: { lines } }); try { sessionStorage.removeItem(key); } catch (e) { /* ignore */ } }
      catch (e) { if (e.hint === 'key_reused') { try { sessionStorage.removeItem(key); } catch (e2) { /* ignore */ } } throw e; }
      await load(); paint();
      const m2 = document.getElementById('iw-m-msg'); if (m2) m2.innerHTML = `<div class="iw-ok">${t('Received.', 'تم الاستلام.')}</div>`;
    } catch (e) { btn.disabled = false; if (msg) msg.innerHTML = '<div class="iw-err">' + esc(e.message) + '</div>'; }
  }

  async function render(el) {
    ensureCss(); S.el = el;
    el.innerHTML = `<div class="iw-card"><div class="iw-empty">${t('Loading…', 'جارٍ التحميل…')}</div></div>`;
    try { await load(); } catch (e) { el.innerHTML = '<div class="iw-card"><div class="iw-err">' + esc(e.message) + '</div></div>'; return; }
    paint();
  }

  // the tab button's own wording follows the chosen language (the portal's other tabs stay as they are)
  const tabLabel = () => t('Warehouse', 'المستودع');
  function syncTab() { const b = document.getElementById('tab-warehouse'); if (b) b.textContent = tabLabel(); }
  window.InstallerWarehouse = { probe, render, tabLabel, syncTab };
})();
