/* The shared site's stand-in for the dashboard runtime. It opens the site with the password, gives the
   explorer's scripts the same `dash` calls the dashboard offers, and keeps the light or dark theme the
   reader picks. scripts/build_site.py copies it into site/js/.

   Everything past the lock is sealed: the explorer's page and scripts (one bundle) and each dataset,
   each gzipped and encrypted with AES-256-GCM (its label as associated data) under a key derived from
   the password with PBKDF2-SHA256, as scripts/build_site.py writes them. */
(() => {
  const CFG = JSON.parse(document.getElementById('site-config').textContent);
  const html = document.documentElement;
  const enc = new TextEncoder();
  const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const toB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
  const KEY_NAME = `sp-key:${CFG.key.salt}`;
  const store = (kind) => {
    try { return window[kind]; } catch { return null; }
  };
  const $ = (id) => document.getElementById(id);

  const unseal = async (key, bytes, label) => {
    const plain = await crypto.subtle.decrypt({name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: enc.encode(label)}, key, bytes.slice(12));
    return new Response(new Blob([plain]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
  };
  const fetchSealed = async (key, url, label) => {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    return unseal(key, new Uint8Array(await r.arrayBuffer()), label);
  };

  // ---------- the runtime: datasets, calcs, drawings, filters ----------
  const loaders = new Map();
  const calcs = new Map();
  const draws = new Map();
  const made = new WeakMap();
  const onDatas = [];
  const sources = new Map();
  const calcCache = new Map();
  let params = {};
  let defaults = {};
  let uid = 0;
  let scheduled = false;
  let booted = false;
  let giveKey;
  const keyReady = new Promise((resolve) => { giveKey = resolve; });

  const loadSource = (id) => {
    const url = CFG.files[id];
    if (!url) {
      sources.set(id, {status: 'error', data: [], message: `No dataset named ${id}.`, _v: ++uid});
      return;
    }
    sources.set(id, {status: 'loading', data: []});
    keyReady
      .then((key) => fetchSealed(key, url, id))
      .then((text) => {
        const answer = JSON.parse(text);
        const L = loaders.get(id);
        const out = L ? L.fn({answer}) : {rows: answer.rows, columns: answer.rows && answer.rows[0] ? Object.keys(answer.rows[0]) : []};
        sources.set(id, {status: 'ok', data: out.rows, columns: out.columns, meta: answer.meta || null, _v: ++uid});
        schedule();
      })
      .catch((e) => {
        console.error(`Dataset ${id} did not load.`, e);
        sources.set(id, {status: 'error', data: [], message: String(e), _v: ++uid});
        schedule();
      });
  };

  const calcValue = (id) => {
    const c = calcs.get(id);
    const ins = c.inputs.map((i) => dashData(i));
    if (ins.some((s) => s.status === 'loading')) return {status: 'loading', data: null};
    const bad = ins.find((s) => s.status !== 'ok');
    if (bad) return {status: bad.status, data: null, message: bad.message};
    const key = ins.map((s) => s._v).join('|') + (/dash\.params\(/.test(String(c.fn)) ? JSON.stringify(params) : '');
    const hit = calcCache.get(id);
    if (hit && hit.key === key) return hit.value;
    let value;
    try {
      const out = c.fn(...ins.map((s) => s.data));
      value = {status: 'ok', data: out, columns: Array.isArray(out) && out[0] ? Object.keys(out[0]) : [], _v: ++uid};
    } catch (e) {
      console.error(`Calculation ${id} failed.`, e);
      value = {status: 'error', data: null, message: String(e), _v: ++uid};
    }
    calcCache.set(id, {key, value});
    return value;
  };

  const dashData = (id) => {
    if (calcs.has(id)) return calcValue(id);
    if (!sources.has(id)) loadSource(id);
    return sources.get(id);
  };

  const runDraw = (name) => {
    const d = draws.get(name);
    if (!d) return;
    document.querySelectorAll(`#dash-root [data-draw="${name}"]`).forEach((el) => {
      if (el.closest('[hidden]')) return;
      if (el.parentElement && el.parentElement.closest('[data-draw]')) return;
      try {
        if (typeof d === 'function') d(el);
        else {
          let m = made.get(el);
          if (!m) {
            el.replaceChildren();
            m = {made: d.mount ? d.mount(el) : undefined};
            made.set(el, m);
          }
          if (d.update) d.update(el, m.made);
        }
      } catch (e) {
        console.error(`Drawing ${name} failed.`, e);
      }
    });
  };

  const render = () => {
    for (const fn of onDatas) {
      try { fn(); } catch (e) { console.error(e); }
    }
    for (const name of draws.keys()) runDraw(name);
  };
  // A timer, not requestAnimationFrame, which a background tab pauses.
  const schedule = () => {
    if (scheduled || !booted) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      render();
    }, 16);
  };

  window.dash = {
    data: dashData,
    loader: (id, def) => loaders.set(id, def),
    calc: (id, def) => calcs.set(id, def),
    draw: (name, def) => {
      if (def === undefined) return runDraw(name);
      draws.set(name, def);
      schedule();
    },
    onData: (fn) => {
      onDatas.push(fn);
      try { fn(); } catch (e) { console.error(e); }
    },
    params: () => ({...params}),
    setParams: (o) => {
      params = {...params, ...o};
      schedule();
    },
    resetParams: () => {
      params = {...defaults};
      schedule();
    },
    setLink: (name) => history.replaceState(null, '', `#${name}`),
    refresh: (id) => {
      sources.delete(id);
      schedule();
    },
    colors: [1, 2, 3, 4, 5, 6, 7, 8].map((i) => `var(--cds-chart-categorical-${i})`),
  };

  // ---------- theme: the reader's pick, else their system's ----------
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const applyTheme = () => {
    let pick = null;
    try { pick = localStorage.getItem('sp-theme'); } catch {}
    const dark = pick ? pick === 'dark' : media.matches;
    html.classList.toggle('dark', dark);
    document.querySelectorAll('[data-set-theme]').forEach((b) => b.setAttribute('aria-pressed', String((b.dataset.setTheme === 'dark') === dark)));
    schedule();
  };
  document.querySelectorAll('[data-set-theme]').forEach((b) => b.addEventListener('click', () => {
    try { localStorage.setItem('sp-theme', b.dataset.setTheme); } catch {}
    applyTheme();
  }));
  media.addEventListener('change', applyTheme);
  applyTheme();

  // ---------- the lock ----------
  const lock = $('site-lock');
  const form = $('site-lock-form');
  const input = $('site-password');
  const keep = $('site-keep');
  const msg = $('site-lock-msg');
  const go = $('site-lock-go');
  const lockNow = $('site-lock-now');

  const fits = async (key) => {
    try {
      return JSON.parse(await unseal(key, b64(CFG.key.check), 'check')).ok === true;
    } catch {
      return false;
    }
  };
  const derive = async (password) => {
    const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({name: 'PBKDF2', hash: 'SHA-256', salt: b64(CFG.key.salt), iterations: CFG.key.iterations},
      base, {name: 'AES-GCM', length: 256}, true, ['decrypt']);
  };
  // A key kept from an earlier visit: this tab's, else this device's if the reader chose to stay signed in.
  const remembered = async () => {
    for (const kind of ['sessionStorage', 'localStorage']) {
      const s = store(kind);
      let raw = null;
      try { raw = s && s.getItem(KEY_NAME); } catch {}
      if (!raw) continue;
      try {
        const key = await crypto.subtle.importKey('raw', b64(raw), 'AES-GCM', true, ['decrypt']);
        if (await fits(key)) return key;
      } catch {}
      try { s.removeItem(KEY_NAME); } catch {}
    }
    return null;
  };
  const remember = async (key, onDevice) => {
    const raw = toB64(await crypto.subtle.exportKey('raw', key));
    try { sessionStorage.setItem(KEY_NAME, raw); } catch {}
    if (onDevice) {
      try { localStorage.setItem(KEY_NAME, raw); } catch {}
    }
  };
  const forget = () => {
    for (const kind of ['sessionStorage', 'localStorage']) {
      try { store(kind).removeItem(KEY_NAME); } catch {}
    }
  };
  const showLock = (problem) => {
    lock.hidden = false;
    if (problem) {
      msg.textContent = problem;
      form.querySelectorAll('input, button').forEach((n) => { n.disabled = true; });
    } else input.focus();
  };

  // The explorer's scripts run in order, each in its own scope, as on the dashboard. They arrive
  // sealed, so each runs from a blob: URL.
  const runScript = (name, code) => new Promise((ok, fail) => {
    const url = URL.createObjectURL(new Blob([code], {type: 'text/javascript'}));
    const s = document.createElement('script');
    s.src = url;
    s.onload = () => {
      URL.revokeObjectURL(url);
      ok();
    };
    s.onerror = () => {
      URL.revokeObjectURL(url);
      fail(new Error(`${name} did not run.`));
    };
    document.body.append(s);
  });

  // Draw again when a tab opens (a panel's hidden flag changes) or a drawing's width changes.
  const watch = (root) => {
    new MutationObserver((ms) => {
      if (ms.some((m) => m.oldValue !== m.target.getAttribute('hidden'))) schedule();
    }).observe(root, {attributes: true, attributeFilter: ['hidden'], attributeOldValue: true, subtree: true});
    const widths = new WeakMap();
    const ro = new ResizeObserver((entries) => {
      let changed = false;
      for (const e of entries) {
        const w = Math.round(e.contentRect.width);
        if (widths.get(e.target) !== w) {
          if (widths.has(e.target)) changed = true;
          widths.set(e.target, w);
        }
      }
      if (changed) schedule();
    });
    root.querySelectorAll('[data-draw]').forEach((el) => ro.observe(el));
  };

  const open = async (key) => {
    let app;
    try {
      app = JSON.parse(await fetchSealed(key, CFG.app, 'app'));
    } catch (e) {
      console.error('The explorer did not load.', e);
      showLock('The explorer did not load. Check the connection, then reload the page.');
      return;
    }
    giveKey(key);
    defaults = app.params || {};
    params = {...defaults};
    lock.hidden = true;
    lockNow.hidden = false;
    const root = $('dash-root');
    const page = document.createElement('template');
    page.innerHTML = app.page;
    root.append(page.content);
    root.hidden = false;
    $('site-foot').hidden = false;
    try {
      for (const [name, code] of app.scripts) await runScript(name, code);
    } catch (e) {
      console.error(e);
      const p = document.createElement('p');
      p.className = 'site-error';
      p.textContent = 'Part of the explorer did not load. Reload the page to try again.';
      root.prepend(p);
    }
    watch(root);
    booted = true;
    schedule();
  };

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!input.value || go.disabled) return;
    go.disabled = true;
    msg.textContent = 'Opening…';
    let key = null;
    try { key = await derive(input.value); } catch {}
    if (key && (await fits(key))) {
      input.value = '';
      await remember(key, keep.checked);
      await open(key);
    } else {
      msg.textContent = 'That password did not open it. Check it and try again.';
      go.disabled = false;
      input.focus();
      input.select();
    }
  });
  lockNow.addEventListener('click', () => {
    forget();
    location.reload();
  });
  // The footer sits outside the explorer, so its links to a tab (#sources) open that tab here.
  $('site-foot').addEventListener('click', (e) => {
    const a = e.target.closest('a[href^="#"]');
    const sp = window.SP;
    if (!a || !sp || !sp.openTab) return;
    e.preventDefault();
    const id = a.getAttribute('href').slice(1);
    sp.openTab(id);
    // Scroll now and again once the tab has drawn (16 ms on), as its height changes when it fills.
    const go = () => {
      const panel = document.getElementById(id);
      if (panel) panel.scrollIntoView({block: 'start'});
    };
    go();
    setTimeout(go, 80);
  });

  (async () => {
    if (!window.d3) return showLock('A script the explorer needs (d3, from cdn.jsdelivr.net) did not load. Check the connection, then reload the page.');
    if (!(window.crypto && crypto.subtle && window.DecompressionStream)) return showLock('This browser cannot open the explorer. A current version of Chrome, Edge, Firefox or Safari can.');
    const key = await remembered();
    if (key) await open(key);
    else showLock();
  })();
})();
