// shared/profile-menu.js — the two profile-menu panels that are identical
// across every role dashboard (admin, installer, sales): Change Password and
// Security & Sessions. Both are real Supabase Auth self-service calls (no new
// backend code) — see ProfileMenu.mount()'s callers for how "My Profile" and
// "Account Settings" stay page-specific (their content genuinely differs per
// role) while these two don't.
(function () {
  function injectStylesOnce() {
    if (document.getElementById('pm-shared-style')) return;
    const style = document.createElement('style');
    style.id = 'pm-shared-style';
    style.textContent = `
      .pm-modal-overlay{display:none;position:fixed;inset:0;background:rgba(10,20,16,.32);backdrop-filter:blur(2px);z-index:1000;align-items:center;justify-content:center;padding:16px;}
      .pm-modal-overlay.show{display:flex;}
      .pm-modal{background:#fff;border-radius:16px;max-width:380px;width:100%;padding:20px 22px;box-shadow:0 24px 56px -18px rgba(15,22,19,.35);font-family:'Public Sans',Inter,system-ui,sans-serif;}
      .pm-modal h3{font-size:15.5px;font-weight:700;color:#1D3566;margin:0 0 14px;display:flex;align-items:center;justify-content:space-between;}
      .pm-modal h3 button{background:none;border:none;font-size:18px;line-height:1;cursor:pointer;color:#8a92a6;padding:2px 4px;border-radius:6px;}
      .pm-modal h3 button:hover{background:#f2f4f8;color:#1D3566;}
      .pm-field{margin-bottom:12px;}
      .pm-field label{display:block;font-size:12px;font-weight:500;color:#5b6472;margin-bottom:5px;}
      .pm-field input{width:100%;padding:9px 11px;border:1px solid #dde2ea;border-radius:9px;font-size:13.5px;font-family:inherit;box-sizing:border-box;}
      .pm-field input:focus{outline:none;border-color:#1D3566;box-shadow:0 0 0 3px rgba(29,53,102,.12);}
      .pm-row{display:flex;justify-content:flex-end;gap:8px;margin-top:4px;}
      .pm-btn{padding:8px 16px;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer;font-family:inherit;border:none;}
      .pm-btn-primary{background:#1D3566;color:#fff;}
      .pm-btn-primary:hover{filter:brightness(1.08);}
      .pm-btn-primary:disabled{opacity:.55;cursor:default;}
      .pm-btn-ghost{background:#f2f4f8;color:#1D3566;}
      .pm-btn-ghost:hover{background:#e7eaf1;}
      .pm-error{background:#FEF2F2;border:1px solid #FECACA;color:#B71C1C;padding:8px 10px;border-radius:8px;font-size:12.5px;margin-bottom:12px;display:none;}
      .pm-success{background:#F0FDF4;border:1px solid #BBF7D0;color:#15803D;padding:8px 10px;border-radius:8px;font-size:12.5px;margin-bottom:12px;display:none;}
      .pm-session-line{display:flex;justify-content:space-between;font-size:13px;padding:8px 0;border-bottom:1px solid #eef0f4;}
      .pm-session-line:last-of-type{border-bottom:none;}
      .pm-session-line span:first-child{color:#5b6472;}
      .pm-session-line span:last-child{color:#1D3566;font-weight:500;text-align:right;}
      .pm-hint{font-size:11.5px;color:#8a92a6;margin-top:10px;line-height:1.4;}
    `;
    document.head.appendChild(style);
  }

  function injectModalsOnce() {
    if (document.getElementById('pm-change-password-modal')) return;
    const wrap = document.createElement('div');
    wrap.innerHTML = `
      <div class="pm-modal-overlay" id="pm-change-password-modal">
        <div class="pm-modal">
          <h3>Change Password<button type="button" onclick="ProfileMenu.closeChangePassword()">&times;</button></h3>
          <div class="pm-error" id="pm-cp-error"></div>
          <div class="pm-success" id="pm-cp-success"></div>
          <div class="pm-field"><label>New password</label><input type="password" id="pm-cp-new" autocomplete="new-password"></div>
          <div class="pm-field"><label>Confirm new password</label><input type="password" id="pm-cp-confirm" autocomplete="new-password"></div>
          <div class="pm-row">
            <button type="button" class="pm-btn pm-btn-ghost" onclick="ProfileMenu.closeChangePassword()">Cancel</button>
            <button type="button" class="pm-btn pm-btn-primary" id="pm-cp-submit" onclick="ProfileMenu.submitChangePassword()">Update password</button>
          </div>
        </div>
      </div>
      <div class="pm-modal-overlay" id="pm-security-modal">
        <div class="pm-modal">
          <h3>Security &amp; Sessions<button type="button" onclick="ProfileMenu.closeSecurity()">&times;</button></h3>
          <div class="pm-success" id="pm-sec-success"></div>
          <div class="pm-session-line"><span>Signed in as</span><span id="pm-sec-email">—</span></div>
          <div class="pm-session-line"><span>This session started</span><span id="pm-sec-since">—</span></div>
          <div class="pm-row" style="margin-top:14px;">
            <button type="button" class="pm-btn pm-btn-primary" id="pm-sec-signout-all" onclick="ProfileMenu.signOutAllDevices()">Sign out of all devices</button>
          </div>
          <div class="pm-hint">Ends every session on every device, including this one. You'll need to sign in again.</div>
        </div>
      </div>
    `;
    document.body.appendChild(wrap);
    document.querySelectorAll('#pm-change-password-modal, #pm-security-modal').forEach((m) => {
      m.addEventListener('click', (e) => { if (e.target === m) m.classList.remove('show'); });
    });
  }

  let _db = null;
  let _afterSignOutAllUrl = 'login.html';

  function mount(dbClient, opts) {
    _db = dbClient;
    if (opts && opts.afterSignOutAllUrl) _afterSignOutAllUrl = opts.afterSignOutAllUrl;
    injectStylesOnce();
    injectModalsOnce();
  }

  function openChangePassword() {
    document.getElementById('pm-cp-new').value = '';
    document.getElementById('pm-cp-confirm').value = '';
    document.getElementById('pm-cp-error').style.display = 'none';
    document.getElementById('pm-cp-success').style.display = 'none';
    document.getElementById('pm-change-password-modal').classList.add('show');
  }
  function closeChangePassword() {
    document.getElementById('pm-change-password-modal').classList.remove('show');
  }

  async function submitChangePassword() {
    const errEl = document.getElementById('pm-cp-error');
    const okEl = document.getElementById('pm-cp-success');
    const btn = document.getElementById('pm-cp-submit');
    errEl.style.display = 'none'; okEl.style.display = 'none';
    const pw = document.getElementById('pm-cp-new').value;
    const confirm = document.getElementById('pm-cp-confirm').value;
    if (pw.length < 8) { errEl.textContent = 'Password must be at least 8 characters.'; errEl.style.display = 'block'; return; }
    if (pw !== confirm) { errEl.textContent = 'Passwords do not match.'; errEl.style.display = 'block'; return; }
    btn.disabled = true; btn.textContent = 'Updating…';
    try {
      const { error } = await _db.auth.updateUser({ password: pw });
      if (error) throw error;
      okEl.textContent = 'Password updated.'; okEl.style.display = 'block';
      document.getElementById('pm-cp-new').value = '';
      document.getElementById('pm-cp-confirm').value = '';
      setTimeout(closeChangePassword, 1200);
    } catch (e) {
      errEl.textContent = e.message || 'Could not update password.'; errEl.style.display = 'block';
    } finally {
      btn.disabled = false; btn.textContent = 'Update password';
    }
  }

  async function openSecurity() {
    document.getElementById('pm-sec-success').style.display = 'none';
    try {
      const { data: { session } } = await _db.auth.getSession();
      document.getElementById('pm-sec-email').textContent = session?.user?.email || '—';
      let since = '—';
      try {
        const payload = JSON.parse(atob(session.access_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
        if (payload && payload.iat) since = new Date(payload.iat * 1000).toLocaleString();
      } catch (_) {}
      document.getElementById('pm-sec-since').textContent = since;
    } catch (_) {}
    document.getElementById('pm-security-modal').classList.add('show');
  }
  function closeSecurity() {
    document.getElementById('pm-security-modal').classList.remove('show');
  }

  async function signOutAllDevices() {
    const btn = document.getElementById('pm-sec-signout-all');
    btn.disabled = true; btn.textContent = 'Signing out…';
    try {
      await _db.auth.signOut({ scope: 'global' });
    } finally {
      window.location.href = _afterSignOutAllUrl;
    }
  }

  function openHelp() {
    window.open('/SADA_SOP.html', '_blank');
  }

  window.ProfileMenu = {
    mount,
    openChangePassword, closeChangePassword, submitChangePassword,
    openSecurity, closeSecurity, signOutAllDevices,
    openHelp
  };
})();
