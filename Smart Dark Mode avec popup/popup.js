(() => {
  'use strict';
  const api = globalThis.browser ?? globalThis.chrome;
  const $ = (id) => document.getElementById(id);
  const DEFAULTS = { threshold: 0.5, brightness: 0.9, contrast: 0.92, sepia: 0, saturation: 1.25, autoPrompt: true };
  const SLIDERS = ['brightness', 'contrast', 'saturation', 'sepia', 'threshold'];
  const pct = (v) => Math.round(v * 100) + ' %';

  let tabId = null;
  let cfg = { ...DEFAULTS };
  let st = null;

  const send = (msg) => api.tabs.sendMessage(tabId, { sdm: true, ...msg });

  function showUnavailable(msg, canReload) {
    $('app').hidden = true;
    $('unavailable').hidden = false;
    $('unavailableMsg').textContent = msg;
    $('reload').hidden = !canReload;
  }

  /* ----------------------------- Affichage de l'état ----------------------------- */
  function render() {
    $('host').textContent = st.host || '';
    document.querySelectorAll('.seg button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === st.mode)));

    let msg = 'Mode sombre désactivé sur ce site.';
    if (st.mode === 'filter') msg = st.suspended
      ? 'Filtre en pause : le site est déjà sombre.'
      : 'Filtre actif : aucun style du site n’est réécrit.';
    if (st.mode === 'native') msg = 'Le thème sombre propre au site est utilisé.';
    $('state').textContent = msg;

    const canPick = st.mode === 'filter' && st.active;
    $('pick').disabled = !canPick;
    $('pick').title = canPick ? '' : 'Disponible quand le mode « Filtre » est actif';
    $('clear').hidden = !st.exceptions;
    $('clear').textContent = 'Effacer mes corrections sur ce site (' + st.exceptions + ')';
  }

  function renderCfg() {
    for (const k of SLIDERS) { $(k).value = cfg[k]; $(k).nextElementSibling.textContent = pct(cfg[k]); }
    $('autoPrompt').checked = !!cfg.autoPrompt;
  }

  /* ----------------------------- Actions ----------------------------- */
  async function setMode(mode) {
    const buttons = document.querySelectorAll('.seg button');
    buttons.forEach((b) => { b.disabled = true; });
    if (mode === 'native') $('state').textContent = 'Test du thème du site…';
    try {
      const r = await send({ cmd: 'mode', mode });
      st = r;
      render();
      if (mode === 'native' && r.mode !== 'native') {
        $('state').textContent = r.mode === 'off' && r.ok
          ? 'Basculé via le bouton du site (le site retient son choix).'
          : 'Ce site n’a pas de thème sombre utilisable : utilise le filtre.';
      }
    } catch { showUnavailable('Impossible de joindre la page. Recharge-la puis rouvre ce menu.', true); }
    buttons.forEach((b) => { b.disabled = false; });
  }

  async function pick() {
    try {
      const r = await send({ cmd: 'picker' });
      if (r && r.ok) window.close(); else if (r && r.reason) $('state').textContent = r.reason;
    } catch { showUnavailable('Impossible de joindre la page. Recharge-la puis rouvre ce menu.', true); }
  }

  async function clearFixes() {
    try { st = await send({ cmd: 'clear' }); render(); } catch { /* ignore */ }
  }

  let saveTimer = 0;
  const saveCfg = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => api.storage.local.set({ cfg }), 60); };

  /* ----------------------------- Init ----------------------------- */
  async function init() {
    const got = await api.storage.local.get('cfg').catch(() => ({}));
    cfg = { ...DEFAULTS, ...(got.cfg || {}) };

    document.querySelectorAll('.seg button').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
    $('pick').addEventListener('click', pick);
    $('clear').addEventListener('click', clearFixes);
    $('reload').addEventListener('click', () => { api.tabs.reload(tabId); window.close(); });
    for (const k of SLIDERS) {
      $(k).addEventListener('input', () => { cfg[k] = parseFloat($(k).value); $(k).nextElementSibling.textContent = pct(cfg[k]); saveCfg(); });
    }
    $('autoPrompt').addEventListener('change', () => { cfg.autoPrompt = $('autoPrompt').checked; saveCfg(); });
    $('resetCfg').addEventListener('click', () => { cfg = { ...DEFAULTS }; renderCfg(); saveCfg(); });
    renderCfg();

    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    if (!tab || tab.id == null) { showUnavailable('Aucun onglet actif.'); return; }
    tabId = tab.id;
    try {
      st = await send({ cmd: 'status' });
      if (!st || !st.ok) throw new Error('no status');
      $('app').hidden = false;
      render();
    } catch {
      showUnavailable('Cette page n’est pas compatible (page système, boutique d’extensions, visionneuse PDF…) ou elle a été ouverte avant l’installation de l’extension.', true);
    }
  }
  init();
})();
