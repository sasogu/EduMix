// Vista compacta: barra del reproductor fija arriba, pestañas con las listas
// fijadas y la lista de pistas en filas de una línea. Solo se activa con el
// botón de la cabecera y se recuerda en este dispositivo. No duplica la lógica:
// reutiliza los controles existentes y cambia de lista con setActivePlaylist.

export const COMPACT_KEY = 'edumix-compact-view';
export const PINNED_KEY = 'edumix-pinned-playlists';

export function loadPinnedIds(storage) {
  try {
    const raw = JSON.parse(storage?.getItem(PINNED_KEY) || '[]');
    return Array.isArray(raw) ? raw.filter(id => typeof id === 'string' && id) : [];
  } catch {
    return [];
  }
}

// Listas fijadas que siguen existiendo, en el orden de la app.
export function pinnedPlaylists(playlists, pinnedIds) {
  const pinned = new Set(pinnedIds);
  return (playlists || []).filter(pl => pl && pinned.has(pl.id));
}

export function createCompactView({
  document: doc = globalThis.document,
  storage = globalThis.localStorage,
  getPlaylists,
  getActivePlaylistId,
  getPlayingPlaylistId,
  setActivePlaylist,
  openPlaylistPicker,
  getUpcoming = () => [],
  getQueueSize = () => 0,
  playIndex = () => {},
  upNextCount = 5,
}) {
  const $ = id => doc?.getElementById?.(id) || null;
  const toggleBtn = $('compactToggle');
  const tabsEl = $('compactTabs');
  const upNextEl = $('upNext');
  const upNextListEl = $('upNextList');
  const upNextEmptyEl = $('upNextEmpty');
  let sideOpen = false;
  let lastUpNextSignature = '';
  let pinnedIds = loadPinnedIds(storage);
  let enabled = false;
  let lastSignature = '';
  let lastActiveId = null;

  function savePinned() {
    try { storage?.setItem(PINNED_KEY, JSON.stringify(pinnedIds)); } catch {}
  }

  function isPinned(id) {
    return pinnedIds.includes(id);
  }

  function togglePin(id) {
    if (!id) return;
    pinnedIds = isPinned(id) ? pinnedIds.filter(p => p !== id) : [...pinnedIds, id];
    savePinned();
    lastSignature = '';
    render();
  }

  function makeButton(className, text, { label, title } = {}) {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = className;
    btn.textContent = text;
    if (label) btn.setAttribute('aria-label', label);
    if (title) btn.title = title;
    return btn;
  }

  function render() {
    if (!tabsEl) return;
    const playlists = getPlaylists() || [];
    // Descarta fijaciones de listas borradas
    const existing = new Set(playlists.map(pl => pl.id));
    if (pinnedIds.some(id => !existing.has(id)) && playlists.length) {
      pinnedIds = pinnedIds.filter(id => existing.has(id));
      savePinned();
    }
    const activeId = getActivePlaylistId();
    const playingId = getPlayingPlaylistId();
    const signature = JSON.stringify([activeId, playingId, pinnedIds, sideOpen, getQueueSize(),
      playlists.map(pl => [pl.id, pl.name, !!pl.isAuto, !!pl.isAudiobook])]);
    if (signature === lastSignature) return;
    lastSignature = signature;
    const fragment = doc.createDocumentFragment();

    const tabs = pinnedPlaylists(playlists, pinnedIds);
    // La lista activa siempre aparece, aunque no esté fijada
    const active = playlists.find(pl => pl.id === activeId);
    if (active && !isPinned(active.id)) tabs.push(active);

    tabs.forEach(pl => {
      const name = pl.isAuto ? `${pl.name} (auto)` : pl.name;
      const btn = makeButton('compact-tab', '', { title: name });
      btn.setAttribute('role', 'tab');
      btn.dataset.playlistId = pl.id;
      const isActive = pl.id === activeId;
      btn.setAttribute('aria-selected', String(isActive));
      btn.classList.toggle('is-active', isActive);
      btn.classList.toggle('is-unpinned', !isPinned(pl.id));
      if (pl.id === playingId) {
        const dot = doc.createElement('span');
        dot.className = 'compact-tab-playing';
        dot.setAttribute('aria-label', 'Sonando');
        dot.textContent = '▶';
        btn.append(dot);
      }
      if (pl.isAudiobook) btn.append('📖 ');
      btn.append(name);
      fragment.append(btn);
    });

    if (active) {
      const pinned = isPinned(active.id);
      const pinBtn = makeButton('compact-tab-action ghost icon-button', pinned ? '📌' : '📍', {
        label: pinned ? 'Desfijar esta lista' : 'Fijar esta lista',
        title: pinned ? 'Desfijar esta lista' : 'Fijar esta lista en las pestañas',
      });
      pinBtn.dataset.action = 'pin';
      pinBtn.setAttribute('aria-pressed', String(pinned));
      fragment.append(pinBtn);
    }
    const moreBtn = makeButton('compact-tab-action ghost', 'Más…', { label: 'Todas las listas', title: 'Todas las listas' });
    moreBtn.dataset.action = 'more';
    fragment.append(moreBtn);

    // En pantallas estrechas, alterna entre la lista y la columna «A continuación»
    const queueSize = getQueueSize();
    const sideBtn = makeButton('compact-tab-action compact-side-toggle ghost',
      sideOpen ? 'Lista' : `Cola${queueSize ? ` (${queueSize})` : ''}`,
      { label: sideOpen ? 'Volver a la lista' : 'Ver cola y lo que sigue' });
    sideBtn.dataset.action = 'side';
    sideBtn.setAttribute('aria-pressed', String(sideOpen));
    fragment.append(sideBtn);

    tabsEl.replaceChildren(fragment);
    // Lleva la pestaña activa a la vista moviendo solo la fila, no la página
    if (activeId !== lastActiveId) {
      lastActiveId = activeId;
      const btn = tabsEl.querySelector('.compact-tab.is-active');
      if (btn && tabsEl.scrollWidth > tabsEl.clientWidth) {
        tabsEl.scrollLeft = Math.max(0, btn.offsetLeft - (tabsEl.clientWidth - btn.offsetWidth) / 2);
      }
    }
  }

  function setEnabled(value, { persist = true } = {}) {
    enabled = !!value;
    doc.body?.classList.toggle('is-compact', enabled);
    doc.body?.classList.toggle('compact-side-open', enabled && sideOpen);
    if (tabsEl) tabsEl.hidden = !enabled;
    if (upNextEl) upNextEl.hidden = !enabled;
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-pressed', String(enabled));
      toggleBtn.title = enabled ? 'Vista completa' : 'Vista compacta';
      toggleBtn.setAttribute('aria-label', toggleBtn.title);
      toggleBtn.textContent = enabled ? '☰' : '▭';
    }
    if (persist) {
      try { storage?.setItem(COMPACT_KEY, enabled ? '1' : '0'); } catch {}
    }
    lastSignature = '';
    lastUpNextSignature = '';
    if (enabled) { render(); renderUpNext(); }
  }

  // Próximas pistas del orden normal (las de la cola ya se ven en su lista)
  function renderUpNext() {
    if (!upNextEl || !upNextListEl) return;
    const items = (getUpcoming(upNextCount) || []).filter(item => !item.fromQueue);
    const signature = JSON.stringify(items.map(item => [item.index, item.title, item.duration]));
    if (signature === lastUpNextSignature) return;
    lastUpNextSignature = signature;
    const fragment = doc.createDocumentFragment();
    items.forEach(item => {
      const li = doc.createElement('li');
      li.className = 'up-next-item';
      const btn = makeButton('up-next-play', '', { title: `Reproducir: ${item.title}` });
      btn.dataset.index = String(item.index);
      const label = doc.createElement('span');
      label.className = 'up-next-label';
      label.textContent = item.title;
      btn.append(label);
      if (item.duration) {
        const time = doc.createElement('span');
        time.className = 'up-next-duration';
        time.textContent = item.duration;
        btn.append(time);
      }
      li.append(btn);
      fragment.append(li);
    });
    upNextListEl.replaceChildren(fragment);
    if (upNextEmptyEl) upNextEmptyEl.hidden = items.length > 0;
  }

  function setSideOpen(value) {
    sideOpen = !!value;
    doc.body?.classList.toggle('compact-side-open', enabled && sideOpen);
    lastSignature = '';
    if (enabled) render();
  }

  function refresh() {
    if (!enabled) return;
    render();
    renderUpNext();
  }

  function init() {
    toggleBtn?.addEventListener('click', () => setEnabled(!enabled));
    tabsEl?.addEventListener('click', event => {
      const target = event.target.closest('button');
      if (!target) return;
      if (target.dataset.action === 'pin') togglePin(getActivePlaylistId());
      else if (target.dataset.action === 'more') openPlaylistPicker();
      else if (target.dataset.action === 'side') setSideOpen(!sideOpen);
      else if (target.dataset.playlistId) setActivePlaylist(target.dataset.playlistId);
    });
    upNextListEl?.addEventListener('click', event => {
      const btn = event.target.closest('button[data-index]');
      if (btn) playIndex(Number(btn.dataset.index));
    });
    let stored = null;
    try { stored = storage?.getItem(COMPACT_KEY); } catch {}
    setEnabled(stored === '1', { persist: false });
  }

  return {
    init,
    refresh,
    setEnabled,
    isEnabled: () => enabled,
    setSideOpen,
    togglePin,
    isPinned,
  };
}
