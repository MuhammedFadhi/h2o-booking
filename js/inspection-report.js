/**
 * SA'DA H₂O — Inspection Report module
 *
 * Vanilla ES2020. Depends on:
 *   window.db          → Supabase JS v2 client (from shared/supabase.js)
 *   window.SignaturePad → https://cdn.jsdelivr.net/npm/signature_pad@4.2.0/dist/signature_pad.umd.min.js
 *
 * Public API on SADA.InspectionReport:
 *   openForm(bookingId, { installerId, installerName, installerPhone, onSaved })
 *     — Submitting this form finishes the installer's job in one action:
 *       saves the report, uploads the completion/QR photos, records GPS,
 *       flips the booking to 'installed', and creates pending warranties.
 *   openView(reportId, { canPrint })
 *   openViewData(report, booking, { canPrint })  — same screen from data already fetched (customer portal, via /api/customer-self)
 *   exportPDF(reportId)
 *   list({ from, to, status, installerId })
 *   listByInstaller(id) / listByBooking(id) / listByCustomerPhone(phone)
 *   rowHTML(report)  — admin/customer list row helper
 *   close()
 */
window.SADA = window.SADA || {};

SADA.InspectionReport = (function () {
  'use strict';

  const TABLE = 'inspection_reports';

  // Per-product Filter/Service/Warranty intervals (admin's Products panel).
  // Not window.SADA.Warranty.modelMap() — installer/portal.html loads this
  // module without warranty.js, so this needs its own small cache. Defaults
  // match what every row had before product_models grew these columns.
  let _intervalCache = null;
  async function productIntervals(modelName) {
    if (!_intervalCache) {
      const { data } = await window.db.from('product_models')
        .select('model_name, filter_interval_days, service_interval_days, warranty_interval_days');
      _intervalCache = {};
      (data || []).forEach(m => { _intervalCache[m.model_name] = m; });
    }
    const m = _intervalCache[modelName];
    return {
      filter: (m && m.filter_interval_days) || 90,
      service: (m && m.service_interval_days) || 365,
      warranty: (m && m.warranty_interval_days) || 730
    };
  }

  const CHECKLIST = [
    { key: 'water_quality', en: 'Overall Water Quality (Taste / Odor)', ar: 'جودة الماء (الطعم والرائحة)' },
    { key: 'faucet',        en: 'Faucet & Fittings',                    ar: 'الحنفية والوصلات' },
    { key: 'tank',          en: 'Pressure / Storage Tank',              ar: 'خزان الضغط' },
    { key: 'pump',          en: 'Booster Pump',                         ar: 'مضخة الضغط' },
    { key: 's1',            en: 'Stage 1 — PP Sediment Filter (5μ)',    ar: 'المرحلة 1 — فلتر الرواسب' },
    { key: 's2',            en: 'Stage 2 — GAC Pre-Carbon Filter',      ar: 'المرحلة 2 — الكربون الحبيبي' },
    { key: 's3',            en: 'Stage 3 — CTO Carbon Block Filter',    ar: 'المرحلة 3 — الكربون المضغوط' },
    { key: 's4',            en: 'Stage 4 — RO Membrane',                ar: 'المرحلة 4 — الغشاء' },
    { key: 's5',            en: 'Stage 5 — T33 Post-Carbon Filter',     ar: 'المرحلة 5 — الكربون النهائي' },
    { key: 's6',            en: 'Stage 6 — Alkaline Filter',            ar: 'المرحلة 6 — القلوي' },
    { key: 's7',            en: 'Stage 7 — Mineral Filter',             ar: 'المرحلة 7 — المعادن' },
    { key: 'valve',         en: 'Auto Shut-off / Check Valve',          ar: 'صمام الإغلاق التلقائي' },
    { key: 'tubing',        en: 'Tubing & Connections (leak check)',    ar: 'الأنابيب والوصلات' },
    { key: 'overall',       en: 'Overall RO Unit',                      ar: 'الحالة العامة للجهاز' },
  ];

  const VISIT_TYPES = [
    { value: 'installation',  label: 'Installation' },
    { value: 'service',       label: 'Service Visit' },
    { value: 'filter_change', label: 'Filter Change' },
    { value: 'repair',        label: 'Repair' },
    { value: 'inspection',    label: 'Inspection' },
    { value: 'relocation',    label: 'Relocation' },
    { value: 'other',         label: 'Other' },
  ];

  // A new report's Visit Type dropdown used to always fall back to whichever
  // <option> is listed first ("Installation"), regardless of what the booking
  // actually was — nothing pre-selected it from the booking's own type, so an
  // installer who didn't think to change it left every filter-change/service/
  // repair visit mislabeled as an installation. Map the booking's real type so
  // the dropdown opens on the right value; the installer can still override it.
  const BOOKING_TYPE_TO_VISIT_TYPE = {
    installation: 'installation',
    repair: 'repair',
    quarterly_service: 'filter_change',
    maintenance: 'filter_change',
    annual_service: 'service',
    general_service: 'service',
    relocation: 'relocation',
    inspection: 'inspection',
  };

  // Word to show for a report. The booking's own type wins: old reports were
  // saved as "Installation" by default, and All Bookings already shows the
  // booking's type correctly. Falls back to the report's own Visit Type.
  // `_booking_type` is attached by list() below.
  function visitLabelFor(report, bookingType) {
    const key = BOOKING_TYPE_TO_VISIT_TYPE[bookingType || report?._booking_type] || report?.visit_type;
    return VISIT_TYPES.find(v => v.value === key)?.label || key || '';
  }

  const LOGO_CANDIDATES = ['/assets/SADA_h2o_logo.png', '../assets/SADA_h2o_logo.png', 'assets/SADA_h2o_logo.png'];

  // Iconify (tabler) icons — inline SVG, not emoji.
  const ICON_CAMERA = '<svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2"><path d="M5 7h1a2 2 0 0 0 2-2a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1a2 2 0 0 0 2 2h1a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2"/><circle cx="12" cy="13" r="3"/></g></svg>';
  const ICON_PHOTO = '<svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2"><path d="M15 8h.01"/><path d="M3 6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V6"/><path d="M3 16l5-5c.928-.893 2.072-.893 3 0l5 5"/><path d="M14 14l1-1c.928-.893 2.072-.893 3 0l3 3"/></g></svg>';

  // ------------------------------------------------------------- helpers
  const $  = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g,
    c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

  const fmtDate = (v) => {
    if (!v) return '';
    const d = typeof v === 'string' && v.length === 10 ? new Date(v + 'T00:00:00') : new Date(v);
    if (isNaN(d)) return String(v);
    const dd = String(d.getDate()).padStart(2,'0');
    const mm = String(d.getMonth()+1).padStart(2,'0');
    return `${dd}/${mm}/${d.getFullYear()}`;
  };
  const isoToday = () => new Date().toISOString().slice(0, 10);

  const rejection = (feed, prod) => {
    const f = Number(feed), p = Number(prod);
    if (!f || !isFinite(f) || !isFinite(p)) return null;
    return Math.max(0, ((f - p) / f) * 100);
  };

  function logoImg() {
    const src = LOGO_CANDIDATES[0];
    return `<img class="sada-ir__logo" src="${src}" alt="SA'DA H₂O"
      onerror="var i=parseInt(this.dataset.i||'0',10)+1;var l=${JSON.stringify(LOGO_CANDIDATES)};this.dataset.i=i;if(i<l.length){this.src=l[i]}else{this.style.display='none'}">`;
  }

  // This portal stays open all day on a phone, often with the screen locked for
  // long stretches mid-install — mobile browsers can suspend the JS timer that
  // would normally auto-refresh the access token in the background. A write
  // made on an expired token gets silently authenticated as 'anon' instead of
  // the installer, so it reads fine but fails RLS on save. Mirrors the
  // ensureSession() guard already used elsewhere in the installer portal, but
  // scoped here since this module is shared by admin/installer/customer.
  async function ensureFreshSession() {
    try {
      let { data: { session } } = await window.db.auth.getSession();
      const expSoon = session?.expires_at && (session.expires_at * 1000 - Date.now() < 120000);
      if (!session || expSoon) {
        const { data } = await window.db.auth.refreshSession();
        session = data?.session || null;
      }
      return session?.user?.id || null;
    } catch (e) { return null; }
  }

  // ------------------------------------------------------------- data layer
  async function loadBooking(bookingId) {
    if (!bookingId) return null;
    const { data, error } = await window.db.from('bookings').select('*').eq('id', bookingId).maybeSingle();
    if (error) { console.error('[IR] loadBooking', error); return null; }
    return data;
  }
  async function loadReport(id) {
    const { data, error } = await window.db.from(TABLE).select('*').eq('id', id).maybeSingle();
    if (error) { console.error('[IR] loadReport', error); return null; }
    return data;
  }
  // Columns the list row (rowHTML) and its search box actually read — not
  // tech_signature/customer_signature (base64 images) or components/
  // component_remarks, which select('*') on every row of list()/
  // listByCustomerPhone() was pulling down for every report just to show a
  // name/date/status line, and which is what stalled Inspection Reports
  // ("Loading reports...") on dev. openView()/exportPDF() still fetch one
  // full row by id (loadReport()) when a single report is actually opened.
  const LIST_COLUMNS = 'id, booking_id, installer_id, customer_name, customer_phone, city_name, visit_date, visit_type, status, submitted_at, created_at';
  async function loadReportForBooking(bookingId) {
    const { data, error } = await window.db.from(TABLE).select('*')
      .eq('booking_id', bookingId).order('created_at', { ascending: false }).limit(1);
    if (error) { console.error('[IR] loadReportForBooking', error); return null; }
    return data?.[0] ?? null;
  }
  // The serialized units this booking covers (same rule as the pending warranties) with each model's product id. Never throws into the form.
  async function loadUnitDefs(ctx) {
    if (!ctx.bookingId) return [];
    const { data: items } = await window.db.from('booking_items').select('product_model, qty, is_serialized').eq('booking_id', ctx.bookingId);
    const defs = [];
    if (items && items.length) {
      items.filter(it => it.is_serialized).forEach(it => { for (let i = 0; i < Math.max(1, it.qty || 1); i++) defs.push({ model: it.product_model }); });
    } else {
      const m = ctx.booking?.product_model || '';
      if (m && !m.toLowerCase().includes('dispenser')) for (let i = 0; i < Math.max(1, ctx.booking?.product_qty || 1); i++) defs.push({ model: m });
    }
    if (!defs.length) return defs;
    let pm = null;
    const first = await window.db.from('product_models').select('id, model_name, is_catalogue');
    if (!first.error) pm = first.data; else { const second = await window.db.from('product_models').select('id, model_name'); pm = second.data; }
    const byName = new Map();
    (pm || []).forEach(m => { const k = String(m.model_name || '').trim().toLowerCase(); if (!byName.has(k) || (m.is_catalogue && !byName.get(k).is_catalogue)) byName.set(k, m); });
    defs.forEach(d => { const m = byName.get(String(d.model || '').trim().toLowerCase()); d.product_model_id = m ? m.id : null; });
    return defs;
  }

  async function saveReport(payload) {
    const row = { ...payload };
    delete row.created_at; delete row.updated_at;
    if (row.status === 'submitted' && !row.submitted_at) row.submitted_at = new Date().toISOString();
    // booking_id is the real identity here (DB enforces one report per booking via
    // inspection_reports_booking_key) — upsert on it instead of trusting row.id, which
    // can go stale if the row was ever deleted/recreated out from under an open form.
    const run = (r0) => {
      const r = { ...r0 };
      if (r.booking_id) {
        delete r.id;
        return window.db.from(TABLE).upsert(r, { onConflict: 'booking_id' }).select().single();
      }
      return r.id
        ? window.db.from(TABLE).update(r).eq('id', r.id).select().single()
        : window.db.from(TABLE).insert(r).select().single();
    };
    let { data, error } = await run(row);
    // The per-unit list (units) needs the inventory database update. If the column is not there yet, save the report without it: a report is never lost.
    if (error && row.units !== undefined && /units/i.test(String(error.message || '') + String(error.details || ''))) {
      const r2 = { ...row }; delete r2.units;
      ({ data, error } = await run(r2));
    }
    if (error) throw error;
    return data;
  }
  async function list({ from, to, status, installerId } = {}) {
    let q = window.db.from(TABLE).select(LIST_COLUMNS);
    if (from)        q = q.gte('visit_date', from);
    if (to)          q = q.lte('visit_date', to);
    if (status)      q = q.eq('status', status);
    if (installerId) q = q.eq('installer_id', installerId);
    q = q.order('created_at', { ascending: false });
    const { data, error } = await q;
    if (error) throw error;
    const rows = data || [];
    // Attach each report's booking type (_booking_type) so the list can show
    // the real job type. Cosmetic only: if this lookup fails, rows still load.
    try {
      const ids = [...new Set(rows.map(r => r.booking_id).filter(Boolean))];
      const typeById = {};
      for (let i = 0; i < ids.length; i += 100) {
        const { data: bks } = await window.db.from('bookings')
          .select('id, booking_type').in('id', ids.slice(i, i + 100));
        (bks || []).forEach(b => { typeById[b.id] = b.booking_type; });
      }
      rows.forEach(r => { if (r.booking_id) r._booking_type = typeById[r.booking_id] || ''; });
    } catch (_) { /* keep the report's own visit_type */ }
    return rows;
  }
  async function listByInstaller(id) { return list({ installerId: id }); }
  async function listByBooking(bookingId) {
    const { data, error } = await window.db.from(TABLE).select('*')
      .eq('booking_id', bookingId).order('created_at', { ascending: false });
    if (error) throw error;
    return data || [];
  }
  // NOT used by the customer portal any more (it calls /api/customer-self 'reports-list'); needs a signed-in Admin / staff session.
  async function listByCustomerPhone(phone) {
    const { data, error } = await window.db.from(TABLE).select(LIST_COLUMNS)
      .eq('customer_phone', phone).eq('status', 'submitted')
      .order('submitted_at', { ascending: false });
    if (error) throw error;
    return data || [];
  }

  // ------------------------------------------------------------- modal shell
  let _root = null;
  function openModal(html, opts = {}) {
    closeModal();
    _root = document.createElement('div');
    _root.className = 'sada-ir-overlay';
    _root.innerHTML = html;
    // opts.dismissible === false: used by the activation-wait screen, which
    // must not be escapable by clicking the background - the whole point is
    // that leaving it is only possible once the warranty is actually active.
    if (opts.dismissible !== false) {
      _root.addEventListener('click', (e) => { if (e.target === _root) closeModal(); });
    }
    document.body.appendChild(_root);
    document.body.style.overflow = 'hidden';
    return _root;
  }
  function closeModal() {
    if (_root && _root.parentNode) _root.parentNode.removeChild(_root);
    _root = null;
    document.body.style.overflow = '';
  }

  // ------------------------------------------------------------- post-submit activation lock
  // Shown right after an installation job is submitted, in place of closing
  // straight away. A hard gate, not a reminder: no close button, no skip,
  // no dismissing by clicking outside — the Complete button stays disabled
  // until every new unit's warranty actually shows a scanned serial, so an
  // installer can't walk away leaving it "pending" with nobody ever
  // prompted to finish activating it. (Note: the booking itself is already
  // saved as completed by this point - the report, photos, and signatures
  // were real - this gate only blocks leaving THIS screen, not the booking
  // completion that already happened.)
  function tplActivationWait(units) {
    const rows = units.map((u, i) => `
      <div class="sada-ir__field" data-warranty="${u.id}" style="display:flex;justify-content:space-between;align-items:center;gap:10px;">
        <div>
          <div style="font-weight:600;font-size:13px;">${esc(u.product_type || 'Unit')}${units.length > 1 ? ` (${i + 1} of ${units.length})` : ''}</div>
          <div class="sada-ir__activation-serial" style="font-family:ui-monospace,Menlo,monospace;font-size:12px;color:${u.qr_code ? '#166534' : '#6B7280'};margin-top:2px;">
            ${u.qr_code ? `Serial No: ${esc(u.qr_code)}` : 'Waiting for customer to scan…'}
          </div>
        </div>
        <span class="sada-ir__activation-check" style="font-size:18px;">${u.qr_code ? '✅' : '⏳'}</span>
      </div>`).join('');
    return `
      <div class="sada-ir" style="max-width:420px;">
        <div class="sada-ir__body">
          <div class="sada-ir__section">
            <div class="sada-ir__section-head"><span>Activate Warranty</span></div>
            <p style="font-size:13px;color:#6B7280;padding:10px 12px 0;margin:0;">The customer must scan the QR sticker on their unit before you can finish this job. Hand them your phone or point them at the sticker now.</p>
            <div style="padding:6px 12px 10px;display:flex;flex-direction:column;gap:8px;">${rows}</div>
          </div>
        </div>
        <div class="sada-ir__actions">
          <button class="sada-ir__btn" data-action="activation-done" disabled>Waiting for activation…</button>
        </div>
      </div>`;
  }

  // onFinish runs once the installer dismisses this screen - which is only
  // reachable once every unit is activated and they click the (until-then
  // disabled) Complete button.
  async function showActivationWaitScreen(bookingId, onFinish) {
    const { data: units } = await window.db.from('warranties')
      .select('id, product_type, qr_code, status').eq('booking_id', bookingId)
      .order('created_at', { ascending: true });
    if (!units || !units.length) { onFinish(); return; }

    const root = openModal(tplActivationWait(units), { dismissible: false });
    const doneBtn = root.querySelector('[data-action="activation-done"]');
    let poll = null, done = false, allActivated = false;
    const finish = () => {
      if (done || !allActivated) return;
      done = true;
      if (poll) clearInterval(poll);
      closeModal();
      onFinish();
    };
    root.addEventListener('click', (e) => {
      if (e.target?.dataset?.action === 'activation-done') finish();
    });

    poll = setInterval(async () => {
      const { data: fresh } = await window.db.from('warranties')
        .select('id, qr_code').in('id', units.map(u => u.id));
      if (!fresh) return;
      let allDone = true;
      fresh.forEach((f) => {
        if (!f.qr_code) { allDone = false; return; }
        const row = root.querySelector(`[data-warranty="${f.id}"]`);
        if (!row) return;
        const serialEl = row.querySelector('.sada-ir__activation-serial');
        if (serialEl && !serialEl.textContent.includes(f.qr_code)) {
          serialEl.textContent = `Serial No: ${f.qr_code}`;
          serialEl.style.color = '#166534';
          row.querySelector('.sada-ir__activation-check').textContent = '✅';
        }
      });
      if (allDone && !allActivated) {
        allActivated = true;
        if (doneBtn) { doneBtn.disabled = false; doneBtn.textContent = 'Complete ✓'; }
        clearInterval(poll);
      }
    }, 3000);
  }

  // ------------------------------------------------------------- letterhead
  function brandHead() {
    return `
      <div class="sada-ir__head">
        <div class="sada-ir__title">
          <h1>Domestic RO System Inspection Report</h1>
          <p>تقرير فحص نظام التناضح العكسي المنزلي</p>
        </div>
        ${logoImg()}
      </div>`;
  }
  function brandFoot() {
    return `
      <div class="sada-ir__foot">
        <div class="phone">920022569</div>
        <div class="web">WWW.SADAWATER.COM</div>
      </div>`;
  }

  // ------------------------------------------------------------- templates
  function tplChecklistHead() {
    return `
      <div class="sada-ir__check-head">
        <div>Component / المكون</div>
        <div>Good</div><div>Normal</div><div>Poor</div>
        <div>Other Remarks / ملاحظات</div>
      </div>`;
  }
  function tplChecklistRow(item, current, remark, readonly = false) {
    const disabled = readonly ? 'disabled' : '';
    const opts = ['good','normal','poor'].map(v => `
      <div class="opt">
        <input type="radio" class="sada-ir__radio"
               name="cond_${item.key}" data-val="${v}" value="${v}"
               ${current === v ? 'checked' : ''} ${disabled}>
      </div>`).join('');
    return `
      <div class="sada-ir__check-row" data-key="${item.key}">
        <div class="name">
          <span class="en">${esc(item.en)}</span>
          <span class="ar">${esc(item.ar)}</span>
        </div>
        ${opts}
        <div class="remark">
          <input type="text" name="remark_${item.key}" value="${esc(remark || '')}" placeholder="—" ${disabled}>
        </div>
      </div>`;
  }

  function tplForm(booking, existing, ctx) {
    const b = booking || {};
    const r = existing || {};
    // Only seed a default for a brand-new report — a continued/existing
    // draft's own saved visit_type (even if it's falsy some other way) must
    // never be second-guessed here.
    if (!existing) {
      r.visit_type = BOOKING_TYPE_TO_VISIT_TYPE[b.booking_type] || 'installation';
    }
    // Default every row to "Good" — the common case — so the installer only
    // has to tap the rows that actually need Normal/Poor. A continued draft's
    // real saved selections (including a deliberate "Good") still win.
    const compDefaults = Object.fromEntries(CHECKLIST.map(i => [i.key, 'good']));
    const comp = { ...compDefaults, ...(r.components || {}) };
    const remarks = r.component_remarks || {};

    const clientRows = `
      <div class="sada-ir__grid">
        <div class="sada-ir__field">
          <label>Customer Name <span dir="rtl">اسم العميل</span></label>
          <input name="customer_name" value="${esc(r.customer_name || b.customer_name || '')}" ${b.customer_name ? 'readonly' : ''}>
        </div>
        <div class="sada-ir__field">
          <label>Contact Number <span dir="rtl">رقم الجوال</span></label>
          <input name="customer_phone" value="${esc(r.customer_phone || b.customer_phone || '')}" ${b.customer_phone ? 'readonly' : ''}>
        </div>
        <div class="sada-ir__field">
          <label>Date <span dir="rtl">التاريخ</span></label>
          <input type="date" name="visit_date" value="${esc(r.visit_date || isoToday())}">
        </div>
      </div>
      <div class="sada-ir__grid" style="margin-top:8px;">
        <div class="sada-ir__field sada-ir__col-span-2">
          <label>Address / Location <span dir="rtl">العنوان / الموقع</span></label>
          <input name="address" value="${esc(r.address || b.location_address || '')}">
        </div>
        <div class="sada-ir__field">
          <label>RO Model / Serial No. <span dir="rtl">الموديل / الرقم التسلسلي</span></label>
          <input name="model_serial" value="${esc([r.ro_model, r.serial_no || ctx.scannedSerial].filter(Boolean).join(' / '))}">
        </div>
      </div>
      <div id="ir-units" style="display:none;margin-top:10px;"></div>
      <div class="sada-ir__grid" style="margin-top:8px;">
        <div class="sada-ir__field">
          <label>Technician Name <span dir="rtl">اسم الفني</span></label>
          <input name="tech_name" value="${esc(r.tech_name || ctx.installerName || '')}">
        </div>
        <div class="sada-ir__field">
          <label>Technician Contact <span dir="rtl">رقم الفني</span></label>
          <input name="tech_contact" value="${esc(r.tech_contact || ctx.installerPhone || '')}">
        </div>
        <div class="sada-ir__field">
          <label>Visit Type <span dir="rtl">نوع الزيارة</span></label>
          <select name="visit_type">
            ${VISIT_TYPES.map(v => `<option value="${v.value}" ${r.visit_type === v.value ? 'selected' : ''}>${v.label}</option>`).join('')}
          </select>
        </div>
      </div>
      <div class="sada-ir__grid" style="margin-top:8px;">
        <div class="sada-ir__field">
          <label>Next Service In <span dir="rtl">الخدمة القادمة بعد</span></label>
          <select name="service_interval" data-role="service-interval">
            <option value="90d" selected>90 days / 90 يومًا</option>
            <option value="6">6 months / 6 أشهر</option>
            <option value="12">12 months / 12 شهر</option>
          </select>
        </div>
        <div class="sada-ir__field">
          <label>Next Service Due <span dir="rtl">تاريخ الخدمة القادمة</span></label>
          <input type="date" name="next_service_due" data-role="next-service" value="${esc(r.next_service_due || '')}">
        </div>
      </div>
      <div class="sada-ir__grid" style="margin-top:8px;">
        <div class="sada-ir__field">
          <label>Booking Ref <span dir="rtl">رقم الحجز</span></label>
          <input value="${esc(b.booking_reference || String(b.id || '').slice(0, 12))}" readonly>
        </div>
      </div>`;

    const water = `
      <div class="sada-ir__water">
        <div class="sada-ir__stat">
          <label>Feed TDS</label>
          <span class="ar">TDS الماء الداخل</span>
          <input type="number" name="feed_tds" min="0" max="5000" step="1" inputmode="numeric" value="${esc(r.feed_tds ?? '')}">
          <div class="unit">mg/L</div>
        </div>
        <div class="sada-ir__stat">
          <label>Product TDS</label>
          <span class="ar">TDS الماء المنتج</span>
          <input type="number" name="product_tds" min="0" max="5000" step="1" inputmode="numeric" value="${esc(r.product_tds ?? '')}">
          <div class="unit">mg/L</div>
        </div>
      </div>`;

    const checklist = `
      ${tplChecklistHead()}
      <div class="sada-ir__checklist">
        ${CHECKLIST.map(i => tplChecklistRow(i, comp[i.key], remarks[i.key])).join('')}
      </div>`;

    const sigs = `
      <div class="sada-ir__sigs">
        <div class="sada-ir__sig">
          <div class="sada-ir__sig-head"><span>Inspected by (Technician)</span><span dir="rtl">الفني</span></div>
          <div class="sada-ir__sig-body">
            <input name="sig_tech_name" placeholder="Name / الاسم" value="${esc(r.tech_name || ctx.installerName || '')}">
            <canvas class="sada-ir__pad" data-pad="tech"></canvas>
            <div class="sada-ir__pad-actions">
              <span>Sign above / وقّع أعلاه</span>
              <button type="button" data-clear="tech">Clear</button>
            </div>
          </div>
        </div>
        <div class="sada-ir__sig">
          <div class="sada-ir__sig-head"><span>Acknowledged by (Customer)</span><span dir="rtl">العميل</span></div>
          <div class="sada-ir__sig-body">
            <input name="customer_ack_name" placeholder="Name / الاسم" value="${esc(r.customer_ack_name || b.customer_name || '')}">
            <canvas class="sada-ir__pad" data-pad="cust"></canvas>
            <div class="sada-ir__pad-actions">
              <span>Sign above / وقّع أعلاه</span>
              <button type="button" data-clear="cust">Clear</button>
            </div>
          </div>
        </div>
      </div>`;

    // Completion photos + GPS pin, folded into the same submit instead of a
    // separate "Mark Complete" modal — filling the report finishes the job.
    const jt = (b.booking_type || 'installation');
    const isInstall = jt === 'installation';
    const PHOTO_LABEL_BY_TYPE = {
      installation: 'Installation Photo', quarterly_service: 'Changed Filter Photo',
      maintenance: 'Changed Filter Photo', relocation: 'New Installed RO Photo', repair: 'Repaired Photo'
    };
    const uploadBox = (boxId, inputBase, label) => `
        <div class="sada-ir__upload" id="${boxId}">
          <div class="sada-ir__upload-icon">🖼️</div>
          <div class="sada-ir__upload-label">${esc(label)}</div>
          <div class="sada-ir__upload-sub" id="${boxId}-sub">No photo yet</div>
          <img id="${inputBase}-preview" class="sada-ir__upload-preview" style="display:none;">
          <div class="sada-ir__upload-actions">
            <label class="sada-ir__upload-btn" for="${inputBase}-camera">${ICON_CAMERA} Camera</label>
            <label class="sada-ir__upload-btn" for="${inputBase}-gallery">${ICON_PHOTO} Gallery</label>
          </div>
        </div>
        <input type="file" id="${inputBase}-camera" accept="image/*" capture="environment" style="display:none;">
        <input type="file" id="${inputBase}-gallery" accept="image/*" style="display:none;">`;

    const photos = `
      <div class="sada-ir__uploads">
        ${uploadBox('ir-photo-box', 'ir-photo', PHOTO_LABEL_BY_TYPE[jt] || 'Completed Work Photo')}
        ${isInstall ? uploadBox('ir-qr-box', 'ir-qr', 'QR Sticker Photo') : ''}
      </div>
      <div id="ir-unit-note" style="display:none;font-size:12.5px;color:#3730A3;background:#E0E7FF;border-radius:8px;padding:10px 12px;margin-top:10px;"></div>`;

    const isRelocation = jt === 'relocation' || (b.extra_services || []).includes('relocation');   // v144: may be a second service
    const isAdminBooking = b.created_by === 'admin' || isRelocation;
    const location = `
      <div id="ir-loc-note" style="font-size:12px;color:var(--ir-muted);margin-bottom:10px;">${
        isAdminBooking
          ? (isRelocation ? '🚚 Relocation — the unit is moving to a new address. Please capture the NEW location on-site and confirm the pin.'
                           : '⚠️ This booking was created by the office — the address may be approximate. Please capture the real location on-site and confirm the pin.')
          : 'We’ll record where the unit was installed. Tap below to capture your current location (optional).'
      }</div>
      <div id="ir-loc-status" style="font-size:12px;margin-bottom:10px;"></div>
      <button type="button" id="ir-capture-loc-btn" class="sada-ir__btn sada-ir__btn--navy" style="width:100%;">Use my current location</button>
      <label style="display:${isAdminBooking ? 'flex' : 'none'};align-items:center;gap:8px;margin-top:10px;font-size:12px;color:var(--ir-muted);cursor:pointer;" id="ir-loc-confirm-label">
        <input type="checkbox" id="ir-loc-confirm-check" style="width:auto;"> The pin matches where I installed the unit
      </label>
      <div id="ir-loc-override-wrap" style="display:none;margin-top:12px;padding:12px;border:1.5px solid #FCD34D;background:#FFFBEB;border-radius:10px;">
        <label style="display:flex;align-items:flex-start;gap:9px;font-size:13px;color:#92400E;cursor:pointer;font-weight:600;">
          <input type="checkbox" id="ir-loc-override-check" style="width:auto;margin-top:2px;transform:scale(1.25);">
          <span>GPS isn’t working here — continue without a location pin.<br>
          <span style="font-weight:400;font-size:12px;">Tick this, then submit. The office will see no pin was captured.</span></span>
        </label>
      </div>`;

    return `
      <div class="sada-ir">
        <button class="sada-ir__close" aria-label="Close" data-action="close">×</button>
        ${brandHead()}
        <div class="sada-ir__body">

          <div class="sada-ir__section">
            <div class="sada-ir__section-head">
              <span>Client Details</span><span dir="rtl">بيانات العميل</span>
            </div>
            ${clientRows}
          </div>

          <div class="sada-ir__section">
            <div class="sada-ir__section-head">
              <span>Water Analysis</span><span dir="rtl">تحليل الماء</span>
            </div>
            ${water}
          </div>

          <div class="sada-ir__section">
            <div class="sada-ir__section-head">
              <span>Working Condition</span><span dir="rtl">حالة التشغيل</span>
            </div>
            ${checklist}
          </div>

          <div class="sada-ir__section">
            <div class="sada-ir__section-head">
              <span>Service / Action Taken</span><span dir="rtl">الإجراء المتخذ</span>
            </div>
            <div class="sada-ir__field" style="border-radius:0 0 8px 8px;">
              <textarea name="action_taken" rows="3" placeholder="What was inspected / replaced / adjusted…">${esc(r.action_taken || '')}</textarea>
            </div>
          </div>

          <div class="sada-ir__section">
            <div class="sada-ir__section-head sada-ir__section-head--navy">
              <span>Signatures</span><span dir="rtl">التوقيعات</span>
            </div>
            ${sigs}
          </div>

          <div class="sada-ir__section">
            <div class="sada-ir__section-head">
              <span>Remarks</span><span dir="rtl">ملاحظات</span>
            </div>
            <div class="sada-ir__field" style="border-radius:0 0 8px 8px;">
              <textarea name="remarks" rows="2" placeholder="Optional notes…">${esc(r.remarks || '')}</textarea>
            </div>
          </div>

          <div class="sada-ir__section">
            <div class="sada-ir__section-head">
              <span>Completion Photos</span><span dir="rtl">صور الإنجاز</span>
            </div>
            <div class="sada-ir__field" style="border-radius:0 0 8px 8px;">
              ${photos}
            </div>
          </div>

          <div class="sada-ir__section">
            <div class="sada-ir__section-head">
              <span>📍 Installation Location</span><span dir="rtl">موقع التركيب</span>
            </div>
            <div class="sada-ir__field" style="border-radius:0 0 8px 8px;">
              ${location}
            </div>
          </div>

        </div>

        ${brandFoot()}

        <div class="sada-ir__actions">
          <button class="sada-ir__btn sada-ir__btn--ghost" data-action="save-draft">Save Draft</button>
          <button class="sada-ir__btn" data-action="submit">Submit &amp; Complete Job ✓</button>
        </div>
      </div>`;
  }

  function tplView(booking, r) {
    const b = booking || {};
    const comp = r.components || {};
    const remarks = r.component_remarks || {};

    const clientRows = `
      <div class="sada-ir__grid">
        <div class="sada-ir__field"><label>Customer <span dir="rtl">العميل</span></label><input readonly value="${esc(r.customer_name || b.customer_name || '')}"></div>
        <div class="sada-ir__field"><label>Contact <span dir="rtl">الجوال</span></label><input readonly value="${esc(r.customer_phone || b.customer_phone || '')}"></div>
        <div class="sada-ir__field"><label>Date <span dir="rtl">التاريخ</span></label><input readonly value="${esc(fmtDate(r.visit_date))}"></div>
      </div>
      <div class="sada-ir__grid" style="margin-top:8px;">
        <div class="sada-ir__field sada-ir__col-span-2"><label>Address <span dir="rtl">العنوان</span></label><input readonly value="${esc(r.address || b.location_address || '')}"></div>
        <div class="sada-ir__field"><label>Model / Serial <span dir="rtl">الموديل / الرقم</span></label><input readonly value="${esc(Array.isArray(r.units) && r.units.length ? r.units.map(u => [u.model, u.serial_no].filter(Boolean).join(' / ')).join('  ·  ') : [r.ro_model, r.serial_no].filter(Boolean).join(' / '))}"></div>
      </div>
      <div class="sada-ir__grid" style="margin-top:8px;">
        <div class="sada-ir__field"><label>Technician <span dir="rtl">الفني</span></label><input readonly value="${esc(r.tech_name || '')}"></div>
        <div class="sada-ir__field"><label>Tech Contact <span dir="rtl">رقم الفني</span></label><input readonly value="${esc(r.tech_contact || '')}"></div>
        <div class="sada-ir__field"><label>Visit Type <span dir="rtl">نوع الزيارة</span></label><input readonly value="${esc(visitLabelFor(r, b.booking_type))}"></div>
      </div>
      <div class="sada-ir__grid" style="margin-top:8px;">
        <div class="sada-ir__field"><label>Status <span dir="rtl">الحالة</span></label><input readonly value="${esc(r.status || '')}"></div>
        <div class="sada-ir__field"><label>Next Service Due <span dir="rtl">تاريخ الخدمة القادمة</span></label><input readonly value="${esc(r.next_service_due ? fmtDate(r.next_service_due) : '—')}"></div>
      </div>`;

    const water = `
      <div class="sada-ir__water">
        <div class="sada-ir__stat"><label>Feed TDS</label><span class="ar">TDS الماء الداخل</span>
          <input readonly value="${esc(r.feed_tds ?? '—')}"><div class="unit">mg/L</div></div>
        <div class="sada-ir__stat"><label>Product TDS</label><span class="ar">TDS الماء المنتج</span>
          <input readonly value="${esc(r.product_tds ?? '—')}"><div class="unit">mg/L</div></div>
      </div>`;

    const checklist = `
      ${tplChecklistHead()}
      <div class="sada-ir__checklist">
        ${CHECKLIST.map(i => tplChecklistRow(i, comp[i.key], remarks[i.key], true)).join('')}
      </div>`;

    const sigImg = (dataUrl, alt) => dataUrl
      ? `<img src="${esc(dataUrl)}" alt="${esc(alt)}" style="max-width:100%; height:100px; object-fit:contain;">`
      : `<div style="height:100px; display:grid; place-items:center; color:#94a3b8;">— not signed —</div>`;

    const sigs = `
      <div class="sada-ir__sigs">
        <div class="sada-ir__sig">
          <div class="sada-ir__sig-head"><span>Inspected by (Technician)</span><span dir="rtl">الفني</span></div>
          <div class="sada-ir__sig-body">
            <div style="margin-bottom:6px; font-weight:600; font-size:13px;">${esc(r.tech_name || '')}</div>
            ${sigImg(r.tech_signature, 'Technician signature')}
          </div>
        </div>
        <div class="sada-ir__sig">
          <div class="sada-ir__sig-head"><span>Acknowledged by (Customer)</span><span dir="rtl">العميل</span></div>
          <div class="sada-ir__sig-body">
            <div style="margin-bottom:6px; font-weight:600; font-size:13px;">${esc(r.customer_ack_name || '')}</div>
            ${sigImg(r.customer_signature, 'Customer signature')}
          </div>
        </div>
      </div>`;

    // Completion photos + GPS pin live on the BOOKING row (set when the
    // installer submitted this report — see wireForm's submit handler), not
    // on the report itself, so they're read from `b`, not `r`.
    const photosSection = (b.proof_photo_url || b.proof_qr_url) ? `
      <div class="sada-ir__section">
        <div class="sada-ir__section-head"><span>Completion Photos</span><span dir="rtl">صور الإنجاز</span></div>
        <div class="sada-ir__photos">
          ${b.proof_photo_url ? `<div><div class="sada-ir__photos-label">Installation / Work Photo</div><a href="${esc(b.proof_photo_url)}" target="_blank"><img src="${esc(b.proof_photo_url)}"></a></div>` : ''}
          ${b.proof_qr_url ? `<div><div class="sada-ir__photos-label">QR Sticker Photo</div><a href="${esc(b.proof_qr_url)}" target="_blank"><img src="${esc(b.proof_qr_url)}"></a></div>` : ''}
        </div>
      </div>` : '';

    // Screen-only — the installer still captures/confirms this on submit (see
    // tplForm), but it's office/admin reference info, not part of the printed
    // PDF the customer keeps.
    const locationSection = (b.latitude != null && b.longitude != null) ? `
      <div class="sada-ir__section sada-ir__no-print">
        <div class="sada-ir__section-head"><span>📍 Installation Location</span><span dir="rtl">موقع التركيب</span></div>
        <div class="sada-ir__field" style="border-radius:0 0 8px 8px;">
          <a href="https://maps.google.com/?q=${b.latitude},${b.longitude}" target="_blank" style="color:#1565C0;font-size:13px;">${b.latitude}, ${b.longitude} — open in Google Maps</a>
        </div>
      </div>` : '';

    return `
      <div class="sada-ir sada-ir--view">
        <button class="sada-ir__close" aria-label="Close" data-action="close">×</button>
        ${brandHead()}
        <div class="sada-ir__body">
          <div class="sada-ir__section"><div class="sada-ir__section-head"><span>Client Details</span><span dir="rtl">بيانات العميل</span></div>${clientRows}</div>
          <div class="sada-ir__section"><div class="sada-ir__section-head"><span>Water Analysis</span><span dir="rtl">تحليل الماء</span></div>${water}</div>
          <div class="sada-ir__section"><div class="sada-ir__section-head"><span>Working Condition</span><span dir="rtl">حالة التشغيل</span></div>${checklist}</div>
          <div class="sada-ir__section"><div class="sada-ir__section-head"><span>Service / Action Taken</span><span dir="rtl">الإجراء المتخذ</span></div>
            <div class="sada-ir__field" style="border-radius:0 0 8px 8px;"><textarea readonly rows="3">${esc(r.action_taken || '')}</textarea></div></div>
          <div class="sada-ir__section"><div class="sada-ir__section-head sada-ir__section-head--navy"><span>Signatures</span><span dir="rtl">التوقيعات</span></div>${sigs}</div>
          ${r.remarks ? `<div class="sada-ir__section"><div class="sada-ir__section-head"><span>Remarks</span><span dir="rtl">ملاحظات</span></div>
            <div class="sada-ir__field" style="border-radius:0 0 8px 8px;"><textarea readonly rows="2">${esc(r.remarks)}</textarea></div></div>` : ''}
          ${photosSection}
          ${locationSection}
        </div>
        ${brandFoot()}
        <div class="sada-ir__actions">
          <button class="sada-ir__btn sada-ir__btn--ghost" data-action="close">Close</button>
          <button class="sada-ir__btn sada-ir__btn--navy" data-action="print">Download / Print PDF</button>
        </div>
      </div>`;
  }

  // ------------------------------------------------------------- signature pads
  function initSignaturePads(root, existing = {}) {
    if (typeof window.SignaturePad !== 'function') {
      console.warn('[IR] SignaturePad not loaded');
      return {};
    }
    const pads = {};
    $$('canvas.sada-ir__pad', root).forEach(cv => {
      const ratio = Math.max(window.devicePixelRatio || 1, 1);
      cv.width  = cv.offsetWidth  * ratio;
      cv.height = cv.offsetHeight * ratio;
      cv.getContext('2d').scale(ratio, ratio);
      const pad = new window.SignaturePad(cv, { backgroundColor: 'rgba(255,255,255,0)', penColor: '#0A1628' });
      const key = cv.dataset.pad;
      if (existing[key]) { try { pad.fromDataURL(existing[key]); } catch (_) {} }
      pads[key] = pad;
    });
    $$('[data-clear]', root).forEach(btn => {
      btn.addEventListener('click', () => pads[btn.dataset.clear]?.clear());
    });
    return pads;
  }

  // ------------------------------------------------------------- collect + save
  function collect(root, ctx, status) {
    const val = (n) => $(`[name="${n}"]`, root)?.value?.trim() || null;
    const comp = {}, remarks = {};
    CHECKLIST.forEach(({ key }) => {
      const picked = $(`input[name="cond_${key}"]:checked`, root);
      if (picked) comp[key] = picked.value;
      const remark = val(`remark_${key}`);
      if (remark) remarks[key] = remark;
    });
    const modelSerial = (val('model_serial') || '').split('/').map(s => s.trim());
    // Installation visit with the per-unit rows showing: one entry per installed unit (model + the serial the installer typed, empty if unreadable).
    let units = null;
    const ubox = $('#ir-units', root);
    if (ubox && ubox.style.display !== 'none') {
      const inputs = $$('[data-unit-idx]', ubox);
      if (inputs.length) units = inputs.map(i => ({ product_model_id: i.dataset.pmid || null, model: i.dataset.model || null, serial_no: i.value.trim() || null }));
    }
    const feed_tds = val('feed_tds'); const product_tds = val('product_tds');

    return {
      id: ctx.existing?.id,
      booking_id: ctx.bookingId || null,
      installer_id: ctx.installerId || ctx.existing?.installer_id || null,
      customer_name: val('customer_name') || ctx.booking?.customer_name || null,
      customer_phone: val('customer_phone') || ctx.booking?.customer_phone || null,
      address: val('address') || ctx.booking?.location_address || null,
      city_name: ctx.booking?.city_name || null,
      visit_type: val('visit_type') || 'installation',
      visit_date: val('visit_date') || isoToday(),
      next_service_due: val('next_service_due') || null,
      ro_model: units ? (units[0].model || null) : (modelSerial[0] || null),
      serial_no: units ? (units[0].serial_no || null) : (modelSerial[1] || null),
      ...(units ? { units } : {}),
      tech_name: val('tech_name') || val('sig_tech_name') || null,
      tech_contact: val('tech_contact') || null,
      feed_tds: feed_tds ? parseInt(feed_tds, 10) : null,
      product_tds: product_tds ? parseInt(product_tds, 10) : null,
      components: { ...comp, __remarks: undefined },
      remarks: val('remarks'),
      action_taken: val('action_taken'),
      customer_ack_name: val('customer_ack_name'),
      tech_signature: ctx.pads?.tech && !ctx.pads.tech.isEmpty()
        ? ctx.pads.tech.toDataURL('image/png') : (ctx.existing?.tech_signature || null),
      customer_signature: ctx.pads?.cust && !ctx.pads.cust.isEmpty()
        ? ctx.pads.cust.toDataURL('image/png') : (ctx.existing?.customer_signature || null),
      status,
      submitted_at: status === 'submitted' ? new Date().toISOString() : null,
      component_remarks: Object.keys(remarks).length ? remarks : null,
    };
  }

  // ------------------------------------------------------------- job completion
  // Ported from the installer portal's old separate "Mark Complete" modal so the
  // report submit can finish the job in one action. Self-contained (uses
  // window.db directly) rather than depending on portal.html globals, since
  // this module is also loaded read-only by the admin and customer portals.

  // Above this size we never attempt to decode the photo in-page at all (no
  // preview, no compression) — some installer phones don't have enough free
  // memory/storage left to decode a camera-resolution photo, and that kind
  // of failure is a native OS-level crash ("Unable to complete previous
  // operation due to low memory") that happens INSIDE the decode, before any
  // of our try/catch gets a chance to run. Below this size, decoding is safe
  // in practice and still gets the nicer preview + smaller upload.
  const LARGE_PHOTO_BYTES = 4 * 1024 * 1024;

  // Shrink a camera photo before upload — phones produce 8-12MB images that
  // frequently time out on mobile data; ~1600px JPEG is plenty for proof.
  async function compressImage(file, maxDim = 1600, quality = 0.82) {
    try {
      if (!file || !/^image\//.test(file.type)) return file;
      if (file.size < 600 * 1024) return file;
      if (file.size > LARGE_PHOTO_BYTES) return file;   // too risky to decode — upload as-is

      // Cheap dimension check via <img> — browsers read this from the JPEG
      // header without decoding full pixel data, so this alone doesn't cause
      // the memory spike we're avoiding below.
      const probe = await new Promise((res, rej) => {
        const img = new Image();
        const url = URL.createObjectURL(file);
        img.onload = () => { URL.revokeObjectURL(url); res(img); };
        img.onerror = (e) => { URL.revokeObjectURL(url); rej(e); };
        img.src = url;
      });
      const { naturalWidth: w0, naturalHeight: h0 } = probe;
      const scale = Math.min(1, maxDim / Math.max(w0, h0));
      if (scale >= 1 && file.size < 3 * 1024 * 1024) return file;
      const w = Math.round(w0 * scale), h = Math.round(h0 * scale);

      // A modern phone camera photo can be 4000x3000+ — decoding that at full
      // resolution just to immediately shrink it (the old approach: draw the
      // full-size <img> onto a small canvas) can allocate 40-50MB+ for one
      // photo, which is what crashed low-RAM installer phones with "Unable to
      // complete previous operation due to low memory". createImageBitmap's
      // resize options let Chromium decode directly at the target size
      // instead, so peak memory stays close to the OUTPUT size, not the
      // camera's native resolution. Falls back to the <img>-based resize
      // (the old path) wherever that API or its resize options aren't there.
      let bitmap = null;
      if (typeof createImageBitmap === 'function') {
        try {
          bitmap = await createImageBitmap(file, { resizeWidth: w, resizeHeight: h, resizeQuality: 'medium' });
        } catch (e) { bitmap = null; }
      }
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      canvas.getContext('2d').drawImage(bitmap || probe, 0, 0, w, h);
      bitmap?.close?.();
      const blob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', quality));
      if (!blob || blob.size >= file.size) return file;
      return new File([blob], (file.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' });
    } catch (e) {
      console.warn('[IR] compress failed, using original', e);
      return file;
    }
  }

  async function uploadProofFile(file, path) {
    const { error } = await window.db.storage.from('installation-proofs').upload(path, file, { upsert: true });
    if (error) { console.error('[IR] proof upload failed:', error); return null; }
    const { data } = window.db.storage.from('installation-proofs').getPublicUrl(path);
    return data.publicUrl;
  }

  // One PENDING warranty per serialized RO unit (no serial yet — set when the
  // customer scans). Dispensers get none. Never blocks completion on failure.
  async function createPendingWarranties(bookingId) {
    const { data: b } = await window.db.from('bookings')
      .select('id, customer_name, customer_phone, product_model, product_qty').eq('id', bookingId).maybeSingle();
    if (!b) return;
    let units = [];
    const { data: items } = await window.db.from('booking_items')
      .select('product_model, qty, is_serialized').eq('booking_id', bookingId);
    if (items && items.length) {
      items.filter(it => it.is_serialized).forEach(it => {
        for (let i = 0; i < (it.qty || 1); i++) units.push(it.product_model);
      });
    } else if (b.product_model && !b.product_model.toLowerCase().includes('dispenser')) {
      for (let i = 0; i < Math.max(1, b.product_qty || 1); i++) units.push(b.product_model);
    }
    if (!units.length) return;
    let cid = null;
    const { data: cust } = await window.db.from('customers').select('id, name').eq('phone', b.customer_phone).maybeSingle();
    if (cust) {
      cid = cust.id;
      if ((!cust.name || !cust.name.trim()) && b.customer_name && b.customer_name.trim()) {
        await window.db.from('customers').update({ name: b.customer_name.trim() }).eq('id', cid);
      }
    } else {
      const { data: ins } = await window.db.from('customers').insert({ phone: b.customer_phone, name: b.customer_name }).select('id').maybeSingle();
      cid = ins?.id;
    }
    if (!cid) return;
    const { data: existing } = await window.db.from('warranties').select('id').eq('booking_id', bookingId);
    if (existing && existing.length >= units.length) return;
    let toCreate = units.slice((existing || []).length);

    // The customer may have scanned their QR sticker moments before this ran
    // (same on-site visit) — that flow (activate_pending_warranty) has no
    // booking context, so it creates a real, active warranty with no
    // booking_id. Claim those instead of minting duplicate pending
    // placeholders for the same physical unit. Scoped to the last few hours
    // so an unrelated older unit never gets mis-linked to today's booking.
    const sinceIso = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    const { data: orphans } = await window.db.from('warranties')
      .select('id').eq('customer_id', cid).eq('source', 'install').eq('status', 'active')
      .is('booking_id', null).gte('created_at', sinceIso);
    if (orphans && orphans.length) {
      const claim = orphans.slice(0, toCreate.length);
      for (const o of claim) {
        await window.db.from('warranties').update({ booking_id: bookingId }).eq('id', o.id);
      }
      toCreate = toCreate.slice(claim.length);
    }

    const installDate = new Date();
    const iso = (days) => { const x = new Date(installDate); x.setDate(x.getDate() + days); return x.toISOString(); };
    const regDate = installDate.toISOString().slice(0, 10);
    for (const model of toCreate) {
      const terms = await productIntervals(model);
      await window.db.from('warranties').insert({
        customer_id: cid, qr_code: null, product_type: model, quantity: 1,
        booking_id: bookingId, status: 'pending', registration_date: regDate,
        filter_expiry: iso(terms.filter), service_expiry: iso(terms.service), warranty_expiry: null,
        activated_by: null, activated_at: null
      });
    }
  }

  // Filter Change / Annual Service completed — renews whichever warranty
  // this customer actually has. A real (source:'install', QR-registered)
  // unit takes priority: its own filter_expiry/service_expiry is pushed
  // forward and the visit logged, exactly like an admin manually clicking
  // "+Job" on it in the Services panel — so a real customer's due dates stay
  // accurate without anyone having to do that by hand. Only when no real
  // warranty exists does this fall back to creating/renewing a
  // `source:'self_reported'` row, for a customer whose only relationship
  // with us is this one visit, possibly on a non-SA'DA unit. Never blocks
  // completion on failure.
  async function renewOrCreateWarrantyOnServiceVisit(bookingId, jobType, installerName) {
    if (jobType !== 'quarterly_service' && jobType !== 'maintenance' && jobType !== 'annual_service') return;
    const { data: b } = await window.db.from('bookings')
      .select('id, customer_phone, product_model, warranty_id').eq('id', bookingId).maybeSingle();
    if (!b) return;
    const { data: cust } = await window.db.from('customers').select('id').eq('phone', b.customer_phone).maybeSingle();
    if (!cust) return;
    const cid = cust.id;
    const productType = b.product_model || 'Unregistered unit';
    const todayIso = new Date().toISOString().slice(0, 10);
    const pushDate = (days) => { const x = new Date(); x.setDate(x.getDate() + days); return x.toISOString(); };
    const isAnnual = jobType === 'annual_service';
    const performedBy = installerName ? `${installerName} (installer)` : 'installer';

    // Prefer a real, QR-registered warranty. The booking's own warranty_id
    // (set when it was created against a specific unit) is the one reliable
    // way to tell two units of the identical product apart for the same
    // customer — product_model name matching alone can't, since both units
    // would match equally. Only fall back to guessing by product name when
    // the booking has no such link at all, and only when that's unambiguous
    // (exactly one real unit, or exactly one whose product matches) —
    // guessing wrong would silently reset the wrong unit's clock.
    const { data: realUnits } = await window.db.from('warranties')
      .select('id, product_type, filter_interval_override_days').eq('customer_id', cid).eq('source', 'install');
    let realWarrantyId = null, realProductType = null, realFilterOverride = null;
    if (b.warranty_id && realUnits) {
      const linked = realUnits.find(u => u.id === b.warranty_id);
      if (linked) { realWarrantyId = linked.id; realProductType = linked.product_type; realFilterOverride = linked.filter_interval_override_days; }
    }
    if (!realWarrantyId && realUnits && realUnits.length === 1) { realWarrantyId = realUnits[0].id; realProductType = realUnits[0].product_type; realFilterOverride = realUnits[0].filter_interval_override_days; }
    else if (!realWarrantyId && realUnits && realUnits.length > 1) {
      const matches = realUnits.filter(u => u.product_type === b.product_model);
      if (matches.length === 1) { realWarrantyId = matches[0].id; realProductType = matches[0].product_type; realFilterOverride = matches[0].filter_interval_override_days; }
    }

    if (realWarrantyId) {
      const realTerms = await productIntervals(realProductType);
      // A unit's own filter cadence (e.g. a hotel installation running
      // through filters much faster than a home one) always wins over the
      // product's shared default — see admin's Filter Change Schedule modal.
      const realFilterDays = realFilterOverride || realTerms.filter;
      // An Annual Service visit replaces the filter too, in practice — push
      // both dates forward and log both, not just the service one.
      const patch = isAnnual
        ? { service_expiry: pushDate(realTerms.service), filter_expiry: pushDate(realFilterDays) }
        : { filter_expiry: pushDate(realFilterDays) };
      const upd = await window.db.from('warranties').update(patch).eq('id', realWarrantyId);
      if (upd.error) { console.warn('[IR] real warranty renewal failed:', upd.error.message); return; }
      const historyRows = isAnnual
        ? [
            { warranty_id: realWarrantyId, service_type: 'service', source: 'job', performed_on: todayIso, performed_by: performedBy },
            { warranty_id: realWarrantyId, service_type: 'filter', notes: 'Filter replaced as part of the Annual Service visit', source: 'job', performed_on: todayIso, performed_by: performedBy }
          ]
        : [{ warranty_id: realWarrantyId, service_type: 'filter', source: 'job', performed_on: todayIso, performed_by: performedBy }];
      const hist = await window.db.from('warranty_service_history').insert(historyRows);
      if (hist.error) console.warn('[IR] service history log failed:', hist.error.message);
      return;
    }

    const { data: existing } = await window.db.from('warranties')
      .select('id, product_type').eq('customer_id', cid).eq('source', 'self_reported').maybeSingle();

    let warrantyId = existing?.id;
    if (warrantyId) {
      const existingTerms = await productIntervals(existing.product_type);
      // Same reasoning as the real-unit branch above — Annual Service
      // replaces the filter too.
      const patch = isAnnual
        ? { service_expiry: pushDate(existingTerms.service), filter_expiry: pushDate(existingTerms.filter) }
        : { filter_expiry: pushDate(existingTerms.filter) };
      const upd = await window.db.from('warranties').update(patch).eq('id', warrantyId);
      if (upd.error) console.warn('[IR] self-reported warranty renewal failed:', upd.error.message);
    } else {
      // First-ever tracked event for this customer. If it's a Filter Change,
      // they almost certainly already owned the unit a while before we ever
      // saw them — we have zero real history, so a full service interval
      // would assume today is day one of their cycle. (service - filter)
      // hedges toward reminding them a bit early rather than risk going
      // quietly overdue. If the first event IS an Annual Service, the full
      // service interval is correct — that genuinely just happened.
      const newTerms = await productIntervals(productType);
      const ins = await window.db.from('warranties').insert({
        customer_id: cid, qr_code: null, product_type: productType, quantity: 1,
        source: 'self_reported', booking_id: bookingId, status: 'active',
        registration_date: todayIso, filter_expiry: pushDate(newTerms.filter),
        service_expiry: pushDate(isAnnual ? newTerms.service : Math.max(newTerms.service - newTerms.filter, 0)), warranty_expiry: null
      }).select('id').maybeSingle();
      if (ins.error) console.warn('[IR] self-reported warranty creation failed:', ins.error.message);
      warrantyId = ins.data?.id;
    }
    if (!warrantyId) return;

    const historyRows = isAnnual
      ? [
          { warranty_id: warrantyId, service_type: 'service', source: 'manual', performed_on: todayIso, performed_by: 'customer (self-reported)' },
          { warranty_id: warrantyId, service_type: 'filter', notes: 'Filter replaced as part of the Annual Service visit', source: 'manual', performed_on: todayIso, performed_by: 'customer (self-reported)' }
        ]
      : [{ warranty_id: warrantyId, service_type: 'filter', source: 'manual', performed_on: todayIso, performed_by: 'customer (self-reported)' }];
    const hist = await window.db.from('warranty_service_history').insert(historyRows);
    if (hist.error) console.warn('[IR] self-reported service history log failed:', hist.error.message);
  }

  // ------------------------------------------------------------- form wiring
  function wireForm(root, ctx) {
    // Auto-compute "Next Service Due" = visit date + interval. Recomputes when the
    // interval or the visit date changes; leaves a manually-edited date alone until
    // the interval is touched again. Default is 90 exact days (the same filter-change
    // cycle used for warranty_expiry elsewhere), not a calendar-month approximation.
    const intervalEl = $('[data-role="service-interval"]', root);
    const nextEl = $('[data-role="next-service"]', root);
    const visitEl = $('input[name="visit_date"]', root);
    const addInterval = (iso, val) => {
      const d = new Date((iso || isoToday()) + 'T00:00:00');
      if (val === '90d') {
        const t = new Date(d);
        t.setDate(t.getDate() + 90);
        return t.toISOString().slice(0, 10);
      }
      const targetMonth = d.getMonth() + Number(val);
      const t = new Date(d);
      t.setMonth(targetMonth);
      // guard month overflow (e.g. 31 Jan + 1mo): clamp to last valid day
      if (t.getDate() !== d.getDate()) t.setDate(0);
      return t.toISOString().slice(0, 10);
    };
    const recompute = () => {
      if (!nextEl || !intervalEl) return;
      nextEl.value = addInterval(visitEl?.value, intervalEl.value);
    };
    // Only auto-fill if the report doesn't already carry a saved date.
    if (nextEl && !nextEl.value) recompute();
    intervalEl?.addEventListener('change', recompute);
    visitEl?.addEventListener('change', () => { if (intervalEl) recompute(); });

    // ---- Completion photo previews ----
    // Compress on selection, not just at submit. A phone camera photo (often
    // 8-15MB, 40MB+ once decoded to a raw bitmap) used to get decoded TWICE —
    // once here for the FileReader preview, again by compressImage() at
    // submit — which is what was crashing low-RAM installer phones with
    // "Unable to complete previous operation due to low memory". Now there's
    // one decode total, and the preview + the upload share the same small file.
    // Camera and Gallery are two separate inputs feeding the same slot — the
    // camera one carries capture="environment" to jump straight to the camera
    // app, the gallery one has no capture attribute so it opens the normal
    // system picker instead.
    const photoSlot = { file: null, compressed: null };
    const qrSlot = { file: null, compressed: null };

    const wirePreview = (slot, inputBase, previewId, boxId) => {
      const img = $(`#${previewId}`, root);
      const box = $(`#${boxId}`, root);
      const subEl = box?.querySelector('.sada-ir__upload-sub');
      const attached = (f, label) => {
        slot.file = f; slot.compressed = f;
        if (img.dataset.blobUrl) { URL.revokeObjectURL(img.dataset.blobUrl); delete img.dataset.blobUrl; }
        img.removeAttribute('src'); img.style.display = 'none';
        box?.classList.add('has-file');
        if (subEl) subEl.textContent = label;
      };

      const handleFile = async (input) => {
        const f = input.files && input.files[0];
        if (!f) return;
        slot.file = f; slot.compressed = null;

        // Large photos skip ALL in-page decoding — no <img> preview either,
        // since simply displaying it still makes the browser decode/paint the
        // full image, the exact thing that was crashing low-memory phones.
        // They upload exactly as picked.
        if (f.size > LARGE_PHOTO_BYTES) { attached(f, `✓ Photo attached (${(f.size / (1024 * 1024)).toFixed(1)} MB) — no preview for large photos`); return; }

        try {
          const small = await compressImage(f);
          slot.compressed = small;
          if (img.dataset.blobUrl) URL.revokeObjectURL(img.dataset.blobUrl);
          const url = URL.createObjectURL(small);
          img.dataset.blobUrl = url;
          img.src = url; img.style.display = 'block';
          box?.classList.add('has-file');
        } catch (e) {
          // Decoding failed even for a moderate-size photo — still safe to
          // upload the original file untouched, just without a preview.
          console.warn('[IR] preview failed:', e);
          attached(f, '✓ Photo attached (preview unavailable)');
        }
      };

      for (const suffix of ['camera', 'gallery']) {
        const input = $(`#${inputBase}-${suffix}`, root);
        input?.addEventListener('change', () => handleFile(input));
      }
    };
    wirePreview(photoSlot, 'ir-photo', 'ir-photo-preview', 'ir-photo-box');
    wirePreview(qrSlot, 'ir-qr', 'ir-qr-preview', 'ir-qr-box');

    // Serialized-unit note — how many pending warranties this install will create.
    (async () => {
      const noteEl = $('#ir-unit-note', root);
      if (!noteEl) return;
      let serialCount = 0;
      const { data: items } = await window.db.from('booking_items')
        .select('product_model, qty, is_serialized').eq('booking_id', ctx.bookingId);
      if (items && items.length) {
        items.filter(it => it.is_serialized).forEach(it => { serialCount += (it.qty || 1); });
      } else {
        const model = ctx.booking?.product_model || '';
        if (model && !model.toLowerCase().includes('dispenser')) serialCount = Math.max(1, ctx.booking?.product_qty || 1);
      }
      const isInstallJt = (ctx.booking?.booking_type || 'installation') === 'installation';
      if (serialCount > 0) {
        noteEl.style.display = 'block';
        noteEl.innerHTML = `🛡️ This install covers <strong>${serialCount} RO unit${serialCount > 1 ? 's' : ''}</strong>. A pending warranty will be created for each — the customer activates it by scanning that unit's QR sticker.`;
      } else if (isInstallJt) {
        noteEl.style.display = 'block';
        noteEl.style.background = '#E0E7FF';
        noteEl.innerHTML = '💧 Dispenser-only install — no warranty units.';
      }
    })();

    // ---- Installed units: one row per unit of the booking (model + serial number) ----
    (async () => {
      const box = $('#ir-units', root);
      if (!box) return;
      const legacy = $('[name="model_serial"]', root)?.closest('.sada-ir__field');
      const vt = () => $('[name="visit_type"]', root)?.value || (ctx.booking?.booking_type || 'installation');
      let defs = [];
      try { defs = await loadUnitDefs(ctx); } catch (e) { console.warn('[IR] unit list failed', e); }
      ctx.unitDefs = defs;
      if (!defs.length) return;                      // dispenser-only or no serialized unit: the single field stays
      const saved = Array.isArray(ctx.existing?.units) ? ctx.existing.units.slice() : [];
      const take = (d) => {
        const k = saved.findIndex(u => (u.product_model_id && u.product_model_id === d.product_model_id) || (!u.product_model_id && String(u.model || '') === String(d.model || '')));
        return k >= 0 ? String(saved.splice(k, 1)[0].serial_no || '') : '';
      };
      const rows = defs.map(d => ({ ...d, serial: take(d) }));
      if (!Array.isArray(ctx.existing?.units)) {     // an older draft or a scanned QR: first row
        const old = ctx.existing?.serial_no || ctx.scannedSerial || '';
        if (old && rows[0] && !rows[0].serial) rows[0].serial = old;
      }
      box.innerHTML = `<div style="font-size:12.5px;color:#3730A3;background:#E0E7FF;border-radius:8px;padding:8px 12px;margin-bottom:8px;">
          <strong>Installed units · الوحدات المركّبة</strong><br>Enter the serial number printed on every unit you installed. If one cannot be read, leave it empty: the report still submits and the office completes it.
        </div><div class="sada-ir__grid">${rows.map((u, i) => `<div class="sada-ir__field"><label>Unit ${i + 1} of ${rows.length} · ${esc(u.model)} <span dir="rtl">الوحدة ${i + 1}</span></label>
          <input data-unit-idx="${i}" data-model="${esc(u.model)}" data-pmid="${esc(u.product_model_id || '')}" maxlength="80" autocomplete="off" placeholder="Serial number · الرقم التسلسلي" value="${esc(u.serial)}"></div>`).join('')}</div>`;
      const toggle = () => { const on = vt() === 'installation'; box.style.display = on ? '' : 'none'; if (legacy) legacy.style.display = on ? 'none' : ''; };
      toggle();
      $('[name="visit_type"]', root)?.addEventListener('change', toggle);
    })();

    // ---- GPS capture ----
    // Robust: tries high accuracy first, then falls back to a coarser/cached fix
    // so a slow or indoor GPS doesn't leave the installer stuck on-site.
    ctx.capturedLocation = null;
    const revealLocOverride = () => {
      const box = $('#ir-loc-override-wrap', root);
      if (box) box.style.display = 'block';
    };
    const captureGPS = () => {
      const status = $('#ir-loc-status', root);
      const btn = $('#ir-capture-loc-btn', root);
      if (!status || !btn) return;
      if (!navigator.geolocation) {
        status.style.color = '#B71C1C';
        status.textContent = 'Location is not available on this device/browser.';
        revealLocOverride();
        return;
      }
      status.style.color = 'var(--ir-muted)';
      status.textContent = 'Getting your location… (keep this screen open)';
      btn.disabled = true;
      let settled = false;
      const watchdog = setTimeout(() => {
        if (settled) return;
        settled = true;
        btn.disabled = false;
        status.style.color = '#B71C1C';
        status.textContent = 'Location is taking too long on this device. You can tick the box below and continue.';
        revealLocOverride();
      }, 40000);
      const onOk = (pos) => {
        if (settled) return;
        settled = true; clearTimeout(watchdog);
        ctx.capturedLocation = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        status.style.color = '#166534';
        status.innerHTML = `✓ Location captured (±${Math.round(pos.coords.accuracy)}m). <a href="https://maps.google.com/?q=${ctx.capturedLocation.lat},${ctx.capturedLocation.lng}" target="_blank" style="color:#1565C0;">preview</a>`;
        btn.disabled = false; btn.textContent = 'Re-capture location';
      };
      const onFail = (err) => {
        if (settled) return;
        settled = true; clearTimeout(watchdog);
        btn.disabled = false;
        status.style.color = '#B71C1C';
        const hint = err && err.code === 1
          ? 'Permission denied — enable Location for this site in your browser settings, then tap again.'
          : (err && err.code === 3 ? 'Timed out — move near a window or outdoors and tap again.' : 'Could not get a fix.');
        status.textContent = hint + ' You can also tick the box below and continue.';
        revealLocOverride();
      };
      navigator.geolocation.getCurrentPosition(onOk, () => {
        status.textContent = 'Still trying (using a coarser fix)…';
        navigator.geolocation.getCurrentPosition(onOk, onFail, { enableHighAccuracy: false, timeout: 30000, maximumAge: 120000 });
      }, { enableHighAccuracy: true, timeout: 25000, maximumAge: 0 });
    };
    $('#ir-capture-loc-btn', root)?.addEventListener('click', captureGPS);
    // Start trying immediately — by the time photos are attached the fix is
    // usually ready, and any failure surfaces the override early.
    setTimeout(() => { try { captureGPS(); } catch (e) {} }, 400);

    root.addEventListener('click', async (e) => {
      const action = e.target?.dataset?.action;
      if (!action) return;
      if (action === 'close') return closeModal();
      if (action === 'save-draft' || action === 'submit') {
        const isSubmit = action === 'submit';
        const jt = (ctx.booking?.booking_type || 'installation');
        const isInstall = jt === 'installation';
        const isAdminBooking = ctx.booking?.created_by === 'admin' || jt === 'relocation';
        const photoFile = photoSlot.file;
        const qrFile = qrSlot.file;

        if (isSubmit) {
          if (!ctx.pads?.tech || ctx.pads.tech.isEmpty()) { alert('Technician signature is required.'); return; }
          if (!ctx.pads?.cust || ctx.pads.cust.isEmpty()) { alert('Customer signature is required.'); return; }
          const missing = CHECKLIST.filter(i => !$(`input[name="cond_${i.key}"]:checked`, root)).length;
          if (missing && !confirm(`${missing} checklist item(s) not marked. Submit anyway?`)) return;
          const uInputs = $$('#ir-units [data-unit-idx]', root).filter(() => $('#ir-units', root).style.display !== 'none');
          if (uInputs.length) {
            const sers = uInputs.map(i => i.value.trim().toUpperCase()).filter(Boolean);
            if (new Set(sers).size !== sers.length && !confirm('Two units have the same serial number. Submit anyway?\nيوجد رقمان تسلسليان متطابقان. هل تريد الإرسال؟')) return;
            const blanks = uInputs.filter(i => !i.value.trim()).length;
            if (blanks && !confirm(blanks + ' unit serial number(s) are empty. The report will be submitted, but stock for those units will wait for an admin.\nSubmit anyway?\nرقم/أرقام تسلسلية فارغة. سيُرسل التقرير وسيُعالج المخزون لاحقاً من المدير. هل تريد الإرسال؟')) return;
          }
          if (!photoFile) { alert('Please upload the ' + (isInstall ? 'installation' : 'completed work') + ' photo.'); return; }
          if (isInstall && !qrFile) { alert('Please upload a photo of the QR sticker on the unit.'); return; }
          if (isAdminBooking && !$('#ir-loc-override-check', root)?.checked) {
            if (!ctx.capturedLocation) {
              revealLocOverride();
              alert('No location pin captured yet. Tap "Use my current location" above — or, if GPS will not work here, tick "GPS isn’t working here" and submit again.');
              return;
            }
            if (!$('#ir-loc-confirm-check', root)?.checked) {
              alert('Please tick the box to confirm the captured pin matches the install location.');
              return;
            }
          }
        }

        e.target.disabled = true;
        const origLabel = e.target.textContent;
        try {
          // Refresh a possibly-expired session before writing — see ensureFreshSession().
          const freshUserId = await ensureFreshSession();
          if (!freshUserId) throw new Error('Your session expired. Please sign in again — nothing you filled in is lost, just reopen this job after logging back in.');
          if (ctx.installerId) ctx.installerId = freshUserId;

          let photoUrl = null, qrUrl = null;
          if (isSubmit) {
            // Re-check live state right before completing — guards the same race
            // the old separate "Mark Complete" step guarded against.
            const { data: liveBooking } = await window.db.from('bookings')
              .select('id, installer_id, status').eq('id', ctx.bookingId).maybeSingle();
            if (!liveBooking || liveBooking.installer_id !== ctx.installerId) throw new Error('Unauthorized: this booking is not assigned to you.');
            if (liveBooking.status === 'completed' || liveBooking.status === 'installed') throw new Error('This booking is already marked as installed.');

            e.target.textContent = 'Uploading photos…';
            const ts = Date.now();
            // Reuse the file already compressed when it was picked (see wirePreview) —
            // only falls back to compressing here if that somehow didn't happen.
            const photoSmall = photoSlot.compressed || await compressImage(photoFile);
            photoUrl = await uploadProofFile(photoSmall, `${ctx.bookingId}/photo_${ts}.jpg`);
            if (!photoUrl) throw new Error('Installation photo upload failed. Check your connection and try again.');
            if (qrFile) {
              const qrSmall = qrSlot.compressed || await compressImage(qrFile);
              qrUrl = await uploadProofFile(qrSmall, `${ctx.bookingId}/qr_${ts}.jpg`);
              if (!qrUrl) throw new Error('QR photo upload failed. Check your connection and try again.');
            }
            e.target.textContent = 'Saving…';
          }

          const row = collect(root, ctx, isSubmit ? 'submitted' : 'draft');
          // Merge component_remarks into components as sibling map (single JSONB column)
          if (row.component_remarks) { row.components = { ...row.components, __remarks: row.component_remarks }; }
          delete row.component_remarks;
          const saved = await saveReport(row);
          ctx.existing = saved; // so the next Save Draft/Submit updates this row instead of inserting a duplicate

          if (isSubmit) {
            const nowIso = new Date().toISOString();
            const patch = {
              status: 'installed',
              proof_photo_url: photoUrl,
              completed_by: 'installer',
              installed_at: nowIso
            };
            if (qrUrl) patch.proof_qr_url = qrUrl;
            if (ctx.capturedLocation) {
              patch.latitude = ctx.capturedLocation.lat;
              patch.longitude = ctx.capturedLocation.lng;
              patch.location_updated_by = 'installer';
              patch.location_updated_at = nowIso;
            }
            await window.db.from('bookings').update(patch).eq('id', ctx.bookingId).eq('installer_id', ctx.installerId);
            try {
              if (isInstall) await createPendingWarranties(ctx.bookingId);
              else await renewOrCreateWarrantyOnServiceVisit(ctx.bookingId, jt, ctx.installerName);
            } catch (werr) { console.warn('[IR] warranty tracking update failed', werr); }

            // Inventory: ask the server to record the installation stock usage.
            // Never blocks or fails the PIR. While the inventory module / install
            // gate is off (the default) the server answers {reason:'disabled'} and
            // writes nothing; any failure is turned into a reconciliation record
            // server-side, so a thrown error here is only logged.
            if (isInstall) {
              try {
                const inv = await window.db.rpc('inv_installation_complete', { p_booking_id: ctx.bookingId });
                if (inv && inv.error) console.warn('[IR] inventory hook:', inv.error.message || inv.error);
              } catch (ierr) { console.warn('[IR] inventory hook failed', ierr); }
            }

            // Fire-and-forget SMS (server checks sms_settings.inspection_report toggle)
            fetch('/api/notify-report', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ reportId: saved.id })
            }).catch(err => console.warn('[IR] notify-report:', err));
          }
          if (isSubmit && isInstall) {
            // Replaces the form with the activation-wait screen instead of
            // closing straight away — onSaved()/closeModal() run once the
            // installer leaves THAT screen, not here.
            await showActivationWaitScreen(ctx.bookingId, () => ctx.onSaved?.(saved));
          } else {
            ctx.onSaved?.(saved);
            if (isSubmit) closeModal();
            else { e.target.disabled = false; e.target.textContent = origLabel; }
          }
        } catch (err) {
          console.error('[IR] save failed', err);
          alert('Save failed: ' + (err.message || err));
          e.target.disabled = false;
          e.target.textContent = origLabel;
        }
      }
    });
  }

  // ------------------------------------------------------------- public
  async function openForm(bookingId, opts = {}) {
    if (!window.db) { alert('Database not ready'); return; }
    if (!window.SignaturePad) { alert('Signature library failed to load. Refresh and try again.'); return; }
    const [booking, existing] = await Promise.all([
      loadBooking(bookingId),
      bookingId ? loadReportForBooking(bookingId) : null,
    ]);
    if (!booking) { alert('Booking not found'); return; }
    if (existing && existing.status === 'submitted') {
      // A submitted install whose warranty never finished activating (e.g.
      // the installer closed the app during the activation-wait screen
      // before the customer scanned) must resume that lock on reopen, not
      // fall through to the normal read-only view - otherwise closing the
      // app is a free way out of a job that still isn't really done.
      const jt = booking.booking_type || 'installation';
      if (jt === 'installation') {
        const { data: stillPending } = await window.db.from('warranties')
          .select('id').eq('booking_id', bookingId).eq('status', 'pending').limit(1);
        if (stillPending && stillPending.length) {
          return showActivationWaitScreen(bookingId, () => opts.onSaved?.(existing));
        }
      }
      return openView(existing.id, { canPrint: true });
    }
    // Unpack embedded component_remarks
    if (existing?.components?.__remarks) {
      existing.component_remarks = existing.components.__remarks;
      delete existing.components.__remarks;
    }
    const ctx = {
      bookingId, booking,
      installerId: opts.installerId,
      installerName: opts.installerName,
      installerPhone: opts.installerPhone,
      scannedSerial: opts.scannedSerial || '',
      existing,
      onSaved: opts.onSaved,
    };
    const root = openModal(tplForm(booking, existing, ctx));
    const el = root.firstElementChild;
    ctx.pads = initSignaturePads(el, {
      // A draft's own saved tech signature wins if there is one; otherwise
      // fall back to the installer's saved profile signature so they don't
      // have to redraw it on every single job.
      tech: existing?.tech_signature || opts.savedSignature || null,
      cust: existing?.customer_signature,
    });
    wireForm(el, ctx);
  }

  async function openView(reportId, opts = {}) {
    const r = await loadReport(reportId);
    if (!r) { alert('Report not found'); return; }
    const booking = r.booking_id ? await loadBooking(r.booking_id) : null;
    return renderView(r, booking, opts);
  }

  // Customer portal: the report and its booking summary come from /api/customer-self ('report-get', verified customer token),
  // not from the browser's database client, so the same view/print screen is shown without any table read in the browser.
  function openViewData(report, booking, opts = {}) {
    if (!report) { alert('Report not found'); return; }
    return renderView({ ...report, components: report.components ? { ...report.components } : report.components }, booking || null, opts);
  }

  function renderView(r, booking, opts) {
    if (r?.components?.__remarks) {
      r.component_remarks = r.components.__remarks;
      delete r.components.__remarks;
    }
    const root = openModal(tplView(booking, r));
    root.addEventListener('click', (e) => {
      const a = e.target?.dataset?.action;
      if (a === 'close') closeModal();
      if (a === 'print' && opts.canPrint !== false) window.print();
    });
  }

  async function exportPDF(reportId) {
    await openView(reportId, { canPrint: true });
    setTimeout(() => window.print(), 400);
  }

  // ------------------------------------------------------------- list row helper
  function rowHTML(report) {
    return `
      <div class="sada-ir-list__item" data-report-id="${esc(report.id)}">
        <div>
          <div class="sada-ir-list__title">${esc(report.customer_name || '—')} · ${esc(report.city_name || '')}</div>
          <div class="sada-ir-list__meta">${fmtDate(report.visit_date || report.submitted_at || report.created_at)} · ${esc(report.customer_phone || '')} · ${esc(visitLabelFor(report))}</div>
        </div>
        <div style="text-align:right;">
          <div><span class="sada-ir-badge sada-ir-badge--${esc(report.status)}">${esc(report.status)}</span></div>
        </div>
      </div>`;
  }

  return {
    CHECKLIST, VISIT_TYPES,
    openForm, openView, openViewData, exportPDF,
    list, listByInstaller, listByBooking, listByCustomerPhone,
    rowHTML, close: closeModal,
    // utilities
    rejection, fmtDate,
    // test/preview hooks — safe to expose, pure render, no side effects
    _tplView: tplView, _tplForm: tplForm,
  };
})();
