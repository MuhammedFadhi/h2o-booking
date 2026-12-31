// ============================================================
// admin/inventory-overview.js - the Inventory Overview dashboard (panel "inv-overview").
// Layout, tank animation, flow pipes and tiles follow the standalone Inventory application's Overview page (its markup and
// class names; the stylesheet is admin/inventory-sada.css). Every figure comes from the integrated H2O inventory RPCs.
// Figures H2O's inventory does not hold (minimum/maximum levels, expiry dates, damage records, prices, supplier orders) are shown
// as "Unavailable", never estimated. Warehouses are generic: there is no mandatory hierarchy, so the stock map is a set of
// warehouse tanks, and a pipe is drawn only where a stock transfer/request is really in transit between two warehouses.
// Read-only: it calls list/read RPCs only.
// ============================================================
(function () {
  if (!window.Inventory || !window.Inventory.kit || !window.InvUI) return;
  const UI = window.InvUI;
  const { esc, rpc, panelEl, isMaster, moduleState, num, fmtDate, empty, tableWrap, top } = window.Inventory.kit;

  const SHOW = 12, OV = { all: false };
  const LV = {};   // each tank remembers its last level, so it visibly moves when the stock changes
  const WAVE = '<svg class="wave" viewBox="0 0 240 8" preserveAspectRatio="none" aria-hidden="true"><path d="M0 8V4q15-5 30 0t30 0 30 0 30 0 30 0 30 0 30 0 30 0V8z"/></svg>';
  const level = (k, h) => { const was = LV[k] || 0; LV[k] = h; return `<span class="lv" style="--h:${was}%" data-h="${h}">${WAVE}</span>`; };
  const calm = () => window.matchMedia && matchMedia('(prefers-reduced-motion:reduce)').matches;
  const fmt = (x, d) => Number(x || 0).toLocaleString('en-US', { maximumFractionDigits: d == null ? (Math.abs(x % 1) > 1e-9 ? 3 : 0) : d });
  const N = v => `<span class="n" dir="ltr">${esc(fmt(v))}</span>`;

  // per-unit amounts: litres are never added to pieces
  const add = (o, u, q) => { o[u] = (o[u] || 0) + Number(q || 0); };
  const keys = a => Object.keys(a).sort();
  const amt = a => { const k = keys(a); if (!k.length) return N(0); return k.map(u => `<span class="nowrap">${N(a[u])} <span class="muted small">${esc(u)}</span></span>`).join('<span class="muted">, </span>'); };
  const amtOne = a => { const k = keys(a); return k.length === 1 ? N(a[k[0]]) : amt(a); };
  const amtText = a => keys(a).map(u => `${fmt(a[u])} ${u}`).join(', ') || '0';
  const heroAmt = a => { const k = keys(a); if (k.length <= 1) return N(k.length ? a[k[0]] : 0) + (k.length ? `<span style="font-size:.42em;font-weight:500;opacity:.85;margin-inline-start:6px">${esc(k[0])}</span>` : ''); return `<span style="display:inline-flex;flex-wrap:wrap;column-gap:18px;row-gap:2px">${k.map(u => `<span class="nowrap">${N(a[u])}<span style="font-size:.42em;font-weight:500;opacity:.85;margin-inline-start:5px">${esc(u)}</span></span>`).join('')}</span>`; };

  const tile = ({ l, v, s, i, k, na }) => `<div class="tile${na ? ' na' : ''}"><span class="l"><span class="ti ${k || ''}">${UI.ic(i, 's')}</span>${esc(l)}</span><span class="v">${na ? '—' : v}</span><span class="s">${s}</span></div>`;
  const unavailable = why => `<span title="${esc(why)}">Unavailable: ${esc(why)}</span>`;

  async function pool(list, n, fn) {
    const out = new Array(list.length); let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (i < list.length) { const k = i++; out[k] = await fn(list[k]).catch(() => null); } }));
    return out;
  }

  async function showOverview() {
    const el = panelEl('inv-overview');
    el.innerHTML = '<div class="card"><div class="cb" style="padding:24px;"><span class="muted">Loading…</span></div></div>';
    if (moduleState() === 'off') {
      el.innerHTML = UI.pageHead({ h: 'Inventory is switched off', p: 'All data is kept. Nothing can be read or changed until the Master Admin switches it on.' }) +
        UI.note('blue', 'power', isMaster() ? 'You are the Master Admin. Switch inventory on or to read only in Inventory Settings. Users and the audit history stay available.' : 'The inventory module is switched off. Ask the Master Admin to switch it on.');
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
    const avail = {}, moving = {}, nodes = [];
    holders.forEach((w, k) => {
      const rows = stocks[k] || [], a = {}, m = {}, have = new Set();
      rows.forEach(r => { const u = unitOf[r.sku] || 'pcs'; if (r.bucket === 'in_transit') { add(m, u, r.on_hand); add(moving, u, r.on_hand); } else { add(a, u, r.on_hand); add(avail, u, r.on_hand); if (Number(r.on_hand) > 0) have.add(r.sku); } });
      nodes.push({ w, a, m, kinds: have.size });
    });
    const maxKinds = Math.max(1, ...nodes.map(n => n.kinds));
    nodes.sort((x, y) => y.kinds - x.kinds || String(x.w.name).localeCompare(String(y.w.name)));

    // ---- documents ----
    const allDocs = docs.flatMap(d => (d && d.data) || d || []).filter(d => d && d.doc_no);
    const users = {}; docs.forEach(d => Object.assign(users, (d && d.users) || {}));
    const waiting = allDocs.filter(d => d.phase === 'submitted');
    const transit = allDocs.filter(d => (d.doc_type === 'ST' || d.doc_type === 'SR') && d.phase === 'in_transit');
    const reconN = Number(recon) || 0;
    const enabledRoutes = (routes || []).filter(r => r.enabled).length;

    // ---- items ----
    const active = items.filter(i => i.is_active && i.stock_enabled);
    const outItems = active.filter(i => Number(i.on_hand) <= 0);
    const lowest = active.slice().sort((a, b) => Number(a.on_hand) - Number(b.on_hand) || String(a.name).localeCompare(String(b.name))).slice(0, 10);

    // ---- recent movements: the three warehouses holding the most kinds of stock ----
    const ledgers = await pool(nodes.slice(0, 3), 3, n => rpc('inv_ledger', { p_warehouse_id: Number(n.w.id), p_item_id: null, p_limit: 6 }).then(r => ({ w: n.w, r })));
    const moves = ledgers.filter(Boolean).flatMap(l => ((l.r && l.r.data) || []).map(x => ({ ...x, wh: l.w.name }))).sort((a, b) => String(b.posted_at).localeCompare(String(a.posted_at))).slice(0, 5);

    const scopeTag = isMaster() ? 'All locations' : 'Your warehouses';
    const waves = ['M0 60V30q60-22 120 0t120 0 120 0 120 0 120 0 120 0 120 0 120 0V60z', 'M0 60V26q80-18 160 0t160 0 160 0 160 0 160 0 160 0V60z'].map(d => `<svg viewBox="0 0 960 60" preserveAspectRatio="none"><path d="${d}"/></svg>`).join('');
    const sub = `Out of stock: ${outItems.length}. Waiting for you: ${waiting.length + (reconN ? 1 : 0)}.`;

    el.innerHTML = UI.pageHead({ h: 'Overview', p: sub, acts: `<button class="btn" type="button" id="inv-ov-stock">${UI.ic('chart-column', 's')}Warehouse stock</button><button class="btn p" type="button" id="inv-ov-docs">${UI.ic('arrow-left-right', 's')}Stock transfers</button>` }) +
      window.Inventory.kit.banner() +
      `<div class="tiles h">
        <div class="hero"><span class="sea" aria-hidden="true">${waves}</span>
          <div class="l"><span class="ti">${UI.ic('package', 's')}</span>Available stock<span class="tagx">${scopeTag}</span></div>
          <div class="v"${keys(avail).length > 1 ? ' style="font-size:clamp(24px,2.6vw,34px)"' : ''}>${heroAmt(avail)}</div>
          <div class="s"><b>${keys(moving).length ? amt(moving) : N(0)}</b> in transit</div></div>
        ${tile({ l: 'Low stock', na: true, s: unavailable('no minimum levels are set up'), i: 'triangle-alert', k: 'amber' })}
        ${tile({ l: 'Out of stock', v: N(outItems.length), s: 'nothing on the shelf', i: 'package-open', k: 'red' })}
        ${tile({ l: 'Expiring batches', na: true, s: unavailable('expiry dates are not recorded'), i: 'history', k: 'sky' })}
        ${tile({ l: 'Waiting for approval', v: N(waiting.length), s: waiting.length ? 'documents submitted' : 'nothing waiting', i: 'inbox' })}
      </div>
      <section class="card">
        <div class="ch"><h2>Where the stock is</h2><p>Each tank is one warehouse. Its level compares how many different items it holds with the warehouse holding the most.</p><div class="x"><div class="key"><span><i></i>On hand</span><span><i class="p"></i>In transit</span></div></div></div>
        ${nodes.length ? `<div class="net gen" id="inv-net">${nodes.map((n, ix) => {
          const f = Math.round(n.kinds / maxKinds * 100);
          return `<div data-n="${esc(n.w.id)}"${ix >= SHOW && !OV.all ? ' hidden' : ''}><button type="button" class="node" data-wh="${esc(n.w.id)}"><span class="cyl">${level('w' + n.w.id, f)}</span><span class="nt"><span class="row"><span class="nm">${esc(n.w.name)}</span></span><span class="row sub"><span>${amt(n.a)}</span></span><span class="row sub"><span>${n.kinds} item${n.kinds === 1 ? '' : 's'} in stock</span><span class="muted">${keys(n.m).length ? amt(n.m) + ' moving' : ''}</span></span></span></button></div>`;
        }).join('')}<svg class="pipes" aria-hidden="true"></svg></div>${nodes.length > SHOW ? `<div style="padding:0 24px 16px"><button type="button" class="btn sm q" id="inv-ov-all">${OV.all ? 'Show fewer warehouses' : `Show all ${nodes.length} warehouses`}</button></div>` : ''}` : `<div class="cb" style="padding:20px;">${UI.note('blue', 'warehouse', isMaster() ? 'No warehouse has stock handling switched on yet. Switch it on under Inventory Warehouses.' : 'You have no stock-enabled warehouse assigned.')}</div>`}
        <dl class="strip">
          <div><dt>Items</dt><dd>${N(active.length)}</dd></div>
          <div><dt>Warehouses</dt><dd>${N(holders.length)} of ${N(whs.length)}</dd></div>
          <div><dt>On hand</dt><dd>${amtOne(avail)}</dd></div>
          <div><dt>Stock in transit</dt><dd>${amtOne(moving)}</dd></div>
          <div><dt>Connections on</dt><dd>${N(enabledRoutes)}</dd></div>
          <div><dt>Damaged this month</dt><dd><span class="muted small">Unavailable</span></dd></div>
          <div><dt>Inventory value</dt><dd><span class="muted small">Unavailable</span></dd></div>
          <div><dt>Supplier orders</dt><dd><span class="muted small">Unavailable</span></dd></div>
        </dl>
      </section>
      <div class="grid g2" style="align-items:start">
        <section class="card">
          <div class="ch"><h2>Lowest stock first</h2><p>Ranked by units on hand. Days left and minimum levels are unavailable.</p><div class="x"><button type="button" class="btn sm q" id="inv-ov-items">Inventory items</button></div></div>
          ${lowest.length ? tableWrap(`<table><thead><tr><th>Item</th><th class="num">On hand</th><th>Status</th></tr></thead><tbody>${lowest.map(i => `<tr><td><b class="b">${esc(i.name)}</b><br><span class="small muted">${esc(i.sku)}</span></td><td class="num">${N(i.on_hand)} <span class="muted small">${esc(i.unit || 'pcs')}</span></td><td>${Number(i.on_hand) <= 0 ? UI.chip('red', 'Out') : UI.chip('green', 'In stock')}</td></tr>`).join('')}</tbody></table>`) : empty(items.length ? 'No stock-enabled items yet.' : 'No items are configured yet.')}
        </section>
        <div class="stack">
          <section class="card">
            <div class="ch"><h2>Waiting for you</h2></div>
            <div role="region" tabindex="0" aria-label="Waiting for you" style="max-height:min(440px,62vh);overflow-y:auto;">
              ${waiting.slice(0, 12).map(d => `<div class="li"><div class="g"><span class="b">${esc(d.doc_no)}</span> ${UI.chip('amber', 'Waiting for approval')}<br><span class="small muted">${esc(d.from_name || '—')} → ${esc(d.to_name || '—')}, ${esc(fmt(d.qty))} unit${Number(d.qty) === 1 ? '' : 's'}</span><div class="acts"><button type="button" class="btn sm" data-review="${esc(d.doc_type)}">Review</button></div></div></div>`).join('')}
              ${reconN ? `<div class="li"><div class="g"><span class="b">${N(reconN)} installation${reconN === 1 ? '' : 's'} need reconciliation</span><br><span class="small muted">Stock could not be deducted automatically.</span><div class="acts"><button type="button" class="btn sm" id="inv-ov-recon">Open</button></div></div></div>` : ''}
              ${waiting.length || reconN ? '' : '<div class="li muted">Nothing waiting. New requests appear here.</div>'}
            </div>
          </section>
        </div>
      </div>
      <div class="grid g2e">
        <section class="card">
          <div class="ch"><h2>In transit now</h2><p>Transfers and requests dispatched but not yet received</p></div>
          ${transit.length ? tableWrap(`<table><thead><tr><th>Document</th><th>From</th><th>To</th><th class="num">Quantity</th></tr></thead><tbody>${transit.slice(0, 8).map(d => `<tr><td><b class="b">${esc(d.doc_no)}</b></td><td>${esc(d.from_name || '—')}</td><td>${esc(d.to_name || '—')}</td><td class="num">${N(d.qty)}</td></tr>`).join('')}</tbody></table>`) : empty('Nothing is in transit.')}
        </section>
        <section class="card">
          <div class="ch"><h2>Stock ledger</h2><p>Every movement, newest first</p></div>
          ${moves.length ? tableWrap(`<table><thead><tr><th>When</th><th>Warehouse</th><th>Item</th><th class="num">Change</th></tr></thead><tbody>${moves.map(m => `<tr><td class="small muted">${esc(fmtDate(m.posted_at))}</td><td>${esc(m.wh)}</td><td>${esc(m.item)}<br><span class="small muted">${esc(m.doc_no)}</span></td><td class="num"><span class="b ${Number(m.qty_change) < 0 ? '' : 'green'}" dir="ltr">${Number(m.qty_change) > 0 ? '+' : ''}${esc(fmt(m.qty_change))}</span></td></tr>`).join('')}</tbody></table>`) : empty('No stock movements yet.')}
        </section>
      </div>`;

    const go = p => { if (window.showPanel) window.showPanel(p, document.querySelector(`.nav-item[onclick*="'${p}'"]`)); };
    el.querySelector('#inv-ov-stock').onclick = () => go('inv-stock');
    el.querySelector('#inv-ov-docs').onclick = () => go('inv-st');
    const bi = el.querySelector('#inv-ov-items'); if (bi) bi.onclick = () => go('inv-products');
    const br = el.querySelector('#inv-ov-recon'); if (br) br.onclick = () => go('inv-recon');
    el.querySelectorAll('[data-review]').forEach(b => b.onclick = () => go({ GRN: 'inv-grn', GIN: 'inv-gin', SR: 'inv-sr', ST: 'inv-st' }[b.dataset.review] || 'inv-gin'));
    const ba = el.querySelector('#inv-ov-all'); if (ba) ba.onclick = () => { OV.all = !OV.all; showOverview(); };
    el.querySelectorAll('[data-wh]').forEach(b => b.onclick = () => { try { sessionStorage.setItem('inv-wh-view', 'tree'); } catch (e) { /* none */ } go('inv-warehouses'); });

    // tanks rise to their level after paint
    let a = requestAnimationFrame(() => { a = requestAnimationFrame(() => el.querySelectorAll('.lv').forEach(e => e.style.setProperty('--h', e.dataset.h + '%'))); });
    drawPipes(el, transit);
    if (!el._invResize) { el._invResize = true; let rz = 0; window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => { if (el._invTransit) drawPipes(el, el._invTransit); }, 80); }); }
    el._invTransit = transit;
  }

  // Pipes: only where a transfer/request is in transit between two warehouses that are on the map.
  function drawPipes(el, transit) {
    const net = el.querySelector('#inv-net'); if (!net) return;
    const svg = net.querySelector('.pipes'); net.querySelectorAll('.tag').forEach(x => x.remove()); svg.innerHTML = '';
    if (window.innerWidth <= 960) return;
    const b = net.getBoundingClientRect(), R = {};
    net.querySelectorAll('[data-n]:not([hidden])').forEach(e => { const r = e.getBoundingClientRect(); R[e.dataset.n] = { l: r.left - b.left, r: r.right - b.left, t: r.top - b.top, b: r.bottom - b.top, cx: (r.left + r.right) / 2 - b.left, cy: (r.top + r.bottom) / 2 - b.top }; });
    const by = {};
    transit.forEach(d => { const k = d.from_id + '>' + d.to_id; if (!by[k]) by[k] = { f: String(d.from_id), g: String(d.to_id), q: 0 }; by[k].q += Number(d.qty) || 0; });
    const links = Object.values(by).filter(x => R[x.f] && R[x.g] && x.f !== x.g);
    const geo = ({ f, g }) => {
      const A = R[f], B = R[g];
      if (B.l >= A.r) { const x1 = A.r, y1 = A.cy, x2 = B.l, y2 = B.cy, m = (x1 + x2) / 2; return { d: `M${x1} ${y1}C${m} ${y1} ${m} ${y2} ${x2} ${y2}`, mx: m, my: (y1 + y2) / 2 }; }
      if (B.r <= A.l) { const x1 = A.l, y1 = A.cy, x2 = B.r, y2 = B.cy, m = (x1 + x2) / 2; return { d: `M${x1} ${y1}C${m} ${y1} ${m} ${y2} ${x2} ${y2}`, mx: m, my: (y1 + y2) / 2 }; }
      const down = B.t >= A.b, x1 = A.cx, y1 = down ? A.b : A.t, x2 = B.cx, y2 = down ? B.t : B.b, m = (y1 + y2) / 2;
      return { d: `M${x1} ${y1}C${x1} ${m} ${x2} ${m} ${x2} ${y2}`, mx: (x1 + x2) / 2, my: m };
    };
    const gs = links.map(l => ({ l, g: geo(l) }));
    svg.innerHTML = gs.map(x => `<path class="w" pathLength="1" d="${x.g.d}"/>`).join('') + gs.map(x => `<path class="e" pathLength="1" d="${x.g.d}"/>`).join('')
      + gs.map(x => `<path class="f" d="${x.g.d}"/>${calm() ? '' : [0, 1, 2, 3].map(i => `<circle r="2.3"><animateMotion dur="2.8s" begin="-${i * .7}s" repeatCount="indefinite" path="${x.g.d}"/></circle>`).join('')}`).join('');
    gs.forEach(x => { const s = document.createElement('span'); s.className = 'tag'; s.innerHTML = UI.ic('truck', 's') + esc(fmt(x.l.q)); s.style.left = x.g.mx + 'px'; s.style.top = x.g.my + 'px'; net.appendChild(s); });
  }

  window.Inventory.register({ 'inv-overview': showOverview });
})();
