/* =========================================================
   Lighrus — Smart Home app
   ========================================================= */
(function () {
  'use strict';

  /* ---------- helpers ---------- */
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const T = CATALOG.deviceTypes;
  const typeOf = (d) => T[d.type] || T.led;
  const TYPE_COLORS = { led: '#22c55e', lamp: '#ffb340', relay: '#0a84ff', plug: '#06b6d4', fan: '#00c7be', strip: '#bf5af2', rgb: '#ff2d55' };
  const defaultColor = (type) => TYPE_COLORS[type] || '#8b5cf6';
  const devColor = (d) => (typeOf(d).color ? d.color || defaultColor(d.type) : defaultColor(d.type));
  const isLightColor = (hex) => {
    const h = (hex || '').replace('#', '');
    if (h.length !== 6) return false;
    const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.72;
  };
  const isLight = (d) => ['lamp', 'strip', 'rgb', 'led'].includes(d.type);
  const initials = (n) => (n || '?').trim().split(/\s+/).map((x) => x[0]).slice(0, 2).join('').toUpperCase();
  const guessRoomIcon = (name) => {
    const n = (name || '').toLowerCase();
    const rules = [[/(dining|salle à manger|manger)/, 'dining'], [/(media|cinema|cinéma|tv room|home theater)/, 'tv'], [/(game|jeux|play)/, 'gamepad'],
      [/(living|salon|lounge|séjour)/, 'sofa'], [/(bed|chambre|sleep)/, 'bed'], [/(kitchen|cuisine)/, 'kitchen'], [/(laundry|buanderie|lingerie)/, 'washer'],
      [/(bath|wc|toilet|salle de bain|douche)/, 'bath'], [/(library|biblio|reading)/, 'books'], [/(office|desk|bureau|study)/, 'office'], [/(kid|child|enfant|baby|nursery)/, 'kid'],
      [/(gym|fitness|sport)/, 'gym'], [/(pool|piscine)/, 'pool'], [/(balcon|terrace|terrasse|patio)/, 'balcony'], [/(garage|parking)/, 'garage'],
      [/(garden|jardin|outdoor|yard)/, 'garden'], [/(hall|stair|couloir|escalier|corridor)/, 'stairs'], [/(entr|door|porte)/, 'door'], [/(green|serre|plant)/, 'plant']];
    const m = rules.find((r) => r[0].test(n));
    return m ? m[1] : 'home';
  };
  const hydrateIcons = (root) => $$('[data-ic]', root).forEach((el) => { el.innerHTML = icon(el.dataset.ic); });

  /* ---------- state ---------- */
  const S = {
    user: null, profile: null, rooms: [], devices: [], homeLoaded: false,
    page: 'home', roomFilter: 'all', search: '', setTab: 'home', sceneRoom: 'all',
    unsubHome: null, view: null, interacting: false, needsRender: false, pendingName: ''
  };
  const roomById = (id) => S.rooms.find((r) => r.id === id);
  const devById = (id) => S.devices.find((d) => d.id === id);

  /* ---------- theme ---------- */
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  const themePref = () => localStorage.getItem('lighrus_theme') || 'system';
  function applyTheme() {
    const p = themePref();
    const dark = p === 'dark' || (p === 'system' && mq.matches);
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    $('meta[name="theme-color"]').setAttribute('content', dark ? '#0d0b12' : '#f6f2ec');
    $$('[data-action="cycle-theme"]').forEach((b) => { b.innerHTML = icon(dark ? 'sun' : 'moon'); });
  }
  function setTheme(p) { localStorage.setItem('lighrus_theme', p); applyTheme(); }
  mq.addEventListener && mq.addEventListener('change', applyTheme);

  /* ---------- toast & modal ---------- */
  function toast(msg, type) {
    const el = document.createElement('div');
    el.className = 'toast ' + (type === 'err' ? 'err' : '');
    el.innerHTML = icon(type === 'err' ? 'x' : 'check') + '<span>' + esc(msg) + '</span>';
    $('#toast-root').appendChild(el);
    setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 300); }, 2600);
  }

  function openModal(opts) {
    const back = document.createElement('div');
    back.className = 'modal-back';
    back.innerHTML = '<div class="modal ' + (opts.cls || '') + '" role="dialog" aria-modal="true" aria-label="' + esc(opts.title) + '">' +
      '<div class="modal-head"><h3>' + esc(opts.title) + '</h3><button class="icon-btn sm" data-close aria-label="Close">' + icon('x') + '</button></div>' +
      '<div class="modal-body">' + opts.body + '</div></div>';
    let closed = false;
    const close = () => {
      if (closed) return; closed = true;
      back.remove(); document.removeEventListener('keydown', onKey);
      if (opts.onClose) opts.onClose();
    };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    back.addEventListener('mousedown', (e) => { if (e.target === back) close(); });
    back.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) close(); });
    document.addEventListener('keydown', onKey);
    $('#modal-root').appendChild(back);
    const first = $('input, select', back);
    if (first && window.innerWidth > 640) setTimeout(() => first.focus(), 50);
    if (opts.onMount) opts.onMount($('.modal', back), close);
    return close;
  }

  function confirmDialog(title, text, okLabel, danger) {
    return new Promise((resolve) => {
      let done = false;
      const close = openModal({
        title,
        body: '<p class="muted">' + esc(text) + '</p><div class="form-actions"><button class="btn btn-ghost" data-close>Cancel</button>' +
          '<button class="btn ' + (danger ? 'btn-danger' : 'btn-primary') + '" data-ok>' + esc(okLabel || 'Confirm') + '</button></div>',
        onMount(m, c) {
          $('[data-ok]', m).addEventListener('click', () => { done = true; c(); resolve(true); });
          const obs = new MutationObserver(() => { if (!document.body.contains(m)) { obs.disconnect(); if (!done) resolve(false); } });
          obs.observe($('#modal-root'), { childList: true });
        }
      });
      return close;
    });
  }

  function setLoading(btn, on) { btn.classList.toggle('loading', on); btn.disabled = on; }

  /* ---------- views ---------- */
  function showView(name) {
    S.view = name;
    ['auth', 'wizard', 'app'].forEach((v) => { $('#view-' + v).hidden = v !== name; });
    window.scrollTo(0, 0);
  }
  function hideSplash() { const s = $('#splash'); s.classList.add('hide'); setTimeout(() => (s.hidden = true), 400); }

  /* =========================================================
     AUTH
     ========================================================= */
  function initAuth() {
    const tabs = $('.auth-tabs');
    $$('.auth-tab').forEach((t) => t.addEventListener('click', () => {
      const tab = t.dataset.tab;
      $$('.auth-tab').forEach((x) => x.classList.toggle('active', x === t));
      tabs.dataset.active = tab;
      $('#form-signin').hidden = tab !== 'signin';
      $('#form-signup').hidden = tab !== 'signup';
      $$('.form-error').forEach((e) => (e.textContent = ''));
    }));

    $$('.pw-toggle').forEach((b) => b.addEventListener('click', () => {
      const inp = b.parentElement.querySelector('input');
      inp.type = inp.type === 'password' ? 'text' : 'password';
      b.style.color = inp.type === 'text' ? 'var(--accent)' : '';
    }));

    const pw = $('#form-signup [name=password]');
    pw.addEventListener('input', () => {
      const v = pw.value; let s = 0;
      if (v.length >= 6) s++; if (v.length >= 10) s++; if (/[A-Z]/.test(v) && /[a-z]/.test(v)) s++; if (/\d/.test(v)) s++; if (/[^A-Za-z0-9]/.test(v)) s++;
      const bar = $('.pw-meter span');
      bar.style.width = (v ? Math.max(15, s * 20) : 0) + '%';
      bar.style.background = s <= 1 ? 'var(--danger)' : s <= 3 ? 'var(--warn)' : 'var(--ok)';
    });

    $('#form-signin').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target, err = $('.form-error', f), btn = $('button[type=submit]', f);
      const email = f.email.value.trim(), pass = f.password.value;
      err.textContent = '';
      if (!email || !pass) { err.textContent = 'Please enter your email and password.'; return; }
      setLoading(btn, true);
      try { await Store.signIn(email, pass); f.reset(); } catch (ex) { err.textContent = ex.message; }
      setLoading(btn, false);
    });

    $('#form-signup').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target, err = $('.form-error', f), btn = $('button[type=submit]', f);
      const name = f.name.value.trim(), email = f.email.value.trim(), pass = f.password.value;
      err.textContent = '';
      if (!name) { err.textContent = 'Please tell us your name.'; return; }
      if (!/^\S+@\S+\.\S+$/.test(email)) { err.textContent = 'Please enter a valid email.'; return; }
      if (pass.length < 6) { err.textContent = 'Password must be at least 6 characters.'; return; }
      setLoading(btn, true);
      S.pendingName = name;
      try { await Store.signUp(name, email, pass); f.reset(); $('.pw-meter span').style.width = 0; } catch (ex) { err.textContent = ex.message; }
      setLoading(btn, false);
    });

    $('#btn-forgot').addEventListener('click', () => {
      openModal({
        title: 'Reset password',
        body: '<p class="muted">We\'ll email you a link to reset your password.</p>' +
          '<label class="field"><span>Email</span><input class="input" type="email" id="reset-email" value="' + esc($('#form-signin [name=email]').value) + '" placeholder="you@example.com"/></label>' +
          '<div class="form-error" id="reset-err"></div><div class="form-actions"><button class="btn btn-ghost" data-close>Cancel</button><button class="btn btn-primary" id="reset-go"><span>Send link</span></button></div>',
        onMount(m, close) {
          $('#reset-go', m).addEventListener('click', async (ev) => {
            const btn = ev.currentTarget; setLoading(btn, true);
            try { await Store.resetPassword($('#reset-email', m).value.trim()); close(); toast('Reset link sent. Check your inbox.'); }
            catch (ex) { $('#reset-err', m).textContent = ex.message; }
            setLoading(btn, false);
          });
        }
      });
    });

    if (Store.mode === 'demo') $('#demo-banner').hidden = false;
  }

  /* =========================================================
     ONBOARDING WIZARD
     ========================================================= */
  const STEPS = ['Welcome', 'Rooms', 'Devices', 'Review'];
  let W = null;

  function startWizard(editing) {
    const byRoom = (rid) => S.devices.filter((d) => d.roomId === rid).map((d) => ({ id: d.id, name: d.name, type: d.type, pin: d.pin || '', icon: d.icon || '' }));
    W = {
      step: editing ? 1 : 0,
      editing,
      homeName: (S.profile && S.profile.homeName) || '',
      displayName: (S.profile && S.profile.displayName) || (S.user && S.user.displayName) || S.pendingName || '',
      rooms: editing ? S.rooms.map((r) => ({ id: r.id, name: r.name, icon: r.icon || 'home', token: r.token || '', devices: byRoom(r.id) })) : []
    };
    $('#wizard-cancel').hidden = !editing;
    showView('wizard');
    renderWizard();
  }

  function quickStart() {
    const mk = (name, ic, devs) => ({ id: genId(), name, icon: ic, devices: devs.map(([n, t, p]) => ({ id: genId(), name: n, type: t, pin: p, icon: '' })) });
    W.rooms = [
      mk('Living room', 'sofa', [['Ceiling lamp', 'lamp', 'D1'], ['TV LED strip', 'strip', 'D2'], ['Corner RGB', 'rgb', 'D5,D6,D7']]),
      mk('Bedroom', 'bed', [['Bedside lamp', 'lamp', 'D1'], ['Mood RGB', 'rgb', 'D5,D6,D7']]),
      mk('Kitchen', 'kitchen', [['Main light', 'relay', 'D1!'], ['Status LED', 'led', 'D2']]),
      mk('Garden', 'garden', [['Water pump', 'relay', 'D1!']])
    ];
    if (!W.homeName) W.homeName = 'My Home';
    W.step = 2;
    renderWizard();
    toast('Starter home loaded — customize it!');
  }

  function wizardDefaultName(room, type) {
    const base = T[type].label;
    const n = room.devices.filter((d) => d.type === type).length;
    return n ? base + ' ' + (n + 1) : base;
  }

  function renderWizard() {
    const st = W.step;
    $('#stepper').innerHTML = STEPS.map((s, i) =>
      (i ? '<span class="step-line ' + (i <= st ? 'done' : '') + '"></span>' : '') +
      '<div class="step ' + (i === st ? 'active' : i < st ? 'done' : '') + '"><b>' + (i < st ? icon('check') : i + 1) + '</b><span>' + s + '</span></div>'
    ).join('');
    $$('.step b .ic').forEach((i) => { i.style.width = '14px'; i.style.height = '14px'; });

    const body = $('#wizard-body');
    const devCount = W.rooms.reduce((a, r) => a + r.devices.length, 0);
    let html = '';

    if (st === 0) {
      html = '<div class="welcome-art"><div class="logo-mark big"></div></div>' +
        '<div class="wiz-title"><h2>Let\'s set up your home</h2><p>A few quick steps and you\'ll control every light from here. You can change everything later in Settings.</p></div>' +
        '<div class="wiz-card glass" style="max-width:620px;margin:0 auto"><div class="wiz-grid-2">' +
        '<label class="field"><span>Home name</span><input class="input" data-wf="homeName" value="' + esc(W.homeName) + '" placeholder="e.g. Sunny Villa" maxlength="40"/></label>' +
        '<label class="field"><span>Your name</span><input class="input" data-wf="displayName" value="' + esc(W.displayName) + '" placeholder="Alex" maxlength="40"/></label>' +
        '</div><div class="row-between" style="margin-top:20px;flex-wrap:wrap">' +
        '<span class="muted" style="font-size:13.5px">In a hurry? Start with a ready-made home.</span>' +
        '<button class="btn btn-ghost btn-sm" data-w="quick">' + icon('wand') + '<span>Quick start template</span></button></div></div>';
    }

    if (st === 1) {
      const selected = (p) => W.rooms.filter((r) => r.name.toLowerCase().indexOf(p.name.toLowerCase()) === 0).length;
      html = '<div class="wiz-title"><h2>Which rooms do you have?</h2><p>Tap to add rooms. Tap again to add another one (e.g. Bedroom 2).</p></div>' +
        '<div class="preset-grid">' + CATALOG.roomPresets.map((p) => {
          const n = selected(p);
          return '<button class="preset ' + (n ? 'selected' : '') + '" data-w="preset" data-name="' + esc(p.name) + '" data-icon="' + p.icon + '">' +
            '<span class="count">' + n + '</span><span class="p-ic">' + icon(p.icon) + '</span><span>' + esc(p.name) + '</span></button>';
        }).join('') + '</div>' +
        '<div class="add-row"><input class="input" id="custom-room" placeholder="Custom room name (e.g. Attic, Gym, Terrace)" maxlength="30"/>' +
        '<button class="btn btn-ghost" data-w="add-custom">' + icon('plus') + '<span>Add</span></button></div>' +
        '<div class="chip-list">' + (W.rooms.length ? W.rooms.map((r) =>
          '<span class="chip">' + icon(r.icon) + esc(r.name) + (r.devices.length ? ' <small class="muted">· ' + r.devices.length + '</small>' : '') +
          '<button data-w="rm-room" data-id="' + r.id + '" aria-label="Remove ' + esc(r.name) + '">' + icon('x') + '</button></span>').join('')
          : '<span class="muted">No rooms yet.</span>') + '</div>';
    }

    if (st === 2) {
      html = '<div class="wiz-title"><h2>Add your devices</h2><p>For each room, add lamps, LED strips, RGB lights, relays… The <b>pin</b> is the GPIO / channel your controller uses.</p></div>' +
        '<div class="wiz-rooms">' + W.rooms.map((r) =>
          '<div class="wiz-room glass"><div class="wiz-room-head"><div class="r-ic">' + icon(r.icon) + '</div><h3>' + esc(r.name) + '</h3>' +
          '<small class="muted">' + r.devices.length + ' device' + (r.devices.length === 1 ? '' : 's') + '</small></div>' +
          (r.devices.length ? '<div class="dev-rows">' + r.devices.map((d) =>
            '<div class="dev-row"><div class="d-ic">' + icon(devIcon(d)) + '</div>' +
            '<input class="input" data-wf="dname" data-room="' + r.id + '" data-id="' + d.id + '" value="' + esc(d.name) + '" placeholder="Device name" maxlength="40" aria-label="Device name"/>' +
            '<select class="input dev-type" data-wf="dtype" data-room="' + r.id + '" data-id="' + d.id + '" aria-label="Device type">' +
            Object.keys(T).map((k) => '<option value="' + k + '" ' + (k === d.type ? 'selected' : '') + '>' + T[k].label + '</option>').join('') + '</select>' +
            '<input class="input dev-pin" data-wf="dpin" data-room="' + r.id + '" data-id="' + d.id + '" value="' + esc(d.pin) + '" placeholder="Pin / CH" maxlength="12" aria-label="Pin"/>' +
            '<button class="icon-btn sm danger dev-del" data-w="del-dev" data-room="' + r.id + '" data-id="' + d.id + '" aria-label="Remove device">' + icon('trash') + '</button></div>'
          ).join('') + '</div>' : '') +
          '<div class="type-picker">' + Object.keys(T).map((k) =>
            '<button class="type-btn" data-w="add-dev" data-room="' + r.id + '" data-type="' + k + '">' + icon('plus') + icon(T[k].icon) + T[k].label + '</button>').join('') +
          '</div></div>'
        ).join('') + '</div>';
    }

    if (st === 3) {
      html = '<div class="wiz-title"><h2>' + (W.editing ? 'Review changes' : 'Your home is ready ✨') + '</h2><p>' + esc(W.homeName || 'My Home') + ' — here is the summary.</p></div>' +
        '<div class="summary"><div class="stat glass"><b class="grad-text">' + W.rooms.length + '</b><span>Rooms</span></div>' +
        '<div class="stat glass"><b class="grad-text">' + devCount + '</b><span>Devices</span></div>' +
        '<div class="stat glass"><b class="grad-text">' + new Set(W.rooms.flatMap((r) => r.devices.map((d) => d.type))).size + '</b><span>Device types</span></div></div>' +
        '<div class="room-grid">' + W.rooms.map((r) =>
          '<div class="room-card"><div class="r-top"><div class="r-ic">' + icon(r.icon) + '</div></div><div><h3>' + esc(r.name) + '</h3>' +
          '<small>' + (r.devices.length ? r.devices.map((d) => esc(d.name)).join(' · ') : 'No devices yet') + '</small></div></div>').join('') + '</div>';
    }

    body.innerHTML = html;

    const back = $('#wiz-back'), next = $('#wiz-next');
    back.innerHTML = icon('chevronLeft') + '<span>Back</span>';
    back.style.visibility = st === 0 || (W.editing && st === 1) ? 'hidden' : 'visible';
    next.innerHTML = st === 3 ? '<span>' + (W.editing ? 'Save changes' : 'Launch my home') + '</span>' + icon('check') : '<span>Continue</span>' + icon('chevronRight');
    $('#wiz-hint').textContent = st === 1 ? W.rooms.length + ' room(s) selected' : st === 2 ? devCount + ' device(s) configured' : 'Step ' + (st + 1) + ' of ' + STEPS.length;
  }

  function wizardValidate() {
    if (W.step === 0 && !W.homeName.trim()) { toast('Please give your home a name', 'err'); $('[data-wf=homeName]').focus(); return false; }
    if (W.step === 1 && !W.rooms.length) { toast('Add at least one room', 'err'); return false; }
    if (W.step === 2) {
      W.rooms.forEach((r) => r.devices.forEach((d) => { if (!d.name.trim()) d.name = T[d.type].label; }));
      if (!W.rooms.some((r) => r.devices.length)) { toast('Add at least one device', 'err'); return false; }
    }
    return true;
  }

  async function wizardFinish(btn) {
    const uidv = S.user.uid;
    const rooms = W.rooms.map((r) => ({ id: r.id, name: r.name.trim() || 'Room', icon: r.icon || 'home', token: r.token || genToken() }));
    const devices = [];
    W.rooms.forEach((r) => r.devices.forEach((d) => {
      const prev = devById(d.id) || {};
      devices.push({
        id: d.id, name: d.name.trim() || T[d.type].label, type: d.type, roomId: r.id, pin: (d.pin || '').trim(), icon: d.icon || '',
        on: !!prev.on, brightness: prev.brightness != null ? prev.brightness : 100, color: prev.color || defaultColor(d.type)
      });
    }));
    setLoading(btn, true);
    try {
      await Store.saveHome(uidv, rooms, devices);
      const p = { homeName: W.homeName.trim() || 'My Home', displayName: W.displayName.trim() || (S.user.displayName || ''), onboarded: true };
      await Store.saveProfile(uidv, p);
      S.profile = Object.assign({}, S.profile, p);
      const wasEditing = W.editing;
      W = null;
      startApp(wasEditing ? 'settings' : 'home');
      toast(wasEditing ? 'Home configuration saved' : 'Welcome home, ' + (p.displayName || 'friend') + '!');
    } catch (ex) { toast(ex.message, 'err'); }
    setLoading(btn, false);
  }

  function initWizard() {
    const view = $('#view-wizard');
    const findRoom = (id) => W.rooms.find((r) => r.id === id);
    const addCustom = () => {
      const inp = $('#custom-room'); const name = inp.value.trim();
      if (!name) return;
      W.rooms.push({ id: genId(), name, icon: guessRoomIcon(name), devices: [] });
      renderWizard(); $('#custom-room').focus();
    };

    view.addEventListener('click', (e) => {
      const el = e.target.closest('[data-w]');
      if (!el || !W) return;
      const a = el.dataset.w;
      if (a === 'quick') quickStart();
      if (a === 'preset') {
        const same = W.rooms.filter((r) => r.name.toLowerCase().indexOf(el.dataset.name.toLowerCase()) === 0).length;
        W.rooms.push({ id: genId(), name: same ? el.dataset.name + ' ' + (same + 1) : el.dataset.name, icon: el.dataset.icon, devices: [] });
        renderWizard();
      }
      if (a === 'add-custom') addCustom();
      if (a === 'rm-room') { W.rooms = W.rooms.filter((r) => r.id !== el.dataset.id); renderWizard(); }
      if (a === 'add-dev') {
        const r = findRoom(el.dataset.room);
        r.devices.push({ id: genId(), name: wizardDefaultName(r, el.dataset.type), type: el.dataset.type, pin: '', icon: '' });
        renderWizard();
        const inputs = $$('[data-wf=dname][data-room="' + r.id + '"]');
        if (inputs.length && window.innerWidth > 640) inputs[inputs.length - 1].select();
      }
      if (a === 'del-dev') { const r = findRoom(el.dataset.room); r.devices = r.devices.filter((d) => d.id !== el.dataset.id); renderWizard(); }
    });

    view.addEventListener('input', (e) => {
      const el = e.target; const f = el.dataset.wf;
      if (!f || !W) return;
      if (f === 'homeName' || f === 'displayName') W[f] = el.value;
      const r = el.dataset.room && findRoom(el.dataset.room);
      const d = r && r.devices.find((x) => x.id === el.dataset.id);
      if (d && f === 'dname') d.name = el.value;
      if (d && f === 'dpin') d.pin = el.value;
    });
    view.addEventListener('change', (e) => {
      const el = e.target;
      if (el.dataset.wf !== 'dtype' || !W) return;
      const r = findRoom(el.dataset.room); const d = r.devices.find((x) => x.id === el.dataset.id);
      const wasDefault = Object.values(T).some((t) => d.name.indexOf(t.label) === 0);
      d.type = el.value;
      if (wasDefault) d.name = T[d.type].label;
      renderWizard();
    });
    view.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.id === 'custom-room') { e.preventDefault(); addCustom(); }
    });

    $('#wiz-next').addEventListener('click', (e) => {
      if (!wizardValidate()) return;
      if (W.step === STEPS.length - 1) return wizardFinish(e.currentTarget);
      W.step++; renderWizard(); window.scrollTo({ top: 0, behavior: 'smooth' });
    });
    $('#wiz-back').addEventListener('click', () => { if (W.step > 0) { W.step--; renderWizard(); } });
    $('#wizard-cancel').addEventListener('click', () => { W = null; startApp('settings'); });
  }

  /* =========================================================
     APP SHELL
     ========================================================= */
  const NAV = [
    { id: 'home', label: 'Home', icon: 'home' },
    { id: 'rooms', label: 'Rooms', icon: 'sofa' },
    { id: 'scenes', label: 'Moods', icon: 'sparkles' },
    { id: 'settings', label: 'Settings', icon: 'sliders' }
  ];
  let clockTimer = null, animTimer = null;

  function startApp(page) {
    if (!S.unsubHome) {
      S.unsubHome = Store.watchHome(S.user.uid, onHomeData, (err) => {
        console.error(err);
        $('#sync-pill').className = 'sync-pill off'; $('#sync-pill span').textContent = 'Offline';
        toast('Sync error: ' + err.message, 'err');
      });
    }
    S.page = page || 'home';
    $('#wizard-body').innerHTML = '';
    showView('app');
    const pill = $('#sync-pill');
    pill.className = 'sync-pill ' + (Store.mode === 'demo' ? 'demo' : '');
    $('span', pill).textContent = Store.mode === 'demo' ? 'Demo' : 'Live';
    pill.title = Store.mode === 'demo' ? 'Demo mode — data stored in this browser' : 'Synced in real time with Firestore';
    clearInterval(clockTimer);
    clockTimer = setInterval(tickClock, 30000);
    clearInterval(WX.timer);
    WX.timer = setInterval(() => loadWeather(true), 900000);
    loadWeather(false);
    clearInterval(N.tick);
    N.tick = setInterval(updateNodeUI, 15000);
    renderApp(true);
  }

  function onHomeData(data) {
    S.rooms = data.rooms;
    S.devices = data.devices.map((d) => (pending.has(d.id) ? Object.assign({}, d, pending.get(d.id)) : d));
    S.homeLoaded = true;
    queueNodes();
    if (S.view !== 'app') return;
    if (S.roomFilter !== 'all' && !roomById(S.roomFilter)) S.roomFilter = 'all';
    if (sheetId) { const d = devById(sheetId); if (d) liveSheet(d); }
    if (S.interacting) { S.needsRender = true; return; }
    if (S.page === 'home' && !$('#home-hero')) { renderApp(false); return; }
    refresh();
  }

  /* Re-render only what changed (keeps the hero & animations alive). */
  function refresh() {
    renderNav();
    updateAmbient();
    if (S.page === 'home' && updateHome()) return;
    if (S.page === 'settings' && S.setTab !== 'devices') return;
    renderPage(false);
  }

  function renderApp(animate) {
    renderNav();
    renderTop();
    renderPage(animate);
    updateAmbient();
  }

  function renderNav() {
    const onCount = S.devices.filter((d) => d.on).length;
    ['#nav-top', '#nav-bottom'].forEach((sel) => {
      const nav = $(sel);
      if (!nav.dataset.built) {
        nav.innerHTML = '<span class="nav-ind"></span>' + NAV.map((n) =>
          '<button class="nav-btn" data-action="go" data-page="' + n.id + '" aria-label="' + n.label + '">' + icon(n.icon) +
          '<span>' + n.label + '</span><em class="badge" hidden></em></button>').join('');
        nav.dataset.built = '1';
      }
      $$('.nav-btn', nav).forEach((b) => {
        const act = b.dataset.page === S.page;
        b.classList.toggle('active', act);
        if (act) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
        const badge = $('.badge', b);
        badge.hidden = !(b.dataset.page === 'home' && onCount);
        badge.textContent = onCount;
      });
    });
    moveInd();
    const name = (S.profile && S.profile.displayName) || (S.user && S.user.displayName) || 'You';
    const av = $('#avatar-btn');
    av.textContent = initials(name);
    av.title = name + ' · ' + ((S.user && S.user.email) || '');
  }

  function moveInd() {
    ['#nav-top', '#nav-bottom'].forEach((sel) => {
      const nav = $(sel); if (!nav || !nav.getClientRects().length) return;
      const a = $('.nav-btn.active', nav), ind = $('.nav-ind', nav);
      if (!a) { ind.style.width = 0; return; }
      ind.style.left = a.offsetLeft + 'px';
      ind.style.width = a.offsetWidth + 'px';
    });
  }

  function greeting() {
    const h = new Date().getHours();
    return h < 5 ? 'Good night' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
  }

  function renderTop() {
    const home = (S.profile && S.profile.homeName) || 'My Home';
    const map = {
      home: ['', 'Home'],
      rooms: [home + ' · ' + S.rooms.length + ' rooms · ' + S.devices.length + ' devices', 'Your <em>rooms</em>'],
      scenes: ['One tap, every light', 'Set the <em>mood</em>'],
      settings: [home, 'Make it <em>yours</em>']
    };
    $('#page-head').hidden = S.page === 'home';
    $('#top-eyebrow').textContent = map[S.page][0];
    $('#top-title').innerHTML = map[S.page][1];
    document.title = (S.page === 'home' ? home : map[S.page][1].replace(/<[^>]+>/g, '')) + ' · Lighrus';
  }

  function renderPage(animate) {
    const page = $('#page');
    const act = document.activeElement;
    const focusId = act && page.contains(act) && act.id ? act.id : null;
    const caret = focusId && act.selectionStart;

    const renderers = { home: pageHome, rooms: pageRooms, scenes: pageScenes, settings: pageSettings };
    page.innerHTML = S.homeLoaded || S.page === 'settings' ? renderers[S.page]() : '<div style="display:grid;place-items:center;padding:80px"><div class="spinner"></div></div>';
    clearTimeout(animTimer);
    page.classList.remove('anim');
    if (animate) {
      void page.offsetWidth; page.classList.add('anim');
      animTimer = setTimeout(() => page.classList.remove('anim'), 1400);
    }
    if (S.page === 'home') paintWindows($('#home-hero'));

    if (focusId) { const el = document.getElementById(focusId); if (el) { el.focus(); try { el.setSelectionRange(caret, caret); } catch (e) { /* not a text input */ } } }
  }

  function go(p) {
    if (S.page === p) return;
    S.page = p;
    renderApp(true);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  /* ---------- device writes (debounced, optimistic) ---------- */
  const pending = new Map();
  let flushTimer = null;
  function patchDevice(id, patch, wait) {
    const d = devById(id); if (!d) return;
    Object.assign(d, patch);
    pending.set(id, Object.assign(pending.get(id) || {}, patch));
    queueNodes();
    clearTimeout(flushTimer);
    flushTimer = setTimeout(flushWrites, wait == null ? 60 : wait);
  }
  async function flushWrites() {
    const arr = Array.from(pending.entries()).map(([id, patch]) => ({ id, patch }));
    if (!arr.length) return;
    try { await Store.updateDevices(S.user.uid, arr); } catch (ex) { toast('Could not sync: ' + ex.message, 'err'); }
    arr.forEach((p) => { if (pending.get(p.id) === p.patch) pending.delete(p.id); });
  }
  function patchMany(list) {
    list.forEach((x) => { const d = devById(x.id); if (d) Object.assign(d, x.patch); });
    clearTimeout(flushTimer);
    list.forEach((x) => pending.set(x.id, Object.assign(pending.get(x.id) || {}, x.patch)));
    queueNodes();
    flushWrites();
    refresh();
  }
  const haptic = () => { try { if (navigator.vibrate) navigator.vibrate(8); } catch (e) { /* unsupported */ } };

  /* ---------- color helpers ---------- */
  function hslToHex(h, s, l) {
    s /= 100; l /= 100;
    const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
    const f = (n) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1))))).toString(16).padStart(2, '0');
    return '#' + f(0) + f(8) + f(4);
  }
  function hexToHsl(hex) {
    const h = (hex || '#ffffff').replace('#', '');
    const r = parseInt(h.slice(0, 2), 16) / 255, g = parseInt(h.slice(2, 4), 16) / 255, b = parseInt(h.slice(4, 6), 16) / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
    let hue = 0;
    if (d) hue = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return { h: (hue * 60 + 360) % 360, s: d ? d / (1 - Math.abs(2 * l - 1)) : 0, l };
  }

  /* =========================================================
     LIVING SKY (hero + auth)
     ========================================================= */
  const phaseOf = (h) => (h >= 5 && h < 8 ? 'dawn' : h >= 8 && h < 17 ? 'day' : h >= 17 && h < 20 ? 'dusk' : 'night');
  function celestialPos(date) {
    const h = date.getHours() + date.getMinutes() / 60;
    const sun = h >= 6 && h < 20;
    const t = sun ? (h - 6) / 14 : ((h - 20 + 24) % 24) / 10;
    return { sun, x: 10 + t * 50, y: 72 - Math.sin(t * Math.PI) * 52 };
  }
  function starsHTML(n, seed) {
    let s = seed, h = '';
    const r = () => (s = (s * 9301 + 49297) % 233280) / 233280;
    for (let i = 0; i < n; i++) {
      h += '<i class="' + (r() > 0.86 ? 'big' : '') + '" style="left:' + (r() * 100).toFixed(1) + '%;top:' + (r() * 62).toFixed(1) +
        '%;--d:' + (2 + r() * 4).toFixed(1) + 's;--dl:-' + (r() * 5).toFixed(1) + 's"></i>';
    }
    return h;
  }
  const WIN_ORDER = [4, 1, 5, 3, 2, 0];
  function houseSVG(auth) {
    const autoCol = ['#ffcf7a', '#ff6fa5', '#a996ff', '#ffb340', '#5ee0d0', '#ffd27a'];
    const w = (i, shape) => shape.replace('/>', ' class="win' + (i === 5 ? ' door' : '') + '" data-w="' + i + '"' +
      (auth ? ' style="--i:' + WIN_ORDER.indexOf(i) + ';--wc:' + autoCol[i] + '"' : '') + '/>');
    return '<svg class="house" viewBox="0 0 300 210" aria-hidden="true">' +
      '<circle class="smoke" cx="214" cy="38" r="6"/><circle class="smoke" cx="214" cy="38" r="6"/><circle class="smoke" cx="214" cy="38" r="6"/>' +
      '<ellipse class="h-tree" cx="34" cy="148" rx="24" ry="46"/><rect class="h-tree" x="31" y="180" width="6" height="30"/>' +
      '<ellipse class="h-tree" cx="276" cy="168" rx="16" ry="30"/><rect class="h-tree" x="274" y="190" width="4" height="20"/>' +
      '<rect class="h-body" x="205" y="46" width="18" height="44" rx="2"/>' +
      '<path class="h-body" d="M66 112 L160 38 L254 112 L244 112 L244 210 L76 210 L76 112 Z"/>' +
      w(0, '<circle cx="160" cy="86" r="11"/>') +
      w(1, '<rect x="96" y="120" width="30" height="26" rx="3"/>') +
      w(2, '<rect x="194" y="120" width="30" height="26" rx="3"/>') +
      w(3, '<rect x="96" y="160" width="30" height="28" rx="3"/>') +
      w(4, '<rect x="194" y="160" width="30" height="28" rx="3"/>') +
      w(5, '<rect x="146" y="154" width="28" height="56" rx="14"/>') +
      '</svg>';
  }
  function skyLayers(date, auth) {
    const c = auth ? { sun: false, x: 20, y: 30 } : celestialPos(date);
    return '<div class="sky-stars">' + starsHTML(46, 7) + '</div><span class="shooting"></span>' +
      '<span class="celestial ' + (c.sun ? 'sun' : 'moon') + '" style="--x:' + c.x.toFixed(1) + '%;--y:' + c.y.toFixed(1) + '%"></span>' +
      '<span class="cloud c1"></span><span class="cloud c2"></span><span class="cloud c3"></span><div class="hills"></div>' + houseSVG(auth);
  }
  function paintWindows(root) {
    if (!root) return;
    const onDevs = S.devices.filter((d) => d.on), total = S.devices.length;
    let n = total ? Math.round((onDevs.length / total) * 6) : 0;
    if (onDevs.length && !n) n = 1;
    const wins = $$('.win', root);
    WIN_ORDER.forEach((wi, k) => {
      const el = wins.find((x) => +x.dataset.w === wi); if (!el) return;
      const lit = k < n;
      el.classList.toggle('lit', lit);
      if (lit) {
        const d = onDevs[k % onDevs.length];
        const col = typeOf(d).color ? devColor(d) : '#ffd27a';
        el.style.setProperty('--wc', col.toLowerCase() === '#ffffff' ? '#fff6dc' : col);
      }
    });
  }
  function tickClock() {
    const el = $('#clock'); if (!el) return;
    const now = new Date();
    el.textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const c = celestialPos(now), cel = $('#home-hero .celestial');
    if (cel) { cel.style.setProperty('--x', c.x.toFixed(1) + '%'); cel.style.setProperty('--y', c.y.toFixed(1) + '%'); }
  }
  function updateAmbient() {
    const a = $('#ambient');
    const cols = S.view === 'app' ? S.devices.filter((d) => d.on && (typeOf(d).color || isLight(d))).map(devColor).filter((c) => c.toLowerCase() !== '#ffffff') : [];
    ['--o1', '--o2', '--o3'].forEach((k, i) => { if (cols.length) a.style.setProperty(k, cols[i % cols.length]); else a.style.removeProperty(k); });
  }

  /* =========================================================
     ROOM NODES — one ESP8266 per room, mirrored to Realtime DB
     ========================================================= */
  const N = { sent: new Map(), rev: new Map(), unsub: new Map(), status: {}, first: new Set(), fixing: new Set(), reveal: new Set(), timer: null, tick: null };
  const PIN_MAP = { D0: 16, D1: 5, D2: 4, D3: 0, D4: 2, D5: 14, D6: 12, D7: 13, D8: 15, RX: 3, TX: 1 };
  function parsePins(pin) {
    const parts = String(pin || '').toUpperCase().replace(/\s+/g, '').split(',').filter(Boolean);
    const gpios = []; let inv = false;
    for (const raw of parts) {
      let p = raw;
      if (p.endsWith('!')) { inv = true; p = p.slice(0, -1); }
      if (p.startsWith('GPIO')) p = p.slice(4);
      const g = PIN_MAP[p] != null ? PIN_MAP[p] : /^\d{1,2}$/.test(p) ? +p : NaN;
      if (isNaN(g) || g > 16 || (g >= 6 && g <= 11)) return { gpios: [], inv, err: 'Unknown pin “' + raw + '”' };
      gpios.push(g);
    }
    return { gpios, inv, err: '' };
  }
  function nodePayload(r) {
    const devices = {};
    S.devices.filter((d) => d.roomId === r.id).forEach((d) => {
      devices[d.id] = { n: d.name, t: d.type, p: d.pin || '', on: !!d.on, b: d.brightness != null ? d.brightness : 100, c: typeOf(d).color ? d.color || defaultColor(d.type) : '#ffffff' };
    });
    return { room: r.name, home: (S.profile && S.profile.homeName) || 'My Home', devices };
  }
  function syncNodes() {
    clearTimeout(N.timer); N.timer = null;
    if (!S.user || !S.homeLoaded || !Store.nodes.available) return;
    const live = new Set();
    S.rooms.forEach((r) => {
      if (!r.token) {
        if (!N.fixing.has(r.id)) { N.fixing.add(r.id); Store.upsertRoom(S.user.uid, { id: r.id, token: genToken() }).catch((e) => console.warn('token', e)); }
        return;
      }
      live.add(r.token);
      const p = nodePayload(r), key = JSON.stringify(p);
      if (N.sent.get(r.token) !== key) {
        const rev = Date.now();
        N.sent.set(r.token, key); N.rev.set(r.token, rev);
        Store.nodes.push(r.token, Object.assign({ rev }, p)).catch((e) => { N.sent.delete(r.token); console.warn('node push', e); });
      }
      if (!N.unsub.has(r.token)) {
        const t = r.token;
        N.unsub.set(t, Store.nodes.watchStatus(t, (st) => onNodeStatus(t, st), (e) => { console.warn('node status', e); N.unsub.delete(t); }));
      }
    });
    N.unsub.forEach((u, t) => { if (!live.has(t)) { u(); N.unsub.delete(t); N.sent.delete(t); N.first.delete(t); delete N.status[t]; Store.nodes.remove(t).catch(() => {}); } });
    updateNodeUI();
  }
  const queueNodes = () => { if (!N.timer) N.timer = setTimeout(syncNodes, 120); };
  function resetNodes() {
    clearTimeout(N.timer); N.timer = null;
    N.unsub.forEach((u) => u());
    ['sent', 'rev', 'unsub', 'first', 'fixing', 'reveal'].forEach((k) => N[k].clear());
    N.status = {};
  }
  function onNodeStatus(token, st) {
    const r = S.rooms.find((x) => x.token === token);
    const before = r ? nodeState(r).k : '';
    N.status[token] = st || null;
    if (r && N.first.has(token) && before !== 'on' && before !== 'sync' && nodeState(r).k === 'on') toast(r.name + ' controller is online');
    N.first.add(token);
    updateNodeUI();
  }
  function ago(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return s + 's ago';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return Math.round(s / 86400) + ' d ago';
  }
  function nodeState(r) {
    if (!Store.nodes.available) return { k: 'demo', label: 'Needs Firebase' };
    const st = r && r.token ? N.status[r.token] : null;
    if (!st || !st.seen) return { k: 'new', label: 'Not paired' };
    const age = Store.nodes.serverNow() - st.seen;
    if (st.online === false || age > 75000) return { k: 'off', label: 'Offline · ' + ago(age) };
    if ((st.ack || 0) < (N.rev.get(r.token) || 0)) return { k: 'sync', label: 'Syncing…' };
    return { k: 'on', label: 'Online' };
  }
  const nodeBadge = (r) => { const s = nodeState(r); return '<span class="node-badge nb-' + s.k + '" data-node="' + r.id + '" title="Room controller (ESP8266)"><i></i><span>' + s.label + '</span></span>'; };
  function updateNodeUI() {
    $$('[data-node]').forEach((el) => {
      const r = roomById(el.dataset.node); if (!r) return;
      const s = nodeState(r);
      el.className = 'node-badge nb-' + s.k;
      $('span', el).textContent = s.label;
    });
    const box = $('#hw-nodes');
    if (box && !box.contains(document.activeElement)) box.innerHTML = nodeCardsHTML();
  }

  /* ---------- hardware tab ---------- */
  const fmtUp = (s) => { s = +s || 0; const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60); return d ? d + 'd ' + h + 'h' : h ? h + 'h ' + m + 'm' : m + 'm'; };
  function rssiBars(rssi) {
    const q = rssi == null ? 0 : rssi > -55 ? 4 : rssi > -65 ? 3 : rssi > -75 ? 2 : 1;
    return '<span class="bars q' + q + '"><i></i><i></i><i></i><i></i></span>';
  }
  function pinReport(r) {
    const devs = S.devices.filter((d) => d.roomId === r.id), used = new Map(), rows = [];
    devs.forEach((d) => {
      const pp = parsePins(d.pin);
      let warn = '';
      if (!d.pin) warn = 'No pin yet';
      else if (pp.err) warn = pp.err;
      else if (['strip', 'rgb'].includes(d.type) && pp.gpios.length !== 1 && pp.gpios.length !== 3) warn = 'Use 1 pin or 3 pins (R,G,B)';
      else if (!['strip', 'rgb'].includes(d.type) && pp.gpios.length > 1) warn = 'Only the first pin is used';
      pp.gpios.forEach((g) => { if (used.has(g)) warn = warn || 'GPIO' + g + ' also used by ' + used.get(g); else used.set(g, d.name); });
      rows.push('<div class="pin-row ' + (warn ? 'warn' : '') + '"><span class="pr-ic" style="color:' + devColor(d) + '">' + icon(devIcon(d)) + '</span><b>' + esc(d.name) + '</b>' +
        '<span class="pin-tag">' + (d.pin ? esc(d.pin) : '—') + '</span>' + (pp.gpios.length && !pp.err ? '<small>GPIO ' + pp.gpios.join(' · ') + (pp.inv ? ' · active-low' : '') + '</small>' : '') +
        (warn ? '<em>' + icon('info') + esc(warn) + '</em>' : '') + '</div>');
    });
    return rows.length ? rows.join('') : '<p class="muted" style="margin:4px 0">No devices in this room yet.</p>';
  }
  function nodeCardsHTML() {
    if (!S.rooms.length) return '<div class="card"><p class="muted">Add a room first — each room gets its own controller.</p></div>';
    return S.rooms.map((r, i) => {
      const s = nodeState(r), st = (r.token && N.status[r.token]) || {}, tok = r.token || '';
      const shown = N.reveal.has(r.id);
      const masked = tok ? (shown ? tok : '•'.repeat(Math.max(0, tok.length - 4)) + tok.slice(-4)) : 'generating…';
      const tele = st.seen ? '<div class="tele">' +
        '<div><small>IP address</small><b>' + esc(st.ip || '—') + '</b></div>' +
        '<div><small>Signal</small><b>' + rssiBars(st.rssi) + (st.rssi != null ? esc(st.rssi) + ' dBm' : '—') + '</b></div>' +
        '<div><small>Firmware</small><b>' + esc(st.fw || '—') + '</b></div>' +
        '<div><small>Uptime</small><b>' + fmtUp(st.up) + '</b></div>' +
        '<div><small>Free memory</small><b>' + (st.heap ? Math.round(st.heap / 1024) + ' KB' : '—') + '</b></div>' +
        '<div><small>Last seen</small><b>' + ago(Store.nodes.serverNow() - st.seen) + '</b></div></div>'
        : '<div class="tele-empty">' + icon('cpu') + '<span>' + (s.k === 'demo' ? 'Sign in with Firebase (not demo) to pair a real ESP8266.' : 'Waiting for the ESP8266 of this room. Flash it with its <b>config.h</b> and it will appear here.') + '</span></div>';
      return '<div class="node-card nc-' + s.k + '" style="--i:' + i + '">' +
        '<div class="nc-head"><span class="nc-chip">' + icon('cpu') + '<i></i></span><div class="nc-title"><b>' + esc(r.name) + '</b><small>' + icon(r.icon || 'home') + 'ESP8266 · room node</small></div>' + nodeBadge(r) + '</div>' +
        '<div class="field"><span>' + icon('key') + 'Room key</span><div class="key-row"><code class="key">' + esc(masked) + '</code>' +
        '<button class="icon-btn sm" data-action="node-reveal" data-room="' + r.id + '" aria-label="' + (shown ? 'Hide' : 'Show') + ' key">' + icon(shown ? 'eyeOff' : 'eye') + '</button>' +
        (tok ? '<button class="icon-btn sm" data-action="copy" data-text="' + esc(tok) + '" aria-label="Copy key">' + icon('copy') + '</button>' : '') + '</div></div>' +
        tele + '<div class="group-title">' + icon('bolt') + 'Pins</div><div class="pin-list">' + pinReport(r) + '</div>' +
        '<div class="nc-actions"><button class="btn btn-primary btn-sm" data-action="node-config" data-room="' + r.id + '"' + (tok ? '' : ' disabled') + '>' + icon('download') + '<span>Get config.h</span></button>' +
        '<button class="btn btn-ghost btn-sm" data-action="node-regen" data-room="' + r.id + '"' + (tok ? '' : ' disabled') + '>' + icon('refresh') + '<span>New key</span></button></div></div>';
    }).join('');
  }
  const cStr = (s) => '"' + String(s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, ' ') + '"';
  function configH(r, ssid, pass) {
    const host = String((window.FIREBASE_CONFIG || {}).databaseURL || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
    return '// Lighrus room node — "' + String(r.name).replace(/[\r\n]/g, ' ') + '"\n' +
      '// Put this file next to Lighrus_Node.ino. Keep it private: the Room key controls this room.\n#pragma once\n\n' +
      '#define WIFI_SSID   ' + cStr(ssid) + '\n#define WIFI_PASS   ' + cStr(pass) + '\n\n' +
      '#define DB_HOST     ' + cStr(host) + '\n#define NODE_TOKEN  ' + cStr(r.token) + '\n#define ROOM_NAME   ' + cStr(r.name) + '\n';
  }
  function nodeConfigModal(r) {
    const ssid0 = localStorage.getItem('lighrus_ssid') || '';
    openModal({
      title: 'config.h · ' + r.name, cls: 'modal-wide',
      body: '<p class="muted">Your Wi-Fi details stay in this browser — they are only written into the file you download.</p>' +
        '<div class="form-grid"><label class="field"><span>Wi-Fi name (SSID)</span><input class="input" id="cf-ssid" value="' + esc(ssid0) + '" autocomplete="off" maxlength="32"/></label>' +
        '<label class="field"><span>Wi-Fi password</span><input class="input" id="cf-pass" type="password" autocomplete="new-password" maxlength="64"/></label></div>' +
        '<div class="code-block" id="cf-out"></div>' +
        '<div class="form-actions"><button class="btn btn-ghost" data-cf="copy">' + icon('copy') + '<span>Copy</span></button>' +
        '<button class="btn btn-primary" data-cf="dl">' + icon('download') + '<span>Download config.h</span></button></div>',
      onMount(m) {
        const out = () => configH(r, $('#cf-ssid', m).value, $('#cf-pass', m).value);
        const paint = () => { $('#cf-out', m).textContent = configH(r, $('#cf-ssid', m).value, $('#cf-pass', m).value ? '••••••••' : ''); };
        $$('input', m).forEach((i) => i.addEventListener('input', paint)); paint();
        m.addEventListener('click', async (e) => {
          const b = e.target.closest('[data-cf]'); if (!b) return;
          localStorage.setItem('lighrus_ssid', $('#cf-ssid', m).value);
          if (b.dataset.cf === 'copy') { await copyText(out()); return; }
          const a = document.createElement('a');
          a.href = URL.createObjectURL(new Blob([out()], { type: 'text/plain' })); a.download = 'config.h';
          document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
          toast('config.h downloaded');
        });
      }
    });
  }
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); }
    catch (ex) { const t = document.createElement('textarea'); t.value = text; document.body.appendChild(t); t.select(); document.execCommand('copy'); t.remove(); }
    toast('Copied to clipboard');
  }

  /* =========================================================
     WEATHER — Tunis, live from Open-Meteo (no key needed)
     ========================================================= */
  const WX = { data: null, err: false, loading: false, timer: null };
  const WX_URL = 'https://api.open-meteo.com/v1/forecast?latitude=36.8065&longitude=10.1815&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day' +
    '&daily=temperature_2m_max,temperature_2m_min,sunrise,sunset&timezone=Africa%2FTunis&forecast_days=1';
  function wxMode(c) {
    if (c === 0) return 'clear';
    if (c <= 2) return 'partly';
    if (c === 3) return 'cloudy';
    if (c === 45 || c === 48) return 'fog';
    if (c >= 51 && c <= 57) return 'drizzle';
    if ((c >= 61 && c <= 67) || (c >= 80 && c <= 82)) return 'rain';
    if ((c >= 71 && c <= 77) || c === 85 || c === 86) return 'snow';
    if (c >= 95) return 'storm';
    return 'cloudy';
  }
  const WX_NAMES = { 0: 'Clear sky', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast', 45: 'Foggy', 48: 'Icy fog', 51: 'Light drizzle', 53: 'Drizzle', 55: 'Heavy drizzle',
    56: 'Freezing drizzle', 57: 'Freezing drizzle', 61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 67: 'Freezing rain', 71: 'Light snow', 73: 'Snow', 75: 'Heavy snow',
    77: 'Snow grains', 80: 'Rain showers', 81: 'Rain showers', 82: 'Violent showers', 85: 'Snow showers', 86: 'Snow showers', 95: 'Thunderstorm', 96: 'Storm with hail', 99: 'Storm with hail' };
  const WX_MODE = {
    clear: { day: ['Sunny mode', 'sun', 'focus'], night: ['Starry mode', 'moon', 'relax'] },
    partly: { day: ['Soft-sky mode', 'cloudSun', 'reading'], night: ['Moonlit mode', 'moon', 'relax'] },
    cloudy: { day: ['Grey-sky mode', 'cloud', 'reading'], night: ['Cosy mode', 'cloud', 'relax'] },
    fog: { day: ['Misty mode', 'fog', 'relax'], night: ['Misty mode', 'fog', 'relax'] },
    drizzle: { day: ['Drizzle mode', 'rain', 'relax'], night: ['Drizzle mode', 'rain', 'relax'] },
    rain: { day: ['Rainy mode', 'rain', 'relax'], night: ['Rainy mode', 'rain', 'relax'] },
    snow: { day: ['Snowy mode', 'snow', 'romantic'], night: ['Snowy mode', 'snow', 'romantic'] },
    storm: { day: ['Storm mode', 'storm', 'movie'], night: ['Storm mode', 'storm', 'movie'] }
  };
  const wxInfo = (w) => { const m = wxMode(w.code), x = WX_MODE[m][w.day ? 'day' : 'night']; return { mode: m, label: x[0], icon: x[1], scene: x[2] }; };

  async function loadWeather(force) {
    if (!force) {
      try { const c = JSON.parse(localStorage.getItem('lighrus_wx') || 'null'); if (c && Date.now() - c.t < 600000) { WX.data = c; WX.err = false; paintWeather(); return; } } catch (e) { /* ignore */ }
    }
    WX.loading = true; WX.err = false; paintWeather();
    try {
      const res = await fetch(WX_URL);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const j = await res.json(), c = j.current, d = j.daily;
      WX.data = { t: Date.now(), temp: c.temperature_2m, feels: c.apparent_temperature, hum: c.relative_humidity_2m, wind: c.wind_speed_10m, code: c.weather_code, day: !!c.is_day,
        max: d.temperature_2m_max[0], min: d.temperature_2m_min[0], rise: String(d.sunrise[0]).slice(11, 16), set: String(d.sunset[0]).slice(11, 16) };
      localStorage.setItem('lighrus_wx', JSON.stringify(WX.data));
    } catch (e) { console.warn('weather', e); WX.err = !WX.data; }
    WX.loading = false; paintWeather();
  }
  function wxFX(mode, n) {
    const r = seeded(mode.length * 31 + n);
    const parts = (cls, k, fn) => { let h = ''; for (let i = 0; i < k; i++) h += '<i class="' + cls + '" style="' + fn(i) + '"></i>'; return h; };
    const drops = (k) => parts('drop', k, () => 'left:' + (r() * 100).toFixed(1) + '%;--d:' + (0.6 + r() * 0.5).toFixed(2) + 's;--dl:-' + (r() * 2).toFixed(2) + 's;--h:' + (10 + r() * 14).toFixed(0) + 'px');
    if (mode === 'rain' || mode === 'drizzle') return drops(mode === 'rain' ? n : Math.round(n / 2));
    if (mode === 'storm') return drops(n) + '<b class="flash"></b><b class="bolt"></b>';
    if (mode === 'snow') return parts('flake', n, () => 'left:' + (r() * 100).toFixed(1) + '%;--d:' + (5 + r() * 5).toFixed(1) + 's;--dl:-' + (r() * 8).toFixed(1) + 's;--s:' + (3 + r() * 4).toFixed(0) + 'px');
    if (mode === 'fog') return '<b class="mist m1"></b><b class="mist m2"></b><b class="mist m3"></b>';
    if (mode === 'clear') return '<b class="rays"></b>' + parts('twinkle', 10, () => 'left:' + (r() * 100).toFixed(1) + '%;top:' + (r() * 90).toFixed(1) + '%;--dl:-' + (r() * 4).toFixed(1) + 's');
    return '<b class="puff p1"></b><b class="puff p2"></b><b class="puff p3"></b>';
  }
  function seeded(s) { return () => { s = (s * 9301 + 49297) % 233280; return s / 233280; }; }
  function wxHTML() {
    const w = WX.data;
    if (!w) {
      return '<section class="wx wx-loading" id="wx" aria-live="polite"><div class="wx-main"><div class="wx-orb sk"></div><div class="wx-desc">' +
        (WX.err ? '<span class="wx-loc">' + icon('pin') + 'Tunis, Tunisia</span><h3>Weather is taking a break</h3><button class="btn btn-ghost btn-sm" data-action="wx-retry">' + icon('refresh') + '<span>Try again</span></button>'
          : '<span class="sk sk-line"></span><span class="sk sk-line w2"></span>') + '</div></div></section>';
    }
    const x = wxInfo(w), sc = SCENES.find((s) => s.id === x.scene);
    const stat = (ic, label, val) => '<div class="wx-stat">' + icon(ic) + '<span><small>' + label + '</small><b>' + val + '</b></span></div>';
    return '<section class="wx wx-' + x.mode + (w.day ? ' is-day' : ' is-night') + '" id="wx" aria-live="polite">' +
      '<div class="wx-fx" aria-hidden="true">' + wxFX(x.mode, 26) + '</div>' +
      '<div class="wx-main"><div class="wx-orb">' + icon(x.icon) + '</div>' +
      '<div class="wx-temp"><b>' + Math.round(w.temp) + '</b><sup>°C</sup></div>' +
      '<div class="wx-desc"><span class="wx-loc">' + icon('pin') + 'Tunis, Tunisia<span class="wx-mode">' + icon('sparkles') + esc(x.label) + '</span></span>' +
      '<h3>' + esc(WX_NAMES[w.code] || 'Weather') + '</h3><small>Feels like ' + Math.round(w.feels) + '°C · H ' + Math.round(w.max) + '° · L ' + Math.round(w.min) + '°</small></div></div>' +
      '<div class="wx-side"><div class="wx-stats">' + stat('drop', 'Humidity', Math.round(w.hum) + '%') + stat('wind', 'Wind', Math.round(w.wind) + ' km/h') +
      stat('sunrise', 'Sunrise', esc(w.rise)) + stat('sunset', 'Sunset', esc(w.set)) + '</div>' +
      '<button class="wx-match" data-action="scene" data-scene="' + sc.id + '" style="--g:' + sc.g + ';--sh:' + sc.sh + '">' + icon(sc.icon) + '<span>Match the weather · <b>' + sc.name + '</b></span></button></div></section>';
  }
  function heroWxHTML() {
    const w = WX.data; if (!w) return '';
    const m = wxMode(w.code);
    return ['rain', 'drizzle', 'storm', 'snow', 'fog'].includes(m) ? wxFX(m, 34) : '';
  }
  function paintWeather() {
    const el = $('#wx'); if (el) el.outerHTML = wxHTML();
    const hw = $('#hero-wx'); if (hw) { hw.className = 'hero-wx ' + (WX.data ? 'wx-' + wxMode(WX.data.code) : ''); hw.innerHTML = heroWxHTML(); }
  }

  /* =========================================================
     HOME
     ========================================================= */
  const bright = (d) => (d.brightness != null ? d.brightness : 100);
  function counts() {
    const total = S.devices.length, on = S.devices.filter((d) => d.on).length;
    return { total, on, pct: total ? Math.round((on / total) * 100) : 0 };
  }
  function tipHTML() {
    const { total, on } = counts();
    const lightsOn = S.devices.filter((d) => d.on && isLight(d)).length;
    const h = new Date().getHours();
    const roomsLit = new Set(S.devices.filter((d) => d.on).map((d) => d.roomId)).size;
    let ic = 'bulb', tip;
    if (!total) { ic = 'sparkles'; tip = 'Add your first device and watch this little house light up.'; }
    else if (!on) { ic = 'leaf'; tip = h >= 18 || h < 5 ? 'Evening is here — set a warm mood below.' : 'Everything is resting. Pick a mood below.'; }
    else if ((h >= 23 || h < 5) && lightsOn) { ic = 'moon'; tip = 'It\'s late — ' + lightsOn + ' light' + (lightsOn > 1 ? 's are' : ' is') + ' still glowing. Night mode?'; }
    else tip = on + ' of ' + total + ' devices glowing in ' + roomsLit + ' room' + (roomsLit > 1 ? 's' : '') + '.';
    return icon(ic) + '<span>' + esc(tip) + '</span>';
  }
  function heroChips() {
    const { on } = counts();
    const pw = on ? { id: 'all-off', name: 'All off', icon: 'power' } : { id: 'all-on', name: 'All on', icon: 'power' };
    return '<button class="s-chip primary" id="hero-power" data-action="scene" data-scene="' + pw.id + '">' + icon(pw.icon) + '<span>' + pw.name + '</span></button>' +
      ['relax', 'movie', 'romantic', 'night'].map((id) => { const s = SCENES.find((x) => x.id === id);
        return '<button class="s-chip" data-action="scene" data-scene="' + s.id + '">' + icon(s.icon) + '<span>' + s.name + '</span></button>'; }).join('');
  }

  function pageHome() {
    const now = new Date(), { total, on, pct } = counts();
    const name = ((S.profile && S.profile.displayName) || '').split(' ')[0];
    const ph = phaseOf(now.getHours());
    const date = now.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
    return '<section class="hero sky sky-' + ph + '" id="home-hero">' + skyLayers(now, false) +
      '<div class="hero-wx ' + (WX.data ? 'wx-' + wxMode(WX.data.code) : '') + '" id="hero-wx" aria-hidden="true">' + heroWxHTML() + '</div>' +
      '<div class="hero-content"><div><div class="eyebrow">' + icon(ph === 'night' ? 'moon' : ph === 'day' ? 'sun' : 'sunrise') + '<span>' + esc(date) + '</span></div>' +
      '<h1>' + greeting() + (name ? ',<br><em>' + esc(name) + '</em>' : '') + '</h1>' +
      '<p class="hero-tip" id="hero-tip">' + tipHTML() + '</p></div>' +
      '<div class="scene-chips" id="hero-chips">' + heroChips() + '</div></div>' +
      '<div class="hero-side"><div class="clock" id="clock">' + now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + '</div>' +
      '<div class="ring-wrap" title="' + pct + '% of devices on"><div class="ring" id="ring" style="--p:' + pct + '"></div><div class="ring-txt"><b id="ring-n">' + on + '</b><small id="ring-of">of ' + total + ' on</small></div></div></div></section>' +
      wxHTML() +
      '<div class="sec-head"><h2>' + esc((S.profile && S.profile.homeName) || 'My Home') + '</h2>' +
      '<button class="btn btn-ghost btn-sm" data-action="add-device">' + icon('plus') + '<span>Device</span></button></div>' +
      '<div class="room-strip" id="room-strip">' + roomStripHTML() + '</div>' +
      '<div class="sec-head"><h2>Devices <small id="dev-count">' + filteredDevices().length + '</small></h2>' +
      '<div class="search">' + icon('search') + '<input class="input" id="dev-search" type="search" placeholder="Find a light…" value="' + esc(S.search) + '" aria-label="Search devices"/></div></div>' +
      '<div id="dev-grid">' + deviceGridHTML() + '</div>';
  }

  function roomStripHTML() {
    const tile = (id, ic, name, devs) => {
      const lit = devs.filter((d) => d.on), cols = lit.map(devColor);
      const style = cols.length ? '--g1:' + cols[0] + ';--g2:' + (cols[1] || cols[0]) : '';
      return '<button class="rtile ' + (S.roomFilter === id ? 'active' : '') + '" data-action="filter" data-room="' + id + '" style="' + style + '">' +
        (lit.length ? '<span class="lit-dot"></span>' : '') + '<span class="rt-ic">' + icon(ic) + '</span>' +
        '<span><b>' + esc(name) + '</b><small>' + (devs.length ? lit.length + ' / ' + devs.length + ' on' : 'Empty') + '</small></span></button>';
    };
    return tile('all', 'grid', 'Everything', S.devices) + S.rooms.map((r) => tile(r.id, r.icon || 'home', r.name, S.devices.filter((d) => d.roomId === r.id))).join('');
  }

  /* Patch the home page in place: no hero re-render, no flashing. */
  function updateHome() {
    const hero = $('#home-hero'); if (!hero) return false;
    const { total, on, pct } = counts();
    $('#ring').style.setProperty('--p', pct);
    $('#ring').parentElement.title = pct + '% of devices on';
    $('#ring-n').textContent = on;
    $('#ring-of').textContent = 'of ' + total + ' on';
    $('#hero-tip').innerHTML = tipHTML();
    $('#hero-chips').innerHTML = heroChips();
    paintWindows(hero);
    const strip = $('#room-strip'), sl = strip.scrollLeft;
    strip.innerHTML = roomStripHTML(); strip.scrollLeft = sl;
    const act = document.activeElement;
    const key = act && act.dataset && act.dataset.id && $('#dev-grid').contains(act) ? '[data-action="' + act.dataset.action + '"][data-id="' + act.dataset.id + '"]' : null;
    $('#dev-grid').innerHTML = deviceGridHTML();
    $('#dev-count').textContent = filteredDevices().length;
    if (key) { const el = $(key, $('#dev-grid')); if (el) el.focus(); }
    return true;
  }

  /* ---------- device cards ---------- */
  const DEV_RULES = [
    [/(ceiling|plafon)/, 'ceiling', 1], [/(desk|reading|lecture|chevet)/, 'desk', 1], [/(chandelier|lustre)/, 'chandelier', 1], [/spot/, 'spot', 1],
    [/\b(tv|télé|tele|television)\b/, 'tv'], [/(speaker|enceinte|music|musique|sonos)/, 'speaker'], [/(\bac\b|clim|air ?con|cooler)/, 'snow'],
    [/(heat|radiat|chauff|boiler|fireplace|chemin)/, 'flame'], [/(blind|curtain|volet|rideau|shutter|store)/, 'blinds'], [/(coffee|café|cafe|espresso)/, 'coffee'],
    [/(wash|lave|dryer|sèche)/, 'washer'], [/(pump|water|sprinkl|arros|pompe)/, 'drop'], [/(camera|caméra|\bcam\b)/, 'camera'],
    [/(lock|serrure|gate|portail|garage door)/, 'lock'], [/(console|game|jeu|playstation|xbox)/, 'gamepad'], [/(plant|aquarium)/, 'plant']
  ];
  function guessDeviceIcon(d) {
    const n = (d.name || '').toLowerCase(), light = isLight(d);
    const m = DEV_RULES.find((r) => (!light || r[2]) && r[0].test(n));
    return m ? m[1] : '';
  }
  const devIcon = (d) => d.icon || guessDeviceIcon(d) || typeOf(d).icon;

  function stateText(d) {
    if (!d.on) return 'Off';
    return typeOf(d).dimmable ? bright(d) + '%' : 'On';
  }
  const stateLabel = (d) => (d.type === 'fan' ? 'speed' : typeOf(d).dimmable ? 'brightness' : 'power');
  function cardVars(d) {
    const t = typeOf(d), b = bright(d);
    const glow = d.on ? (t.dimmable ? 0.35 + (b / 100) * 0.65 : 1) : 0;
    return '--c:' + devColor(d) + ';--glow:' + glow.toFixed(2) + ';--spin:' + (2.2 - (b / 100) * 1.9).toFixed(2) + 's';
  }
  function swatchesHTML(d, cls, max) {
    return '<div class="swatches ' + (cls || '') + '">' + CATALOG.swatches.slice(0, max || 99).map((s) =>
      '<button class="sw ' + (s.toLowerCase() === (d.color || '').toLowerCase() ? 'active' : '') + '" style="background:' + s + '" data-action="swatch" data-id="' + d.id + '" data-color="' + s + '" aria-label="Color ' + s + '"></button>').join('') +
      '<label class="sw-custom" title="Custom color"><input type="color" class="dev-color" data-id="' + d.id + '" value="' + esc(d.color || '#8b5cf6') + '" aria-label="Custom color"/></label></div>';
  }

  function deviceCard(d, i) {
    const t = typeOf(d), room = roomById(d.roomId), c = devColor(d), b = bright(d);
    let ctrl = '';
    if (t.dimmable) {
      ctrl += '<input type="range" class="range dev-range" min="1" max="100" value="' + b + '" data-id="' + d.id + '" style="--pv:' + b + '%" aria-label="' + (d.type === 'fan' ? 'Speed' : 'Brightness') + ' of ' + esc(d.name) + '"/>';
    }
    if (t.color) ctrl += swatchesHTML(d, '', 7);
    return '<article class="dcard t-' + d.type + (d.on ? ' on' : '') + (S.justToggled === d.id ? ' pop' : '') + '" data-card="' + d.id + '" data-action="open-device" data-id="' + d.id +
      '" style="' + cardVars(d) + ';--i:' + Math.min(i, 12) + '" tabindex="0" aria-label="' + esc(d.name) + ' — open controls">' +
      '<div class="dc-top"><button class="orb ' + (isLightColor(c) ? 'light-c' : '') + '" data-action="toggle" data-id="' + d.id + '" aria-pressed="' + !!d.on + '" aria-label="Toggle ' + esc(d.name) + '">' + icon(devIcon(d)) + '</button>' +
      '<button class="pwr" data-action="toggle" data-id="' + d.id + '" aria-label="Power ' + esc(d.name) + '">' + icon('power') + '</button></div>' +
      '<div class="dc-info"><b title="' + esc(d.name) + '">' + esc(d.name) + '</b><small>' + icon(room ? room.icon || 'home' : 'home') + (room ? esc(room.name) : '—') +
      (d.pin ? ' <span class="pin-tag">' + esc(d.pin) + '</span>' : '') + '</small></div>' +
      '<div class="dc-val"><span class="big">' + stateText(d) + '</span><span class="lbl">' + stateLabel(d) + '</span></div>' +
      (ctrl ? '<div class="dc-ctrl">' + ctrl + '</div>' : '') + '</article>';
  }

  function filteredDevices() {
    const q = S.search.trim().toLowerCase();
    return S.devices.filter((d) => (S.roomFilter === 'all' || d.roomId === S.roomFilter) &&
      (!q || d.name.toLowerCase().includes(q) || typeOf(d).label.toLowerCase().includes(q) || ((roomById(d.roomId) || {}).name || '').toLowerCase().includes(q)));
  }

  function deviceGridHTML() {
    const list = filteredDevices();
    if (!S.devices.length) {
      return '<div class="empty"><div class="e-ic">' + icon('bulb') + '</div><h3>No devices yet</h3><p class="muted">Add your first lamp, LED strip or relay.</p>' +
        '<button class="btn btn-primary" data-action="add-device">' + icon('plus') + '<span>Add device</span></button></div>';
    }
    if (!list.length) return '<div class="empty"><div class="e-ic">' + icon('search') + '</div><h3>Nothing here</h3><p class="muted">No device matches this filter.</p>' +
      (S.roomFilter !== 'all' ? '<button class="btn btn-ghost" data-action="add-device" data-room="' + S.roomFilter + '">' + icon('plus') + '<span>Add a device to this room</span></button>' : '') + '</div>';
    return '<div class="device-grid">' + list.map(deviceCard).join('') + '</div>';
  }

  /* Live update of a card while dragging (no re-render) */
  function syncColorInput(root, d) {
    const inp = $('.dev-color', root);
    if (inp && d.color && document.activeElement !== inp && inp.value.toLowerCase() !== d.color.toLowerCase()) inp.value = d.color;
  }

  function liveCard(d) {
    const card = $('[data-card="' + d.id + '"]');
    if (card) {
      const c = devColor(d), b = bright(d);
      card.classList.toggle('on', !!d.on);
      card.setAttribute('style', cardVars(d) + ';--i:' + (card.style.getPropertyValue('--i') || 0));
      $('.big', card).textContent = stateText(d);
      const rg = $('.dev-range', card); if (rg) { rg.style.setProperty('--pv', b + '%'); if (+rg.value !== b) rg.value = b; }
      $('.orb', card).classList.toggle('light-c', isLightColor(c));
      $$('.sw', card).forEach((s) => s.classList.toggle('active', s.dataset.color.toLowerCase() === (d.color || '').toLowerCase()));
      syncColorInput(card, d);
    }
    const hero = $('#home-hero');
    if (hero) {
      const { total, on, pct } = counts();
      $('#ring').style.setProperty('--p', pct); $('#ring-n').textContent = on; $('#ring-of').textContent = 'of ' + total + ' on';
      paintWindows(hero);
    }
    updateAmbient();
    liveSheet(d);
  }

  /* =========================================================
     DEVICE SHEET (vertical slider + color wheel)
     ========================================================= */
  let sheetId = null, sheetClose = null;
  function openDevice(id) {
    const d = devById(id); if (!d) return;
    const t = typeOf(d), room = roomById(d.roomId), b = bright(d);
    sheetId = id;
    const body = '<div class="ds t-' + d.type + (d.on ? ' on' : '') + '" id="ds" style="' + cardVars(d) + '">' +
      '<div class="ds-hero"><button class="orb" data-action="toggle" data-id="' + d.id + '" aria-label="Toggle">' + icon(devIcon(d)) + '</button>' +
      '<div><h4>' + esc(d.name) + '</h4><small>' + icon(room ? room.icon || 'home' : 'home') + (room ? esc(room.name) : '') + ' · ' + t.label + (d.pin ? ' · pin ' + esc(d.pin) : '') + '</small></div></div>' +
      ((t.dimmable || t.color) ? '<div class="ds-ctrls">' +
        (t.dimmable ? '<div class="vslider ' + (d.on ? '' : 'off') + '" tabindex="0" role="slider" aria-valuemin="1" aria-valuemax="100" aria-valuenow="' + b + '" aria-label="' + (d.type === 'fan' ? 'Speed' : 'Brightness') + '" style="--v:' + b + '">' +
          '<div class="vfill"></div><div class="vval">' + b + '%</div><div class="vic">' + icon(d.type === 'fan' ? 'fan' : 'sun') + '</div></div>' : '') +
        (t.color ? '<div class="wheel" aria-label="Color wheel"><div class="knob"></div></div>' : '') + '</div>' : '') +
      (t.color ? swatchesHTML(d, 'ds-sw') : '') +
      '<div class="ds-actions"><button class="btn ds-power ' + (d.on ? 'on' : 'btn-ghost') + '" data-action="toggle" data-id="' + d.id + '">' + icon('power') + '<span>' + (d.on ? 'Turn off' : 'Turn on') + '</span></button>' +
      '<button class="btn btn-ghost" data-action="edit-device" data-id="' + d.id + '">' + icon('edit') + '<span>Edit</span></button></div></div>';

    sheetClose = openModal({
      title: d.on ? 'Glowing now' : 'Resting', cls: 'sheet', body,
      onClose() { sheetId = null; sheetClose = null; },
      onMount(m) {
        const vs = $('.vslider', m), wh = $('.wheel', m);
        const setB = (v) => { const dv = devById(id); if (!dv) return; patchDevice(id, { brightness: v, on: true }, 150); liveCard(dv); };
        if (vs) {
          const fromY = (y) => { const r = vs.getBoundingClientRect(); setB(Math.round(Math.max(1, Math.min(100, (1 - (y - r.top) / r.height) * 100)))); };
          vs.addEventListener('pointerdown', (e) => { vs.setPointerCapture(e.pointerId); S.interacting = true; fromY(e.clientY); });
          vs.addEventListener('pointermove', (e) => { if (vs.hasPointerCapture(e.pointerId)) fromY(e.clientY); });
          vs.addEventListener('keydown', (e) => {
            const step = { ArrowUp: 5, ArrowRight: 5, ArrowDown: -5, ArrowLeft: -5, PageUp: 20, PageDown: -20 }[e.key];
            if (!step) return; e.preventDefault();
            setB(Math.max(1, Math.min(100, bright(devById(id)) + step))); refresh();
          });
        }
        if (wh) {
          const pick = (e) => {
            const r = wh.getBoundingClientRect(), dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2);
            const hue = (Math.atan2(dx, -dy) * 180 / Math.PI + 360) % 360, s = Math.min(1, Math.hypot(dx, dy) / (r.width / 2));
            const dv = devById(id); if (!dv) return;
            patchDevice(id, { color: hslToHex(hue, 100, 100 - 50 * s), on: true }, 150); liveCard(dv);
          };
          wh.addEventListener('pointerdown', (e) => { wh.setPointerCapture(e.pointerId); S.interacting = true; pick(e); });
          wh.addEventListener('pointermove', (e) => { if (wh.hasPointerCapture(e.pointerId)) pick(e); });
        }
        liveSheet(devById(id));
      }
    });
  }

  function liveSheet(d) {
    if (!d || sheetId !== d.id) return;
    const ds = $('#ds'); if (!ds) return;
    const b = bright(d);
    ds.classList.toggle('on', !!d.on);
    ds.setAttribute('style', cardVars(d));
    $('.ds-hero .orb', ds).classList.toggle('light-c', isLightColor(devColor(d)));
    const head = ds.closest('.modal') && $('.modal-head h3', ds.closest('.modal')); if (head) head.textContent = d.on ? 'Glowing now' : 'Resting';
    const vs = $('.vslider', ds);
    if (vs) { vs.style.setProperty('--v', b); vs.classList.toggle('off', !d.on); vs.setAttribute('aria-valuenow', b); $('.vval', vs).textContent = b + '%'; }
    const knob = $('.wheel .knob', ds);
    if (knob) {
      const hsl = hexToHsl(d.color || '#ffffff'), s = hsl.s < 0.05 ? 0 : Math.max(0, Math.min(1, (1 - hsl.l) * 2));
      const rad = hsl.h * Math.PI / 180;
      knob.style.left = (50 + Math.sin(rad) * s * 50) + '%';
      knob.style.top = (50 - Math.cos(rad) * s * 50) + '%';
    }
    $$('.sw', ds).forEach((s) => s.classList.toggle('active', s.dataset.color.toLowerCase() === (d.color || '').toLowerCase()));
    syncColorInput(ds, d);
    const pw = $('.ds-power', ds);
    pw.classList.toggle('on', !!d.on); pw.classList.toggle('btn-ghost', !d.on);
    $('span', pw).textContent = d.on ? 'Turn off' : 'Turn on';
  }

  /* =========================================================
     ROOMS
     ========================================================= */
  function pageRooms() {
    if (!S.rooms.length) {
      return '<div class="empty"><div class="e-ic">' + icon('home') + '</div><h3>No rooms yet</h3><p class="muted">Create a room to organise your devices.</p>' +
        '<button class="btn btn-primary" data-action="add-room">' + icon('plus') + '<span>Add room</span></button></div>';
    }
    return '<div class="room-grid">' + S.rooms.map((r, i) => {
      const devs = S.devices.filter((d) => d.roomId === r.id);
      const lit = devs.filter((d) => d.on), cols = lit.map(devColor);
      const style = '--i:' + i + (cols.length ? ';--g1:' + cols[0] + ';--g2:' + (cols[1] || cols[0]) : '');
      return '<div class="room-card ' + (lit.length ? 'active-room' : '') + '" role="button" tabindex="0" data-action="open-room" data-room="' + r.id + '" style="' + style + '">' +
        '<div class="r-top"><div class="r-ic">' + icon(r.icon || 'home') + '</div>' +
        (devs.length ? '<label class="switch" title="Toggle whole room"><input type="checkbox" class="room-switch" data-room="' + r.id + '" ' + (lit.length ? 'checked' : '') + ' aria-label="Toggle ' + esc(r.name) + '"/><span></span></label>' : '') + '</div>' +
        '<div><h3>' + esc(r.name) + '</h3><small>' + (devs.length ? (lit.length ? lit.length + ' of ' + devs.length + ' glowing' : 'All ' + devs.length + ' resting') : 'No devices yet') + '</small>' + nodeBadge(r) + '</div>' +
        (devs.length ? '<div class="minis">' + devs.map((d) => '<button class="mini ' + (d.on ? 'on' : '') + '" style="--c:' + devColor(d) + '" data-action="toggle" data-id="' + d.id + '" title="' + esc(d.name) + '" aria-label="Toggle ' + esc(d.name) + '">' + icon(devIcon(d)) + '</button>').join('') + '</div>' : '') +
        '<div class="room-foot"><span class="link">Open room</span><button class="icon-btn sm" data-action="edit-room" data-room="' + r.id + '" aria-label="Edit room">' + icon('edit') + '</button></div></div>';
    }).join('') +
      '<button class="room-card add-tile" data-action="add-room" style="--i:' + S.rooms.length + '"><span class="r-ic">' + icon('plus') + '</span><span>Add a room</span></button></div>';
  }

  /* =========================================================
     SCENES
     ========================================================= */
  const lights = (d) => ['lamp', 'strip', 'rgb'].includes(d.type);
  const colorDev = (d) => typeOf(d).color;
  const warm = (b, c) => (d) => (lights(d) ? Object.assign({ on: true, brightness: b }, colorDev(d) ? { color: c } : {}) : null);
  const SCENES = [
    { id: 'all-on', name: 'All on', desc: 'Wake every device at once', icon: 'bolt', g: 'linear-gradient(140deg,#15803d,#2dd4bf)', sh: '#14b8a6', w: ['#2dd4bf', '#a3e635'], apply: () => ({ on: true }) },
    { id: 'relax', name: 'Relax', desc: 'Soft amber glow to unwind', icon: 'leaf', g: 'linear-gradient(140deg,#b45f2e,#f5b971)', sh: '#e08a4a', w: ['#ffb36b', '#f5b971'], apply: warm(50, '#ff9f45') },
    { id: 'movie', name: 'Movie', desc: 'Ambient glow behind the screen', icon: 'movie', g: 'linear-gradient(140deg,#14213d,#3b5bdb 65%,#7c5cf0)', sh: '#4c5fe0', w: ['#5e5ce6', '#3b5bdb'],
      apply: (d) => (colorDev(d) ? { on: true, brightness: 30, color: '#5e5ce6' } : ['lamp', 'led'].includes(d.type) ? { on: false } : null) },
    { id: 'romantic', name: 'Romantic', desc: 'Low, rosy candle-light', icon: 'heart', g: 'linear-gradient(140deg,#9d174d,#ff6b9a)', sh: '#e8487f', w: ['#ff2d55', '#ff8fb1'],
      apply: (d) => (colorDev(d) ? { on: true, brightness: 25, color: '#ff2d55' } : d.type === 'lamp' ? { on: true, brightness: 20 } : null) },
    { id: 'reading', name: 'Reading', desc: 'Crisp warm white for books', icon: 'books', g: 'linear-gradient(140deg,#7c5a2c,#e9c98b)', sh: '#c9a463', w: ['#ffe2b0', '#f5d08b'], apply: warm(85, '#ffe2b0') },
    { id: 'night', name: 'Night', desc: 'Dim warm path lights, the rest asleep', icon: 'moon', g: 'linear-gradient(140deg,#1e1b4b,#6d4bd8)', sh: '#6d4bd8', w: ['#6d4bd8', '#ff9500'],
      apply: (d) => (lights(d) ? Object.assign({ on: true, brightness: 15 }, colorDev(d) ? { color: '#ff9500' } : {}) : { on: false }) },
    { id: 'party', name: 'Party', desc: 'Vivid colors everywhere', icon: 'party', g: 'linear-gradient(140deg,#d6246e,#f77737 60%,#fcaf45)', sh: '#f0545a', w: ['#ff2d55', '#ffcc00'],
      apply: (d) => (colorDev(d) ? { on: true, brightness: 100, color: CATALOG.swatches[Math.floor(Math.random() * 9)] } : isLight(d) ? { on: true, brightness: 100 } : null) },
    { id: 'focus', name: 'Focus', desc: 'Bright, cool white for work', icon: 'sun', g: 'linear-gradient(140deg,#0e7490,#38bdf8)', sh: '#0ea5e9', w: ['#e0f2fe', '#38bdf8'], apply: warm(100, '#ffffff') },
    { id: 'wake', name: 'Wake up', desc: 'Golden morning light', icon: 'sunrise', g: 'linear-gradient(140deg,#ea580c,#fcd34d)', sh: '#f59e0b', w: ['#ffcc00', '#ff9500'], apply: warm(60, '#ffcc00') },
    { id: 'all-off', name: 'All off', desc: 'Leaving home? Rest everything', icon: 'power', g: 'linear-gradient(140deg,#3a3550,#16131f)', sh: '#16131f', w: ['#8b7cf6', '#2b2640'], apply: () => ({ on: false }) }
  ];

  function playWash(sc, ev) {
    const w = $('#wash');
    const W0 = window.innerWidth, H0 = window.innerHeight;
    const x = ev && ev.clientX ? ev.clientX : W0 / 2, y = ev && ev.clientY ? ev.clientY : H0 / 2;
    w.style.setProperty('--wc1', sc.w[0]); w.style.setProperty('--wc2', sc.w[1]);
    w.style.setProperty('--wx', ((x + 0.2 * W0) / (1.4 * W0) * 100).toFixed(1) + '%');
    w.style.setProperty('--wy', ((y + 0.2 * H0) / (1.4 * H0) * 100).toFixed(1) + '%');
    w.classList.remove('go'); void w.offsetWidth; w.classList.add('go');
  }

  function applyScene(id, roomId, ev) {
    const sc = SCENES.find((s) => s.id === id); if (!sc) return;
    const targets = S.devices.filter((d) => !roomId || roomId === 'all' || d.roomId === roomId);
    const list = targets.map((d) => ({ id: d.id, patch: sc.apply(d) })).filter((x) => x.patch);
    if (!list.length) { toast('No matching devices for this mood', 'err'); return; }
    playWash(sc, ev); haptic();
    patchMany(list);
    toast(sc.name + ' mood set');
  }

  function pageScenes() {
    return '<div class="chips">' +
      '<button class="f-chip ' + (S.sceneRoom === 'all' ? 'active' : '') + '" data-action="scene-room" data-room="all">' + icon('home') + 'Whole home</button>' +
      S.rooms.map((r) => '<button class="f-chip ' + (S.sceneRoom === r.id ? 'active' : '') + '" data-action="scene-room" data-room="' + r.id + '">' + icon(r.icon || 'home') + esc(r.name) + '</button>').join('') +
      '</div><div class="scene-grid">' + SCENES.map((s, i) =>
        '<button class="scene" style="--g:' + s.g + ';--sh:' + s.sh + ';--i:' + i + '" data-action="scene" data-scene="' + s.id + '" data-room="' + S.sceneRoom + '">' +
        '<span class="s-ic">' + icon(s.icon) + '</span><div><b>' + s.name + '</b><small>' + s.desc + '</small></div><span class="s-go">' + icon('chevronRight') + '</span></button>').join('') + '</div>';
  }

  /* =========================================================
     SETTINGS
     ========================================================= */
  const SET_TABS = [
    { id: 'home', label: 'Home & profile', icon: 'user' },
    { id: 'devices', label: 'Rooms & devices', icon: 'bulb' },
    { id: 'appearance', label: 'Appearance', icon: 'sun' },
    { id: 'account', label: 'Account', icon: 'lock' },
    { id: 'integration', label: 'Hardware', icon: 'cpu' },
    { id: 'data', label: 'Backup & data', icon: 'download' }
  ];

  function pageSettings() {
    const p = S.profile || {};
    let panel = '';
    if (S.setTab === 'home') {
      panel = '<div class="card"><h3>Home & profile</h3><p class="muted">How your home and you appear in the app.</p>' +
        '<div class="form-grid"><label class="field"><span>Home name</span><input class="input" id="set-home" value="' + esc(p.homeName || '') + '" maxlength="40"/></label>' +
        '<label class="field"><span>Your name</span><input class="input" id="set-name" value="' + esc(p.displayName || '') + '" maxlength="40"/></label></div>' +
        '<div class="form-actions"><button class="btn btn-primary" data-action="save-profile"><span>Save</span></button></div></div>' +
        '<div class="card"><h3>Setup wizard</h3><p class="muted">Walk through the guided setup again to restructure rooms and devices. Device states are kept.</p>' +
        '<div class="form-actions" style="justify-content:flex-start;margin:0"><button class="btn btn-ghost" data-action="rerun-wizard">' + icon('wand') + '<span>Open setup wizard</span></button></div></div>';
    }
    if (S.setTab === 'devices') {
      panel = '<div class="card"><div class="row-between" style="margin-bottom:6px;flex-wrap:wrap"><h3>Rooms & devices</h3><div style="display:flex;gap:8px;flex-wrap:wrap">' +
        '<button class="btn btn-ghost btn-sm" data-action="add-room">' + icon('plus') + '<span>Room</span></button>' +
        '<button class="btn btn-primary btn-sm" data-action="add-device">' + icon('plus') + '<span>Device</span></button></div></div>' +
        '<p class="muted">Rename, move or remove anything. Changes sync instantly.</p>' +
        (S.rooms.length ? S.rooms.map((r) => {
          const devs = S.devices.filter((d) => d.roomId === r.id);
          return '<div class="group-title">' + icon(r.icon || 'home') + esc(r.name) + '<span style="flex:1"></span>' +
            '<button class="icon-btn sm" data-action="edit-room" data-room="' + r.id + '" aria-label="Edit room">' + icon('edit') + '</button>' +
            '<button class="icon-btn sm" data-action="add-device" data-room="' + r.id + '" aria-label="Add device to room">' + icon('plus') + '</button></div>' +
            '<div class="list">' + (devs.length ? devs.map((d) =>
              '<div class="list-row"><div class="l-ic" style="color:' + devColor(d) + '">' + icon(devIcon(d)) + '</div><div class="l-txt"><b>' + esc(d.name) + '</b>' +
              '<small>' + typeOf(d).label + (d.pin ? ' · pin ' + esc(d.pin) : '') + '</small></div><div class="l-act">' +
              '<button class="icon-btn sm" data-action="edit-device" data-id="' + d.id + '" aria-label="Edit">' + icon('edit') + '</button>' +
              '<button class="icon-btn sm danger" data-action="delete-device" data-id="' + d.id + '" aria-label="Delete">' + icon('trash') + '</button></div></div>').join('')
              : '<div class="list-row"><span class="muted" style="font-size:13.5px">No devices in this room.</span></div>') + '</div>';
        }).join('') : '<p class="muted">No rooms yet.</p>') + '</div>';
    }
    if (S.setTab === 'appearance') {
      const tp = themePref();
      const opt = (id, label, cls) => '<button class="theme-opt ' + (tp === id ? 'active' : '') + '" data-action="set-theme" data-theme="' + id + '"><div class="prev ' + cls + '"><i></i><span></span></div>' + label + '</button>';
      panel = '<div class="card"><h3>Theme</h3><p class="muted">Choose light, dark, or follow your device.</p><div class="theme-opts">' +
        opt('light', 'Light', 'l') + opt('dark', 'Dark', 'd') + opt('system', 'System', 's') + '</div></div>';
    }
    if (S.setTab === 'account') {
      panel = '<div class="card"><h3>Account</h3><p class="muted">Signed in as <b>' + esc(S.user.email) + '</b>' + (Store.mode === 'demo' ? ' (demo mode)' : '') + '</p>' +
        '<div class="form-grid"><label class="field"><span>Current password</span><input class="input" type="password" id="pw-cur" autocomplete="current-password"/></label>' +
        '<label class="field"><span>New password</span><input class="input" type="password" id="pw-new" autocomplete="new-password" minlength="6"/></label></div>' +
        '<div class="form-actions"><button class="btn btn-ghost" data-action="change-pw"><span>Change password</span></button></div></div>' +
        '<div class="card"><h3>Sign out</h3><p class="muted">You can sign in again anytime from any device.</p><button class="btn btn-danger" data-action="signout">' + icon('logout') + '<span>Sign out</span></button></div>';
    }
    if (S.setTab === 'integration') {
      panel = '<div class="card hw-intro"><div class="hw-flow" aria-hidden="true"><span class="hf-node">' + icon('phone') + '<small>This app</small></span><span class="hf-line"><i></i></span>' +
        '<span class="hf-node fire">' + icon('flame') + '<small>Firebase</small></span><span class="hf-line"><i></i></span><span class="hf-node chip">' + icon('cpu') + '<small>ESP8266</small></span>' +
        '<span class="hf-line"><i></i></span><span class="hf-node">' + icon('bulb') + '<small>Lights</small></span></div>' +
        '<h3>One little brain per room</h3><p class="muted">Every room has its own <b>ESP8266</b> and a secret <b>Room key</b>. When you tap a light, this app writes the room’s state to Firebase; ' +
        'the room’s ESP8266 hears it within a blink and drives its pins, then reports back “done”.</p>' +
        '<div class="hw-links"><a class="btn btn-ghost btn-sm" href="docs/lighrus-communication-report.html" target="_blank" rel="noopener">' + icon('books') + '<span>How it works (report)</span></a>' +
        '<span class="pin-tag">firmware/Lighrus_Node</span></div></div>' +
        '<div class="node-grid" id="hw-nodes">' + nodeCardsHTML() + '</div>' +
        '<div class="card"><h3>Pin cheat-sheet</h3><p class="muted">Write pins in the device editor like this:</p>' +
        '<div class="code-block">D5          → one pin (GPIO14)\nD1!         → "!" = active-low (most relay boards)\nD5,D6,D7    → RGB strip: red, green, blue\n14          → plain GPIO number\n\n' +
        'NodeMCU  D0=16 D1=5 D2=4 D3=0 D4=2 D5=14 D6=12 D7=13 D8=15\n' +
        'led, relay, plug → on / off      lamp, fan → PWM by brightness\nstrip, rgb       → 3 pins = color, 1 pin = dimmer</div></div>';
    }
    if (S.setTab === 'data') {
      panel = '<div class="card"><h3>Backup</h3><p class="muted">Export your rooms and devices as JSON, or restore from a backup.</p><div style="display:flex;gap:10px;flex-wrap:wrap">' +
        '<button class="btn btn-ghost" data-action="export">' + icon('download') + '<span>Export JSON</span></button>' +
        '<label class="btn btn-ghost" style="cursor:pointer">' + icon('upload') + '<span>Import JSON</span><input type="file" accept="application/json,.json" id="import-file" hidden/></label></div></div>' +
        '<div class="card danger-zone"><h3>Reset home</h3><p class="muted">Delete all rooms and devices and start the setup wizard from scratch. This cannot be undone.</p>' +
        '<button class="btn btn-danger" data-action="reset-home">' + icon('trash') + '<span>Reset home configuration</span></button></div>';
    }
    return '<div class="settings"><nav class="set-nav glass">' + SET_TABS.map((t) =>
      '<button class="' + (S.setTab === t.id ? 'active' : '') + '" data-action="set-tab" data-tab="' + t.id + '">' + icon(t.icon) + t.label + '</button>').join('') +
      '</nav><div class="set-panel">' + panel + '</div></div>';
  }

  /* ---------- room / device editors ---------- */
  function roomModal(room) {
    const r = room || { id: genId(), name: '', icon: 'sofa' };
    let ic = r.icon || 'home';
    openModal({
      title: room ? 'Edit room' : 'New room',
      body: '<label class="field"><span>Room name</span><input class="input" id="m-room-name" value="' + esc(r.name) + '" placeholder="e.g. Living room" maxlength="30"/></label>' +
        '<div class="field"><span>Icon</span><div class="icon-pick">' + CATALOG.roomIcons.map((x) => '<button type="button" data-ic-pick="' + x + '" class="' + (x === ic ? 'active' : '') + '" aria-label="' + x + '">' + icon(x) + '</button>').join('') + '</div></div>' +
        '<div class="form-actions">' + (room ? '<button class="btn btn-danger" data-del style="margin-right:auto">' + icon('trash') + '<span>Delete</span></button>' : '') +
        '<button class="btn btn-ghost" data-close>Cancel</button><button class="btn btn-primary" data-save><span>' + (room ? 'Save' : 'Create room') + '</span></button></div>',
      onMount(m, close) {
        const nameInp = $('#m-room-name', m);
        let iconTouched = !!room;
        $$('[data-ic-pick]', m).forEach((b) => b.addEventListener('click', () => {
          ic = b.dataset.icPick; iconTouched = true;
          $$('[data-ic-pick]', m).forEach((x) => x.classList.toggle('active', x === b));
        }));
        nameInp.addEventListener('input', () => {
          if (iconTouched) return;
          ic = guessRoomIcon(nameInp.value);
          $$('[data-ic-pick]', m).forEach((x) => x.classList.toggle('active', x.dataset.icPick === ic));
        });
        const save = async (ev) => {
          const name = nameInp.value.trim();
          if (!name) { nameInp.focus(); return; }
          setLoading(ev.currentTarget || $('[data-save]', m), true);
          try {
            await Store.upsertRoom(S.user.uid, Object.assign({ id: r.id, name, icon: ic, order: room ? r.order || 0 : S.rooms.length }, room ? {} : { token: genToken() }));
            close(); toast(room ? 'Room updated' : 'Room created');
          } catch (ex) { toast(ex.message, 'err'); setLoading($('[data-save]', m), false); }
        };
        $('[data-save]', m).addEventListener('click', save);
        nameInp.addEventListener('keydown', (e) => { if (e.key === 'Enter') $('[data-save]', m).click(); });
        const del = $('[data-del]', m);
        if (del) del.addEventListener('click', async () => {
          close();
          const n = S.devices.filter((d) => d.roomId === r.id).length;
          if (await confirmDialog('Delete ' + r.name + '?', n ? 'This room and its ' + n + ' device(s) will be removed.' : 'This room will be removed.', 'Delete', true)) {
            await Store.deleteRoom(S.user.uid, r.id);
            if (r.token) Store.nodes.remove(r.token).catch(() => {});
            toast('Room deleted');
          }
        });
      }
    });
  }

  function deviceModal(dev, presetRoom) {
    if (!S.rooms.length) { toast('Create a room first', 'err'); roomModal(); return; }
    const d = dev || { id: genId(), name: '', type: 'lamp', roomId: presetRoom || (S.roomFilter !== 'all' ? S.roomFilter : S.rooms[0].id), pin: '' };
    let type = d.type, dic = d.icon || '';
    openModal({
      title: dev ? 'Edit device' : 'New device',
      body: '<div class="field"><span>Type</span><div class="type-grid">' + Object.keys(T).map((k) =>
        '<button type="button" data-type-pick="' + k + '" class="' + (k === type ? 'active' : '') + '">' + icon(T[k].icon) + T[k].label + '</button>').join('') + '</div></div>' +
        '<label class="field"><span>Name</span><input class="input" id="m-dev-name" value="' + esc(d.name) + '" placeholder="' + T[type].label + '" maxlength="40"/></label>' +
        '<div class="form-grid"><label class="field"><span>Room</span><select class="input" id="m-dev-room">' +
        S.rooms.map((r) => '<option value="' + r.id + '" ' + (r.id === d.roomId ? 'selected' : '') + '>' + esc(r.name) + '</option>').join('') + '</select></label>' +
        '<label class="field"><span>Pin / channel</span><input class="input" id="m-dev-pin" value="' + esc(d.pin || '') + '" placeholder="e.g. D5, D1!, D5,D6,D7" maxlength="12"/></label></div>' +
        '<p class="muted" id="m-type-desc" style="font-size:13px">' + T[type].desc + '</p>' +
        '<div class="field"><span>Icon</span><div class="icon-pick" id="m-dev-icons">' +
        '<button type="button" data-dic="" class="' + (!dic ? 'active' : '') + '" aria-label="Automatic icon" title="Automatic">' + icon('wand') + '</button>' +
        CATALOG.deviceIcons.map((x) => '<button type="button" data-dic="' + x + '" class="' + (x === dic ? 'active' : '') + '" aria-label="' + x + '" title="' + x + '">' + icon(x) + '</button>').join('') + '</div></div>' +
        '<div class="form-actions">' + (dev ? '<button class="btn btn-danger" data-del style="margin-right:auto">' + icon('trash') + '<span>Delete</span></button>' : '') +
        '<button class="btn btn-ghost" data-close>Cancel</button><button class="btn btn-primary" data-save><span>' + (dev ? 'Save' : 'Add device') + '</span></button></div>',
      onMount(m, close) {
        const nameInp = $('#m-dev-name', m);
        $$('[data-type-pick]', m).forEach((b) => b.addEventListener('click', () => {
          type = b.dataset.typePick;
          $$('[data-type-pick]', m).forEach((x) => x.classList.toggle('active', x === b));
          nameInp.placeholder = T[type].label;
          $('#m-type-desc', m).textContent = T[type].desc;
        }));
        $$('[data-dic]', m).forEach((b) => b.addEventListener('click', () => {
          dic = b.dataset.dic;
          $$('[data-dic]', m).forEach((x) => x.classList.toggle('active', x === b));
        }));
        $('[data-save]', m).addEventListener('click', async (ev) => {
          const btn = ev.currentTarget; setLoading(btn, true);
          const data = { id: d.id, name: nameInp.value.trim() || T[type].label, type, roomId: $('#m-dev-room', m).value, pin: $('#m-dev-pin', m).value.trim(), icon: dic };
          if (!dev) Object.assign(data, { on: false, brightness: 100, color: defaultColor(type), order: S.devices.length });
          else if (T[type].color && !T[d.type].color) data.color = defaultColor(type);
          try { await Store.upsertDevice(S.user.uid, data); close(); toast(dev ? 'Device updated' : 'Device added'); }
          catch (ex) { toast(ex.message, 'err'); setLoading(btn, false); }
        });
        nameInp.addEventListener('keydown', (e) => { if (e.key === 'Enter') $('[data-save]', m).click(); });
        const del = $('[data-del]', m);
        if (del) del.addEventListener('click', () => { close(); deleteDevice(d.id); });
      }
    });
  }

  async function deleteDevice(id) {
    const d = devById(id); if (!d) return;
    if (await confirmDialog('Delete ' + d.name + '?', 'This device will be removed from your home.', 'Delete', true)) {
      await Store.deleteDevice(S.user.uid, id); toast('Device deleted');
    }
  }

  function exportData() {
    const data = { app: 'lighrus', version: 1, exportedAt: new Date().toISOString(), homeName: (S.profile || {}).homeName || '',
      rooms: S.rooms.map((r) => ({ id: r.id, name: r.name, icon: r.icon })),
      devices: S.devices.map((d) => ({ id: d.id, name: d.name, type: d.type, roomId: d.roomId, pin: d.pin || '', icon: d.icon || '', on: !!d.on, brightness: d.brightness != null ? d.brightness : 100, color: d.color || defaultColor(d.type) })) };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'lighrus-home-' + new Date().toISOString().slice(0, 10) + '.json';
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast('Backup downloaded');
  }

  async function importData(file) {
    try {
      const data = JSON.parse(await file.text());
      if (!Array.isArray(data.rooms) || !Array.isArray(data.devices)) throw new Error('Invalid backup file');
      const rooms = data.rooms.filter((r) => r && r.id && r.name).map((r) => ({ id: String(r.id), name: String(r.name).slice(0, 30), icon: CATALOG.roomIcons.includes(r.icon) ? r.icon : 'home', token: (roomById(String(r.id)) || {}).token || genToken() }));
      const ids = new Set(rooms.map((r) => r.id));
      const devices = data.devices.filter((d) => d && d.id && ids.has(d.roomId) && T[d.type]).map((d) => ({
        id: String(d.id), name: String(d.name || T[d.type].label).slice(0, 40), type: d.type, roomId: d.roomId, pin: String(d.pin || '').slice(0, 12), icon: CATALOG.deviceIcons.includes(d.icon) ? d.icon : '',
        on: !!d.on, brightness: Math.max(1, Math.min(100, +d.brightness || 100)), color: /^#[0-9a-f]{6}$/i.test(d.color) ? d.color : defaultColor(d.type) }));
      if (!(await confirmDialog('Restore backup?', 'This replaces your current ' + S.rooms.length + ' rooms and ' + S.devices.length + ' devices with ' + rooms.length + ' rooms and ' + devices.length + ' devices.', 'Restore'))) return;
      await Store.saveHome(S.user.uid, rooms, devices);
      if (data.homeName) { await Store.saveProfile(S.user.uid, { homeName: String(data.homeName).slice(0, 40) }); S.profile.homeName = String(data.homeName).slice(0, 40); }
      toast('Backup restored');
      renderApp(false);
    } catch (ex) { toast(ex.message || 'Could not read file', 'err'); }
  }

  /* =========================================================
     GLOBAL EVENTS
     ========================================================= */
  function initEvents() {
    document.addEventListener('click', async (e) => {
      const el = e.target.closest('[data-action]');
      if (!el) return;
      const a = el.dataset.action;
      switch (a) {
        case 'cycle-theme': setTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark'); if (S.page === 'settings' && S.view === 'app') renderPage(false); break;
        case 'go': go(el.dataset.page); break;
        case 'filter': S.roomFilter = el.dataset.room; if (!updateHome()) renderPage(false); break;
        case 'toggle': {
          const d = devById(el.dataset.id); if (!d) break;
          patchDevice(d.id, { on: !d.on }); haptic();
          S.justToggled = d.id; refresh(); S.justToggled = null;
          liveSheet(d); break;
        }
        case 'swatch': { patchDevice(el.dataset.id, { color: el.dataset.color, on: true }); refresh(); liveSheet(devById(el.dataset.id)); break; }
        case 'open-device':
          if (e.target.closest('input, label, .dc-ctrl')) return;
          openDevice(el.dataset.id); break;
        case 'open-account': S.setTab = 'account'; if (S.page === 'settings') renderPage(false); else go('settings'); break;
        case 'edit-device': if (sheetClose) sheetClose(); deviceModal(devById(el.dataset.id)); break;
        case 'add-device': deviceModal(null, el.dataset.room); break;
        case 'delete-device': deleteDevice(el.dataset.id); break;
        case 'add-room': roomModal(); break;
        case 'edit-room': e.stopPropagation(); roomModal(roomById(el.dataset.room)); break;
        case 'open-room':
          if (e.target.closest('.switch, [data-action="edit-room"]')) return;
          S.roomFilter = el.dataset.room; S.search = ''; go('home'); break;
        case 'scene': applyScene(el.dataset.scene, el.dataset.room, e); break;
        case 'scene-room': S.sceneRoom = el.dataset.room; renderPage(false); break;
        case 'set-tab': S.setTab = el.dataset.tab; renderPage(false); break;
        case 'set-theme': setTheme(el.dataset.theme); renderPage(false); break;
        case 'save-profile': {
          const homeName = $('#set-home').value.trim(), displayName = $('#set-name').value.trim();
          if (!homeName) { toast('Home name cannot be empty', 'err'); return; }
          setLoading(el, true);
          try { await Store.saveProfile(S.user.uid, { homeName, displayName }); Object.assign(S.profile, { homeName, displayName }); renderNav(); renderTop(); queueNodes(); toast('Profile saved'); }
          catch (ex) { toast(ex.message, 'err'); }
          setLoading(el, false); break;
        }
        case 'rerun-wizard': startWizard(true); break;
        case 'change-pw': {
          const cur = $('#pw-cur').value, nw = $('#pw-new').value;
          if (!cur || nw.length < 6) { toast('Enter current password and a new one (6+ chars)', 'err'); return; }
          setLoading(el, true);
          try { await Store.changePassword(cur, nw); $('#pw-cur').value = ''; $('#pw-new').value = ''; toast('Password changed'); }
          catch (ex) { toast(ex.message, 'err'); }
          setLoading(el, false); break;
        }
        case 'signout':
          if (await confirmDialog('Sign out?', 'You will need to sign in again to control your home.', 'Sign out')) Store.signOut();
          break;
        case 'copy': await copyText(el.dataset.text); break;
        case 'wx-retry': loadWeather(true); break;
        case 'node-reveal': { const id = el.dataset.room; if (N.reveal.has(id)) N.reveal.delete(id); else N.reveal.add(id); updateNodeUI(); break; }
        case 'node-config': { const r = roomById(el.dataset.room); if (r && r.token) nodeConfigModal(r); break; }
        case 'node-regen': {
          const r = roomById(el.dataset.room); if (!r) return;
          if (!(await confirmDialog('New room key?', 'The ESP8266 of “' + r.name + '” will stop listening until you flash it with the new config.h.', 'Generate new key', true))) return;
          const old = r.token;
          try {
            await Store.upsertRoom(S.user.uid, { id: r.id, token: genToken() });
            if (old) Store.nodes.remove(old).catch(() => {});
            toast('New key ready — download the new config.h');
          } catch (ex) { toast(ex.message, 'err'); }
          break;
        }
        case 'export': exportData(); break;
        case 'reset-home':
          if (await confirmDialog('Reset your home?', 'All rooms and devices will be deleted and the setup wizard will start again.', 'Reset everything', true)) {
            await Store.saveHome(S.user.uid, [], []);
            await Store.saveProfile(S.user.uid, { onboarded: false });
            S.profile.onboarded = false; S.rooms = []; S.devices = [];
            startWizard(false);
          }
          break;
      }
    });

    document.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.room-card[data-action="open-room"], .dcard[data-action="open-device"]')) { e.preventDefault(); e.target.click(); }
    });

    document.addEventListener('change', (e) => {
      const el = e.target;
      if (el.classList.contains('dev-switch')) { patchDevice(el.dataset.id, { on: el.checked }); refresh(); }
      if (el.classList.contains('room-switch')) {
        const on = el.checked;
        patchMany(S.devices.filter((d) => d.roomId === el.dataset.room).map((d) => ({ id: d.id, patch: { on } })));
      }
      if (el.classList.contains('dev-color')) { S.interacting = false; renderAfterInteraction(); }
      if (el.id === 'import-file' && el.files[0]) { importData(el.files[0]); el.value = ''; }
    });

    document.addEventListener('input', (e) => {
      const el = e.target;
      if (el.classList.contains('dev-range')) {
        const d = devById(el.dataset.id); const v = +el.value;
        patchDevice(d.id, Object.assign({ brightness: v }, d.on ? {} : { on: true }), 150);
        liveCard(d);
      }
      if (el.classList.contains('dev-color')) {
        S.interacting = true;
        const d = devById(el.dataset.id);
        patchDevice(d.id, { color: el.value, on: true }, 150);
        liveCard(d);
      }
      if (el.id === 'dev-search') { S.search = el.value; $('#dev-grid').innerHTML = deviceGridHTML(); $('#dev-count').textContent = filteredDevices().length; }
    });

    // Don't re-render (and break the drag) while a slider is held.
    const start = (e) => { if (e.target.classList && e.target.classList.contains('dev-range')) S.interacting = true; };
    const end = () => { if (S.interacting && !document.activeElement.classList.contains('dev-color')) { S.interacting = false; renderAfterInteraction(); } };
    // Keep the native color picker open: no re-render while it has focus.
    document.addEventListener('focusin', (e) => { if (e.target.classList && e.target.classList.contains('dev-color')) S.interacting = true; });
    document.addEventListener('focusout', (e) => { if (e.target.classList && e.target.classList.contains('dev-color')) { S.interacting = false; renderAfterInteraction(); } });
    document.addEventListener('pointerdown', start);
    document.addEventListener('pointerup', end);
    document.addEventListener('pointercancel', end);
    document.addEventListener('touchend', end);
  }

  function renderAfterInteraction() {
    setTimeout(() => {
      if (S.interacting) return;
      S.needsRender = false;
      if (S.view === 'app') refresh();
    }, 50);
  }

  /* =========================================================
     BOOT
     ========================================================= */
  function boot() {
    applyTheme();
    hydrateIcons(document);
    $('#auth-scene').innerHTML = '<div class="sky sky-night">' + skyLayers(new Date(), true) + '</div>' +
      '<div class="float-chip f1"><i>' + icon('ceiling') + '</i><span>Living room<small>Lamp · 80%</small></span></div>' +
      '<div class="float-chip f2"><i>' + icon('moon') + '</i><span>Night mood<small>3 lights dimmed</small></span></div>' +
      '<div class="float-chip f3"><i>' + icon('drop') + '</i><span>Garden<small>Pump on</small></span></div>';
    initAuth();
    initWizard();
    initEvents();
    let rz = null;
    window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(moveInd, 80); });
    const onScroll = () => { const s = window.scrollY > 8; $$('.topnav').forEach((t) => t.classList.toggle('scrolled', s)); };
    window.addEventListener('scroll', onScroll, { passive: true }); onScroll();
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(moveInd);

    let first = true;
    Store.onAuthChange(async (user) => {
      if (S.unsubHome) { S.unsubHome(); S.unsubHome = null; }
      S.user = user; S.profile = null; S.rooms = []; S.devices = []; S.homeLoaded = false; pending.clear(); resetNodes();
      S.page = 'home'; S.roomFilter = 'all'; S.search = ''; S.setTab = 'home';
      $('#modal-root').innerHTML = ''; sheetId = null; sheetClose = null;
      updateAmbient();

      if (!user) {
        showView('auth');
      } else {
        try {
          S.profile = (await Store.getProfile(user.uid)) || {};
        } catch (ex) {
          toast('Could not load your profile: ' + ex.message, 'err');
          Store.signOut();
          return;
        }
        if (!S.profile.displayName && (user.displayName || S.pendingName)) S.profile.displayName = user.displayName || S.pendingName;
        if (S.profile.onboarded) startApp('home');
        else startWizard(false);
      }
      if (first) { first = false; hideSplash(); }
    });
  }

  boot();
})();
