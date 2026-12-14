// Núcleo común de la sincronización con la nube (Dropbox y WebDAV).
// Aquí vive la lógica que no depende del servicio: fusión de listas remotas con las
// locales, documento de ajustes, progreso de audiolibros, estimaciones de subida y la
// orquestación de performSync (cola, límite automático, errores, reintentos).
// Cada proveedor (dropbox-sync.js, webdav-sync.js) aporta solo el transporte: autenticación,
// llamadas a su API, subida/descarga de ficheros y borrados.
// Comprobado con tests/sync.test.mjs (Dropbox y WebDAV simulados).

// Campos de cada pista que apuntan a su fichero remoto, por proveedor
export const PROVIDER_FIELDS = {
  dropbox: { path: 'dropboxPath', version: 'dropboxRev', size: 'dropboxSize', updatedAt: 'dropboxUpdatedAt' },
  webdav: { path: 'webdavPath', version: 'webdavEtag', size: 'webdavSize', updatedAt: 'webdavUpdatedAt' },
};

// Por encima de este tamaño, la sincronización automática se pausa y pide confirmación
export const AUTO_SYNC_MAX_BYTES = 150 * 1024 * 1024;

export function coerceBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === 1) return true;
  if (value === 'false' || value === 0) return false;
  return null;
}

export function coerceNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function createSyncState() {
  return {
    isSyncing: false,
    syncQueued: null,
    lastSync: null,
    error: null,
    largeSyncNotice: null,
    netStrikes: 0,
    pausedUntil: 0,
    progressTotal: 0,
    progressDone: 0,
    pendingBytesTotal: 0,
    pendingBytesDone: 0,
  };
}

// Documento _settings.json
export function buildSettingsPayload(state, { ensureEqState, getAudiobookData }) {
  return {
    version: 1,
    updatedAt: Date.now(),
    activePlaylistId: state.activePlaylistId,
    fadeDuration: state.fadeDuration,
    autoLoop: state.autoLoop,
    shuffle: state.shuffle,
    preferLocalSource: state.preferLocalSource,
    playbackRate: state.playbackRate,
    normalizationEnabled: state.normalizationEnabled,
    autoSync: !!state.autoSync,
    eqBoost: ensureEqState(),
    audiobook: getAudiobookData(),
  };
}

// Documento de una lista (<Playlists>/<lista>.json)
export function buildPlaylistPayload(playlist, serializeTrack) {
  return {
    version: 2,
    id: playlist.id,
    name: playlist.name,
    updatedAt: playlist.updatedAt ?? Date.now(),
    tracks: playlist.tracks.map(serializeTrack),
    isAudiobook: !!playlist.isAudiobook,
  };
}

// ---------- Estimaciones y cambios pendientes ----------

export function createUploadEstimator({ pendingUploads, fields }) {
  function estimateTrackUploadSize(track) {
    if (!track) return null;
    const file = pendingUploads.get(track.id);
    const fileSize = typeof file?.size === 'number' ? file.size : null;
    const candidates = [fileSize, track[fields.size], track.size];
    for (const c of candidates) {
      if (typeof c === 'number' && Number.isFinite(c) && c > 0) return c;
    }
    return null;
  }

  function estimateUploadPlan(tracks) {
    const sizeByTrack = new Map();
    let totalBytes = 0;
    if (Array.isArray(tracks)) {
      tracks.forEach(track => {
        if (!track || !track.id || sizeByTrack.has(track.id)) return;
        const size = estimateTrackUploadSize(track);
        if (Number.isFinite(size) && size > 0) {
          sizeByTrack.set(track.id, size);
          totalBytes += size;
        }
      });
    }
    return { totalBytes, sizeByTrack };
  }

  return { estimateTrackUploadSize, estimateUploadPlan };
}

export function countPendingChanges({ pendingUploads, pendingDeletions, lastSync, playlists }) {
  const uploads = pendingUploads ? pendingUploads.size : 0;
  const deletes = pendingDeletions ? pendingDeletions.size : 0;
  const since = Number(lastSync) || 0;
  let listsChanged = 0;
  try {
    listsChanged = playlists.filter(pl => Number(pl.updatedAt || 0) > since).length;
  } catch { listsChanged = 0; }
  return { uploads, deletes, listsChanged };
}

// ---------- Fusión de listas remotas ----------

