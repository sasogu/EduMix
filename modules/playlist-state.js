// Listas de reproducción: objeto de lista, listas automáticas (Todas / Favoritas) e inicialización.
export function createPlaylistState({
  state,
  AUTO_PLAYLISTS,
  generateId,
  getAllTracks,
  renderPlaylistPicker,
  schedulePlaylistRender,
  updateControls,
  resetShuffleState,
}) {
  function createPlaylistObject(name, tracks = [], options = {}) {
    const { id = generateId('pl'), isAuto = false, autoType = null, isAudiobook = false } = options || {};
    return {
      id,
      name: name || 'Lista',
      tracks,
      updatedAt: Date.now(),
      isAuto: Boolean(isAuto),
      autoType: autoType || null,
      isAudiobook: Boolean(isAudiobook),
    };
  }

  function getActivePlaylist() {
    return state.playlists.find(playlist => playlist.id === state.activePlaylistId) || null;
  }

  function syncTracksFromActivePlaylist() {
    const active = getActivePlaylist();
    state.tracks = active ? active.tracks : [];
    // Invalida cola/historial de aleatorio al cambiar de lista
    resetShuffleState();
  }

  function getAutoPlaylistByType(type) {
    return state.playlists.find(playlist => playlist.autoType === type || (AUTO_PLAYLISTS[type] && playlist.id === AUTO_PLAYLISTS[type].id)) || null;
  }

  function ensureAutoPlaylists() {
    try {
      ensureAllTracksPlaylist();
      ensureFavoritesPlaylist();
    } catch (error) {
      console.warn('No se pudo asegurar la lista automática', error);
    }
  }

  function ensureFavoritesPlaylist() {
    const config = AUTO_PLAYLISTS.favorites;
    if (!config) return;
    let playlist = getAutoPlaylistByType('favorites');
    if (!playlist) {
      playlist = createPlaylistObject(config.name, [], { id: config.id, isAuto: true, autoType: 'favorites' });
      state.playlists.push(playlist);
    } else if (playlist.name !== config.name) {
      playlist.name = config.name;
    }
    refreshFavoritesPlaylist({ force: true });
  }

  function refreshFavoritesPlaylist({ force = false } = {}) {
    const playlist = getAutoPlaylistByType('favorites');
    if (!playlist) return;
    const favorites = [];
    const seen = new Set();
    const sourceTracks = getAllTracks({ includeAuto: false });
    for (const track of sourceTracks) {
      if (!track || !track.isFavorite) continue;
      if (seen.has(track.id)) continue;
      favorites.push(track);
      seen.add(track.id);
    }
    if (!force) {
      const currentIds = playlist.tracks.map(t => t.id);
      if (currentIds.length === favorites.length && currentIds.every((id, idx) => id === favorites[idx]?.id)) {
        return;
      }
    }
    playlist.tracks.splice(0, playlist.tracks.length, ...favorites);
    playlist.updatedAt = Date.now();
    if (state.activePlaylistId === playlist.id) {
      state.tracks = playlist.tracks;
      schedulePlaylistRender();
      updateControls();
    }
  }

  function ensureAllTracksPlaylist() {
    const config = AUTO_PLAYLISTS.allTracks;
    if (!config) return;
    let playlist = getAutoPlaylistByType('allTracks');
    if (!playlist) {
      playlist = createPlaylistObject(config.name, [], { id: config.id, isAuto: true, autoType: 'allTracks' });
      state.playlists.unshift(playlist);
    } else if (playlist.name !== config.name) {
      playlist.name = config.name;
    }
    refreshAllTracksPlaylist({ force: true });
  }

  function refreshAllTracksPlaylist({ force = false } = {}) {
    const playlist = getAutoPlaylistByType('allTracks');
    if (!playlist) return;
    const seen = new Set();
    const all = [];
    for (const track of getAllTracks({ includeAuto: false })) {
      if (!track || seen.has(track.id)) continue;
      all.push(track);
      seen.add(track.id);
    }
    if (!force) {
      const currentIds = playlist.tracks.map(t => t.id);
      if (currentIds.length === all.length && currentIds.every((id, idx) => id === all[idx]?.id)) return;
    }
    playlist.tracks.splice(0, playlist.tracks.length, ...all);
    playlist.updatedAt = Date.now();
    if (state.activePlaylistId === playlist.id) {
      state.tracks = playlist.tracks;
      schedulePlaylistRender();
      updateControls();
    }
  }

  function ensurePlaylistsInitialized() {
    if (!state.playlists.length) {
      state.playlists.push(createPlaylistObject('Lista 1'));
    }
    if (!state.activePlaylistId || !state.playlists.some(pl => pl.id === state.activePlaylistId)) {
      state.activePlaylistId = state.playlists[0].id;
    }
    ensureAutoPlaylists();
    syncTracksFromActivePlaylist();
    renderPlaylistPicker();
  }

  return {
    createPlaylistObject,
    getActivePlaylist,
    syncTracksFromActivePlaylist,
    getAutoPlaylistByType,
    ensureAutoPlaylists,
    ensureFavoritesPlaylist,
    refreshFavoritesPlaylist,
    ensureAllTracksPlaylist,
    refreshAllTracksPlaylist,
    ensurePlaylistsInitialized,
  };
}
