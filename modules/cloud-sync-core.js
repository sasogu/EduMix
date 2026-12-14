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

// ---------- Pistas: subida y descarga ----------

// Espera exponencial con un poco de azar entre reintentos
export function retryDelay(attempt, capMs = 16000, jitterMs = 300) {
  return Math.min(capMs, 1000 * Math.pow(2, attempt)) + Math.random() * jitterMs;
}

// Agrupa las peticiones simultáneas de una misma clave (p. ej., la descarga de una pista)
export function createInFlight() {
  const running = new Map();
  return {
    has: key => running.has(key),
    get: key => running.get(key),
    async run(key, task) {
      if (running.has(key)) return running.get(key);
      const promise = task();
      running.set(key, promise);
      try { return await promise; } finally { running.delete(key); }
    },
  };
}

const asFile = (blob, name, type, lastModified) => (typeof File === 'function'
  ? new File([blob], name, { type, lastModified })
  : blob);

// Busca la copia local de una pista para subirla: pendiente, guardada o en memoria.
// Devuelve { file, uploadName } o null si no hay copia.
export async function readLocalTrackFile(track, { pendingUploads, loadTrackFile }) {
  let file = pendingUploads.get(track.id);
  let uploadName = track.fileName || `${track.id}.mp3`;
  if (!file) {
    const stored = await loadTrackFile(track.id);
    if (stored) {
      const blob = new Blob([stored.buffer], { type: stored.type || 'audio/mpeg' });
      uploadName = track.fileName || stored.name || uploadName;
      file = asFile(blob, uploadName, stored.type || blob.type || 'audio/mpeg', stored.lastModified || track.lastModified || Date.now());
    } else if (track.url && track.url.startsWith('blob:')) {
      try {
        const resp = await fetch(track.url);
        if (resp.ok) {
          const blob = await resp.blob();
          file = asFile(blob, uploadName, blob.type || 'audio/mpeg', track.lastModified || Date.now());
        }
      } catch {}
    }
  } else if (typeof file.name === 'string') {
    uploadName = file.name;
  }
  return file ? { file, uploadName } : null;
}

// Apunta en la pista el fichero remoto recién subido (o adoptado)
export function markTrackUploaded(track, fields, { path, version, size }, { pendingUploads }) {
  track[fields.path] = path;
  track[fields.version] = version ?? null;
  track[fields.size] = size ?? null;
  track[fields.updatedAt] = Date.now();
  track.isRemote = true;
  track.urlExpiresAt = 0;
  pendingUploads.delete(track.id);
}

// Guarda el audio descargado y deja la pista lista para sonar
export async function applyDownloadedAudio(track, blob, { fileName, fileType, storeTrackFile }) {
  const name = fileName || track.fileName || `${track.id}.mp3`;
  const type = fileType || blob.type || 'audio/mpeg';
  await storeTrackFile(track.id, asFile(blob, name, type, Date.now())).catch(console.error);
  if (track.url && track.url.startsWith('blob:')) {
    try { URL.revokeObjectURL(track.url); } catch {}
  }
  track.url = URL.createObjectURL(blob);
  track.size = blob.size;
  track.fileName = name;
  track.lastModified = Date.now();
  track.isRemote = true;
  track.urlExpiresAt = 0;
}