// Aplica una entrada remota de pista sobre la pista local (nombre, metadatos, valoración…).
export function applyRemoteTrackEntry(track, entry, fields) {
  const remoteHasName = typeof entry.name === 'string' && entry.name.length > 0;
  const localRenamed = !!track.userRenamed;
  const remoteRenamed = !!entry.userRenamed;
  const localTs = Number(track.updatedAt || 0);
  const remoteTs = Number(entry.updatedAt || 0);
  if (remoteHasName) {
    if (localRenamed && (!remoteRenamed || localTs >= remoteTs)) {
      // conservar el nombre local
    } else if (remoteRenamed && remoteTs > localTs) {
      track.name = entry.name; track.userRenamed = true;
    } else if (!localRenamed && remoteTs >= localTs) {
      track.name = entry.name; track.userRenamed = !!entry.userRenamed;
    }
  }

  track.fileName = entry.fileName ?? track.fileName ?? track.name;

  const remoteArtist = typeof entry.artist === 'string' ? entry.artist.trim() : '';
  if (remoteArtist) track.artist = remoteArtist;
  const remoteAlbum = typeof entry.album === 'string' ? entry.album.trim() : '';
  if (remoteAlbum) track.album = remoteAlbum;

  const remoteFavorite = coerceBoolean(entry.isFavorite);
  if (remoteFavorite !== null) {
    const rTs = Number(entry.updatedAt || 0); const lTs = Number(track.updatedAt || 0);
    if (rTs >= lTs || typeof track.isFavorite !== 'boolean') track.isFavorite = remoteFavorite;
  }

  if (Number.isFinite(entry.duration)) track.duration = entry.duration;

  const remoteGain = coerceNumber(entry.normalizationGain);
  if (remoteGain !== null) track.normalizationGain = remoteGain;

  const remoteRating = coerceNumber(entry.rating);
  if (remoteRating !== null) {
    const rTs = Number(entry.updatedAt || 0); const lTs = Number(track.updatedAt || 0);
    if (rTs >= lTs || !Number.isFinite(track.rating)) track.rating = remoteRating;
  }

  if (entry[fields.path]) {
    track[fields.path] = entry[fields.path];
    track[fields.version] = entry[fields.version] ?? track[fields.version] ?? null;
    track[fields.size] = entry[fields.size] ?? track[fields.size] ?? null;
    track[fields.updatedAt] = entry[fields.updatedAt] ?? track[fields.updatedAt] ?? null;
    track.isRemote = true;
  }
  track.url = null;
  track.urlExpiresAt = 0;
  if (entry.waveform?.peaks?.length) {
    track.waveform = entry.waveform; track.waveformStatus = entry.waveformStatus ?? null;
  } else if (typeof entry.waveformStatus === 'string') {
    track.waveformStatus = entry.waveformStatus;
  }
  // La fecha de la pista no retrocede: si la local es más reciente, se conserva
  const localUpdated = Number(track.updatedAt);
  const remoteUpdated = Number(entry.updatedAt);
  if (entry.updatedAt != null && track.updatedAt != null && Number.isFinite(localUpdated) && Number.isFinite(remoteUpdated)) {
    track.updatedAt = Math.max(localUpdated, remoteUpdated);
  } else {
    track.updatedAt = entry.updatedAt ?? track.updatedAt ?? null;
  }
}

