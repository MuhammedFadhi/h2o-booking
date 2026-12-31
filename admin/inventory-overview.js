// ============================================================
// admin/inventory-overview.js - the Inventory Overview dashboard (panel "inv-overview").
// Layout, tank animation, flow pipes and tiles follow the standalone Inventory application's Overview page (its markup and
// class names; the stylesheet is admin/inventory-sada.css). Every figure comes from the integrated H2O inventory RPCs.
// Warehouses are generic: there is no required type or parent. The stock map puts the warehouse holding the most different items
// in the big tank, and arranges the others by the transfer connections configured between warehouses (distance from that tank);
// a warehouse with no connection simply sits in the middle column. A pipe is drawn along every configured connection between two
// drawn warehouses: solid grey when it is switched on, dashed and faint when it is switched off (never animated), and it turns blue
// with moving dots and a truck tag only where a transfer or request really is in transit. Stock in transit between two warehouses that
// are not drawn next to each other is never put on a false pipe; it is counted in the totals and named under the map.
// Features H2O does not have (purchasing, batches, damage, reservations, prices, minimum levels) are not shown at all.
// Read-only: it calls list/read RPCs only.
// ============================================================
(function () {
  if (!window.Inventory || !window.Inventory.kit || !window.InvUI) return;
  const UI = window.InvUI;
  const t = UI.t;   // t(English, Arabic): the Arabic wording is the standalone application's where it has one
  const { esc, rpc, panelEl, isMaster, moduleState, fmtDate, empty, tableWrap, top } = window.Inventory.kit;

  const SHOW = 9, OV = { all: false };
  const LV = {};   // each tank remembers its last level, so it visibly moves when the stock changes
  const WAVE = '<svg class="wave" viewBox="0 0 240 8" preserveAspectRatio="none" aria-hidden="true"><path d="M0 8V4q15-5 30 0t30 0 30 0 30 0 30 0 30 0 30 0 30 0V8z"/></svg>';
  const level = (k, h) => { const was = LV[k] || 0; LV[k] = h; return `<span class="lv" style="--h:${was}%" data-h="${h}">${WAVE}</span>`; };
  const calm = () => window.matchMedia && matchMedia('(prefers-reduced-motion:reduce)').matches;
  const fmt = (x, d) => Number(x || 0).toLocaleString('en-US', { maximumFractionDigits: d == null ? (Math.abs(x % 1) > 1e-9 ? 3 : 0) : d });
  const N = v => `<span class="n" dir="ltr">${esc(fmt(v))}</span>`;

  // per-unit amounts: litres are never added to pieces
  const add = (o, u, q) => { o[u] = (o[u] || 0) + Number(q || 0); };
  const keys = a => Object.keys(a).sort();
  const amt = a => { const k = keys(a); if (!k.length) return N(0); return '<bdi dir="ltr">' + k.map(u => `<span class="nowrap">${N(a[u])} <span class="muted small">${esc(u)}</span></span>`).join('<span class="muted">, </span>') + '</bdi>'; };   // bdi: quantities read the same way round in Arabic
  const amtOne = a => { const k = keys(a); return k.length === 1 ? N(a[k[0]]) : amt(a); };
  const heroAmt = a => { const k = keys(a); if (k.length <= 1) return N(k.length ? a[k[0]] : 0) + (k.length ? `<span style="font-size:.42em;font-weight:500;opacity:.85;margin-inline-start:6px">${esc(k[0])}</span>` : ''); return `<span style="display:inline-flex;flex-wrap:wrap;column-gap:18px;row-gap:2px">${k.map(u => `<span class="nowrap">${N(a[u])}<span style="font-size:.42em;font-weight:500;opacity:.85;margin-inline-start:5px">${esc(u)}</span></span>`).join('')}</span>`; };

  const tile = ({ l, v, s, i, k }) => `<div class="tile"><span class="l"><span class="ti ${k || ''}">${UI.ic(i, 's')}</span>${esc(l)}</span><span class="v">${v}</span><span class="s">${s}</span></div>`;
  const plural = (n, one, many) => t(`${n} ${n === 1 ? one : many}`, `${n} وحدة`);

  async function pool(list, n, fn) {
    const out = new Array(list.length); let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (i < list.length) { const k = i++; out[k] = await fn(list[k]).catch(() => null); } }));
    return out;
  }

  async function showOverview() {
    const el = panelEl('inv-overview');
    el.innerHTML = '<div class="card"><div class="cb" style="padding:24px;"><span class="muted">' + t('Loading…', 'جارٍ التحميل…') + '</span></div></div>';
    if (moduleState() === 'off') {
      el.innerHTML = UI.pageHead({ h: t('Inventory is switched off', 'المخزون متوقف'), p: t('All data is kept. Nothing can be read or changed until the Master Admin switches it on.', 'كل البيانات محفوظة. لا يمكن عرض أو تغيير أي شيء حتى يشغله المشرف العام.') }) +
        UI.note('blue', 'power', isMaster() ? t('You are the Master Admin. Switch inventory on or to read only in Inventory Settings. Users and the audit history stay available.', 'أنت المشرف العام. شغّل المخزون أو اجعله للقراءة فقط من إعدادات المخزون. تبقى صفحة المستخدمين وسجل التدقيق متاحة.') : t('The inventory module is switched off. Ask the Master Admin to switch it on.', 'وحدة المخزون متوقفة. اطلب من المشرف العام تشغيلها.'));
      return;
    }
    let whs, items;
    try { [whs, items] = await Promise.all([rpc('inv_list_warehouses'), rpc('inv_list_items')]); } catch (e) { el.innerHTML = top('inv-overview') + `<div class="card">${empty(e.message)}</div>`; return; }
    whs = whs || []; items = items || [];
    const holders = whs.filter(w => w.is_active && w.stock_enabled).slice(0, 60);
    const unitOf = {}; items.forEach(i => { unitOf[i.sku] = i.unit || 'pcs'; });

    const [stocks, docs, routes, recon] = await Promise.all([
      pool(holders, 6, w => rpc('inv_stock', { p_warehouse_id: Number(w.id) })),
      Promise.all(['GRN', 'GIN', 'SR', 'ST'].map(ty => rpc('inv_doc_list', { p_type: ty, p_status: null, p_warehouse_id: null, p_limit: 100 }).catch(() => null))),
      rpc('inv_list_routes').catch(() => []),
      rpc('inv_recon_count').catch(() => 0)
    ]);

    // ---- per-warehouse and total stock ----
    const active = items.filter(i => i.is_active && i.stock_enabled), nItems = active.length;
    const avail = {}, moving = {}, nodes = [];
    holders.forEach((w, k) => {
      const rows = stocks[k] || [], a = {}, m = {}, have = new Set();
      rows.forEach(r => { const u = unitOf[r.sku] || 'pcs'; if (r.bucket === 'in_transit') { add(m, u, r.on_hand); add(moving, u, r.on_hand); } else { add(a, u, r.on_hand); add(avail, u, r.on_hand); if (Number(r.on_hand) > 0) have.add(r.sku); } });
      nodes.push({ w, id: String(w.id), a, m, kinds: have.size });
    });
    nodes.sort((x, y) => y.kinds - x.kinds || String(x.w.name).localeCompare(String(y.w.name)));

    // ---- documents ----
    const allDocs = docs.flatMap(d => (d && d.data) || d || []).filter(d => d && d.doc_no);
    const waiting = allDocs.filter(d => d.phase === 'submitted');
    const transit = allDocs.filter(d => (d.doc_type === 'ST' || d.doc_type === 'SR') && d.phase === 'in_transit');
    const reconN = Number(recon) || 0;
    const enabledRoutes = (routes || []).filter(r => r.enabled);

    // ---- items ----
    const outItems = active.filter(i => Number(i.on_hand) <= 0);
    const lowest = active.slice().sort((a, b) => Number(a.on_hand) - Number(b.on_hand) || String(a.name).localeCompare(String(b.name))).slice(0, 10);

    // ---- the stock map: columns by distance from the fullest warehouse along the configured connections ----
    const root = nodes[0], ids = new Set(nodes.map(n => n.id)), adj = {};
    enabledRoutes.forEach(r => { const a = String(r.from_warehouse_id), b = String(r.to_warehouse_id); if (a !== b && ids.has(a) && ids.has(b)) { (adj[a] = adj[a] || new Set()).add(b); (adj[b] = adj[b] || new Set()).add(a); } });
    const dist = {}, parent = {};
    if (root) { dist[root.id] = 0; const q = [root.id]; while (q.length) { const x = q.shift(); [...(adj[x] || [])].forEach(y => { if (dist[y] == null) { dist[y] = dist[x] + 1; parent[y] = x; q.push(y); } }); } }
    const rest = nodes.slice(1), shownRest = OV.all ? rest : rest.slice(0, SHOW - 1), shown = new Set(shownRest.map(n => n.id));
    const col2 = shownRest.filter(n => dist[n.id] == null || dist[n.id] === 1), col3 = shownRest.filter(n => dist[n.id] >= 2);
    // connections between drawn warehouses (adjacent columns only): on = switched on in either direction; stock really in transit always shows as flowing
    const flow = {}; transit.forEach(d => { const k = d.from_id + '>' + d.to_id; flow[k] = (flow[k] || 0) + (Number(d.qty) || 0); });
    const colOf = {}; if (root) colOf[root.id] = 0; shownRest.forEach(n => { colOf[n.id] = dist[n.id] >= 2 ? 2 : 1; });
    const pairs = new Map();
    (routes || []).forEach(r => { const a = String(r.from_warehouse_id), b = String(r.to_warehouse_id); if (a === b || colOf[a] == null || colOf[b] == null || Math.abs(colOf[a] - colOf[b]) !== 1) return; const f = colOf[a] < colOf[b] ? a : b, g = f === a ? b : a, k = f + '>' + g; const p = pairs.get(k) || { f, g, on: false }; if (r.enabled) p.on = true; pairs.set(k, p); });
    const edges = [...pairs.values()].map(p => ({ ...p, fw: flow[p.f + '>' + p.g] || 0, bk: flow[p.g + '>' + p.f] || 0 }));
    const drawnPair = new Set(); edges.forEach(e => { drawnPair.add(e.f + '>' + e.g); drawnPair.add(e.g + '>' + e.f); });
    const offShown = edges.some(e => !e.on && !(e.fw || e.bk));
    const pct = n => (nItems ? Math.min(100, Math.round(n.kinds / nItems * 100)) : 0);
    // where each item is held (available stock only): the warehouse-wise distribution shown beside the item
    const wherev = {}; nodes.forEach(n => (stocks[holders.indexOf(n.w)] || []).forEach(r => { if (r.bucket !== 'in_transit' && Number(r.on_hand) > 0) (wherev[r.sku] = wherev[r.sku] || []).push({ n: n.w.name, q: Number(r.on_hand) }); }));
    const whereCell = sku => { const a = (wherev[sku] || []).sort((x, y) => y.q - x.q); if (!a.length) return '<span class="muted small">—</span>'; return a.slice(0, 3).map(x => `<span class="small nowrap">${esc(x.n)}: <b>${esc(fmt(x.q))}</b></span>`).join('<br>') + (a.length > 3 ? `<br><span class="small muted">+${a.length - 3}</span>` : ''); };
    const kinds = n => t(`${n.kinds} of ${nItems} items`, `${n.kinds} من ${nItems} صنف`);
    const nodeHtml = n => `<div data-n="${esc(n.id)}"><button type="button" class="node" data-wh="${esc(n.id)}"><span class="cyl">${level('w' + n.id, pct(n))}</span><span class="nt"><span class="row"><span class="nm">${esc(n.w.name)}</span><span class="vl">${amtOne(n.a)}</span></span><span class="row sub"><span>${kinds(n)}</span><span class="muted">${keys(n.m).length ? amt(n.m) + ' ' + t('moving', 'في الطريق') : ''}</span></span></span></button></div>`;
    const bigHtml = n => `<div data-n="${esc(n.id)}"><button type="button" class="node M" data-wh="${esc(n.id)}"><span><span class="nm">${esc(n.w.name)}</span><br><span class="sub">${esc(n.w.code && n.w.code !== n.w.name ? n.w.code : t('Holds the most items', 'الأكثر أصنافاً'))}</span></span>
        <span class="cyl">${level('w' + n.id, pct(n))}<span class="ct"><span class="vl"${keys(n.a).length > 1 ? ' style="font-size:15px"' : ''}>${amtOne(n.a)}</span><span class="sub">${kinds(n)}</span></span></span>
        <span class="sub">${keys(n.m).length ? amt(n.m) + ' ' + t('in transit', 'في الطريق') : t('Nothing in transit', 'لا شيء في الطريق')}</span></button></div>`;

    const scopeTag = isMaster() ? 'All locations' : 'Your warehouses';
    const waves = ['M0 60V30q60-22 120 0t120 0 120 0 120 0 120 0 120 0 120 0 120 0V60z', 'M0 60V26q80-18 160 0t160 0 160 0 160 0 160 0 160 0V60z'].map(d => `<svg viewBox="0 0 960 60" preserveAspectRatio="none"><path d="${d}"/></svg>`).join('');
    const sub = isMaster() ? t(`Out of stock: ${outItems.length}. Waiting for you: ${waiting.length + (reconN ? 1 : 0)}.`, `نفد المخزون: ${outItems.length}. بانتظارك: ${waiting.length + (reconN ? 1 : 0)}.`)
      : t(`Out of stock: ${outItems.length}. Waiting for the Master Admin: ${waiting.length}.`, `نفد المخزون: ${outItems.length}. بانتظار المشرف العام: ${waiting.length}.`);

    el.innerHTML = UI.pageHead({ h: 'Overview', p: sub, acts: `<button class="btn" type="button" id="inv-ov-stock">${UI.ic('chart-column', 's')}Warehouse stock</button><button class="btn p" type="button" id="inv-ov-docs">${UI.ic('arrow-left-right', 's')}Stock transfers</button>` }) +
      window.Inventory.kit.banner() +
      `<div class="tiles h">
        <div class="hero"><span class="sea" aria-hidden="true">${waves}</span>
          <div class="l"><span class="ti">${UI.ic('package', 's')}</span>Available stock<span class="tagx">${scopeTag}</span></div>
          <div class="v"${keys(avail).length > 1 ? ' style="font-size:clamp(24px,2.6vw,34px)"' : ''}>${heroAmt(avail)}</div>
          <div class="s"><b>${keys(moving).length ? amt(moving) : N(0)}</b> ${t('in transit', 'في الطريق')}</div></div>
        ${tile({ l: t('Out of stock', 'نفد المخزون'), v: N(outItems.length), s: t('nothing on the shelf', 'لا شيء على الرف'), i: 'package-open', k: 'red' })}
        ${tile({ l: t('Transfers on the way', 'تحويلات في الطريق'), v: N(transit.length), s: transit.length ? t('dispatched, not yet received', 'أُرسلت ولم تُستلم بعد') : t('nothing in transit', 'لا شيء في الطريق'), i: 'truck', k: 'sky' })}
        ${tile({ l: t('Waiting for approval', 'بانتظار الموافقة'), v: N(waiting.length), s: waiting.length ? t('documents submitted', 'مستندات مُرسلة') : t('nothing waiting', 'لا شيء بانتظار الموافقة'), i: 'inbox' })}
        ${tile({ l: t('Need reconciliation', 'تحتاج إلى تسوية'), v: N(reconN), s: reconN ? t('installations to review', 'تركيبات للمراجعة') : t('all installations posted', 'كل التركيبات مرحّلة'), i: 'triangle-alert', k: 'amber' })}
      </div>
      <section class="card">
        <div class="ch"><h2>Where the stock is</h2><p>${t('Tank level is how many of the stocked items each warehouse holds.', 'مستوى الخزان هو عدد الأصناف المخزنة التي يحتفظ بها كل مستودع.')}</p><div class="x"><div class="key"><span><i></i>On hand</span><span><i class="p"></i>In transit</span>${offShown ? `<span><i class="o"></i>${t('Connection off', 'مسار متوقف')}</span>` : ''}</div></div></div>
        ${nodes.length ? `<div class="net gen2${col3.length ? '' : ' two'}" id="inv-net">
          <div class="col">${bigHtml(root)}</div>
          <div class="col w">${col2.map(nodeHtml).join('')}</div>
          ${col3.length ? `<div class="col v">${col3.map(nodeHtml).join('')}</div>` : ''}
          <svg class="pipes" aria-hidden="true"></svg></div>
          ${rest.length > SHOW - 1 ? `<div style="padding:0 24px 16px"><button type="button" class="btn sm q" id="inv-ov-all">${OV.all ? t('Show fewer warehouses', 'عرض عدد أقل من المستودعات') : t(`Show all ${nodes.length} warehouses`, `عرض كل ${nodes.length} مستودع`)}</button></div>` : ''}`
        : `<div class="cb" style="padding:20px;">${UI.note('blue', 'warehouse', isMaster() ? t('No warehouse has stock handling switched on yet. Switch it on under Warehouses.', 'لم يُفعَّل التعامل مع المخزون في أي مستودع بعد. فعّله من صفحة المستودعات.') : t('You have no stock-enabled warehouse assigned.', 'لم يُخصَّص لك مستودع يتعامل مع المخزون.'))}</div>`}
        <div id="inv-net-note" class="small muted" style="padding:0 24px 12px"></div>
        <dl class="strip">
          <div><dt>Items</dt><dd>${N(nItems)}</dd></div>
          <div><dt>Warehouses</dt><dd>${N(holders.length)} of ${N(whs.length)}</dd></div>
          <div><dt>On hand</dt><dd>${amtOne(avail)}</dd></div>
          <div><dt>Stock in transit</dt><dd>${amtOne(moving)}</dd></div>
          <div><dt>${t('Connections on', 'مسارات مفعّلة')}</dt><dd>${N(enabledRoutes.length)}</dd></div>
        </dl>
      </section>
      <div class="grid g2" style="align-items:start">
        <section class="card">
          <div class="ch"><h2>${t('Lowest stock first', 'الأقل مخزوناً أولاً')}</h2><p>${t('Ranked by units on hand', 'مرتبة حسب الوحدات المتوفرة')}</p><div class="x"><button type="button" class="btn sm q" id="inv-ov-items">Items</button></div></div>
          ${lowest.length ? tableWrap(`<table><thead><tr><th>${t('Item', 'الصنف')}</th><th class="num">On hand</th><th>${t('Where', 'أين')}</th><th>Status</th></tr></thead><tbody>${lowest.map(i => `<tr><td><b class="b">${esc(i.name)}</b><br><span class="small muted">${esc(i.sku)}</span></td><td class="num">${N(i.on_hand)} <span class="muted small">${esc(i.unit || 'pcs')}</span></td><td>${whereCell(i.sku)}</td><td>${Number(i.on_hand) <= 0 ? UI.chip('red', 'Out') : UI.chip('green', 'In stock')}</td></tr>`).join('')}</tbody></table>`) : empty(items.length ? t('No stock-enabled items yet.', 'لا توجد أصناف مفعّلة للمخزون بعد.') : t('No items are configured yet.', 'لم تُضف أصناف بعد.'))}
        </section>
        <div class="stack">
          <section class="card">
            <div class="ch"><h2>${isMaster() ? 'Waiting for you' : 'Waiting for the Master Admin'}</h2></div>
            <div role="region" tabindex="0" aria-label="${isMaster() ? 'Waiting for you' : 'Waiting for the Master Admin'}" style="max-height:min(440px,62vh);overflow-y:auto;">
              ${waiting.slice(0, 12).map(d => `<div class="li"><div class="g"><span class="b">${esc(d.doc_no)}</span> ${UI.chip('amber', 'Waiting for approval')}<br><span class="small muted">${esc(d.from_name || '—')} → ${esc(d.to_name || d.recipient_name || '—')}, ${esc(plural(Number(d.qty), 'unit', 'units'))}</span><div class="acts"><button type="button" class="btn sm" data-review="${esc(d.doc_type)}">${isMaster() ? 'Review' : 'View'}</button></div></div></div>`).join('')}
              ${reconN ? `<div class="li"><div class="g"><span class="b">${N(reconN)} ${t(`installation${reconN === 1 ? '' : 's'} need reconciliation`, 'تركيبات تحتاج إلى تسوية')}</span><br><span class="small muted">${t('Stock could not be deducted automatically.', 'تعذّر خصم المخزون تلقائياً.')}</span><div class="acts"><button type="button" class="btn sm" id="inv-ov-recon">${t('Open', 'فتح')}</button></div></div></div>` : ''}
              ${waiting.length || reconN ? '' : '<div class="li muted">Nothing waiting. New requests appear here.</div>'}
            </div>
          </section>
        </div>
      </div>
      <div class="grid g2e">
        <section class="card">
          <div class="ch"><h2>${t('In transit now', 'في الطريق الآن')}</h2><p>${t('Dispatched but not yet received', 'أُرسلت ولم تُستلم بعد')}</p></div>
          ${transit.length ? tableWrap(`<table><thead><tr><th>Document</th><th>From</th><th>To</th><th class="num">Quantity</th></tr></thead><tbody>${transit.slice(0, 8).map(d => `<tr><td><b class="b">${esc(d.doc_no)}</b></td><td>${esc(d.from_name || '—')}</td><td>${esc(d.to_name || '—')}</td><td class="num">${N(d.qty)}</td></tr>`).join('')}</tbody></table>`) : empty(t('Nothing is in transit.', 'لا شيء في الطريق.'))}
        </section>
        <section class="card" id="inv-ov-ledger"><div class="ch"><h2>Stock ledger</h2><p>Every movement, newest first</p><div class="x"><button type="button" class="btn sm q" data-go-ledger>${t('All movements', 'كل الحركات')}</button></div></div><div class="cb" style="padding:16px 20px;"><span class="muted">${t('Loading…', 'جارٍ التحميل…')}</span></div></section>
      </div>`;

    const go = p => { if (window.showPanel) window.showPanel(p, document.querySelector(`.nav-item[onclick*="'${p}'"]`)); };
    el.querySelector('#inv-ov-stock').onclick = () => go('inv-stock');
    el.querySelector('#inv-ov-docs').onclick = () => go('inv-st');
    const bi = el.querySelector('#inv-ov-items'); if (bi) bi.onclick = () => go('inv-products');
    const br = el.querySelector('#inv-ov-recon'); if (br) br.onclick = () => go('inv-recon');
    el.querySelectorAll('[data-review]').forEach(b => b.onclick = () => go({ GRN: 'inv-grn', GIN: 'inv-gin', SR: 'inv-sr', ST: 'inv-st' }[b.dataset.review] || 'inv-gin'));
    const ba = el.querySelector('#inv-ov-all'); if (ba) ba.onclick = () => { OV.all = !OV.all; showOverview(); };
    el.querySelectorAll('[data-wh]').forEach(b => b.onclick = () => { try { sessionStorage.setItem('inv-wh-view', 'tree'); } catch (e) { /* none */ } go('inv-warehouses'); });
    UI.finish(el);

    // tanks rise to their level after paint
    let a = requestAnimationFrame(() => { a = requestAnimationFrame(() => el.querySelectorAll('.lv').forEach(e => e.style.setProperty('--h', e.dataset.h + '%'))); });
    // pipes: along every configured connection between drawn warehouses; blue only where a transfer is really in transit
    el._invEdges = edges;
    // stock in transit between warehouses that are not drawn next to each other: counted in the totals, named here, never put on a false pipe
    const undrawn = transit.filter(d => d.from_id != null && d.to_id != null && !drawnPair.has(d.from_id + '>' + d.to_id));
    const nn = el.querySelector('#inv-net-note');
    if (nn) nn.textContent = undrawn.length ? t(`${fmt(undrawn.reduce((s, d) => s + (Number(d.qty) || 0), 0))} in transit between warehouses that are not drawn next to each other (see In transit now).`, `${fmt(undrawn.reduce((s, d) => s + (Number(d.qty) || 0), 0))} في الطريق بين مستودعات غير مرسومة بجانب بعضها (انظر في الطريق الآن).`) : '';
    drawPipes(el);
    if (!el._invResize) { el._invResize = true; let rz = 0; window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => { if (el._invEdges) drawPipes(el); }, 80); }); }

    // recent movements: every warehouse you can see, newest first (filled in after the page is shown)
    const ledgers = await pool(nodes.slice(0, 40), 6, n => rpc('inv_ledger', { p_warehouse_id: Number(n.w.id), p_item_id: null, p_limit: 5 }).then(r => ({ w: n.w, r })));
    const moves = ledgers.filter(Boolean).flatMap(l => ((l.r && l.r.data) || []).map(x => ({ ...x, wh: l.w.name }))).sort((x, y) => String(y.posted_at).localeCompare(String(x.posted_at))).slice(0, 5);
    const lb = el.querySelector('#inv-ov-ledger');
    if (lb) { lb.innerHTML = `<div class="ch"><h2>Stock ledger</h2><p>Every movement, newest first</p><div class="x"><button type="button" class="btn sm q" data-go-ledger>${t('All movements', 'كل الحركات')}</button></div></div>` + (moves.length ? tableWrap(`<table><thead><tr><th>When</th><th>Warehouse</th><th>${t('Item', 'الصنف')}</th><th class="num">Change</th></tr></thead><tbody>${moves.map(m => `<tr><td class="small muted">${esc(fmtDate(m.posted_at))}</td><td>${esc(m.wh)}</td><td>${esc(m.item)}<br><span class="small muted">${esc(m.doc_no)}</span></td><td class="num"><span class="b ${Number(m.qty_change) < 0 ? '' : 'green'}" dir="ltr">${Number(m.qty_change) > 0 ? '+' : ''}${esc(fmt(m.qty_change))}</span></td></tr>`).join('')}</tbody></table>`) : empty(t('No stock movements yet.', 'لا توجد حركات مخزون بعد.'))); UI.finish(lb); }
    const wireLedger = () => el.querySelectorAll('[data-go-ledger]').forEach(b => b.onclick = () => go('inv-ledger'));
    wireLedger();
  }

  // Pipes (same geometry as the standalone Overview): from the right edge of one tank to the left edge of the next, with rounded elbows.
  function drawPipes(el) {
    const net = el.querySelector('#inv-net'); if (!net) return;
    const svg = net.querySelector('.pipes'); net.querySelectorAll('.tag').forEach(x => x.remove()); svg.innerHTML = '';
    if (window.innerWidth <= 960) return;
    const rtl = (net.closest('.inv-skin') || document.documentElement).getAttribute('dir') === 'rtl';
    const b = net.getBoundingClientRect(), R = {};
    net.querySelectorAll('[data-n]').forEach(e => { const r = e.getBoundingClientRect(); R[e.dataset.n] = { a: rtl ? b.right - r.right : r.left - b.left, z: rtl ? b.right - r.left : r.right - b.left, y: r.top - b.top + r.height / 2 }; });
    const X = x => (rtl ? b.width - x : x), d = rtl ? -1 : 1;
    const links = (el._invEdges || []).filter(l => R[l.f] && R[l.g]);
    const path = l => {
      const A = R[l.f], B = R[l.g], y1 = A.y, y2 = B.y, m = (A.z + B.a) / 2, r = Math.min(14, Math.abs(y2 - y1) / 2), s = Math.sign(y2 - y1);
      if (Math.abs(y2 - y1) < 3) return `M${X(A.z)} ${y1}H${X(B.a)}`;
      if (Math.abs(y2 - y1) < 34) return `M${X(A.z)} ${y1}C${X(m)} ${y1} ${X(m)} ${y2} ${X(B.a)} ${y2}`;
      return `M${X(A.z)} ${y1}H${X(m) - d * r}Q${X(m)} ${y1} ${X(m)} ${y1 + s * r}V${y2 - s * r}Q${X(m)} ${y2} ${X(m) + d * r} ${y2}H${X(B.a)}`;
    };
    const ds = links.map(l => ({ l, d: path(l), q: l.fw + l.bk }));
    const off = ds.filter(x => x.l.on === false && !x.q), live = ds.filter(x => !(x.l.on === false && !x.q));
    svg.innerHTML = off.map(x => `<path class="x" d="${x.d}"><title>${esc(t('Connection switched off', 'المسار متوقف'))}</title></path>`).join('') + live.map(x => `<path class="w" pathLength="1" d="${x.d}"/>`).join('') + live.map(x => `<path class="e" pathLength="1" d="${x.d}"/>`).join('')
      + ds.filter(x => x.q).map(x => `<path class="f" d="${x.d}"/>${calm() ? '' : [0, 1, 2, 3].map(i => `<circle r="2.3"><animateMotion dur="2.8s" begin="-${i * .7}s" repeatCount="indefinite" path="${x.d}"${x.l.bk && !x.l.fw ? ' keyPoints="1;0" keyTimes="0;1" calcMode="linear"' : ''}/></circle>`).join('')}`).join('');
    ds.filter(x => x.q).forEach(x => {
      const s = document.createElement('span'); s.className = 'tag'; s.innerHTML = UI.ic('truck', 's') + esc(fmt(x.q)); s.title = t('Units in transit', 'وحدات في الطريق');
      s.style.left = X(((R[x.l.f].z + R[x.l.g].a) / 2 + R[x.l.g].a) / 2 + 2 * d) + 'px'; s.style.top = R[x.l.g].y + 'px'; net.appendChild(s);
    });
  }

  window.Inventory.register({ 'inv-overview': showOverview });
})();