// El fichero remoto ya no existe: si hay copia local, se vuelve a subir; si no, se reintenta más tarde
export function handleMissingRemoteAudio(track, fields, { pendingUploads, persistLocalPlaylist, onStatusChange, requestSync, onError, message }) {
  if (!pendingUploads.has(track.id)) {
    track._remoteRetryAt = Date.now() + 5 * 60 * 1000;
    return;
  }
  track[fields.path] = null;
  track[fields.version] = null;
  track[fields.size] = null;
  track[fields.updatedAt] = null;
  track.isRemote = false;
  track.urlExpiresAt = 0;
  track._sync = 'queued';
  persistLocalPlaylist();
  onStatusChange();
  requestSync({ loadRemote: false, onlyTrackIds: [track.id] });
  onError(message);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Pistas cuyo audio ya está en la nube (el nombre del fichero empieza por su id):
// se enlazan sin volver a subirlas. remoteFiles: [{ name, path, version, size }]
export function adoptRemoteAudio(candidates, remoteFiles, fields, { pendingUploads }) {
  const byId = new Map();
  remoteFiles.forEach(file => {
    const id = String(file.name || '').substring(0, 36);
    if (UUID_RE.test(id)) byId.set(id.toLowerCase(), file);
  });
  if (!byId.size) return 0;
  let adopted = 0;
  candidates.forEach(track => {
    if (track[fields.path]) return;
    const remote = byId.get(String(track.id).toLowerCase());
    if (!remote) return;
    markTrackUploaded(track, fields, remote, { pendingUploads });
    track._sync = null;
    adopted += 1;
  });
  return adopted;
}

// Sube las pistas una a una y lleva la cuenta del progreso
export async function uploadTracksInOrder(candidates, uploadOne, {
  fields,
  syncState,
  sizeByTrack = new Map(),
  estimateTrackUploadSize,
  schedulePlaylistRender,
  onStatusChange,
  scheduleStorageStatsUpdate,
}) {
  if (!candidates.length) return;
  for (const track of candidates) {
    track._sync = 'uploading';
    schedulePlaylistRender();
    await uploadOne(track);
    if (track[fields.path]) {
      syncState.progressDone += 1;
      const size = sizeByTrack.get(track.id) || estimateTrackUploadSize(track) || 0;
      if (Number.isFinite(size) && size > 0) {
        syncState.pendingBytesDone += size;
        if (Number.isFinite(syncState.pendingBytesTotal) && syncState.pendingBytesTotal > 0) {
          syncState.pendingBytesDone = Math.min(syncState.pendingBytesDone, syncState.pendingBytesTotal);
        }
      }
      track._sync = 'done';
    } else {
      track._sync = track._sync || null;
    }
    onStatusChange();
    schedulePlaylistRender();
  }
  scheduleStorageStatsUpdate();
}

// ---------- Listas: qué guardar y qué no borrar ----------

// Listas que hay que subir: las cambiadas desde el último guardado y las renombradas.
// Devuelve [{ playlist, desiredPath, meta, pathChanged }].
export function planPlaylistSaves({ playlists, perListMeta, getPlaylistPath, versionKey, normalizePath = path => path }) {
  const plan = [];
  playlists.forEach(playlist => {
    if (playlist.isAuto) return;
    const desiredPath = getPlaylistPath(playlist);
    const meta = perListMeta[playlist.id] || { path: desiredPath, [versionKey]: null };
    const pathChanged = Boolean(meta.path) && normalizePath(meta.path) !== normalizePath(desiredPath);
    if (!pathChanged && meta.path && meta[versionKey] && meta.savedUpdatedAt === playlist.updatedAt) return;
    plan.push({ playlist, desiredPath, meta, pathChanged });
  });
  return plan;
}

// Nunca se borra el fichero actual de una lista (p. ej., si se volvió al nombre anterior)
export function keepActivePlaylistFiles(pendingDeletions, playlists, getPlaylistPath, normalizePath = path => path) {
  const active = new Set((playlists || []).filter(pl => !pl.isAuto).map(pl => normalizePath(getPlaylistPath(pl))));
  Array.from(pendingDeletions).forEach(path => {
    if (active.has(normalizePath(path))) pendingDeletions.delete(path);
  });
}

// ---------- Estado guardado en localStorage ----------

export function readSidecarState({ pendingKey, metaKey, normalizePath = path => String(path) }) {
  const out = { pending: [], meta: null };
  try {
    const arr = JSON.parse(localStorage.getItem(pendingKey) || 'null');
    if (Array.isArray(arr)) out.pending = arr.map(normalizePath);
  } catch {}
  try {
    const meta = JSON.parse(localStorage.getItem(metaKey) || 'null');
    if (meta && typeof meta === 'object') out.meta = meta;
  } catch {}
  return out;
}

export function writeSidecarState({ pendingKey, metaKey, pendingDeletions, perListMeta, normalizePath = path => String(path) }) {
  try {
    localStorage.setItem(pendingKey, JSON.stringify(Array.from(pendingDeletions || []).map(normalizePath)));
  } catch {}
  try {
    if (perListMeta && typeof perListMeta === 'object') localStorage.setItem(metaKey, JSON.stringify(perListMeta));
  } catch {}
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