// Fusiona las listas descargadas con las locales y devuelve la nueva lista de listas.
// - downloaded: [{ doc, meta }] — `meta` es la entrada de perListMeta que se guardará.
// - remotePaths: rutas (normalizadas) de todas las listas que hay en remoto.
// - normalizePath: cómo comparar rutas (Dropbox no distingue mayúsculas).
// Actualiza perListMeta: guarda la de las descargadas y borra la de listas desaparecidas.
export function mergeRemotePlaylists({
  state,
  downloaded,
  remotePaths,
  normalizePath = path => path,
  perListMeta,
  fields,
  deserializeTrack,
  generateId,
  loadDeletedPlaylistIds,
  recordDeletedPlaylistId,
  AUTO_PLAYLISTS,
  getTrackArtist,
  ensureTrackMetadata,
  onTracksDropped = () => {},
}) {
  const mapLocalTracks = new Map();
  const mapLocalPlaylistMeta = new Map();
  state.playlists.forEach(pl => {
    if (pl.isAuto) return;
    mapLocalPlaylistMeta.set(pl.id, { name: pl.name, updatedAt: pl.updatedAt });
    pl.tracks.forEach(t => mapLocalTracks.set(t.id, { track: t, playlistId: pl.id }));
  });

  const nextPlaylists = [];
  const deletedPlaylistIds = loadDeletedPlaylistIds();

  downloaded.forEach(({ doc, meta }) => {
    const sourceId = doc.id || generateId('pl');
    if (deletedPlaylistIds.has(sourceId)) return;
    const autoConfig = doc.autoType ? AUTO_PLAYLISTS[doc.autoType] : null;
    const id = autoConfig?.id || sourceId;
    const playlist = {
      id,
      name: autoConfig?.name || doc.name || 'Lista',
      updatedAt: doc.updatedAt ?? Date.now(),
      tracks: [],
      isAuto: Boolean(doc.isAuto || autoConfig),
      autoType: doc.autoType || (autoConfig ? 'favorites' : null),
      isAudiobook: Boolean(doc.isAudiobook || state.playlists.find(p => p.id === id)?.isAudiobook),
    };
    perListMeta[id] = meta;

    if (Array.isArray(doc.tracks)) {
      doc.tracks.forEach(entry => {
        if (!entry?.id) return;
        const existing = mapLocalTracks.get(entry.id)?.track;
        const track = existing ? existing : deserializeTrack(entry);
        if (existing) mapLocalTracks.delete(entry.id);
        applyRemoteTrackEntry(track, entry, fields);
        playlist.tracks.push(track);
        if (!getTrackArtist(track) && track.isFavorite) ensureTrackMetadata(track).catch(() => {});
      });
    }
    nextPlaylists.push(playlist);
  });

  // Listas locales que no se descargaron (sin cambios remotos, nuevas o borradas en otro dispositivo)
  const seenLocalIds = new Set(nextPlaylists.map(p => p.id));
  const removedRemotely = new Set();
  state.playlists.forEach(pl => {
    if (pl.isAuto || seenLocalIds.has(pl.id)) return;
    const meta = perListMeta[pl.id];
    const knownPath = meta?.path ? normalizePath(meta.path) : null;
    if (knownPath && remotePaths.has(knownPath)) {
      // No cambió: mantener la local
      nextPlaylists.push(pl);
      return;
    }
    // Tenía ruta remota conocida pero ya no existe → borrada en otro dispositivo
    if (knownPath) {
      recordDeletedPlaylistId(pl.id);
      delete perListMeta[pl.id];
      removedRemotely.add(pl.id);
      return;
    }
    // Sin rastro en remoto: nueva en local; se conserva si tiene pistas
    if (pl.tracks.length > 0 && !deletedPlaylistIds.has(pl.id)) {
      nextPlaylists.push(pl);
    }
  });

  // Pistas locales que no están en ninguna lista remota: vuelven a su lista.
  // Si esa lista se borró en otro dispositivo no se recrea, salvo para no perder
  // pistas que solo existen en este dispositivo (aún sin subir).
  const dropped = [];
  mapLocalTracks.forEach(({ track, playlistId }) => {
    if (removedRemotely.has(playlistId) && track[fields.path]) {
      dropped.push(track);
      return;
    }
    let targetPl = nextPlaylists.find(p => p.id === playlistId);
    if (!targetPl) {
      const localMeta = mapLocalPlaylistMeta.get(playlistId);
      targetPl = { id: playlistId || generateId('pl'), name: localMeta?.name || 'Lista local', tracks: [], isAuto: false, autoType: null };
      nextPlaylists.push(targetPl);
    }
    if (!targetPl.tracks.some(t => t.id === track.id)) targetPl.tracks.push(track);
  });

  // Las descartadas que ya no están en ninguna lista: la app libera su copia local
  if (dropped.length) {
    const stillUsed = new Set(nextPlaylists.flatMap(pl => pl.tracks.map(t => t.id)));
    const orphans = dropped.filter(t => !stillUsed.has(t.id));
    if (orphans.length) onTracksDropped(orphans);
  }

  return nextPlaylists;
}

// Decide qué listas remotas hay que descargar: las que no se conocen o cambiaron.
// `isUnchanged(file, cachedMeta)` compara la versión del listado con la guardada.
export function selectPlaylistsToDownload({ files, perListMeta, normalizePath = path => path, getPath, isUnchanged, playlists }) {
  const cachedByPath = new Map();
  Object.entries(perListMeta).forEach(([id, m]) => {
    if (m?.path) cachedByPath.set(normalizePath(m.path), { id, meta: m });
  });
  return files.filter(file => {
    const cached = cachedByPath.get(normalizePath(getPath(file)));
    if (cached && isUnchanged(file, cached.meta)) {
      if (playlists.some(p => p.id === cached.id)) return false;
    }
    return true;
  });
}

// ---------- Progreso de audiolibros (_audiobook.json) ----------

// read(): { status: 'ok', data } | { status: 'missing' } | { status: 'error' }
// write(body: string): Promise<boolean>
export async function syncAudiobookDocument({ read, write, getAudiobookData, mergeAudiobookData, stableStringify }) {
  try {
    const result = await read();
    let remote = null;
    if (result.status === 'ok') {
      remote = result.data;
      if (remote) mergeAudiobookData(remote);
    } else if (result.status !== 'missing') {
      return false; // error de red/servidor: no sobrescribir a ciegas
    }
    const data = getAudiobookData();
    if (!data || !Object.keys(data.books || {}).length) return true;
    // Solo se sube si lo local aporta algo que el remoto no tiene
    if (remote && stableStringify(remote) === stableStringify(data)) return true;
    return await write(JSON.stringify(data));
  } catch (error) {
    console.warn('No se pudo sincronizar el progreso de audiolibros', error);
    return false;
  }
}

