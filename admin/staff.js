// admin/staff.js — the Staff role (migration v137).
//   StaffMode  : what a signed-in staff member sees (only their sections)
//   StaffAdmin : User Management → Staff (Members / Access / Activity)
// The database and the API enforce access on their own; this file only keeps
// the screen honest. Shares globals with dashboard.html (PANEL_PERM, ACCESS,
// showPanel, showToast, escB, db …).
(function () {
  // [section key, dashboard panel, label]
  const SECTIONS = [
    ['crm_overview', 'crm-overview', 'CRM Overview'],
    ['whatsapp', 'whatsapp', 'WhatsApp'],
    ['leads', 'leads', 'Leads'],
    ['followups', 'followups', 'Follow-ups'],
    ['bookings', 'bookings', 'All Bookings'],
    ['booking_link', 'sms', 'Send Booking Link'],
    ['customers', 'customers', 'Customers'],
    ['active_units', 'warranties', 'Active Units'],
    ['amc', 'amc', 'AMC Contracts'],
    ['inspection_reports', 'reports', 'Inspection Reports']
  ];
  const label = (key) => (SECTIONS.find((s) => s[0] === key) || [key, key, key])[2];

  // ── What a staff member sees ──────────────────────────────────────────────
  // Finance, invoicing, ZATCA, permanent deletes, bulk exports and WhatsApp
  // settings are never a staff action, whatever section they sit inside.
  const NEVER = [
    'adminMarkComplete', 'adminUndoComplete', 'submitPayment',
    'printInvoice', 'smsInvoice', 'openNewInvoice', 'saveNewInvoice', 'genInvoiceNumber',
    'ivOpenNoInvoice', 'ivSaveNoInvoice', 'ivUndoNoInvoice',
    'reportToZatca', 'zatcaViewInvoice', 'zatcaSubmitOne', 'zatcaSubmitBatch',
    'deleteBookingPermanently', 'deleteCustomer', 'deleteLead',
    'exportBookingsCSV', 'exportWarrantiesCSV', 'exportCustomersCSV',
    'openWaBotSettingsModal', 'saveWaBotSettings', 'openWaMessageTemplatesModal', 'createWaTemplate', 'syncWaTemplates'
  ];

  function lockActions() {
    NEVER.forEach((name) => {
      if (typeof window[name] === 'function') window[name] = () => showToast('Your staff account cannot do this. Ask an admin.', 'error');
    });
    const style = document.createElement('style');
    style.id = 'staff-mode-style';
    style.textContent = NEVER.map((n) => `body.is-staff [onclick*="${n}("]`).join(',') + '{display:none !important;}';
    document.head.appendChild(style);
    document.body.classList.add('is-staff');
  }

  async function enter(session, access) {
    const mine = SECTIONS.filter((s) => (access.sections || []).includes(s[0]));
    const panels = mine.map((s) => s[1]);
    window.ACCESS = { owner: false, perms: [], staff: true, name: access.name || session.user.email, sections: mine.map((s) => s[0]), home: panels[0] || null };
    // Re-point the dashboard's own panel permission map: granted panels are
    // open, every other one needs a permission a staff member never holds.
    Object.keys(PANEL_PERM).forEach((p) => { PANEL_PERM[p] = panels.includes(p) ? null : 'staff-never'; });
    lockActions();

    document.getElementById('admin-email').textContent = session.user.email;
    document.getElementById('profile-role-label').textContent = 'Staff';
    window.ProfileMenu?.mount(db, { afterSignOutAllUrl: 'login.html' });
    document.getElementById('pm-header-email').textContent = session.user.email;
    document.getElementById('pm-header-name').textContent = access.name || session.user.email.split('@')[0];
    document.getElementById('pm-header-role').textContent = 'Staff';
    document.getElementById('pm-header-avatar').textContent = session.user.email[0].toUpperCase();
    applyProfileMenuRoleGate(false);
    applyPermissionUI();

    const has = (key) => window.ACCESS.sections.includes(key);
    const jobs = [loadCities()];
    if (has('bookings') || has('inspection_reports')) jobs.push(loadInstallers());
    if (has('bookings')) jobs.push(loadAdmins(), loadSales());   // names for the Sales Agent dropdown
    await Promise.all(jobs.map((j) => Promise.resolve(j).catch((e) => console.warn('staff preload:', e.message))));

    // Overview is on screen by default and is not a staff page.
    document.getElementById('panel-overview').classList.remove('active');
    document.querySelectorAll('.nav-item.active').forEach((n) => n.classList.remove('active'));

    if (!window.ACCESS.home) {
      document.getElementById('topbar-title').textContent = 'No sections yet';
      document.getElementById('topbar-sub').textContent = 'Your account has no sections. Ask an admin to grant you access.';
      topnavSync?.();
      return;
    }
    const asked = new URLSearchParams(window.location.search).get('panel');
    if (asked && panelTitles[asked] && panels.includes(asked)) restorePanelFromURL();
    else if (asked && panelTitles[asked]) showPanel(asked, navElFor(asked));      // guard refuses, goes home
    else showPanel(window.ACCESS.home, navElFor(window.ACCESS.home));
    setDefaultDate();
  }

  window.StaffMode = { enter };

  // ── User Management → Staff ───────────────────────────────────────────────
  let rows = [];
  let grantable = SECTIONS.map((s) => s[0]);
  let defaults = [];
  let view = 'members';
  let activityFor = '';

  async function call(payload) {
    const { data: { session } } = await db.auth.getSession();
    const res = await fetch('/api/admin/user-ops', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (session?.access_token || '') },
      body: JSON.stringify(payload)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || 'Request failed');
    return body;
  }

  const when = (v) => (v ? new Date(v).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : '—');
  const status = (r) => `<span class="status-badge ${r.is_active ? 'status-completed' : 'status-cancelled'}">${r.is_active ? 'Active' : 'Deactivated'}</span>`;
  const person = (r) => `<div style="font-weight:600;">${escB(r.name)}</div><div style="font-size:11px;color:var(--muted);">${escB(r.email)}${r.phone ? ' · ' + escB(r.phone) : ''}</div>`;
  const chips = (list) => (list || []).length
    ? list.map((k) => `<span style="display:inline-block;padding:2px 8px;margin:0 4px 4px 0;border-radius:999px;background:var(--bg);border:1px solid var(--border);font-size:11px;">${escB(label(k))}</span>`).join('')
    : '<span style="color:var(--muted);font-size:12px;">No sections</span>';
  const act = (action, id, text, kind) => `<button type="button" class="btn btn-sm ${kind || 'btn-ghost'}" data-staff-act="${action}" data-id="${escB(id)}">${text}</button>`;
  const empty = (text) => `<div class="empty-state"><div class="empty-state-icon">👥</div><div>${text}</div></div>`;
  const toggleButton = (r) => (r.is_active ? act('deactivate', r.user_id, 'Deactivate') : act('reactivate', r.user_id, 'Reactivate'));

  function membersHtml() {
    const body = rows.length ? `<div style="overflow-x:auto;"><table>
      <thead><tr><th>Staff member</th><th>Sections</th><th>Status</th><th>Actions</th></tr></thead>
      <tbody>${rows.map((r) => `<tr data-staff-row="${escB(r.email)}">
        <td>${person(r)}</td><td style="max-width:420px;">${chips(r.sections)}</td><td>${status(r)}</td>
        <td><div style="display:flex;gap:6px;flex-wrap:wrap;">${act('edit', r.user_id, 'Edit')}${toggleButton(r)}${act('delete', r.user_id, 'Delete', 'btn-danger')}</div></td>
      </tr>`).join('')}</tbody></table></div>` : empty('No staff yet.');
    return `<div class="card"><div class="card-header"><span class="card-title">Staff members (${rows.filter((r) => r.is_active).length} active of ${rows.length})</span>
      <button type="button" class="btn btn-primary" data-staff-act="add">+ Add Staff</button></div>${body}</div>`;
  }

  function accessHtml() {
    const body = rows.length ? `<div style="overflow-x:auto;"><table>
      <thead><tr><th>Staff member</th><th>Status</th><th>Last forced sign-out</th><th>Actions</th></tr></thead>
      <tbody>${rows.map((r) => `<tr data-staff-row="${escB(r.email)}">
        <td>${person(r)}</td><td>${status(r)}</td><td>${when(r.sessions_revoked_at)}</td>
        <td><div style="display:flex;gap:6px;flex-wrap:wrap;">${act('password', r.user_id, 'Reset password')}${act('signout', r.user_id, 'Sign out sessions')}${toggleButton(r)}</div></td>
      </tr>`).join('')}</tbody></table></div>` : empty('No staff yet.');
    return `<div class="card"><div class="card-header"><span class="card-title">Sign-in access</span></div>${body}</div>
      <div class="card" style="margin-top:20px;"><div class="card-header"><span class="card-title">What Staff can and cannot do</span></div>
      <div style="padding:16px 24px;font-size:13px;line-height:1.7;">
        <p>Staff sign in at <b>/admin/login</b> and see only the sections ticked for them: ${SECTIONS.map((s) => escB(s[2])).join(', ')}.</p>
        <p style="color:var(--muted);">Never available to Staff: Analytics, reports and exports, invoices, payments and completing bookings, ZATCA, incentives, settings, integrations, permanent deletes, and managing users or passwords.</p>
      </div></div>`;
  }

  async function activityHtml() {
    if (!rows.length) return `<div class="card">${empty('No staff yet.')}</div>`;
    if (!rows.some((r) => r.user_id === activityFor)) activityFor = rows[0].user_id;
    const { entries } = await call({ action: 'staff-activity', userId: activityFor });
    const body = entries.length ? `<div style="overflow-x:auto;"><table><thead><tr><th>When</th><th>Who</th><th>What</th></tr></thead>
      <tbody>${entries.map((e) => `<tr><td style="white-space:nowrap;">${when(e.created_at)}</td><td>${escB(e.actor)}</td><td>${escB(e.summary)}</td></tr>`).join('')}</tbody></table></div>`
      : empty('No activity recorded yet.');
    return `<div class="card"><div class="card-header"><span class="card-title">Activity</span>
      <select class="form-input" id="staff-activity-person" style="width:auto;min-width:220px;">${rows.map((r) => `<option value="${escB(r.user_id)}" ${r.user_id === activityFor ? 'selected' : ''}>${escB(r.name)}</option>`).join('')}</select>
      </div>${body}</div>`;
  }

  async function render() {
    const host = document.getElementById('um-staff');
    if (!host) return;
    host.querySelectorAll('[data-staff-view]').forEach((b) => b.classList.toggle('btn-primary', b.dataset.staffView === view));
    host.querySelectorAll('[data-staff-view]').forEach((b) => b.classList.toggle('btn-ghost', b.dataset.staffView !== view));
    const body = document.getElementById('staff-view-body');
    try {
      body.innerHTML = view === 'members' ? membersHtml() : view === 'access' ? accessHtml() : await activityHtml();
    } catch (e) { body.innerHTML = `<div class="card">${empty(escB(e.message))}</div>`; }
  }

  async function load() {
    if (!document.getElementById('um-staff')) return;
    try {
      const data = await call({ action: 'list-staff' });
      rows = data.staff; grantable = data.grantable; defaults = data.defaults;
    } catch (e) {
      rows = [];
      document.getElementById('staff-view-body').innerHTML = `<div class="card">${empty('Could not load staff. ' + escB(e.message))}</div>`;
      return;
    }
    await render();
  }

  // ── One dialog per action ────────────────────────────────────────────────
  const field = (id, text, attrs, value) => `<div class="form-group"><label for="${id}">${text}</label><input class="form-input" id="${id}" ${attrs || 'type="text"'} value="${escB(value || '')}" autocomplete="off" data-lpignore="true" data-1p-ignore></div>`;
  const passwordField = (id, text) => `<div class="form-group"><label for="${id}">${text}</label><input class="form-input" type="password" id="${id}" placeholder="At least 8 characters" autocomplete="new-password" data-lpignore="true" data-1p-ignore></div>`;
  const sectionBoxes = (checked) => `<div class="form-group"><label>Sections they can use</label>
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:6px 12px;">
    ${SECTIONS.filter((s) => grantable.includes(s[0])).map((s) => `<label style="display:flex;gap:8px;align-items:center;font-size:13px;cursor:pointer;">
      <input type="checkbox" name="staff-section" value="${s[0]}" ${checked.includes(s[0]) ? 'checked' : ''}> ${escB(s[2])}</label>`).join('')}
    </div></div>`;
  const value = (id) => (document.getElementById(id)?.value || '').trim();
  const ticked = () => [...document.querySelectorAll('#staff-modal input[name="staff-section"]:checked')].map((c) => c.value);

  function dialog(title, html, submitText, run, danger) {
    let m = document.getElementById('staff-modal');
    if (!m) {
      m = document.createElement('div');
      m.id = 'staff-modal'; m.className = 'modal-overlay sd-skin';
      document.body.appendChild(m);
    }
    m.innerHTML = `<div class="modal" role="dialog" aria-modal="true" aria-label="${escB(title)}" style="max-height:90vh;overflow-y:auto;">
      <h2 class="modal-title">${escB(title)}</h2>${html}
      <div id="staff-modal-error" role="alert" style="display:none;background:#FEF2F2;border:1px solid #FECACA;color:#B71C1C;padding:12px;border-radius:10px;font-size:13px;margin-top:8px;"></div>
      <div class="modal-footer"><button type="button" class="btn btn-ghost" id="staff-modal-cancel">Cancel</button>
      <button type="button" class="btn ${danger ? 'btn-danger' : 'btn-primary'}" id="staff-modal-ok">${escB(submitText)}</button></div></div>`;
    m.style.display = 'flex';
    const close = () => { m.style.display = 'none'; m.innerHTML = ''; };
    document.getElementById('staff-modal-cancel').onclick = close;
    const ok = document.getElementById('staff-modal-ok');
    ok.onclick = async () => {
      ok.disabled = true;
      const err = document.getElementById('staff-modal-error');
      err.style.display = 'none';
      try {
        const message = await run();
        close();
        showToast(message, 'success');
        await load();
      } catch (e) {
        err.textContent = e.message; err.style.display = 'block'; ok.disabled = false;
      }
    };
  }

  function open(action, id) {
    const r = rows.find((x) => x.user_id === id);
    if (action === 'add') {
      return dialog('Add Staff', field('staff-name', 'Full name') + field('staff-email', 'Email (their login)', 'type="email"') +
        field('staff-phone', 'Phone (optional)', 'type="tel" placeholder="05XXXXXXXX"') + passwordField('staff-password', 'Login password') + sectionBoxes(defaults), 'Create staff account', async () => {
        await call({ action: 'create-staff', name: value('staff-name'), email: value('staff-email'), phone: value('staff-phone'), password: document.getElementById('staff-password').value, sections: ticked() });
        return 'Staff account created. Share the sign-in details privately.';
      });
    }
    if (!r) return;
    if (action === 'edit') {
      dialog('Edit ' + r.name, field('staff-name', 'Full name', 'type="text"', r.name) + field('staff-phone', 'Phone (optional)', 'type="tel"', r.phone) +
        `<p style="font-size:12px;color:var(--muted);margin-bottom:12px;">Email: <b>${escB(r.email)}</b> (cannot be changed)</p>` + sectionBoxes(r.sections) + ((window.Inventory && window.Inventory.access) ? window.Inventory.access.html() : ''), 'Save changes', async () => {
        await call({ action: 'update-staff', userId: id, name: value('staff-name'), phone: value('staff-phone'), sections: ticked() });
        let wh = '';
        try { if (window.Inventory && window.Inventory.access && await window.Inventory.access.apply()) wh = ' Warehouse access changed.'; }
        catch (e) { throw new Error('Saved, but warehouse access was not changed: ' + (e && e.message || e)); }
        return 'Saved.' + wh + ' The change applies the next time they load a page.';
      });
      if (window.Inventory && window.Inventory.access) window.Inventory.access.hydrate({ userId: id, email: r.email });
      return;
    }
    if (action === 'password') {
      return dialog('Reset password for ' + r.name, passwordField('staff-password', 'New password') + passwordField('staff-password2', 'Confirm new password'), 'Set new password', async () => {
        const pw = document.getElementById('staff-password').value;
        if (pw !== document.getElementById('staff-password2').value) throw new Error('The passwords do not match.');
        await call({ action: 'reset-staff-password', userId: id, password: pw });
        return 'Password changed and their sessions ended.';
      });
    }
    const confirmText = {
      signout: ['Sign out ' + r.name + '?', 'They are signed out on every device and must sign in again. Their password does not change.', 'Sign out sessions', { action: 'sign-out-staff' }, r.name + ' was signed out.', false],
      deactivate: ['Deactivate ' + r.name + '?', 'They are signed out and cannot sign in until reactivated. Their history stays.', 'Deactivate', { action: 'set-staff-active', isActive: false }, r.name + ' is deactivated.', true],
      reactivate: ['Reactivate ' + r.name + '?', 'They can sign in again with their existing password and sections.', 'Reactivate', { action: 'set-staff-active', isActive: true }, r.name + ' can sign in again.', false],
      delete: ['Delete ' + r.name + '?', 'Removes their login for good. The activity history is kept. To pause access instead, use Deactivate.', 'Delete staff', { action: 'delete-staff' }, r.name + ' was deleted.', true]
    }[action];
    if (!confirmText) return;
    const [title, text, button, payload, done, danger] = confirmText;
    dialog(title, `<p style="font-size:14px;">${escB(text)}</p>`, button, async () => { await call({ ...payload, userId: id }); return done; }, danger);
  }

  // One section visible at a time: Installers / Sales Team / Administrators /
  // Master Admins / Staff. Master Admins' own tab button starts `hidden` in
  // the markup and is unhidden for owners by dashboard.html's auth-check —
  // this list only needs to know the section-container ids.
  const UM_SECTIONS = ['owners', 'admins', 'wm', 'installers', 'sales', 'staff'];
  // ---- role tabs, in order (Master Admins, Administrators, Warehouse Managers, then the rest), English or Arabic ----------------------------------
  // The language is the Inventory one (window.InvUI, stored as "sada-inv-lang"); the rest of this dashboard is English, so only these labels and the new
  // Warehouse Managers list change with it. Arabic wording is written for this integration and is to be reviewed by a native Arabic speaker.
  const UM_LABEL = {
    owners: ['Master Admins', 'المشرفون العامون'], admins: ['Administrators', 'المشرفون'], wm: ['Warehouse Managers', 'مديرو المستودعات'],
    installers: ['Installers', 'الفنيون'], sales: ['Sales Team', 'فريق المبيعات'], staff: ['Staff', 'الموظفون']
  };
  const umAr = () => !!(window.InvUI && window.InvUI.lang() === 'ar');
  const tt = (en, ar) => (umAr() ? ar : en);
  function applyUmLang() {
    const bar = document.getElementById('um-tabs'); if (!bar) return;
    bar.setAttribute('dir', umAr() ? 'rtl' : 'ltr');
    Object.keys(UM_LABEL).forEach((k) => { const b = document.getElementById('um-tab-' + k); if (b) b.textContent = UM_LABEL[k][umAr() ? 1 : 0]; });
    const wm = document.getElementById('um-wm'); if (wm && !wm.hidden) loadWarehouseManagers();
  }
  // Warehouse Managers (read-only list; the role itself is given and ended under Inventory > Warehouse Managers). Master Admin only.
  async function loadWarehouseManagers() {
    const box = document.getElementById('um-wm'); if (!box) return;
    const head = '<div class="card"><div class="card-header"><span class="card-title">' + tt('Warehouse Managers', 'مديرو المستودعات') + '</span>'
      + '<span style="display:flex;gap:8px;align-items:center;">' + (window.InvUI ? window.InvUI.langSeg() : '')
      + '<button class="btn btn-primary" type="button" onclick="showPanel(\'inv-managers\')">' + tt('Manage roles', 'إدارة الأدوار') + '</button></span></div>';
    box.setAttribute('dir', umAr() ? 'rtl' : 'ltr');
    box.innerHTML = head + '<div id="wm-table"><div class="loading"><div class="spinner"></div></div></div></div>';
    const tbl = document.getElementById('wm-table');
    try {
      const { data, error } = await dbAdmin.rpc('inv_list_assignments');
      if (error) throw new Error(error.message);
      const roles = ((data && data.roles) || []).filter((r) => !r.ended_at && r.role === 'warehouse_manager');
      const whs = ((data && data.warehouses) || []).filter((a) => !a.ended_at);
      tbl.innerHTML = roles.length
        ? '<table><thead><tr><th>' + tt('Name', 'الاسم') + '</th><th>' + tt('Email', 'البريد الإلكتروني') + '</th><th>' + tt('Warehouses', 'المستودعات') + '</th></tr></thead><tbody>' + roles.map((r) => {
          const mine = whs.filter((a) => String(a.user_id) === String(r.user_id)).map((a) => escB(a.warehouse_name));
          return '<tr><td>' + escB((r.user && (r.user.name || r.user.email)) || r.user_id) + '</td><td dir="ltr">' + escB((r.user && r.user.email) || '') + '</td><td>'
            + (mine.length ? mine.join(umAr() ? '، ' : ', ') : '<span class="muted">' + tt('None assigned', 'لا يوجد مستودع مخصص') + '</span>') + '</td></tr>';
        }).join('') + '</tbody></table>'
        : '<div style="padding:20px;color:var(--muted);">' + tt('No Warehouse Managers yet. Give the role under Manage roles.', 'لا يوجد مديرو مستودعات بعد. امنح الدور من «إدارة الأدوار».') + '</div>';
    } catch (e) { tbl.innerHTML = '<div style="padding:20px;color:var(--muted);">' + escB(e.message || tt('Could not load', 'تعذّر التحميل')) + '</div>'; }
  }
  document.addEventListener('inv-lang', applyUmLang);
  window.addEventListener('load', applyUmLang);
  function showTab(name) {
    UM_SECTIONS.forEach((n) => { const el = document.getElementById('um-' + n); if (el) el.hidden = n !== name; });
    document.querySelectorAll('[data-um-tab]').forEach((b) => {
      const on = b.dataset.umTab === name;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
    });
    if (name === 'staff') load();
    if (name === 'wm') loadWarehouseManagers();
  }

  document.addEventListener('click', (e) => {
    const tab = e.target.closest?.('[data-um-tab]');
    if (tab) return showTab(tab.dataset.umTab);
    const sub = e.target.closest?.('[data-staff-view]');
    if (sub) { view = sub.dataset.staffView; return render(); }
    const button = e.target.closest?.('[data-staff-act]');
    if (button) open(button.dataset.staffAct, button.dataset.id);
  });
  // Arrow-key roving between the tab buttons — same pattern as the admin
  // topnav's .topnav-tab keydown handler (moves focus only; Enter/Space
  // activates via the button's own native click, so no separate handling).
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const tab = e.target.closest?.('[data-um-tab]');
    if (!tab) return;
    e.preventDefault();
    const tabs = [...document.querySelectorAll('[data-um-tab]')].filter((t) => !t.hidden);
    const i = tabs.indexOf(tab);
    if (i === -1) return;
    const next = e.key === 'ArrowRight' ? tabs[(i + 1) % tabs.length] : tabs[(i - 1 + tabs.length) % tabs.length];
    next?.focus();
  });
  document.addEventListener('change', (e) => {
    if (e.target.id === 'staff-activity-person') { activityFor = e.target.value; render(); }
  });

  window.StaffAdmin = { load, showTab };
})();
