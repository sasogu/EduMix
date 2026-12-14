import { stableStringify } from './audiobook-progress.js';
import {
  PROVIDER_FIELDS,
  createSyncState,
  buildSettingsPayload,
  buildPlaylistPayload,
  createUploadEstimator,
  countPendingChanges,
  mergeRemotePlaylists,
  selectPlaylistsToDownload,
  syncAudiobookDocument,
  createSyncRunner,
} from './cloud-sync-core.js';

const FIELDS = PROVIDER_FIELDS.webdav;

export function createWebdavSync({
  state,
  pendingUploads,
  getAllTracks,
  getActivePlaylist,
  serializeTrack,
  deserializeTrack,
  persistLocalPlaylist,
  renderPlaylist,
  updateControls,
  schedulePlaylistRender,
  scheduleStorageStatsUpdate,
  storeTrackFile,
  loadTrackFile,
  formatBytes,
  sleep,
  isNetworkError,
  generateId,
  applyRemoteDocumentToState,
  mergePlaylistDocuments,
  createPlaylistObject,
  loadDeletedPlaylistIds,
  recordDeletedPlaylistId,
  AUTO_PLAYLISTS,
  getTrackArtist,
  ensureTrackMetadata,
  ensureSharedTrackReferences,
  ensurePlaylistsInitialized,
  onStatusChange,
  onError,
  applyFetchedSettings,
  onTracksDropped = () => {},
  getAudiobookData = () => null,
  mergeAudiobookData = () => false,
  ensureEqState,
}) {
  // === Claves de almacenamiento ===
  const SK_AUTH = 'edumix-webdav-auth';
  const SK_PENDING = 'edumix-webdav-pending-deletions';
  const SK_PER_LIST_META = 'edumix-webdav-perlist-meta';

  // === Estado interno ===
  let auth = _loadAuth();
  const syncState = createSyncState();
  let perListMeta = {};
  let settingsMeta = { etag: null, serverModified: null };
  const remoteLinkInFlight = new Map();
  let pendingDeletions = new Set();

  // === Auth ===
  function _loadAuth() {
    try {
      const raw = localStorage.getItem(SK_AUTH);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  function _saveAuth(a) {
    auth = a;
    if (!a) localStorage.removeItem(SK_AUTH);
    else localStorage.setItem(SK_AUTH, JSON.stringify(a));
  }

  function isConnected() {
    return Boolean(auth?.serverUrl && auth?.username && auth?.appPassword);
  }

  function _authHeader(credentials) {
    const creds = credentials || (auth ? `${auth.username}:${auth.appPassword}` : '');
    try {
      return `Basic ${btoa(creds)}`;
    } catch {
      return `Basic ${btoa(unescape(encodeURIComponent(creds)))}`;
    }
  }

  function authHeader() {
    return _authHeader();
  }

  // === URLs ===
  function baseUrl() {
    const url = auth.serverUrl.replace(/\/$/, '');
    return `${url}/remote.php/dav/files/${encodeURIComponent(auth.username)}/EduMix`;
  }

  function hrefToUrl(href) {
    if (!href) return null;
    if (href.startsWith('http://') || href.startsWith('https://')) return href;
    try {
      const origin = new URL(auth.serverUrl).origin;
      return `${origin}${href}`;
    } catch { return href; }
  }

  function sanitizeFileName(name) {
    return (name || 'track').toString().trim().slice(0, 100)
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '') || 'track';
  }

  function getAudioPath(track) {
    const uploadName = track.fileName || track.name || `${track.id}.mp3`;
    const safe = sanitizeFileName(uploadName);
    return `${baseUrl()}/audio/${track.id}_${safe}`;
  }

  function getPlaylistPath(playlist) {
    const safeName = sanitizeFileName(playlist.name || 'Lista');
    return `${baseUrl()}/Playlists/${playlist.id}_${safeName}.json`;
  }

  function getSettingsPath() {
    return `${baseUrl()}/Playlists/_settings.json`;
  }

  // === PROPFIND ===
  function parsePropfind(xml) {
    try {
      const NS = 'DAV:';
      const doc = new DOMParser().parseFromString(xml, 'application/xml');
      const responses = doc.getElementsByTagNameNS(NS, 'response');
      return Array.from(responses).map(r => {
        const href = r.getElementsByTagNameNS(NS, 'href')[0]?.textContent?.trim() || '';
        const prop = r.getElementsByTagNameNS(NS, 'prop')[0];
        const rawEtag = prop?.getElementsByTagNameNS(NS, 'getetag')[0]?.textContent || null;
        const etag = rawEtag ? rawEtag.replace(/^"|"$/g, '').trim() : null;
        const contentLength = prop?.getElementsByTagNameNS(NS, 'getcontentlength')[0]?.textContent?.trim() || null;
        const lastModified = prop?.getElementsByTagNameNS(NS, 'getlastmodified')[0]?.textContent?.trim() || null;
        const resourceType = prop?.getElementsByTagNameNS(NS, 'resourcetype')[0];
        const isCollection = Boolean(resourceType?.getElementsByTagNameNS(NS, 'collection')[0]);
        return {
          href: hrefToUrl(href),
          etag,
          contentLength: contentLength ? Number(contentLength) : null,
          lastModified,
          isCollection,
        };
      });
    } catch { return []; }
  }

  async function propfind(url, depth = '1') {
    const body = `<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/><d:getcontentlength/><d:getlastmodified/><d:resourcetype/></d:prop></d:propfind>`;
    try {
      const response = await fetch(url, {
        method: 'PROPFIND',
        headers: { Authorization: authHeader(), 'Content-Type': 'application/xml', Depth: depth },
        body,
      });
      if (!response.ok) return null;
      const xml = await response.text();
      return parsePropfind(xml);
    } catch { return null; }
  }

  // === Creación de carpetas ===
  async function ensureFolder(url) {
    try {
      const response = await fetch(url, {
        method: 'MKCOL',
        headers: { Authorization: authHeader() },
      });
      return response.ok || response.status === 405 || response.status === 409;
    } catch { return false; }
  }

  async function adoptExistingRemoteFiles(candidates) {
    if (!candidates.length) return;
    try {
      const listing = await propfind(`${baseUrl()}/audio/`, '1');
      if (!listing) return;
      const remoteByUuid = new Map();
      for (const file of listing) {
        if (file.isCollection) continue;
        const filename = decodeURIComponent((file.href || '').split('/').pop());
        const uuid = filename.substring(0, 36);
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uuid)) {
          remoteByUuid.set(uuid, file);
        }
      }
      if (!remoteByUuid.size) return;
      let adopted = 0;
      for (const track of candidates) {
        const remote = remoteByUuid.get(track.id);
        if (!remote) continue;
        track.webdavPath = remote.href;
        track.webdavEtag = remote.etag || null;
        track.webdavSize = remote.contentLength || null;
        track.webdavUpdatedAt = Date.now();
        track.isRemote = true;
        track._sync = null;
        pendingUploads.delete(track.id);
        adopted++;
      }
      if (adopted) {
        persistLocalPlaylist();
        console.info(`[webdav] Adopted ${adopted} existing remote files, skipping upload.`);
      }
    } catch (e) {
      console.warn('[webdav] adoptExistingRemoteFiles failed', e);
    }
  }

  async function ensureFolders() {
    await ensureFolder(baseUrl());
    await ensureFolder(`${baseUrl()}/audio`);
    await ensureFolder(`${baseUrl()}/Playlists`);
  }

  // === Configuración (sin OAuth) ===
  async function configure({ serverUrl, username, appPassword }) {
    const trimmedUrl = (serverUrl || '').trim().replace(/\/$/, '');
    const trimmedUser = (username || '').trim();
    const trimmedPass = (appPassword || '').trim();
    if (!trimmedUrl || !trimmedUser || !trimmedPass) {
      onError('Faltan datos de conexión WebDAV.');
      return false;
    }
    try {
      const testUrl = `${trimmedUrl}/remote.php/dav/files/${encodeURIComponent(trimmedUser)}/`;
      const body = `<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:displayname/></d:prop></d:propfind>`;
      const resp = await fetch(testUrl, {
        method: 'PROPFIND',
        headers: {
          Authorization: _authHeader(`${trimmedUser}:${trimmedPass}`),
          'Content-Type': 'application/xml',
          Depth: '0',
        },
        body,
      });
      if (!resp.ok && resp.status !== 207) {
        onError('No se pudo conectar con Nextcloud. Verifica la URL y las credenciales.');
        return false;
      }
    } catch {
      onError('No se pudo conectar con Nextcloud. Verifica la URL y las credenciales.');
      return false;
    }
    _saveAuth({ serverUrl: trimmedUrl, username: trimmedUser, appPassword: trimmedPass });
    syncState.error = null;
    onStatusChange();
    return true;
  }

  async function beginAuth() {
    // WebDAV usa configure() en lugar de OAuth
  }

  async function handleRedirect() {
    // Sin redirección OAuth
  }

  async function ensureToken() {
    return isConnected() ? auth : null;
  }

  function disconnect() {
    _saveAuth(null);
    syncState.error = null;
    syncState.isSyncing = false;
    syncState.syncQueued = null;
    onStatusChange();
  }

  // === Persistencia de estado ===
  function loadPersistedState(data) {
    if (Array.isArray(data?.webdavPendingDeletions)) {
      pendingDeletions = new Set(data.webdavPendingDeletions);
    }
    try {
      const raw = localStorage.getItem(SK_PENDING);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) arr.forEach(p => pendingDeletions.add(String(p)));
      }
    } catch {}
    if (data?.webdavPerListMeta && typeof data.webdavPerListMeta === 'object') {
      perListMeta = data.webdavPerListMeta;
    }
    try {
      const raw = localStorage.getItem(SK_PER_LIST_META);
      if (raw) {
        const meta = JSON.parse(raw);
        if (meta && typeof meta === 'object') perListMeta = { ...(perListMeta || {}), ...meta };
      }
    } catch {}
    if (data?.webdavSettingsMeta && typeof data.webdavSettingsMeta === 'object') {
      settingsMeta = data.webdavSettingsMeta;
    }
  }

  function getPersistedState() {
    return {
      webdavPendingDeletions: Array.from(pendingDeletions),
      webdavPerListMeta: perListMeta,
      webdavSettingsMeta: settingsMeta,
    };
  }

  function persistSidecarState() {
    try {
      localStorage.setItem(SK_PENDING, JSON.stringify(Array.from(pendingDeletions)));
    } catch {}
    try {
      if (perListMeta && typeof perListMeta === 'object') {
        localStorage.setItem(SK_PER_LIST_META, JSON.stringify(perListMeta));
      }
    } catch {}
  }

  // === Inspección ===
  function getPendingChanges() {
    return countPendingChanges({ pendingUploads, pendingDeletions, lastSync: syncState?.lastSync, playlists: state.playlists });
  }

  function hasFailedUploads() {
    return getAllTracks().some(t => !t.webdavPath && t._sync === 'error');
  }

  const { estimateTrackUploadSize, estimateUploadPlan } = createUploadEstimator({ pendingUploads, fields: FIELDS });


  function addPendingDeletion(path) {
    if (path) pendingDeletions.add(path);
  }

  // === Descarga de pistas ===
  async function ensureTrackUrl(track) {
    if (!track || !track.webdavPath) return false;
    if (track.url && track.url.startsWith('blob:')) return true;
    if (track._remoteRetryAt && Date.now() < track._remoteRetryAt) return false;
    if (remoteLinkInFlight.has(track.id)) {
      try { return await remoteLinkInFlight.get(track.id); } finally {}
    }
    const run = (async () => {
      if (!isConnected()) return false;
      try {
        const response = await fetch(track.webdavPath, {
          headers: { Authorization: authHeader() },
        });
        if (!response.ok) {
          if (response.status === 404 || response.status === 410) {
            if (pendingUploads.has(track.id)) {
              track.webdavPath = null;
              track.webdavEtag = null;
              track.webdavSize = null;
              track.webdavUpdatedAt = null;
              track.isRemote = false;
              track.urlExpiresAt = 0;
              track._sync = 'queued';
              persistLocalPlaylist();
              onStatusChange();
              requestSync({ loadRemote: false, onlyTrackIds: [track.id] });
              onError('Archivo no encontrado en el servidor. Re-subiendo desde copia local.');
            } else {
              track._remoteRetryAt = Date.now() + 5 * 60 * 1000;
            }
          } else {
            track._remoteRetryAt = Date.now() + 60 * 1000;
            onError('No se pudo obtener el audio desde el servidor WebDAV.');
          }
          return false;
        }
        const blob = await response.blob();
        const fileName = track.fileName || `${track.id}.mp3`;
        const fileType = blob.type || 'audio/mpeg';
        const fileLike = typeof File === 'function'
          ? new File([blob], fileName, { type: fileType, lastModified: Date.now() })
          : blob;
        await storeTrackFile(track.id, fileLike).catch(console.error);
        if (track.url && track.url.startsWith('blob:')) {
          try { URL.revokeObjectURL(track.url); } catch {}
        }
        track.url = URL.createObjectURL(blob);
        track.size = blob.size;
        track.fileName = fileName;
        track.lastModified = Date.now();
        track.isRemote = true;
        track.urlExpiresAt = 0;
        return true;
      } catch (error) {
        console.error('Error descargando pista desde WebDAV', error);
        track._remoteRetryAt = Date.now() + 60 * 1000;
        onError('No se pudo obtener el audio desde el servidor WebDAV.');
        return false;
      }
    })();
    remoteLinkInFlight.set(track.id, run);
    try { return await run; } finally { remoteLinkInFlight.delete(track.id); }
  }

  // === Subida de pistas ===
  async function uploadOneTrackWithRetry(track) {
    let file = pendingUploads.get(track.id);
    let uploadName = track.fileName || `${track.id}.mp3`;
    if (!file) {
      const stored = await loadTrackFile(track.id);
      if (stored) {
        const blob = new Blob([stored.buffer], { type: stored.type || 'audio/mpeg' });
        uploadName = track.fileName || stored.name || uploadName;
        file = typeof File === 'function'
          ? new File([blob], uploadName, { type: stored.type || blob.type || 'audio/mpeg', lastModified: stored.lastModified || track.lastModified || Date.now() })
          : blob;
      } else if (track.url && track.url.startsWith('blob:')) {
        try {
          const resp = await fetch(track.url);
          if (resp.ok) {
            const blob = await resp.blob();
            file = typeof File === 'function'
              ? new File([blob], uploadName, { type: blob.type || 'audio/mpeg', lastModified: track.lastModified || Date.now() })
              : blob;
          }
        } catch {}
      }
    } else if (typeof file.name === 'string') {
      uploadName = file.name;
    }
    if (!file) {
      track._sync = 'error';
      onError(`No se encontró copia local de ${track.name || track.fileName}. Vuelve a importarla para subir.`);
      return;
    }
    const safeName = sanitizeFileName(uploadName);
    const remotePath = `${baseUrl()}/audio/${track.id}_${safeName}`;
    const maxRetries = 5;
    let attempt = 0;
    while (attempt <= maxRetries) {
      try {
        const response = await fetch(remotePath, {
          method: 'PUT',
          headers: {
            Authorization: authHeader(),
            'Content-Type': file.type || 'audio/mpeg',
          },
          body: file,
        });
        if (!response.ok) {
          if (attempt >= maxRetries) {
            track._sync = 'error';
            onError(`Error subiendo ${uploadName}.`);
            return;
          }
          await sleep(Math.min(16000, 1000 * Math.pow(2, attempt)) + Math.random() * 300);
          attempt += 1;
          continue;
        }
        const rawEtag = response.headers.get('ETag');
        track.webdavPath = remotePath;
        track.webdavEtag = rawEtag ? rawEtag.replace(/^"|"$/g, '') : null;
        track.webdavSize = file.size || null;
        track.webdavUpdatedAt = Date.now();
        track.isRemote = true;
        track.urlExpiresAt = 0;
        pendingUploads.delete(track.id);
        persistLocalPlaylist();
        return;
      } catch (error) {
        if (attempt >= maxRetries) {
          console.error(`No se pudo subir ${uploadName}`, error);
          track._sync = 'error';
          onError(`Error subiendo ${uploadName}.`);
          return;
        }
        await sleep(Math.min(16000, 1000 * Math.pow(2, attempt)) + Math.random() * 300);
        attempt += 1;
      }
    }
  }

  async function uploadPendingTracks(list, options = {}) {
    const candidates = Array.isArray(list) ? list : getAllTracks().filter(t => !t.webdavPath);
    const sizeByTrack = options?.sizeByTrack instanceof Map ? options.sizeByTrack : new Map();
    if (!candidates.length) return;
    for (const track of candidates) {
      track._sync = 'uploading';
      schedulePlaylistRender();
      await uploadOneTrackWithRetry(track);
      if (track.webdavPath) {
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

  // === Guardar playlists en WebDAV ===
  async function savePlaylistsPerList() {
    await ensureFolders();
    for (const pl of state.playlists) {
      if (pl.isAuto) continue;
      const payload = buildPlaylistPayload(pl, serializeTrack);
      const desiredPath = getPlaylistPath(pl);
      const meta = perListMeta[pl.id] || { path: desiredPath, etag: null };
      if (meta.path === desiredPath && meta.etag && meta.savedUpdatedAt === pl.updatedAt) continue;
      if (meta.path && meta.path !== desiredPath) {
        pendingDeletions.add(meta.path);
        meta.etag = null;
      }
      const body = JSON.stringify(payload);
      const maxRetries = 4;
      let attempt = 0;
      while (attempt <= maxRetries) {
        try {
          const headers = { Authorization: authHeader(), 'Content-Type': 'application/json' };
          if (meta.etag && meta.path === desiredPath) headers['If-Match'] = meta.etag;
          const response = await fetch(desiredPath, { method: 'PUT', headers, body });
          if (response.status === 412) {
            const head = await fetch(desiredPath, { method: 'HEAD', headers: { Authorization: authHeader() } });
            const freshEtag = head.headers.get('ETag')?.replace(/^"|"$/g, '') || null;
            meta.etag = freshEtag;
            perListMeta[pl.id] = { ...meta };
            attempt += 1;
            await sleep(200 + Math.random() * 200);
            continue;
          }
          if (!response.ok) {
            if (attempt >= maxRetries) { console.error('Error guardando playlist en WebDAV', desiredPath); break; }
            await sleep(Math.min(8000, 1000 * Math.pow(2, attempt)) + Math.random() * 200);
            attempt += 1;
            continue;
          }
          const rawEtag = response.headers.get('ETag');
          perListMeta[pl.id] = {
            path: desiredPath,
            etag: rawEtag ? rawEtag.replace(/^"|"$/g, '') : null,
            serverModified: new Date().toISOString(),
            savedUpdatedAt: pl.updatedAt,
          };
          break;
        } catch (error) {
          if (attempt >= maxRetries) { console.error('Error guardando playlist', error); break; }
          await sleep(Math.min(8000, 1000 * Math.pow(2, attempt)) + Math.random() * 200);
          attempt += 1;
        }
      }
    }
    persistLocalPlaylist();
  }

  async function saveSettings() {
    const payload = buildSettingsPayload(state, { ensureEqState, getAudiobookData });
    const path = getSettingsPath();
    const headers = { Authorization: authHeader(), 'Content-Type': 'application/json' };
    if (settingsMeta?.etag) headers['If-Match'] = settingsMeta.etag;
    try {
      const response = await fetch(path, { method: 'PUT', headers, body: JSON.stringify(payload) });
      if (response.ok) {
        const rawEtag = response.headers.get('ETag');
        settingsMeta = {
          etag: rawEtag ? rawEtag.replace(/^"|"$/g, '') : null,
          serverModified: new Date().toISOString(),
        };
        persistLocalPlaylist();
      }
    } catch (error) {
      console.warn('Error guardando settings en WebDAV', error);
    }
  }



  // === Cargar playlists desde WebDAV ===
  async function pullPlaylistsPerList() {
    const listingUrl = `${baseUrl()}/Playlists/`;
    const entries = await propfind(listingUrl, '1');
    if (!entries) return;

    const jsonFiles = entries.filter(e => {
      if (e.isCollection) return false;
      const lower = (e.href || '').toLowerCase();
      if (!lower.endsWith('.json')) return false;
      if (lower.endsWith('/_settings.json') || lower.endsWith('/_audiobook.json')) return false;
      if (pendingDeletions.has(e.href)) return false;
      return true;
    });

    const toDownload = selectPlaylistsToDownload({
      files: jsonFiles,
      perListMeta,
      getPath: file => file.href,
      isUnchanged: (file, meta) => Boolean(meta.etag) && meta.etag === file.etag,
      playlists: state.playlists,
    });
    const downloaded = (await Promise.all(toDownload.map(async (file) => {
      try {
        const resp = await fetch(file.href, { headers: { Authorization: authHeader() } });
        if (!resp.ok) return null;
        const rawEtag = resp.headers.get('ETag');
        const etag = rawEtag ? rawEtag.replace(/^"|"$/g, '') : (file.etag || null);
        const doc = await resp.json().catch(() => null);
        if (!doc || !doc.id) return null;
        return { doc, meta: { path: file.href, etag, serverModified: new Date().toISOString() } };
      } catch { return null; }
    }))).filter(Boolean);

    state.playlists = mergeRemotePlaylists({
      state,
      downloaded,
      remotePaths: new Set(jsonFiles.map(f => f.href).filter(Boolean)),
      perListMeta,
      fields: FIELDS,
      deserializeTrack,
      generateId,
      loadDeletedPlaylistIds,
      recordDeletedPlaylistId,
      AUTO_PLAYLISTS,
      getTrackArtist,
      ensureTrackMetadata,
      onTracksDropped,
    });
    ensureSharedTrackReferences();
    ensurePlaylistsInitialized();
    persistLocalPlaylist();
  }

  async function pullSettings() {
    const path = getSettingsPath();
    try {
      const response = await fetch(path, { headers: { Authorization: authHeader() } });
      if (!response.ok) return;
      const rawEtag = response.headers.get('ETag');
      const etag = rawEtag ? rawEtag.replace(/^"|"$/g, '') : null;
      const json = await response.json().catch(() => null);
      if (!json) return;
      if (etag) settingsMeta = { etag, serverModified: new Date().toISOString() };
      applyFetchedSettings(json);
      persistLocalPlaylist();
    } catch (error) {
      console.warn('Error cargando settings desde WebDAV', error);
    }
  }

  // === Progreso de audiolibros: fichero propio, se lee, fusiona y reescribe en cada sincronización ===
  async function syncAudiobook() {
    const path = `${baseUrl()}/Playlists/_audiobook.json`;
    const headers = { Authorization: authHeader() };
    return syncAudiobookDocument({
      read: async () => {
        const response = await fetch(path, { headers });
        if (response.ok) return { status: 'ok', data: await response.json().catch(() => null) };
        return { status: response.status === 404 ? 'missing' : 'error' };
      },
      write: async body => {
        const put = await fetch(path, { method: 'PUT', keepalive: body.length < 60000, headers: { ...headers, 'Content-Type': 'application/json' }, body });
        return put.ok;
      },
      getAudiobookData,
      mergeAudiobookData,
      stableStringify,
    });
  }

  // Sincronización ligera: solo el progreso de audiolibros (no depende de la sincronización automática)
  async function syncAudiobookOnly() {
    if (!isConnected() || !navigator.onLine) return false;
    return syncAudiobook();
  }

  // === Eliminaciones pendientes ===
  async function processPendingDeletions() {
    if (!pendingDeletions.size) return;
    // Nunca borrar el fichero actual de una lista (p. ej. si se volvió al nombre anterior)
    const activePaths = new Set((state.playlists || []).filter(pl => !pl.isAuto).map(pl => getPlaylistPath(pl)));
    Array.from(pendingDeletions).forEach(path => { if (activePaths.has(path)) pendingDeletions.delete(path); });
    const toDelete = Array.from(pendingDeletions);
    for (const path of toDelete) {
      try {
        const response = await fetch(path, {
          method: 'DELETE',
          headers: { Authorization: authHeader() },
        });
        if (response.ok || response.status === 404 || response.status === 410) {
          pendingDeletions.delete(path);
        }
      } catch (error) {
        console.warn('Error eliminando archivo WebDAV', path, error);
      }
    }
    persistLocalPlaylist();
    scheduleStorageStatsUpdate();
  }

  async function forceDeleteRemainder() {
    await processPendingDeletions();
  }

  // === Sincronización principal ===

  const { performSync, requestSync } = createSyncRunner({
    state,
    syncState,
    fields: FIELDS,
    isConnected,
    getAllTracks,
    getActivePlaylist,
    estimateUploadPlan,
    schedulePlaylistRender,
    onStatusChange,
    onError,
    isNetworkError,
    errorMessage: 'No se pudo sincronizar con Nextcloud/WebDAV.',
    logLabel: 'WebDAV sync error',
    async run({ effective, candidates, sizeByTrack }) {
      if (effective.loadRemote) {
        await pullPlaylistsPerList();
        await pullSettings().catch(() => {});
      }
      await adoptExistingRemoteFiles(candidates);
      const toUpload = candidates.filter(t => !t.webdavPath);
      syncState.progressDone += candidates.length - toUpload.length;
      syncState.progressTotal = toUpload.length + syncState.progressDone;
      onStatusChange();
      await uploadPendingTracks(toUpload, { sizeByTrack });
      await processPendingDeletions();
      await savePlaylistsPerList();
      // Al renombrar una lista, el fichero con el nombre antiguo se borra ya en esta sincronización
      if (pendingDeletions.size) await processPendingDeletions();
      await saveSettings().catch(() => {});
      await syncAudiobook();
    },
  });

  // === Interfaz pública ===
  return {
    isConnected,
    syncAudiobookOnly,
    getState: () => syncState,
    getAuth: () => auth,
    getPerListMeta: () => perListMeta,
    configure,
    beginAuth,
    handleRedirect,
    disconnect,
    ensureToken,
    requestSync,
    performSync,
    ensureTrackUrl,
    addPendingDeletion,
    getPendingDeletions: () => pendingDeletions,
    loadPersistedState,
    getPersistedState,
    persistSidecarState,
    getPendingChanges,
    hasFailedUploads,
    estimateUploadPlan,
    estimateTrackUploadSize,
    forceDeleteRemainder,
  };
}
