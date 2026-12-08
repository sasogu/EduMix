// Persistencia local de listas: construcción/lectura de la instantánea y escritura con debounce.

export function buildPlaylistSnapshot({ state, serializeTrack, eqBoost, extraState = {}, selectedForSyncIds = [], now = Date.now() }) {
  return {
    playlists: state.playlists.map(playlist => ({
      id: playlist.id,
      name: playlist.name,
      updatedAt: playlist.updatedAt ?? null,
      // La lista automática «Todas» se reconstruye al cargar: no se guardan sus pistas para no duplicar espacio
      tracks: playlist.autoType === 'allTracks' ? [] : playlist.tracks.map(serializeTrack),
      isAuto: !!playlist.isAuto,
      autoType: playlist.autoType || null,
      isAudiobook: !!playlist.isAudiobook,
    })),
    activePlaylistId: state.activePlaylistId,
    fadeDuration: state.fadeDuration,
    autoLoop: state.autoLoop,
    shuffle: state.shuffle,
    preferLocalSource: state.preferLocalSource,
    playbackRate: state.playbackRate,
    normalizationEnabled: state.normalizationEnabled,
    autoSync: state.autoSync,
    eqBoost,
    ...extraState,
    view: {
      pageSize: state.viewPageSize,
      pageSizeExplicit: state.viewPageSize === 0,
      pageIndex: state.viewPageIndex,
      sort: state.viewSort,
      minRating: state.viewMinRating,
    },
    selectedForSyncIds,
    updatedAt: now,
  };
}

// Devuelve { playlists, activePlaylistId } o null si la instantánea no contiene listas ni pistas.
export function parseSnapshotPlaylists(data, { AUTO_PLAYLISTS, generateId, deserializeTrack, createPlaylistObject }) {
  if (Array.isArray(data?.playlists)) {
    const idMap = new Map();
    const playlists = data.playlists.map(playlist => {
      const originalId = playlist.id || generateId('pl');
      const autoConfig = playlist.autoType ? AUTO_PLAYLISTS[playlist.autoType] : null;
      const id = autoConfig?.id || originalId;
      idMap.set(originalId, id);
      return {
        id,
        name: autoConfig?.name || playlist.name || 'Lista',
        updatedAt: playlist.updatedAt ?? null,
        tracks: Array.isArray(playlist.tracks) ? playlist.tracks.map(deserializeTrack) : [],
        isAuto: Boolean(playlist.isAuto || autoConfig),
        isAudiobook: Boolean(playlist.isAudiobook),
        autoType: playlist.autoType || (autoConfig ? 'favorites' : null),
      };
    });
    let activePlaylistId = null;
    if (data.activePlaylistId) {
      const mapped = idMap.get(data.activePlaylistId) || data.activePlaylistId;
      if (playlists.some(pl => pl.id === mapped)) activePlaylistId = mapped;
    }
    return { playlists, activePlaylistId };
  }
  if (Array.isArray(data?.tracks)) {
    const fallback = createPlaylistObject('Lista 1', data.tracks.map(deserializeTrack));
    return { playlists: [fallback], activePlaylistId: fallback.id };
  }
  return null;
}

export function createDebouncedWriter({ write, delayMs = 250, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let timer = null;
  function flush() {
    if (timer) {
      clearTimer(timer);
      timer = null;
    }
    write();
  }
  function schedule(options) {
    if (options?.immediate) {
      flush();
      return;
    }
    if (timer) clearTimer(timer);
    timer = setTimer(flush, delayMs);
  }
  return { schedule, flush };
}
