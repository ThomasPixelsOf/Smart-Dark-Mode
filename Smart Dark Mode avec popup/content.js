/*
 * Smart Dark Mode — content script
 *
 * Principe : aucun style du site n'est réécrit. Un filtre global (inversion de la clarté, teinte
 * conservée) est appliqué sur <html>, puis on "re-inverse" ce qui doit garder son apparence :
 * images, vidéos, canvas, iframes, blocs déjà sombres, blocs colorés vifs, et les éléments
 * que tu choisis toi-même (sélecteur d'éléments du popup).
 */
(() => {
  'use strict';

  const api = globalThis.browser ?? globalThis.chrome;
  const CL = 'sdm-on';
  const HOST = location.hostname;
  const SITE_KEY = 'site:' + HOST;
  const SNOOZE_KEY = 'sdm-snooze:' + HOST;
  const NO_STORAGE = !(api && api.storage && api.storage.local);
  const DEFAULTS = { threshold: 0.5, brightness: 0.9, contrast: 0.92, sepia: 0, saturation: 1.25, autoPrompt: true };
  const root = document.documentElement;

  let cfg = { ...DEFAULTS };
  let site = { state: null, native: null, keep: [], skip: [] }; // state : 'on' | 'off' | 'native' | null

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const safe = async (fn) => { try { return await fn(); } catch { return undefined; } };
  const saveSite = (patch) => { site = { ...site, ...patch }; return NO_STORAGE ? null : safe(() => api.storage.local.set({ [SITE_KEY]: site })); };
  const onReady = (fn) => {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn, { once: true });
    else fn();
  };

  /* ------------------------------ Couleurs ------------------------------ */
  function parseColor(str) {
    const m = /rgba?\(([^)]+)\)/.exec(str || '');
    if (!m) return null;
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
    if (p.length < 3 || p.slice(0, 3).some(Number.isNaN)) return null;
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 && !Number.isNaN(p[3]) ? p[3] : 1 };
  }
  const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  const lum = (c) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
  function hsl(c) {
    const mx = Math.max(c.r, c.g, c.b) / 255, mn = Math.min(c.r, c.g, c.b) / 255;
    const l = (mx + mn) / 2, d = mx - mn;
    return { l, s: d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1)) };
  }

  /* ------------------------------ CSS du mode --------------------------- */
  let styleEl = null, adopted = null;

  function buildCss() {
    const c = cfg;
    const flip = 'invert(1) hue-rotate(180deg)';
    // contre-filtre : annule exactement l'inversion ET la saturation ajoutée globalement
    const back = flip + ' saturate(' + (1 / c.saturation).toFixed(3) + ')';
    // :where() = spécificité nulle, pour que les règles "keep" gagnent toujours
    const media =
      'img:where(:not([src$=".svg" i],[src*=".svg?" i],[src^="data:image/svg" i])),' +
      'video,canvas,iframe,embed,object,[style*="background-image"]';
    return `
html.${CL}{
  filter:${flip} saturate(${c.saturation}) brightness(${c.brightness}) contrast(${c.contrast}) sepia(${c.sepia}) !important;
}
html.${CL}.${CL}-bg{ background-color:#fff !important; }
html.${CL} :is(${media}):where(:not([data-sdm-skip])){ filter:${back} !important; }
html.${CL} [data-sdm-keep]{ filter:${back} !important; }
html.${CL} [data-sdm-keep] :is(img,video,canvas,iframe,embed,object,[style*="background-image"]){ filter:none !important; }
html.${CL} #sdm-ui-host, html.${CL} #sdm-pick-host{ filter:${back} !important; }
`;
  }

  function applyCss() {
    const css = buildCss();
    if (adopted) { try { adopted.replaceSync(css); return; } catch { /* ignore */ } }
    if (!styleEl || !styleEl.isConnected) {
      styleEl = document.createElement('style');
      styleEl.id = 'sdm-style';
      root.appendChild(styleEl);
    }
    styleEl.textContent = css;
    if (!styleEl.sheet) { // bloqué par la CSP de la page : feuille "construite" en secours
      try {
        adopted = new CSSStyleSheet();
        adopted.replaceSync(css);
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, adopted];
      } catch { adopted = null; }
    }
  }

  const isActive = () => root.classList.contains(CL);

  // Si ni <html> ni <body> n'ont de fond, le canvas est blanc "par défaut" et ne serait pas inversé
  function updateBgClass() {
    root.classList.remove(CL + '-bg');
    const h = parseColor(getComputedStyle(root).backgroundColor);
    const b = document.body ? parseColor(getComputedStyle(document.body).backgroundColor) : null;
    if (!(h && h.a >= 0.5) && !(b && b.a >= 0.5)) root.classList.add(CL + '-bg');
  }

  function enable() {
    applyCss();
    root.classList.add(CL, CL + '-bg'); // fond blanc par défaut, affiné ensuite
    if (document.body) { updateBgClass(); scanKeep(); startObserver(); }
  }

  function disable() {
    root.classList.remove(CL, CL + '-bg');
    scanToken++;
    document.querySelectorAll('[data-sdm-keep],[data-sdm-skip]').forEach((e) => { e.removeAttribute('data-sdm-keep'); e.removeAttribute('data-sdm-skip'); });
  }

  /* ----------- Blocs à ne pas inverser (sombres, colorés vifs, choisis par toi) ----------- */
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'IMG', 'VIDEO', 'CANVAS', 'IFRAME', 'SVG', 'PICTURE', 'LINK', 'META']);
  let scanToken = 0;
  const idle = window.requestIdleCallback ? (f) => requestIdleCallback(f, { timeout: 500 }) : (f) => setTimeout(f, 30);

  function applySelectors() {
    for (const s of site.keep) { try { document.querySelectorAll(s).forEach((e) => e.setAttribute('data-sdm-keep', '')); } catch { /* ignore */ } }
    for (const s of site.skip) {
      try { document.querySelectorAll(s).forEach((e) => { e.setAttribute('data-sdm-skip', ''); e.removeAttribute('data-sdm-keep'); }); } catch { /* ignore */ }
    }
  }

  function scanKeep() {
    if (!document.body) return;
    applySelectors();
    const token = ++scanToken;
    const stack = [document.body];
    let checked = 0, found = 0;
    const MAX_CHECK = 4000, MAX_FOUND = 600;

    const step = () => {
      if (token !== scanToken || !isActive()) return;
      let n = 0;
      while (stack.length && n < 150) {
        const el = stack.pop();
        n++; checked++;
        if (checked > MAX_CHECK || found >= MAX_FOUND) { stack.length = 0; break; }
        if (!(el instanceof HTMLElement) || SKIP_TAGS.has(el.tagName) || el.id === 'sdm-ui-host' || el.id === 'sdm-pick-host') continue;
        if (el.hasAttribute('data-sdm-keep')) continue; // déjà conservé : on ne descend pas
        const cs = getComputedStyle(el);
        if (cs.display === 'none') continue;
        const c = parseColor(cs.backgroundColor);
        if (c && c.a >= 0.9 && !el.hasAttribute('data-sdm-skip')) {
          const dark = lum(c) < 0.2;
          const k = hsl(c);
          const vivid = k.s >= 0.45 && k.l >= 0.2 && k.l <= 0.8; // couleur franche, ni pastel ni quasi noire
          if (dark || vivid) {
            const r = el.getBoundingClientRect();
            const area = r.width * r.height;
            const big = r.width >= 120 && r.height >= 24 && area >= 10000;
            const small = r.width >= 24 && r.height >= 14 && area >= 400;
            if ((dark && big) || (vivid && small)) {
              el.setAttribute('data-sdm-keep', '');
              found++;
              continue; // tout le sous-arbre garde ses couleurs d'origine
            }
          }
        }
        for (let i = el.children.length - 1; i >= 0; i--) stack.push(el.children[i]);
      }
      if (stack.length) idle(step);
    };
    step();
  }

  // Re-scan (limité) quand le contenu change (sites dynamiques / SPA)
  let observer = null, rescans = 0, rescanTimer = 0;
  function startObserver() {
    if (observer || !document.body) return;
    observer = new MutationObserver(() => {
      if (rescans >= 25 || rescanTimer) return;
      rescanTimer = setTimeout(() => { rescanTimer = 0; rescans++; if (isActive()) scanKeep(); }, 1500);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  /* ------------------------ Détection page lumineuse ------------------------ */
  function canvasDefaultLum() {
    const cs = (getComputedStyle(root).colorScheme || '').toLowerCase();
    const osDark = matchMedia('(prefers-color-scheme: dark)').matches;
    if (cs.includes('dark') && (!cs.includes('light') || osDark)) return 0.02;
    return 1;
  }

  function backdropLum(el) {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      if (n === root && root.classList.contains(CL + '-bg')) break; // fond blanc forcé par nous : pas celui du site
      const cs = getComputedStyle(n);
      const c = parseColor(cs.backgroundColor);
      if (c && c.a > 0.6) return lum(c);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') return null; // image/dégradé : inconnu
    }
    return canvasDefaultLum();
  }

  // Échantillonne une grille de points du viewport -> luminance moyenne (0 = noir, 1 = blanc)
  function measure() {
    const N = 6;
    let sum = 0, cnt = 0;
    for (let i = 0; i < N; i++) {
      for (let j = 0; j < N; j++) {
        const el = document.elementFromPoint((i + 0.5) * innerWidth / N, (j + 0.5) * innerHeight / N);
        if (!el || el.id === 'sdm-ui-host' || el.id === 'sdm-pick-host') continue;
        const l = backdropLum(el);
        if (l !== null) { sum += l; cnt++; }
      }
    }
    return cnt >= N * N * 0.5 ? sum / cnt : null; // null = pas assez fiable
  }

  /* ------------------ Détection d'un mode sombre fourni par le site ------------------ */
  const THEME_ATTRS = ['data-theme', 'data-bs-theme', 'data-color-mode', 'data-color-scheme', 'data-mode', 'data-appearance', 'data-theme-mode', 'theme'];
  const ATTR_RE = new RegExp('^(html|body|:root)?\\[\\s*(' + THEME_ATTRS.join('|') + ')\\s*=\\s*["\']?([\\w-]*(?:dark|night)[\\w-]*)["\']?\\s*\\]', 'i');
  const CLASS_RE = /^(html|body|:root)?\.((?:theme-|is-|mode-|color-)?(?:dark|night)(?:-mode|-theme|mode)?)(?=$|[\s>+~:[,])/i;
  const OPP_RE = /(^|[-_\s])(light|day)(?=$|[-_\s])/i;

  // "light" -> "dark", "theme-light" -> "theme-dark", "Day" -> "Night"...
  function opposite(val) {
    if (!val || !OPP_RE.test(val)) return null;
    return val.replace(OPP_RE, (m, pre, w) => {
      const d = w.toLowerCase() === 'light' ? 'dark' : 'night';
      if (w === w.toUpperCase()) return pre + d.toUpperCase();
      return pre + (w[0] === w[0].toUpperCase() ? d[0].toUpperCase() + d.slice(1) : d);
    });
  }

  const targetEl = (m) => (m.target === 'body' ? document.body : root);

  function applyMethod(m) {
    const el = targetEl(m);
    if (!el) return false;
    if (m.kind === 'attr') { if (el.getAttribute(m.name) !== m.value) el.setAttribute(m.name, m.value); }
    else { if (m.remove) el.classList.remove(m.remove); el.classList.add(m.value); }
    return true;
  }

  function revertMethod(m) {
    const el = targetEl(m);
    if (!el) return;
    if (m.kind === 'attr') { if (m.prev == null) el.removeAttribute(m.name); else el.setAttribute(m.name, m.prev); }
    else { el.classList.remove(m.value); if (m.remove) el.classList.add(m.remove); }
  }

  const inEffect = (m) => {
    const el = targetEl(m);
    if (!el) return true;
    return m.kind === 'attr' ? el.getAttribute(m.name) === m.value : el.classList.contains(m.value);
  };

  // Réapplique le thème du site si son JS l'écrase (hydratation, framework...)
  let nativeObs = null;
  function keepNative(m) {
    if (nativeObs) return;
    let n = 0;
    nativeObs = new MutationObserver(() => { if (n < 8 && !inEffect(m)) { n++; applyMethod(m); } });
    nativeObs.observe(root, { attributes: true });
    onReady(() => { if (document.body && nativeObs) nativeObs.observe(document.body, { attributes: true }); });
  }

  function disableNative() {
    if (nativeObs) { nativeObs.disconnect(); nativeObs = null; }
    if (site.native) revertMethod(site.native);
  }

  const LABEL_RE = /dark|night|sombre|nuit|theme|thème|appearance|apparence|dunkel|modo oscuro|tema|темн|тема/i;
  const IDCLS_RE = /(theme|dark|night|color-?mode|color-?scheme|appearance)[\w-]*(toggle|switch|btn|button|selector|changer|picker)|(toggle|switch|btn|button|selector|changer|picker)[\w-]*(theme|dark|night|color-?mode|color-?scheme|appearance)/i;
  const TEXT_RE = /^(dark( mode)?|light( mode)?|night( mode)?|mode (sombre|clair|nuit)|th[eè]me( sombre| clair)?|apparence|appearance)$/i;

  // Cherche un bouton / interrupteur de thème dans la page (jamais un vrai lien de navigation)
  function findToggle() {
    const els = document.querySelectorAll(
      'button,[role="switch"],[role="button"],[role="menuitem"],a[href^="#"],a[href^="javascript"],a:not([href]),input[type=checkbox],label,[aria-label],[title],[data-testid]');
    let best = null, bestScore = 1, n = 0, bestLabel = '';
    for (const el of els) {
      if (++n > 2500) break;
      const okTag = /^(BUTTON|INPUT|LABEL|A)$/.test(el.tagName) || el.matches('[role="switch"],[role="button"],[role="menuitem"]');
      if (!okTag) continue;
      if (el.tagName === 'A' && /^https?:/i.test(el.getAttribute('href') || '')) continue;
      const label = (el.getAttribute('aria-label') || el.getAttribute('title') || '').trim();
      const idcls = (el.id || '') + ' ' + (typeof el.className === 'string' ? el.className : '') + ' ' + (el.getAttribute('data-testid') || '');
      const text = (el.textContent || '').trim();
      let score = 0;
      if (label && label.length <= 60 && LABEL_RE.test(label)) score += 3;
      if (IDCLS_RE.test(idcls)) score += 2;
      if (text.length <= 24 && TEXT_RE.test(text)) score += 2;
      if (score <= bestScore) continue;
      if (el.tagName !== 'INPUT') {
        const r = el.getBoundingClientRect();
        if (r.width < 8 || r.height < 8) continue;
      }
      best = el; bestScore = score;
      bestLabel = (label || (text.length <= 24 ? text : '') || el.id || 'thème').slice(0, 30);
    }
    return best ? { el: best, label: bestLabel } : null;
  }

  // Analyse complète : le site a-t-il son propre mode sombre / clair ?
  function detectNativeTheme() {
    const info = { auto: false, methods: [], toggle: null, toggleLabel: '', storageKey: '', blocked: 0 };
    const counts = new Map();
    const keyOf = (m) => [m.kind, m.name || '', m.value, m.target].join('|');
    const note = (m) => { const k = keyOf(m); const e = counts.get(k); if (e) e.n++; else counts.set(k, { m, n: 1 }); };
    let budget = 40000;

    const visit = (rules) => {
      for (const r of rules) {
        if (--budget < 0) return;
        if (r.media && /prefers-color-scheme\s*:\s*dark/i.test(r.media.mediaText)) info.auto = true;
        if (r.cssRules && r.cssRules.length) visit(r.cssRules);
        if (!r.selectorText) continue;
        for (const part of r.selectorText.split(',')) {
          const s = part.trim();
          let m = ATTR_RE.exec(s);
          if (m) { note({ kind: 'attr', name: m[2].toLowerCase(), value: m[3], target: /^body/i.test(m[1] || '') ? 'body' : 'html' }); continue; }
          m = CLASS_RE.exec(s);
          if (m && (m[1] || /^\.\S+\s/.test(s))) note({ kind: 'class', value: m[2], target: /^body/i.test(m[1] || '') ? 'body' : 'html' });
        }
      }
    };

    for (const sh of document.styleSheets) {
      if (sh.ownerNode && sh.ownerNode.id === 'sdm-style') continue; // notre propre feuille
      try {
        if (sh.media && /prefers-color-scheme\s*:\s*dark/i.test(sh.media.mediaText)) info.auto = true;
        visit(sh.cssRules);
      } catch { info.blocked++; } // feuille d'un autre domaine (CORS) : illisible
    }

    const meta = document.querySelector('meta[name="color-scheme"]');
    if (/dark/i.test((getComputedStyle(root).colorScheme || '') + ' ' + (meta ? meta.content : ''))) info.auto = true;

    const list = [...counts.values()].filter((e) => e.n >= 2 || e.m.kind === 'attr').sort((a, b) => b.n - a.n).map((e) => e.m);
    const seen = new Set(list.map(keyOf));

    // Déductions depuis l'état actuel : data-theme="light" => essayer "dark", class="light" => "dark"...
    for (const el of [root, document.body]) {
      if (!el) continue;
      const t = el === root ? 'html' : 'body';
      for (const a of THEME_ATTRS) {
        const v = el.getAttribute(a);
        const o = opposite(v);
        if (o) { const m = { kind: 'attr', name: a, value: o, target: t }; if (!seen.has(keyOf(m))) { seen.add(keyOf(m)); list.push(m); } }
      }
      for (const c of el.classList) {
        if (c === CL || c === CL + '-bg') continue;
        const o = opposite(c);
        if (o) { const m = { kind: 'class', value: o, target: t }; if (!seen.has(keyOf(m))) { seen.add(keyOf(m)); list.push(m); } }
      }
    }

    info.methods = list.slice(0, 4).map((m) => {
      const el = targetEl(m) || root;
      if (m.kind === 'attr') m.prev = el.getAttribute(m.name);
      else m.remove = [...el.classList].find((c) => { const o = opposite(c); return o && o.toLowerCase() === m.value.toLowerCase(); }) || [...el.classList].find((c) => OPP_RE.test(c)) || null;
      return m;
    });

    const tg = findToggle();
    if (tg) { info.toggle = tg.el; info.toggleLabel = tg.label; }

    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (/theme|color-?scheme|dark|appearance|color-?mode/i.test(k) && /light|dark|system|auto|day|night/i.test(String(localStorage.getItem(k)).slice(0, 40))) { info.storageKey = k; break; }
      }
    } catch { /* ignore */ }

    return info;
  }

  // Essaie les réglages détectés ; vérifie que la page est réellement devenue sombre, sinon annule
  async function tryNative(info) {
    const T = cfg.threshold - 0.1;
    for (const m of info.methods) {
      applyMethod(m);
      await sleep(500);
      const l = measure();
      if (l !== null && l < T) {
        if (isActive()) disable(); // plus de double inversion
        suspended = false;
        await saveSite({ state: 'native', native: m });
        keepNative(m);
        return { ok: true, how: 'css' };
      }
      revertMethod(m);
    }
    if (info.toggle && info.toggle.isConnected) {
      info.toggle.click();
      await sleep(800);
      const l = measure();
      return { ok: l !== null && l < T, how: 'toggle' }; // le site mémorise lui-même son choix
    }
    return { ok: false, how: 'none' };
  }

  /* --- Cohabitation : si le site passe lui-même en sombre, on suspend le filtre (sinon double inversion) --- */
  let suspended = false, watchStarted = false, syncTimer = 0;

  function syncWithSite() {
    if (site.state !== 'on') return;
    const l = measure(); // mesure sur les couleurs réelles du site : non affectée par le filtre
    if (l === null) return;
    if (isActive() && l < cfg.threshold - 0.15) { disable(); suspended = true; }
    else if (suspended && l >= cfg.threshold) { suspended = false; enable(); }
  }

  function startThemeWatch() {
    if (watchStarted) return;
    watchStarted = true;
    const sched = () => { clearTimeout(syncTimer); syncTimer = setTimeout(syncWithSite, 400); };
    const mo = new MutationObserver(sched);
    mo.observe(root, { attributes: true });
    onReady(() => { if (document.body) mo.observe(document.body, { attributes: true }); });
    try { matchMedia('(prefers-color-scheme: dark)').addEventListener('change', sched); } catch { /* ignore */ }
  }

  /* ---------------------------------- UI : petit message en bas à droite ---------------------------------- */
  let host = null, shadow = null, closeTimer = 0;

  const UI_CSS = `
:host{all:initial}
.wrap{position:relative;font:13px/1.3 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#e8eaf0}
.pill{display:flex;align-items:center;gap:8px;background:#1c1f26;border:1px solid #343a46;border-radius:999px;
  padding:6px 8px 6px 14px;box-shadow:0 6px 24px rgba(0,0,0,.4);animation:in .18s ease-out}
@keyframes in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.tx{white-space:nowrap}
button{font:inherit;cursor:pointer;border-radius:999px;border:0;background:#2b303b;color:#e8eaf0;padding:5px 11px}
button:hover{background:#363d4b}
button.p{background:#4c7dff;color:#fff}
button.p:hover{background:#3f6ae0}
button.i{background:none;padding:4px 8px;color:#a9b0bf}
button.i:hover{background:#2b303b;color:#fff}
.menu{position:absolute;right:0;bottom:calc(100% + 8px);min-width:240px;background:#1c1f26;border:1px solid #343a46;
  border-radius:12px;padding:4px;box-shadow:0 8px 30px rgba(0,0,0,.45)}
.menu button{display:block;width:100%;text-align:left;background:none;border-radius:8px;padding:8px 10px}
.menu button:hover{background:#2b303b}
@media (prefers-reduced-motion:reduce){.pill{animation:none}}
`;

  function h(tag, attrs = {}, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'on') for (const [ev, fn] of Object.entries(v)) e.addEventListener(ev, fn);
      else if (k === 'class') e.className = v;
      else if (k === 'style') e.style.cssText = v;
      else e.setAttribute(k, v);
    }
    e.append(...kids);
    return e;
  }

  function ensureHost() {
    if (host && host.isConnected) return;
    host = document.createElement('div');
    host.id = 'sdm-ui-host';
    host.style.cssText = 'all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647;';
    shadow = host.attachShadow({ mode: 'closed' });
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(UI_CSS);
      shadow.adoptedStyleSheets = [sheet];
    } catch {
      const st = document.createElement('style');
      st.textContent = UI_CSS;
      shadow.appendChild(st);
    }
    root.appendChild(host);
  }

  function setCard(card) {
    ensureHost();
    [...shadow.childNodes].forEach((n) => { if (n.nodeName !== 'STYLE') n.remove(); });
    shadow.appendChild(card);
  }

  function closeUI() {
    clearTimeout(closeTimer);
    if (host) { host.remove(); host = shadow = null; }
  }

  const snooze = () => { try { sessionStorage.setItem(SNOOZE_KEY, '1'); } catch { /* ignore */ } closeUI(); };

  // Petit message : texte + boutons d'action + menu "⋯" optionnel + croix
  function showPill({ text, actions = [], menu = [], close = true, onClose = closeUI, autoClose = 0 }) {
    clearTimeout(closeTimer);
    const menuBox = h('div', { class: 'menu', style: 'display:none' },
      ...menu.map(([label, fn]) => h('button', { on: { click: fn } }, label)));
    const pill = h('div', { class: 'pill' },
      h('span', {}, '🌙'),
      h('span', { class: 'tx' }, text),
      ...actions.map(([label, fn, primary]) => h('button', primary ? { class: 'p', on: { click: fn } } : { on: { click: fn } }, label)),
      menu.length ? h('button', {
        class: 'i', title: 'Plus d’options',
        on: { click: () => { menuBox.style.display = menuBox.style.display === 'none' ? 'block' : 'none'; } },
      }, '⋯') : '',
      close ? h('button', { class: 'i', title: 'Fermer', on: { click: onClose } }, '✕') : '');
    setCard(h('div', { class: 'wrap' }, menu.length ? menuBox : '', pill));
    if (autoClose) closeTimer = setTimeout(closeUI, autoClose);
  }

  function turnOff() {
    if (site.state === 'native') { disableNative(); saveSite({ state: 'off', native: null }); }
    else { disable(); suspended = false; saveSite({ state: 'off' }); }
  }

  function clearExceptions() {
    saveSite({ keep: [], skip: [] });
    document.querySelectorAll('[data-sdm-keep],[data-sdm-skip]').forEach((e) => { e.removeAttribute('data-sdm-keep'); e.removeAttribute('data-sdm-skip'); });
    if (isActive()) scanKeep();
  }

  // "Mode sombre activé" (disparaît seul au bout de quelques secondes)
  function showActive() {
    const menu = [];
    if (isActive()) {
      menu.push(['🎯 Choisir un élément à corriger', () => { closeUI(); startPicker(); }]);
      const n = site.keep.length + site.skip.length;
      if (n) menu.push(['Effacer mes corrections (' + n + ')', () => { clearExceptions(); closeUI(); }]);
    }
    showPill({
      text: 'Mode sombre activé',
      actions: [['Désactiver', () => { turnOff(); closeUI(); }]],
      menu,
      autoClose: 6000,
    });
  }

  function useFilter() {
    enable();
    saveSite({ state: 'on' });
    startThemeWatch();
    showActive();
  }

  async function useNativeUI(info) {
    showPill({ text: 'Test du thème du site…', close: false });
    const r = await tryNative(info);
    if (r.ok) { if (r.how === 'css') showActive(); else closeUI(); return; }
    showPill({
      text: r.how === 'toggle' ? 'Le site n’a pas basculé (menu de choix ?)' : 'Thème du site inapplicable',
      actions: [['Utiliser le filtre', useFilter, true]],
    });
  }

  // "Mode sombre disponible" (le site a le sien) ou "conseillé" (page lumineuse, on propose le filtre)
  function showSuggestion(info) {
    const canNative = !!info && (info.methods.length > 0 || !!info.toggle);
    const menu = [['Ne plus proposer sur ce site', () => { saveSite({ state: 'off' }); closeUI(); }]];
    if (canNative) {
      menu.unshift(['Utiliser le filtre à la place', useFilter]);
      showPill({ text: 'Mode sombre disponible', actions: [['Activer', () => useNativeUI(info), true]], menu, onClose: snooze });
    } else {
      showPill({ text: 'Mode sombre conseillé', actions: [['Activer', useFilter, true]], menu, onClose: snooze });
    }
  }

  function detect() {
    if (!cfg.autoPrompt || isActive() || site.state === 'off' || site.state === 'native') return;
    try { if (sessionStorage.getItem(SNOOZE_KEY)) return; } catch { /* ignore */ }
    const l = measure();
    if (l !== null && l >= cfg.threshold) showSuggestion(detectNativeTheme());
  }

  /* ---------------------------- Sélecteur d'éléments (exceptions) ---------------------------- */
  let pickerCleanup = null;

  const isMedia = (el) => /^(IMG|VIDEO|CANVAS|IFRAME|EMBED|OBJECT)$/.test(el.tagName) || /background-image/i.test(el.getAttribute('style') || '');

  function cssPath(el) {
    const parts = [];
    for (let n = el; n && n.nodeType === 1 && n !== root; n = n.parentElement) {
      if (n.id && /^[A-Za-z][\w-]*$/.test(n.id) && document.querySelectorAll('#' + CSS.escape(n.id)).length === 1) { parts.unshift('#' + CSS.escape(n.id)); break; }
      let p = n.tagName.toLowerCase();
      const parent = n.parentElement;
      if (parent) {
        const sibs = [...parent.children].filter((c) => c.tagName === n.tagName);
        if (sibs.length > 1) p += ':nth-of-type(' + (sibs.indexOf(n) + 1) + ')';
      }
      parts.unshift(p);
    }
    return parts.join(' > ');
  }

  const hits = (sel, el) => { try { return [...document.querySelectorAll(sel)].includes(el); } catch { return false; } };

  function describeAction(el) {
    if (el.closest('[data-sdm-skip]')) return 'Clic : rétablir le comportement automatique';
    if (el.closest('[data-sdm-keep]')) return 'Clic : forcer l’inversion de ce bloc';
    if (isMedia(el)) return 'Clic : forcer l’inversion de cette image / vidéo';
    return 'Clic : préserver les couleurs d’origine de cet élément';
  }

  function toggleException(el) {
    const sk = el.closest('[data-sdm-skip]');
    if (sk) { // retire l'exception "forcer l'inversion"
      sk.removeAttribute('data-sdm-skip');
      saveSite({ skip: site.skip.filter((s) => !hits(s, sk)) });
      scanKeep();
      return;
    }
    const kp = el.closest('[data-sdm-keep]');
    if (kp) { // bloc conservé (auto ou manuel) -> on force son inversion
      kp.removeAttribute('data-sdm-keep');
      kp.setAttribute('data-sdm-skip', '');
      saveSite({ keep: site.keep.filter((s) => !hits(s, kp)), skip: [...site.skip, cssPath(kp)] });
      return;
    }
    if (isMedia(el)) { // image/vidéo normalement préservée -> on force son inversion
      el.setAttribute('data-sdm-skip', '');
      saveSite({ skip: [...site.skip, cssPath(el)] });
      return;
    }
    el.setAttribute('data-sdm-keep', ''); // élément normal -> on préserve ses couleurs
    saveSite({ keep: [...site.keep, cssPath(el)] });
  }

  function startPicker() {
    if (pickerCleanup) return { ok: true };
    if (!isActive()) return { ok: false, reason: 'Active d’abord le mode filtre pour choisir des éléments.' };

    const ph = document.createElement('div');
    ph.id = 'sdm-pick-host';
    ph.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483646;pointer-events:none;';
    const sh = ph.attachShadow({ mode: 'closed' });
    const box = h('div', { style: 'position:fixed;display:none;box-sizing:border-box;border:2px dashed #4c7dff;background:rgba(76,125,255,.18);pointer-events:none;' });
    const line = h('div', { style: 'opacity:.85;margin-top:2px;' }, 'Survole un élément…');
    const banner = h('div', {
      style: 'position:fixed;left:50%;top:12px;transform:translateX(-50%);font:13px/1.4 system-ui,sans-serif;background:#1c1f26;color:#e8eaf0;' +
        'border:1px solid #343a46;border-radius:10px;padding:8px 14px;box-shadow:0 6px 24px rgba(0,0,0,.45);text-align:center;max-width:90vw;',
    }, h('div', { style: 'font-weight:600' }, '🎯 Choisis un élément (Échap pour terminer)'), line);
    sh.append(box, banner);
    root.appendChild(ph);

    const pointEl = (e) => document.elementFromPoint(e.clientX, e.clientY);
    const stop = (e) => { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); };
    const onMove = (e) => {
      const el = pointEl(e);
      if (!el || el === ph) return;
      const r = el.getBoundingClientRect();
      Object.assign(box.style, { display: 'block', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
      line.textContent = describeAction(el);
    };
    const onClick = (e) => { stop(e); const el = pointEl(e); if (el && el !== ph) toggleException(el); };
    const onKey = (e) => { if (e.key === 'Escape') { stop(e); cleanup(); } };
    const swallow = ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'auxclick', 'contextmenu'];

    function cleanup() {
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
      swallow.forEach((t) => document.removeEventListener(t, stop, true));
      ph.remove();
      pickerCleanup = null;
    }
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
    swallow.forEach((t) => document.addEventListener(t, stop, true));
    pickerCleanup = cleanup;
    return { ok: true };
  }

  /* ----------------------------------- Raccourcis ----------------------------------- */
  function toggle() {
    if (site.state === 'native' || site.state === 'on' || isActive()) {
      turnOff();
      showPill({ text: 'Mode sombre désactivé', close: false, autoClose: 2500 });
    } else {
      enable();
      saveSite({ state: 'on' });
      startThemeWatch();
      showActive();
    }
  }

  window.addEventListener('keydown', (e) => {
    if (!(e.altKey && e.shiftKey)) return;
    if (e.code === 'KeyD') { e.preventDefault(); toggle(); }          // activer / désactiver
    else if (e.code === 'KeyP') {                                      // choisir un élément à corriger
      e.preventDefault();
      if (isActive()) startPicker();
      else showPill({ text: 'Active d’abord le mode sombre (Alt+Shift+D)', close: false, autoClose: 3000 });
    }
  }, true);

  /* ------------------------------ Dialogue avec le popup ------------------------------ */
  const currentMode = () => (site.state === 'native' ? 'native' : site.state === 'on' ? 'filter' : 'off');

  function status() {
    return {
      ok: true, host: HOST, mode: currentMode(), active: isActive(), suspended,
      exceptions: site.keep.length + site.skip.length, picking: !!pickerCleanup,
    };
  }

  async function setMode(mode) {
    closeUI();
    if (pickerCleanup) pickerCleanup();
    if (mode === 'off') {
      turnOff();
      return { ok: true };
    }
    if (mode === 'filter') {
      if (site.state === 'native') { disableNative(); await saveSite({ native: null }); }
      suspended = false;
      enable();
      await saveSite({ state: 'on' });
      startThemeWatch();
      return { ok: true };
    }
    if (mode === 'native') {
      const wasFilter = isActive();
      if (wasFilter) disable(); // on teste le thème du site sans notre filtre par-dessus
      const r = await tryNative(detectNativeTheme());
      if (r.ok) {
        if (r.how === 'toggle') await saveSite({ state: 'off', native: null }); // le site mémorise lui-même son choix
        return { ok: true, how: r.how };
      }
      if (wasFilter) enable();
      return { ok: false, how: r.how };
    }
    return { ok: false };
  }

  if (api && api.runtime && api.runtime.onMessage) {
    api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || msg.sdm !== true) return;
      (async () => {
        switch (msg.cmd) {
          case 'status': return status();
          case 'mode': await setMode(msg.mode); return status();
          case 'picker': { const r = startPicker(); return { ...status(), ...r }; }
          case 'clear': clearExceptions(); return status();
          default: return { ok: false };
        }
      })().then(sendResponse, () => sendResponse({ ok: false }));
      return true; // réponse asynchrone
    });
  }

  // Réglages modifiés dans le popup : appliqués en direct sur tous les onglets
  if (!NO_STORAGE && api.storage.onChanged) {
    api.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.cfg) return;
      cfg = { ...DEFAULTS, ...(changes.cfg.newValue || {}) };
      if (isActive()) applyCss();
    });
  }

  /* ----------------------------------- Init ----------------------------------- */
  (async () => {
    const got = NO_STORAGE ? {} : (await safe(() => api.storage.local.get(['cfg', SITE_KEY]))) || {};
    cfg = { ...DEFAULTS, ...(got.cfg || {}) };
    site = { state: null, native: null, keep: [], skip: [], ...(got[SITE_KEY] || {}) };

    // Application immédiate (avant le rendu) pour éviter le flash blanc
    if (site.state === 'on') enable();
    if (site.state === 'native' && site.native) { applyMethod(site.native); keepNative(site.native); }

    onReady(() => {
      if (site.state === 'native') {
        if (site.native) { applyMethod(site.native); keepNative(site.native); }
        return;
      }
      if (site.state === 'on') {
        if (!isActive() && !suspended) enable();
        updateBgClass();
        scanKeep();
        startObserver();
        startThemeWatch();
        setTimeout(syncWithSite, 600);
        return;
      }
      if (site.state === 'off') return;
      const run = () => setTimeout(detect, 700); // laisse le temps aux styles tardifs
      if (document.readyState === 'complete') run();
      else window.addEventListener('load', run, { once: true });
    });
  })();
})();
