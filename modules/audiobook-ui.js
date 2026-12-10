// Audiolibros: controlador de interfaz y comportamiento.
// Une el almacén de progreso (audiobook-progress.js), los capítulos internos (chapters.js),
// la sincronización ligera con la nube y el panel del reproductor. El estado del reproductor
// llega por dependencias (funciones), así que este módulo no conoce el Web Audio ni las listas.
import {
  createAudiobookStore,
  clampRate,
  rewindSecondsAfterPause,
  SKIP_BACK_SECONDS,
  SKIP_FORWARD_SECONDS,
} from './audiobook-progress.js';
import { chapterIndexAt, chapterStepTarget } from './chapters.js';
import { formatResumeTime } from './resume-position.js';

const SYNC_DEBOUNCE_MS = 15000;
const SYNC_BEFORE_PLAY_MS = 3000;
const SAVE_INTERVAL_MS = 5000;
const NOTICE_MS = 4000;
const OTHER_DEVICE_NOTICE = 'Continúas donde lo dejaste en otro dispositivo';

export function createAudiobookController({
  state,
  storage,
  document: doc = globalThis.document,
  getActivePlaylist,
  getActiveSync,
  getActivePlayer,
  getTrackLabel,
  playTrack,
  getNextIndex,
  ensureContextRunning,
  scheduleAutoAdvance,
  updateControls,
  updateMediaSessionPlaybackState,
  updateSpeedUI,
  renderPlaylist,
  persistLocalPlaylist,
  resetPlaybackOrder,
  finishSleepTimer,
  showAppPrompt,
  elements = {},
  now = () => Date.now(),
}) {
  const $ = id => doc?.getElementById?.(id) || null;

  // ---------- Sincronización ligera con la nube (_audiobook.json) ----------
  // Independiente de la sincronización automática: 15 s después del último cambio,
  // al salir/volver a la app y antes de reanudar.
  let syncTimer = null;
  let syncInFlight = null;

  function syncProgress({ timeoutMs = 0 } = {}) {
    const sync = getActiveSync();
    if (!sync?.syncAudiobookOnly) return Promise.resolve(false);
    if (!syncInFlight) {
      syncInFlight = sync.syncAudiobookOnly()
        .catch(error => { console.warn('No se pudo sincronizar el progreso de audiolibros', error); return false; })
        .finally(() => { syncInFlight = null; });
    }
    if (!(timeoutMs > 0)) return syncInFlight;
    // Sin bloquear la reproducción más de `timeoutMs` si la red va lenta
    return Promise.race([syncInFlight, new Promise(resolve => setTimeout(() => resolve(false), timeoutMs))]);
  }

  function scheduleSync() {
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(() => { syncTimer = null; syncProgress(); }, SYNC_DEBOUNCE_MS);
  }

  function flushSync() {
    if (syncTimer) { clearTimeout(syncTimer); syncTimer = null; }
    return syncProgress();
  }

  const store = createAudiobookStore(storage, now, scheduleSync);

  // ---------- Estado básico ----------
  const activeBook = () => {
    const book = getActivePlaylist();
    return book?.isAudiobook ? book : null;
  };
  const isActive = () => Boolean(activeBook());
  const currentTrack = () => state.tracks[state.currentIndex] || null;

  let pausedAt = 0;
  let lastSave = 0;

  // Guarda la posición del capítulo que suena (como mucho cada 5 s salvo `force`)
  function persistProgress(player, { force = false } = {}) {
    if (!player || player !== getActivePlayer()) return;
    const book = activeBook();
    const track = currentTrack();
    if (!book || !track || player.trackId !== track.id) return;
    const t = now();
    if (!force && t - lastSave < SAVE_INTERVAL_MS) return;
    lastSave = t;
    store.recordPosition(book.id, track.id, player.audio.currentTime, player.audio.duration);
    if (getCurrentChapters().length) renderChaptersList();
  }

  function persistCurrent() {
    try { persistProgress(getActivePlayer(), { force: true }); } catch {}
  }

  // ---------- Inicio de pista ----------
  // Capítulo por el que continuar al pulsar «Reproducir»; -1 si no hay progreso
  function getStartTrackIndex() {
    const book = activeBook();
    if (!book) return -1;
    const trackId = store.getCurrentTrackId(book.id);
    return trackId ? state.tracks.findIndex(t => t?.id === trackId) : -1;
  }

  // Ajustes de playTrack en audiolibros: sin fundido y desde la posición guardada (con rebobinado)
  function prepareTrackStart(track, options = {}) {
    persistCurrent(); // posición exacta de la pista que se abandona
    const book = activeBook();
    const explicitStart = Number.isFinite(options.startAt);
    if (!book) return { fade: options.fade ?? true, startAt: explicitStart ? options.startAt : 0 };
    let startAt = explicitStart ? options.startAt : 0;
    if (!explicitStart) {
      const saved = store.getStartPosition(book.id, track.id);
      const savedAt = store.getChapter(book.id, track.id)?.at || 0;
      startAt = saved > 0 ? Math.max(0, saved - rewindSecondsAfterPause(savedAt ? now() - savedAt : 0)) : 0;
    }
    store.setCurrentTrackId(book.id, track.id);
    return { fade: false, startAt };
  }

  // Al acabar una pista: la marca como escuchada. Devuelve true si se debe detener (temporizador de capítulo)
  function handleTrackEnded(index, player) {
    const book = activeBook();
    const track = state.tracks[index];
    if (book && track) store.markDone(book.id, track.id, player?.audio?.duration);
    if (!stopAtChapterEnd) return false;
    // Deja preparada la pista siguiente para el próximo «Reproducir»
    const following = getNextIndex();
    if (book && following !== -1 && state.tracks[following]) store.setCurrentTrackId(book.id, state.tracks[following].id);
    finishSleepTimer();
    return true;
  }

  // ---------- Reproducir / pausar ----------
  // Gestiona «Reproducir» si la lista es un audiolibro; false si no le corresponde
  function play() {
    if (!isActive()) return false;
    if (state.currentIndex === -1) {
      // Trae antes el progreso de otros dispositivos (máx. 3 s) para continuar por el capítulo correcto
      syncProgress({ timeoutMs: SYNC_BEFORE_PLAY_MS })
        .then(() => {
          const idx = getStartTrackIndex();
          return playTrack(idx !== -1 ? idx : 0);
        })
        .catch(console.error);
    } else {
      resume(getActivePlayer()).catch(console.error);
    }
    return true;
  }

  // Se llama al pausar (botón, pantalla de bloqueo o temporizador)
  function notePause(player) {
    if (!isActive()) return;
    persistProgress(player, { force: true });
    pausedAt = now();
    flushSync();
  }

  // Reanuda en pausa: si otro dispositivo avanzó, salta allí; si no, retrocede unos segundos
  async function resume(player) {
    const book = activeBook();
    const track = currentTrack();
    if (!book || !track || !player) return;
    const since = pausedAt || 0;
    await syncProgress({ timeoutMs: SYNC_BEFORE_PLAY_MS });
    if (getActivePlaylist() !== book || currentTrack() !== track) return; // cambió mientras tanto
    const remoteTrackId = store.getCurrentTrackId(book.id);
    const remoteNewer = store.getBookUpdatedAt(book.id) > since + 1000;
    if (remoteNewer && remoteTrackId && remoteTrackId !== track.id) {
      const idx = state.tracks.findIndex(t => t?.id === remoteTrackId);
      if (idx !== -1) {
        showNotice(OTHER_DEVICE_NOTICE);
        await playTrack(idx, { fade: false });
        return;
      }
    }
    const chapter = store.getChapter(book.id, track.id);
    const current = player.audio.currentTime || 0;
    if (chapter && (chapter.at || 0) > since + 1000 && !chapter.done && Math.abs((chapter.position || 0) - current) > 5) {
      player.audio.currentTime = chapter.position;
      showNotice(OTHER_DEVICE_NOTICE);
    } else if (since) {
      const back = rewindSecondsAfterPause(now() - since);
      if (back > 0) player.audio.currentTime = Math.max(0, current - back);
    }
    await ensureContextRunning();
    await player.audio.play();
    state.isPlaying = true;
    scheduleAutoAdvance(player, state.currentIndex);
    updateControls();
    updateMediaSessionPlaybackState();
  }

  // ---------- Capítulos internos ----------
  function getCurrentChapters() {
    if (!isActive()) return [];
    const chapters = currentTrack()?.chapters;
    return Array.isArray(chapters) ? chapters : [];
  }

  function seek(position) {
    const p = getActivePlayer();
    if (!p) return;
    p.audio.currentTime = position;
    persistProgress(p, { force: true });
    renderPanel();
  }

  // Capítulo siguiente/anterior dentro del archivo; false si no aplica (entonces se cambia de pista)
  function stepChapter(direction) {
    const chapters = getCurrentChapters();
    const p = getActivePlayer();
    if (!chapters.length || !p) return false;
    const target = chapterStepTarget(chapters, p.audio.currentTime || 0, direction);
    if (target === null) return false;
    seek(target);
    return true;
  }

  function skipSeconds(seconds) {
    const p = getActivePlayer();
    if (!p || state.currentIndex === -1) return;
    const dur = Number.isFinite(p.audio.duration) ? p.audio.duration : Infinity;
    p.audio.currentTime = Math.max(0, Math.min(dur, (p.audio.currentTime || 0) + seconds));
    persistProgress(p, { force: true });
  }

  // ---------- Temporizador «al acabar el capítulo» ----------
  // Con capítulos internos se para al llegar al inicio del siguiente; si no, al acabar la pista
  let stopAtChapterEnd = null; // { trackId, at: segundos | null }

  function armStopAtChapterEnd() {
    const track = currentTrack();
    if (!track) { stopAtChapterEnd = { trackId: null, at: null }; return; }
    const chapters = getCurrentChapters();
    const idx = chapterIndexAt(chapters, getActivePlayer()?.audio?.currentTime || 0);
    const nextStart = idx !== -1 && idx + 1 < chapters.length ? chapters[idx + 1].start : null;
    stopAtChapterEnd = { trackId: track.id, at: nextStart };
  }

  function cancelStopAtChapterEnd() {
    stopAtChapterEnd = null;
  }

  function checkStopAtChapterEnd(player) {
    if (!stopAtChapterEnd || player !== getActivePlayer() || !state.isPlaying) return;
    const track = currentTrack();
    if (!track) return;
    if (stopAtChapterEnd.trackId === null) armStopAtChapterEnd();
    const { trackId, at } = stopAtChapterEnd;
    if (at !== null && track.id === trackId && player.audio.currentTime >= at - 0.25) {
      player.audio.currentTime = at; // el próximo «Reproducir» empieza en el capítulo siguiente
      finishSleepTimer();
    }
  }

  // Texto del estado del temporizador; null si no está armado
  function sleepStatusText() {
    if (!stopAtChapterEnd) return null;
    return getCurrentChapters().length ? 'Se detiene al acabar el capítulo' : 'Se detiene al acabar la pista';
  }

  // Antes de que el temporizador de sueño detenga la reproducción
  function beforeSleepFinish(player) {
    stopAtChapterEnd = null;
    persistProgress(player, { force: true });
    pausedAt = now();
  }

  // ---------- Reproductor: eventos ----------
  function onTimeUpdate(player) {
    persistProgress(player);
    checkStopAtChapterEnd(player);
  }

  function onVisibilityChange(visibility) {
    if (visibility === 'hidden') {
      persistCurrent();
      flushSync();
    } else if (visibility === 'visible' && !state.isPlaying) {
      syncProgress().then(changed => { if (changed) renderPanel(); }).catch(() => {});
    }
  }

  // ---------- Velocidad por libro ----------
  // Velocidad del libro activo; null si la lista no es un audiolibro
  function getRate() {
    const book = activeBook();
    return book ? clampRate(store.getRate(book.id)) : null;
  }

  // Guarda la velocidad del libro activo; false si la lista no es un audiolibro
  function setRate(rate) {
    const book = activeBook();
    if (!book) return false;
    store.setRate(book.id, rate);
    return true;
  }

  const getSeekOffsets = () => (isActive()
    ? { back: SKIP_BACK_SECONDS, forward: SKIP_FORWARD_SECONDS }
    : { back: 10, forward: 10 });

  // ---------- Nube: fusión de datos remotos ----------
  function mergeRemote(remote) {
    const changed = store.mergeRemote(remote);
    if (changed) {
      try { renderPanel(); renderPlaylist(); } catch {}
    }
    return changed;
  }

  // ---------- Interfaz ----------
  // Progreso de una pista para la línea de metadatos de la lista; '' si no aplica
  function trackMetaLabel(track, playlist) {
    if (!playlist?.isAudiobook || !track) return '';
    const ch = store.getChapter(playlist.id, track.id);
    if (ch?.done) return '✓ escuchado';
    if (ch?.position > 0 && ch.duration > 0) return `${Math.round((ch.position / ch.duration) * 100)}%`;
    return '';
  }

  function showNotice(text) {
    try {
      if (elements.nowPlaying) elements.nowPlaying.title = text;
      console.info(text);
      const el = $('audiobookSummary');
      if (!el) return;
      el.dataset.notice = text;
      el.textContent = `↪ ${text}`;
      setTimeout(() => { delete el.dataset.notice; renderPanel(); }, NOTICE_MS);
    } catch {}
  }

  function makeButton(text, className, onClick, label) {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = className;
    b.textContent = text;
    if (label) { b.title = label; b.setAttribute('aria-label', label); }
    b.addEventListener('click', onClick);
    return b;
  }

  function formatBookmarkLabel(bm) {
    const idx = state.tracks.findIndex(t => t?.id === bm.trackId);
    const chapter = idx === -1 ? 'Capítulo' : (getTrackLabel(state.tracks[idx]) || `Capítulo ${idx + 1}`);
    return `${chapter} · ${formatResumeTime(bm.position)}${bm.note ? ` — ${bm.note}` : ''}`;
  }

  function renderChaptersList() {
    const details = $('chaptersDetails');
    const listEl = $('chaptersList');
    const countEl = $('chaptersCount');
    const chapters = getCurrentChapters();
    if (details) details.hidden = !chapters.length;
    if (chapters.length) {
      // Anterior/siguiente navegan por capítulos aunque sea la única pista
      if (elements.prevTrack) elements.prevTrack.disabled = false;
      if (elements.nextTrack) elements.nextTrack.disabled = false;
    }
    if (!listEl) return;
    listEl.innerHTML = '';
    if (!chapters.length) return;
    if (countEl) countEl.textContent = String(chapters.length);
    const current = chapterIndexAt(chapters, getActivePlayer()?.audio?.currentTime || 0);
    chapters.forEach((ch, i) => {
      const li = doc.createElement('li');
      li.append(makeButton(`${i === current ? '▶ ' : ''}${ch.title} · ${formatResumeTime(ch.start)}`, 'ghost bookmark-go', () => seek(ch.start)));
      listEl.append(li);
    });
  }

  function renderBookmarks(book) {
    const listEl = $('bookmarksList');
    const countEl = $('bookmarksCount');
    const marks = store.getBookmarks(book.id);
    if (countEl) countEl.textContent = String(marks.length);
    if (!listEl) return;
    listEl.innerHTML = '';
    marks.forEach(bm => {
      const li = doc.createElement('li');
      const go = makeButton(formatBookmarkLabel(bm), 'ghost bookmark-go', () => {
        const idx = state.tracks.findIndex(t => t?.id === bm.trackId);
        if (idx !== -1) playTrack(idx, { startAt: bm.position }).catch(console.error);
      });
      const del = makeButton('🗑', 'ghost icon-button', () => {
        store.removeBookmark(book.id, bm.id);
        renderPanel();
      }, 'Eliminar marcador');
      li.append(go, del);
      listEl.append(li);
    });
  }

  function renderPanel() {
    const playlist = getActivePlaylist();
    const book = activeBook();
    const isBook = Boolean(book);
    ['skipBack', 'skipForward', 'addBookmark'].forEach(id => {
      const el = $(id);
      if (el) { el.hidden = !isBook; el.disabled = state.currentIndex === -1; }
    });
    const toggle = $('toggleAudiobook');
    if (toggle) {
      toggle.classList.toggle('is-active', isBook);
      toggle.setAttribute('aria-pressed', isBook ? 'true' : 'false');
      toggle.title = isBook ? 'Quitar marca de audiolibro' : 'Marcar como audiolibro';
      toggle.disabled = !playlist || playlist.isAuto;
    }
    // Aleatorio y bucle no tienen sentido en un libro
    if (isBook && elements.shuffleToggle) elements.shuffleToggle.disabled = true;
    if (isBook && elements.loopToggle) {
      elements.loopToggle.disabled = true;
      elements.loopToggle.closest('.loop-control')?.classList.add('is-disabled');
    }
    const panel = $('audiobookPanel');
    if (panel) panel.hidden = !isBook;
    if (!isBook) return;
    renderChaptersList();
    const summaryEl = $('audiobookSummary');
    const sum = store.getSummary(book.id, state.tracks);
    if (summaryEl && !summaryEl.dataset.notice) {
      summaryEl.textContent = `📖 ${sum.percent}% escuchado · ${sum.doneCount}/${sum.chapters} capítulos · ${formatResumeTime(sum.listened)} de ${formatResumeTime(sum.total)}`;
    }
    renderBookmarks(book);
  }

  async function addBookmarkHere() {
    const book = activeBook();
    const p = getActivePlayer();
    const track = currentTrack();
    if (!book || !p || !track) return;
    const position = p.audio.currentTime;
    const note = await showAppPrompt(`Nota para el marcador en ${formatResumeTime(position)} (opcional).`, {
      title: 'Nuevo marcador',
      defaultValue: '',
      confirmText: 'Guardar',
    });
    if (note === null) return;
    store.addBookmark(book.id, track.id, position, note);
    renderPanel();
  }

  function toggleActivePlaylist() {
    const playlist = getActivePlaylist();
    if (!playlist || playlist.isAuto) return;
    playlist.isAudiobook = !playlist.isAudiobook;
    playlist.updatedAt = now();
    resetPlaybackOrder();
    updateSpeedUI();
    updateControls();
    renderPlaylist();
    persistLocalPlaylist();
  }

  // Conecta los botones del panel (una sola vez)
  function bindUi() {
    $('skipBack')?.addEventListener('click', () => skipSeconds(-SKIP_BACK_SECONDS));
    $('skipForward')?.addEventListener('click', () => skipSeconds(SKIP_FORWARD_SECONDS));
    $('addBookmark')?.addEventListener('click', () => { addBookmarkHere().catch(console.error); });
    $('toggleAudiobook')?.addEventListener('click', toggleActivePlaylist);
  }

  return {
    store,
    isActive,
    // nube
    syncProgress,
    flushSync,
    exportData: () => store.exportData(),
    mergeRemote,
    // reproducción
    getStartTrackIndex,
    prepareTrackStart,
    handleTrackEnded,
    play,
    notePause,
    persistCurrent,
    onTimeUpdate,
    onVisibilityChange,
    stepChapter,
    getSeekOffsets,
    // velocidad
    getRate,
    setRate,
    // temporizador
    armStopAtChapterEnd,
    cancelStopAtChapterEnd,
    sleepStatusText,
    beforeSleepFinish,
    // interfaz
    trackMetaLabel,
    renderPanel,
    bindUi,
  };
}
