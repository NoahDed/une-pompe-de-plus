// Relie la page au serveur : connexion par code, scores, vidéos.
{
  const err = (status) => ({ code: { 413: 'too_large', 415: 'unsupported_type', 507: 'quota_or_state', 400: 'invalid_argument', 404: 'invalid_argument' }[status] || 'unavailable', message: 'Erreur ' + status });
  let state = null, listeners = [], loginBox = null;

  async function api(path, options = {}) {
    let r;
    try { r = await fetch(path, { ...options, headers: { 'X-Duel': '1', ...options.headers } }); } catch { throw err(0); }
    if (r.status === 401) { await login(); return api(path, options); }
    if (!r.ok) throw err(r.status);
    return r.json();
  }

  function login() {
    return loginBox ??= new Promise((done) => {
      const show = () => {
        const d = document.createElement('dialog');
        d.innerHTML = `<form style="max-width:420px;margin:auto;padding:15vh 20px">
          <h1>Une pompe de plus</h1><p>Entre le code de votre duel. Tu n'auras à le faire qu'une fois sur ce téléphone.</p>
          <label>Code du duel<input id="duelcode" type="password" autocomplete="current-password" required></label>
          <button class="go" style="width:100%">Entrer</button><p id="codemsg" role="status" style="margin-top:12px"></p></form>`;
        d.oncancel = (e) => e.preventDefault();
        document.body.append(d); d.showModal();
        d.querySelector('form').onsubmit = async (e) => {
          e.preventDefault();
          const msg = d.querySelector('#codemsg');
          try {
            const r = await fetch('/api/login', { method: 'POST', headers: { 'X-Duel': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ code: d.querySelector('input').value }) });
            if (r.ok) { d.remove(); loginBox = null; done(); }
            else msg.textContent = r.status === 429 ? 'Trop d’essais. Attends dix minutes.' : 'Ce n’est pas le bon code.';
          } catch { msg.textContent = 'Le serveur ne répond pas. Réessaie dans une minute.'; }
        };
      };
      document.body ? show() : addEventListener('DOMContentLoaded', show);
    });
  }

  const snap = (col) => {
    const docs = Object.entries(state[col]).map(([id, data]) => ({ id, exists: true, data: () => data }));
    return { docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false } };
  };
  let seq = 0, applied = 0;
  function apply(n, next) { if (n < applied) return; applied = n; const same = JSON.stringify(next) === JSON.stringify(state); state = next; if (!same) listeners.forEach((l) => l.next(snap(l.col))); }
  async function refresh() { const n = ++seq; apply(n, await api('/api/state')); }
  const write = (method, path) => async (data) => { const n = ++seq; apply(n, await api('/api/doc/' + path, { method, headers: { 'Content-Type': 'application/json' }, body: data && JSON.stringify(data) })); };

  const db = {
    doc: (path) => ({
      get: async () => { await refresh(); const [c, id] = path.split('/'); return { exists: id in state[c], data: () => state[c][id] }; },
      set: write('PUT', path), update: write('PATCH', path), delete: write('DELETE', path),
    }),
    collection: (col) => ({ onSnapshot: (next) => { const l = { col, next }; listeners.push(l); if (state) next(snap(col)); return () => { listeners = listeners.filter((x) => x !== l); }; } }),
  };
  const assets = {
    upload: (blob, o) => api('/api/video', { method: 'POST', headers: { 'Content-Type': o?.type || blob.type }, body: blob }),
    delete: (id) => api('/api/video/' + id, { method: 'DELETE' }),
  };
  const poll = () => { if (!document.hidden && !loginBox) refresh().catch(() => {}); };
  let first = null;
  const start = () => first ??= (async () => { for (;;) { try { await refresh(); break; } catch { await new Promise((r) => setTimeout(r, 3000)); } } setInterval(poll, 8000); document.addEventListener('visibilitychange', poll); })();
  window.claude = { use: async (name) => { await start(); return { db, assets, user: { can: async () => true } }[name] ?? null; } };
}
