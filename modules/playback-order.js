// Orden de reproducción: siguiente / anterior / inicio, aleatorio sin repetición e historial.
// Lógica pura sobre `state` (tracks, currentIndex, shuffle, autoLoop); sin DOM ni audio.
export function createPlaybackOrder({ state, queue = null, random = Math.random, isSequential = () => false }) {
  // Audiollibre: siempre en orden, sin aleatorio ni bucle de pista
  const shuffleOn = () => Boolean(state.shuffle) && !isSequential();
  const loopOn = () => Boolean(state.autoLoop) && !isSequential();
  const resolveId = id => state.tracks.findIndex(t => t?.id === id);
  let shuffleQueue = [];
  let shuffleHistory = [];

  function reset() {
    shuffleQueue = [];
    shuffleHistory = [];
  }

  function buildShuffledIndices(excludeIndex = -1) {
    const indices = state.tracks.map((_, i) => i).filter(i => i !== excludeIndex);
    for (let i = indices.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      [indices[i], indices[j]] = [indices[j], indices[i]];
    }
    return indices;
  }

  function ensureShuffleQueue() {
    if (!shuffleOn()) return;
    const valid = shuffleQueue.every(i => i >= 0 && i < state.tracks.length);
    if (!valid || shuffleQueue.length === 0) {
      shuffleQueue = buildShuffledIndices(state.currentIndex);
    }
  }

  // Al activar/desactivar el aleatorio
  function setShuffle(enabled) {
    shuffleHistory = [];
    shuffleQueue = enabled ? buildShuffledIndices(state.currentIndex) : [];
  }

  // Modo sin repetición: quita la pista que empieza a sonar de la cola restante
  function markPlayed(index) {
    shuffleQueue = shuffleQueue.filter(i => i !== index);
  }

  function getStartIndex() {
    if (!shuffleOn()) return 0;
    if (state.tracks.length <= 1) return 0;
    const candidates = buildShuffledIndices(-1);
    return candidates[0] ?? 0;
  }

  function getNextIndex() {
    // La cola manual tiene prioridad sobre el bucle, el aleatorio y el orden de la lista
    const queued = queue ? queue.takeNext(resolveId) : -1;
    if (queued !== -1) {
      if (shuffleOn() && state.currentIndex !== -1) shuffleHistory.push(state.currentIndex);
      return queued;
    }
    if (loopOn() && state.currentIndex !== -1) {
      return state.currentIndex;
    }
    if (!shuffleOn()) {
      const next = state.currentIndex + 1;
      return next < state.tracks.length ? next : -1;
    }
    ensureShuffleQueue();
    const next = shuffleQueue.shift();
    if (typeof next === 'number') {
      if (state.currentIndex !== -1) shuffleHistory.push(state.currentIndex);
      return next;
    }
    // Sin siguiente y con más de una pista: reconstruir excluyendo la actual
    if (state.tracks.length > 1) {
      shuffleQueue = buildShuffledIndices(state.currentIndex);
      const n = shuffleQueue.shift();
      if (typeof n === 'number') {
        if (state.currentIndex !== -1) shuffleHistory.push(state.currentIndex);
        return n;
      }
    }
    return -1;
  }

  // Igual que getNextIndex, pero sin consumir la cola (para precargar)
  function peekNextIndex() {
    const queued = queue ? queue.peekNext(resolveId) : -1;
    if (queued !== -1) return queued;
    if (loopOn() && state.currentIndex !== -1) {
      return state.currentIndex;
    }
    if (!shuffleOn()) {
      const next = state.currentIndex + 1;
      return next < state.tracks.length ? next : -1;
    }
    ensureShuffleQueue();
    if (shuffleQueue.length) return shuffleQueue[0];
    const simulated = buildShuffledIndices(state.currentIndex);
    return simulated[0] ?? -1;
  }

  // Las próximas `count` pistas sin consumir nada: primero la cola manual y luego
  // el orden normal (bucle, aleatorio o lista) tal como lo haría getNextIndex.
  // Devuelve [{ index, fromQueue }].
  function peekUpcoming(count = 5) {
    const result = [];
    const max = Math.max(0, Number(count) || 0);
    if (!max || !state.tracks.length) return result;
    let current = state.currentIndex;
    const queuedIdx = [];
    for (const id of queue ? queue.items() : []) {
      const index = resolveId(id);
      if (index < 0) continue;
      queuedIdx.push(index);
      result.push({ index, fromQueue: true });
      current = index;
      if (result.length >= max) return result;
    }
    if (loopOn() && current !== -1) {
      result.push({ index: current, fromQueue: false });
      return result;
    }
    if (!shuffleOn()) {
      for (let i = current + 1; i < state.tracks.length && result.length < max; i += 1) {
        result.push({ index: i, fromQueue: false });
      }
      return result;
    }
    ensureShuffleQueue();
    const played = new Set([state.currentIndex, ...queuedIdx]);
    for (const index of shuffleQueue) {
      if (result.length >= max) break;
      if (played.has(index)) continue;
      result.push({ index, fromQueue: false });
    }
    return result;
  }

  function getPrevIndex() {
    if (!shuffleOn()) {
      const prev = state.currentIndex - 1;
      return prev >= 0 ? prev : -1;
    }
    const prev = shuffleHistory.pop();
    return typeof prev === 'number' ? prev : -1;
  }

  return {
    reset,
    markPlayed,
    setShuffle,
    buildShuffledIndices,
    getStartIndex,
    getNextIndex,
    peekNextIndex,
    peekUpcoming,
    getPrevIndex,
    hasHistory: () => shuffleHistory.length > 0,
  };
}
