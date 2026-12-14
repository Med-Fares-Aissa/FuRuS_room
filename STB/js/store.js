/*
 * Data layer. Same API for two backends:
 *  - FirebaseStore: Firebase Auth + Cloud Firestore (real-time)
 *  - DemoStore:     localStorage (used automatically when Firebase is not configured)
 *
 * Firestore model:
 *   users/{uid}                    { displayName, homeName, onboarded, createdAt, updatedAt }
 *   users/{uid}/rooms/{roomId}     { name, icon, order, token }
 *   users/{uid}/devices/{deviceId} { name, type, roomId, pin, on, brightness, color, icon, order, updatedAt }
 *
 * Realtime Database "edge bus" (one channel per room = one ESP8266 node):
 *   lighrus/nodes/{roomToken}      { owner, cfg: { room, home, rev, devices: { id: { n, t, p, on, b, c } } }, status: {...} }
 */
(function () {
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  window.genId = uid;
  /* 24 random chars from a 57-char alphabet (~140 bits) — the secret "Room Key" an ESP8266 uses. */
  window.genToken = function () {
    const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
    const buf = new Uint8Array(24); crypto.getRandomValues(buf);
    let s = ''; for (let i = 0; i < buf.length; i++) s += abc[buf[i] % abc.length];
    return s;
  };

  function isConfigured(cfg) {
    return cfg && cfg.apiKey && cfg.apiKey !== 'YOUR_API_KEY' && cfg.projectId && cfg.projectId !== 'YOUR_PROJECT';
  }

  function friendlyAuthError(e) {
    const map = {
      'auth/invalid-email': 'This email address is not valid.',
      'auth/user-not-found': 'No account found with this email.',
      'auth/wrong-password': 'Wrong password. Try again.',
      'auth/invalid-credential': 'Email or password is incorrect.',
      'auth/invalid-login-credentials': 'Email or password is incorrect.',
      'auth/email-already-in-use': 'An account already exists with this email.',
      'auth/weak-password': 'Password must be at least 6 characters.',
      'auth/too-many-requests': 'Too many attempts. Please wait a moment.',
      'auth/network-request-failed': 'Network error. Check your connection.',
      'auth/operation-not-allowed': 'Email/Password sign-in is not enabled in Firebase.'
    };
    const err = new Error(map[e && e.code] || (e && e.message) || 'Something went wrong.');
    err.code = e && e.code;
    return err;
  }

  /* ---------------- Firebase ---------------- */
  function FirebaseStore(cfg) {
    firebase.initializeApp(cfg);
    const auth = firebase.auth();
    const db = firebase.firestore();
    const ts = () => firebase.firestore.FieldValue.serverTimestamp();
    const userDoc = (u) => db.collection('users').doc(u);
    let rtdb = null;
    try { if (cfg.databaseURL && firebase.database) rtdb = firebase.database(); } catch (e) { console.warn('Realtime Database unavailable', e); }
    let serverOffset = 0;
    if (rtdb) rtdb.ref('.info/serverTimeOffset').on('value', (s) => { serverOffset = s.val() || 0; });
    const nodeRef = (token) => rtdb.ref('lighrus/nodes/' + token);

    return {
      mode: 'firebase',
      nodes: {
        available: !!rtdb,
        push(token, cfgPayload) {
          if (!rtdb || !auth.currentUser) return Promise.resolve();
          return nodeRef(token).update({ owner: auth.currentUser.uid, cfg: cfgPayload });
        },
        remove(token) { return rtdb && auth.currentUser ? nodeRef(token).remove() : Promise.resolve(); },
        watchStatus(token, cb, onErr) {
          if (!rtdb) return () => {};
          const ref = nodeRef(token).child('status');
          const h = ref.on('value', (s) => cb(s.val()), onErr || (() => {}));
          return () => ref.off('value', h);
        },
        serverNow: () => Date.now() + serverOffset
      },
      onAuthChange(cb) {
        return auth.onAuthStateChanged((u) => cb(u ? { uid: u.uid, email: u.email, displayName: u.displayName } : null));
      },
      async signIn(email, pw) {
        try { await auth.signInWithEmailAndPassword(email, pw); } catch (e) { throw friendlyAuthError(e); }
      },
      async signUp(name, email, pw) {
        try {
          const cred = await auth.createUserWithEmailAndPassword(email, pw);
          await cred.user.updateProfile({ displayName: name });
          await userDoc(cred.user.uid).set({ displayName: name, email, onboarded: false, createdAt: ts(), updatedAt: ts() }, { merge: true });
        } catch (e) { throw friendlyAuthError(e); }
      },
      async resetPassword(email) {
        try { await auth.sendPasswordResetEmail(email); } catch (e) { throw friendlyAuthError(e); }
      },
      signOut() { return auth.signOut(); },
      async changePassword(currentPw, newPw) {
        try {
          const u = auth.currentUser;
          const cred = firebase.auth.EmailAuthProvider.credential(u.email, currentPw);
          await u.reauthenticateWithCredential(cred);
          await u.updatePassword(newPw);
        } catch (e) { throw friendlyAuthError(e); }
      },
      async getProfile(u) {
        const s = await userDoc(u).get();
        return s.exists ? s.data() : null;
      },
      async saveProfile(u, data) {
        await userDoc(u).set(Object.assign({}, data, { updatedAt: ts() }), { merge: true });
        if (data.displayName && auth.currentUser) auth.currentUser.updateProfile({ displayName: data.displayName }).catch(() => {});
      },
      watchHome(u, cb, onErr) {
        let rooms = null, devices = null;
        const emit = () => { if (rooms && devices) cb({ rooms, devices }); };
        const sortFn = (a, b) => (a.order || 0) - (b.order || 0);
        const u1 = userDoc(u).collection('rooms').onSnapshot((s) => {
          rooms = s.docs.map((d) => Object.assign({ id: d.id }, d.data())).sort(sortFn); emit();
        }, onErr);
        const u2 = userDoc(u).collection('devices').onSnapshot((s) => {
          devices = s.docs.map((d) => Object.assign({ id: d.id }, d.data())).sort(sortFn); emit();
        }, onErr);
        return () => { u1(); u2(); };
      },
      /* Replace the whole home config (rooms + devices) atomically. */
      async saveHome(u, rooms, devices) {
        const ref = userDoc(u);
        const [rs, ds] = await Promise.all([ref.collection('rooms').get(), ref.collection('devices').get()]);
        const batch = db.batch();
        const keepR = new Set(rooms.map((r) => r.id));
        const keepD = new Set(devices.map((d) => d.id));
        rs.docs.forEach((d) => { if (!keepR.has(d.id)) batch.delete(d.ref); });
        ds.docs.forEach((d) => { if (!keepD.has(d.id)) batch.delete(d.ref); });
        rooms.forEach((r, i) => { const { id, ...data } = r; batch.set(ref.collection('rooms').doc(id), Object.assign(data, { order: i }), { merge: true }); });
        devices.forEach((d, i) => { const { id, ...data } = d; batch.set(ref.collection('devices').doc(id), Object.assign(data, { order: i, updatedAt: ts() }), { merge: true }); });
        await batch.commit();
      },
      upsertRoom(u, room) {
        const { id, ...data } = room;
        return userDoc(u).collection('rooms').doc(id).set(data, { merge: true });
      },
      async deleteRoom(u, roomId) {
        const ref = userDoc(u);
        const ds = await ref.collection('devices').where('roomId', '==', roomId).get();
        const batch = db.batch();
        ds.docs.forEach((d) => batch.delete(d.ref));
        batch.delete(ref.collection('rooms').doc(roomId));
        await batch.commit();
      },
      upsertDevice(u, dev) {
        const { id, ...data } = dev;
        return userDoc(u).collection('devices').doc(id).set(Object.assign(data, { updatedAt: ts() }), { merge: true });
      },
      deleteDevice(u, id) { return userDoc(u).collection('devices').doc(id).delete(); },
      updateDevices(u, patches) {
        const batch = db.batch();
        patches.forEach((p) => batch.update(userDoc(u).collection('devices').doc(p.id), Object.assign({}, p.patch, { updatedAt: ts() })));
        return batch.commit();
      }
    };
  }

  /* ---------------- Demo (localStorage) ---------------- */
  function DemoStore() {
    const K_USERS = 'lighrus_demo_users', K_SESSION = 'lighrus_demo_session', K_DATA = (u) => 'lighrus_demo_data_' + u;
    const read = (k, def) => { try { return JSON.parse(localStorage.getItem(k)) || def; } catch (e) { return def; } };
    const write = (k, v) => localStorage.setItem(k, JSON.stringify(v));
    const hash = (s) => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return 'h' + (h >>> 0).toString(16); };
    const authCbs = new Set();
    const homeCbs = new Map();
    const delay = (ms) => new Promise((r) => setTimeout(r, ms));

    const currentUser = () => {
      const s = read(K_SESSION, null);
      if (!s) return null;
      const users = read(K_USERS, {});
      const rec = Object.values(users).find((x) => x.uid === s);
      return rec ? { uid: rec.uid, email: rec.email, displayName: rec.name } : null;
    };
    const notifyAuth = () => { const u = currentUser(); authCbs.forEach((cb) => cb(u)); };
    const data = (u) => read(K_DATA(u), { profile: {}, rooms: {}, devices: {} });
    const sorted = (o) => Object.values(o).sort((a, b) => (a.order || 0) - (b.order || 0));
    const notifyHome = (u) => {
      const d = data(u);
      (homeCbs.get(u) || new Set()).forEach((cb) => cb({ rooms: sorted(d.rooms), devices: sorted(d.devices) }));
    };
    const mutate = (u, fn) => { const d = data(u); fn(d); write(K_DATA(u), d); notifyHome(u); };

    // Sync between tabs: open the app twice to see real-time updates.
    window.addEventListener('storage', (e) => {
      if (e.key === K_SESSION) notifyAuth();
      if (e.key && e.key.indexOf('lighrus_demo_data_') === 0) notifyHome(e.key.replace('lighrus_demo_data_', ''));
    });

    return {
      mode: 'demo',
      nodes: {
        available: false,
        push: () => Promise.resolve(),
        remove: () => Promise.resolve(),
        watchStatus: () => () => {},
        serverNow: () => Date.now()
      },
      onAuthChange(cb) { authCbs.add(cb); setTimeout(() => cb(currentUser()), 0); return () => authCbs.delete(cb); },
      async signIn(email, pw) {
        await delay(350);
        const rec = read(K_USERS, {})[email.toLowerCase()];
        if (!rec || rec.pw !== hash(pw)) throw new Error('Email or password is incorrect.');
        write(K_SESSION, rec.uid); notifyAuth();
      },
      async signUp(name, email, pw) {
        await delay(350);
        const users = read(K_USERS, {});
        const key = email.toLowerCase();
        if (!/^\S+@\S+\.\S+$/.test(email)) throw new Error('This email address is not valid.');
        if (users[key]) throw new Error('An account already exists with this email.');
        if (pw.length < 6) throw new Error('Password must be at least 6 characters.');
        const id = uid();
        users[key] = { uid: id, email: key, name, pw: hash(pw) };
        write(K_USERS, users);
        write(K_DATA(id), { profile: { displayName: name, email: key, onboarded: false }, rooms: {}, devices: {} });
        write(K_SESSION, id); notifyAuth();
      },
      async resetPassword() { await delay(300); throw new Error('Password reset needs Firebase. In demo mode create a new account.'); },
      async signOut() { localStorage.removeItem(K_SESSION); notifyAuth(); },
      async changePassword(currentPw, newPw) {
        const u = currentUser(); const users = read(K_USERS, {});
        const rec = users[u.email];
        if (rec.pw !== hash(currentPw)) throw new Error('Current password is incorrect.');
        if (newPw.length < 6) throw new Error('Password must be at least 6 characters.');
        rec.pw = hash(newPw); write(K_USERS, users);
      },
      async getProfile(u) { return data(u).profile; },
      async saveProfile(u, p) {
        const d = data(u); d.profile = Object.assign({}, d.profile, p); write(K_DATA(u), d);
        if (p.displayName) {
          const users = read(K_USERS, {});
          Object.values(users).forEach((r) => { if (r.uid === u) r.name = p.displayName; });
          write(K_USERS, users);
        }
      },
      watchHome(u, cb) {
        if (!homeCbs.has(u)) homeCbs.set(u, new Set());
        homeCbs.get(u).add(cb);
        setTimeout(() => notifyHome(u), 0);
        return () => homeCbs.get(u).delete(cb);
      },
      async saveHome(u, rooms, devices) {
        mutate(u, (d) => {
          d.rooms = {}; d.devices = {};
          rooms.forEach((r, i) => { d.rooms[r.id] = Object.assign({}, r, { order: i }); });
          devices.forEach((x, i) => { d.devices[x.id] = Object.assign({}, x, { order: i, updatedAt: Date.now() }); });
        });
      },
      async upsertRoom(u, room) { mutate(u, (d) => { d.rooms[room.id] = Object.assign({}, d.rooms[room.id], room); }); },
      async deleteRoom(u, roomId) {
        mutate(u, (d) => {
          delete d.rooms[roomId];
          Object.keys(d.devices).forEach((k) => { if (d.devices[k].roomId === roomId) delete d.devices[k]; });
        });
      },
      async upsertDevice(u, dev) { mutate(u, (d) => { d.devices[dev.id] = Object.assign({}, d.devices[dev.id], dev, { updatedAt: Date.now() }); }); },
      async deleteDevice(u, id) { mutate(u, (d) => { delete d.devices[id]; }); },
      async updateDevices(u, patches) {
        mutate(u, (d) => patches.forEach((p) => { if (d.devices[p.id]) Object.assign(d.devices[p.id], p.patch, { updatedAt: Date.now() }); }));
      }
    };
  }

  let store;
  const forceDemo = /[?&]demo\b/.test(location.search);
  try {
    store = (!forceDemo && isConfigured(window.FIREBASE_CONFIG) && window.firebase) ? FirebaseStore(window.FIREBASE_CONFIG) : DemoStore();
  } catch (e) {
    console.error('Firebase init failed, falling back to demo mode', e);
    store = DemoStore();
  }
  window.Store = store;
})();