// ---------- Orquestación de la sincronización ----------

// Devuelve { performSync, requestSync } comunes. `run(ctx)` hace los pasos propios del
// proveedor; si devuelve false, la sincronización se da por no completada (sin lastSync).
export function createSyncRunner({
  state,
  syncState,
  fields,
  isConnected,
  getAllTracks,
  getActivePlaylist,
  estimateUploadPlan,
  schedulePlaylistRender,
  onStatusChange,
  onError,
  isNetworkError,
  errorMessage,
  logLabel,
  autoSyncMaxBytes = AUTO_SYNC_MAX_BYTES,
  run,
}) {
  async function performSync(options = {}) {
    if (!isConnected()) return;
    if (!navigator.onLine) { onError('Sin conexión. Conéctate a Internet.'); return; }
    const nowTs = Date.now();
    if (Number(syncState.pausedUntil || 0) > nowTs) {
      const secs = Math.ceil((syncState.pausedUntil - nowTs) / 1000);
      onError(`Red inestable. Reintenta en ${secs}s.`);
      return;
    }
    const effective = {
      loadRemote: Boolean(options.loadRemote),
      onlyTrackIds: Array.isArray(options.onlyTrackIds) ? options.onlyTrackIds.slice() : null,
      triggeredAutomatically: Boolean(options.triggeredAutomatically),
    };
    if (syncState.isSyncing) {
      const queuedIds = new Set([...(syncState.syncQueued?.onlyTrackIds || []), ...(effective.onlyTrackIds || [])]);
      syncState.syncQueued = {
        loadRemote: effective.loadRemote || Boolean(syncState?.syncQueued?.loadRemote),
        onlyTrackIds: Array.from(queuedIds),
      };
      return;
    }
    const scopeTracks = effective.onlyTrackIds ? getAllTracks() : (getActivePlaylist()?.tracks || state.tracks || []);
    const baseCandidates = scopeTracks.filter(track => !track[fields.path]);
    const candidates = effective.onlyTrackIds
      ? baseCandidates.filter(t => effective.onlyTrackIds.includes(t.id))
      : baseCandidates;
    const { totalBytes: estimatedBytes, sizeByTrack } = estimateUploadPlan(candidates);
    if (effective.triggeredAutomatically && estimatedBytes > autoSyncMaxBytes && candidates.length) {
      syncState.largeSyncNotice = { reason: 'auto-limit', count: candidates.length, totalBytes: estimatedBytes };
      syncState.pendingBytesTotal = estimatedBytes;
      syncState.pendingBytesDone = 0;
      syncState.progressTotal = candidates.length;
      syncState.progressDone = 0;
      onStatusChange();
      return;
    }
    syncState.isSyncing = true;
    syncState.error = null;
    syncState.largeSyncNotice = null;
    syncState.progressTotal = candidates.length;
    syncState.progressDone = 0;
    syncState.pendingBytesTotal = estimatedBytes;
    syncState.pendingBytesDone = 0;
    candidates.forEach(t => { t._sync = 'queued'; });
    schedulePlaylistRender();
    onStatusChange();
    try {
      const completed = await run({ effective, candidates, sizeByTrack });
      if (completed === false) return;
      syncState.lastSync = Date.now();
      syncState.netStrikes = 0;
    } catch (error) {
      console.error(logLabel, error);
      syncState.error = error;
      onError(errorMessage);
      if (isNetworkError(error)) {
        syncState.netStrikes = (Number(syncState.netStrikes) || 0) + 1;
        if (syncState.netStrikes >= 3) syncState.pausedUntil = Date.now() + 30000;
      } else {
        syncState.netStrikes = 0;
      }
    } finally {
      syncState.isSyncing = false;
      syncState.progressTotal = 0;
      syncState.progressDone = 0;
      syncState.pendingBytesTotal = 0;
      syncState.pendingBytesDone = 0;
      getAllTracks().forEach(t => { if (t._sync && t._sync !== 'error') delete t._sync; });
      onStatusChange();
      const queued = syncState.syncQueued;
      syncState.syncQueued = null;
      if (queued) performSync(queued).catch(console.error);
    }
  }

  function requestSync(options = {}) {
    if (!isConnected()) return;
    if (!state.autoSync) return;
    performSync({ ...options, triggeredAutomatically: true }).catch(console.error);
  }

  return { performSync, requestSync };
}
