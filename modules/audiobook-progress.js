// Audiollibres: progreso por capítulo (pista), velocidad por libro y marcadores.
// Lógica pura sobre un `storage` tipo localStorage; sin DOM ni audio.
export const AUDIOBOOK_KEY = 'edumix-audiobook';
export const SKIP_BACK_SECONDS = 15;
export const SKIP_FORWARD_SECONDS = 30;
export const DONE_MARGIN_SECONDS = 10;
export const MIN_SAVE_SECONDS = 2;
export const MAX_RATE = 3;
export const MIN_RATE = 0.5;

export function clampRate(rate) {
  const n = Number(rate);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.max(MIN_RATE, Math.min(MAX_RATE, Math.round(n * 100) / 100));
}

export function isChapterDone(position, duration) {
  return Number.isFinite(position) && Number.isFinite(duration) && duration > 0
    && position >= duration - DONE_MARGIN_SECONDS;
}

export function createAudiobookStore(storage, now = () => Date.now(), onChange = () => {}) {
  let data = load();

  function load() {
    try {
      const raw = storage?.getItem(AUDIOBOOK_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === 'object' && parsed.books && typeof parsed.books === 'object') return parsed;
    } catch {}
    return { books: {} };
  }

  function save() {
    try { storage?.setItem(AUDIOBOOK_KEY, JSON.stringify(data)); } catch { return false; }
    try { onChange(); } catch {}
    return true;
  }

  function book(id, create = false) {
    if (!id) return null;
    let b = data.books[id];
    if (!b && create) {
      b = { trackId: null, rate: 1, rateAt: 0, chapters: {}, bookmarks: [], deletedBookmarks: {}, updatedAt: now() };
      data.books[id] = b;
    }
    return b || null;
  }

  return {
    // Guarda la posición de un capítulo; marca «hecho» si queda menos de DONE_MARGIN_SECONDS.
    recordPosition(bookId, trackId, position, duration) {
      if (!bookId || !trackId || !Number.isFinite(position) || position < 0) return false;
      const b = book(bookId, true);
      const prev = b.chapters[trackId];
      const done = isChapterDone(position, duration);
      if (!done && position < MIN_SAVE_SECONDS && !prev) return false;
      b.chapters[trackId] = {
        position: done ? 0 : Math.floor(position),
        duration: Number.isFinite(duration) && duration > 0 ? Math.floor(duration) : (prev?.duration ?? 0),
        done: done || Boolean(prev?.done && position < MIN_SAVE_SECONDS),
        at: now(),
      };
      b.trackId = trackId;
      b.updatedAt = now();
      return save();
    },
    markDone(bookId, trackId, duration) {
      const b = book(bookId, true);
      if (!b || !trackId) return false;
      const prev = b.chapters[trackId];
      b.chapters[trackId] = { position: 0, duration: Number.isFinite(duration) ? Math.floor(duration) : (prev?.duration ?? 0), done: true, at: now() };
      b.updatedAt = now();
      return save();
    },
    resetChapter(bookId, trackId) {
      const b = book(bookId);
      if (!b || !b.chapters[trackId]) return false;
      delete b.chapters[trackId];
      return save();
    },
    getChapter: (bookId, trackId) => book(bookId)?.chapters[trackId] || null,
    getCurrentTrackId: bookId => book(bookId)?.trackId || null,
    setCurrentTrackId(bookId, trackId) {
      const b = book(bookId, true);
      if (!b || !trackId) return false;
      b.trackId = trackId;
      return save();
    },
    // Posición desde la que arrancar un capítulo (0 si está hecho o sin progreso)
    getStartPosition(bookId, trackId) {
      const c = book(bookId)?.chapters[trackId];
      if (!c || c.done) return 0;
      return c.position || 0;
    },
    getRate: bookId => book(bookId)?.rate ?? 1,
    setRate(bookId, rate) {
      const b = book(bookId, true);
      if (!b) return false;
      b.rate = clampRate(rate);
      b.rateAt = now();
      return save();
    },
    // Resumen del libro a partir de la lista de pistas { id, duration }
    getSummary(bookId, tracks = []) {
      const b = book(bookId);
      let total = 0;
      let listened = 0;
      let doneCount = 0;
      for (const t of tracks) {
        const c = b?.chapters[t.id];
        const dur = Number.isFinite(t.duration) && t.duration > 0 ? t.duration : (c?.duration || 0);
        total += dur;
        if (c?.done) { listened += dur; doneCount += 1; } else if (c) listened += Math.min(c.position || 0, dur || c.position || 0);
      }
      return { total, listened, doneCount, chapters: tracks.length, percent: total > 0 ? Math.min(100, Math.round((listened / total) * 100)) : 0 };
    },
    addBookmark(bookId, trackId, position, note = '') {
      const b = book(bookId, true);
      if (!b || !trackId || !Number.isFinite(position) || position < 0) return null;
      const bm = { id: `bm-${now().toString(36)}-${b.bookmarks.length}`, trackId, position: Math.floor(position), note: String(note || '').trim().slice(0, 200), createdAt: now() };
      b.bookmarks.push(bm);
      save();
      return bm;
    },
    removeBookmark(bookId, bookmarkId) {
      const b = book(bookId);
      if (!b) return false;
      const before = b.bookmarks.length;
      b.bookmarks = b.bookmarks.filter(m => m.id !== bookmarkId);
      if (b.bookmarks.length === before) return false;
      (b.deletedBookmarks ||= {})[bookmarkId] = now();
      return save();
    },
    getBookmarks: bookId => [...(book(bookId)?.bookmarks || [])],
    // Datos completos para sincronizar con la nube
    exportData: () => JSON.parse(JSON.stringify(data)),
    // Fusiona los datos remotos: gana lo más reciente por capítulo / velocidad; marcadores por unión
    mergeRemote(remote) {
      if (!remote || typeof remote !== 'object' || !remote.books) return false;
      let changed = false;
      for (const [id, rb] of Object.entries(remote.books)) {
        if (!rb || typeof rb !== 'object') continue;
        const lb = book(id, true);
        for (const [tid, rc] of Object.entries(rb.chapters || {})) {
          const lc = lb.chapters[tid];
          if (!lc || (rc.at || 0) > (lc.at || 0)) { lb.chapters[tid] = rc; changed = true; }
        }
        if ((rb.rateAt || 0) > (lb.rateAt || 0)) { lb.rate = clampRate(rb.rate); lb.rateAt = rb.rateAt; changed = true; }
        if ((rb.updatedAt || 0) > (lb.updatedAt || 0) && rb.trackId) { lb.trackId = rb.trackId; lb.updatedAt = rb.updatedAt; changed = true; }
        lb.deletedBookmarks ||= {};
        for (const [bid, ts] of Object.entries(rb.deletedBookmarks || {})) {
          if (!lb.deletedBookmarks[bid]) { lb.deletedBookmarks[bid] = ts; changed = true; }
        }
        const known = new Set(lb.bookmarks.map(m => m.id));
        for (const bm of rb.bookmarks || []) {
          if (bm && bm.id && !known.has(bm.id) && !lb.deletedBookmarks[bm.id]) { lb.bookmarks.push(bm); known.add(bm.id); changed = true; }
        }
        const before = lb.bookmarks.length;
        lb.bookmarks = lb.bookmarks.filter(m => !lb.deletedBookmarks[m.id]);
        if (lb.bookmarks.length !== before) changed = true;
      }
      if (changed) { try { storage?.setItem(AUDIOBOOK_KEY, JSON.stringify(data)); } catch {} }
      return changed;
    },
    removeBook(bookId) {
      if (!data.books[bookId]) return false;
      delete data.books[bookId];
      return save();
    },
  };
}
