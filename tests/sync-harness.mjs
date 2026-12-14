// Banc de proves de la sincronización: Dropbox y WebDAV simulados en memoria.
// Ejecuta performSync() de cada proveedor sobre el mismo escenario y devuelve una
// instantánea determinista (estado local, ficheros remotos, metadatos).
// Lo usa tests/sync.test.mjs para comprobar que los refactors no cambian el comportamiento.
import { createTrackDataHelpers } from '../modules/track-data.js';

const NOW = 1_700_000_000_000;
const DAV_ORIGIN = 'https://dav.example.test';
const DAV_BASE = `${DAV_ORIGIN}/remote.php/dav/files/ana/EduMix`;

// ---------- Entorno de navegador mínimo ----------

function installGlobals() {
  const store = new Map();
  globalThis.localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
    clear: () => store.clear(),
  };
  globalThis.window = globalThis.window || {};
  globalThis.window.location = { origin: 'https://app.example.test', pathname: '/EduMix/', search: '', hash: '' };
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true, writable: true });
  globalThis.DOMParser = MiniDomParser;
  Date.now = () => NOW;
  Math.random = () => 0.5;
}

// DOMParser suficiente para las respuestas multistatus de PROPFIND
class MiniDomParser {
  parseFromString(xml) {
    const root = { localName: '#root', children: [], text: '' };
    const stack = [root];
    const re = /<(\/)?([a-zA-Z0-9_:.-]+)([^>]*?)(\/)?>|([^<]+)/g;
    let m;
    while ((m = re.exec(xml))) {
      if (m[5] !== undefined) { stack[stack.length - 1].text += m[5]; continue; }
      if (m[2].startsWith('?')) continue;
      const [, closing, name, , selfClose] = m;
      const localName = name.includes(':') ? name.split(':')[1] : name;
      if (closing) { stack.pop(); continue; }
      const node = { localName, children: [], text: '' };
      stack[stack.length - 1].children.push(node);
      if (!selfClose) stack.push(node);
    }
    const wrap = node => ({
      get textContent() {
        const walk = n => n.text + n.children.map(walk).join('');
        return walk(node);
      },
      getElementsByTagNameNS(_ns, local) {
        const out = [];
        const walk = n => n.children.forEach(c => { if (c.localName === local) out.push(wrap(c)); walk(c); });
        walk(node);
        return out;
      },
    });
    return wrap(root);
  }
}

// ---------- Respuesta HTTP mínima ----------

function makeResponse(status, body = '', headers = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: k => (h.has(k.toLowerCase()) ? h.get(k.toLowerCase()) : null) },
    text: async () => text,
    blob: async () => new Blob([text], { type: h.get('content-type') || '' }),
    json: async () => JSON.parse(text),
  };
}

function makeBlobResponse(status, content, type) {
  return makeResponse(status, content, { 'Content-Type': type });
}

async function bodyText(body) {
  if (body == null) return '';
  if (typeof body === 'string') return body;
  if (typeof body.text === 'function') return body.text();
  return String(body);
}

// ---------- Dropbox simulado ----------

function createFakeDropbox(files) {
  // files: Map path_lower -> { path_display, content, rev, server_modified }
  let revCounter = 100;
  const log = [];
  const jobs = new Map();
  const sessions = new Map();
  const meta = (key, f) => ({ '.tag': 'file', name: f.path_display.split('/').pop(), path_lower: key, path_display: f.path_display, rev: f.rev, server_modified: f.server_modified, size: f.content.length });
  async function fetchImpl(url, init = {}) {
    if (String(url).startsWith('https://dl.example.test')) {
      const f = files.get(String(url).replace('https://dl.example.test', ''));
      log.push('download-link');
      return f ? makeBlobResponse(200, f.content, 'audio/mpeg') : makeResponse(404);
    }
    const endpoint = String(url).replace(/^https:\/\/(api|content)\.dropboxapi\.com\/2\//, '');
    const arg = init.headers?.['Dropbox-API-Arg'] ? JSON.parse(init.headers['Dropbox-API-Arg']) : null;
    const json = init.body && !arg ? JSON.parse(await bodyText(init.body) || '{}') : null;
    log.push(endpoint);
    switch (endpoint) {
      case 'files/list_folder': {
        const dir = String(json.path).toLowerCase();
        const entries = [...files.entries()].filter(([k]) => k.startsWith(`${dir}/`) && !k.slice(dir.length + 1).includes('/')).map(([k, f]) => meta(k, f));
        if (!entries.length && ![...files.keys()].some(k => k.startsWith(`${dir}/`))) return makeResponse(409, { error_summary: 'path/not_found/' });
        return makeResponse(200, { entries, has_more: false, cursor: 'c' });
      }
      case 'files/get_metadata': {
        const key = String(json.path).toLowerCase();
        if (key === '/playlists' && [...files.keys()].some(k => k.startsWith('/playlists/'))) return makeResponse(200, { '.tag': 'folder', path_lower: key });
        const f = files.get(key);
        return f ? makeResponse(200, meta(key, f)) : makeResponse(409, { error_summary: 'path/not_found/' });
      }
      case 'files/create_folder_v2': return makeResponse(200, { metadata: {} });
      case 'files/download': {
        const key = String(arg.path).toLowerCase();
        const f = files.get(key);
        if (!f) return makeResponse(409, { error_summary: 'path/not_found/' });
        return makeResponse(200, f.content, { 'dropbox-api-result': JSON.stringify(meta(key, f)) });
      }
      case 'files/upload': {
        const key = String(arg.path).toLowerCase();
        const existing = files.get(key);
        const mode = arg.mode;
        if (mode && typeof mode === 'object' && mode['.tag'] === 'update' && (!existing || existing.rev !== mode.update)) {
          return makeResponse(409, { error_summary: 'path/conflict/file/' });
        }
        const rev = `r${(revCounter += 1)}`;
        files.set(key, { path_display: arg.path, content: await bodyText(init.body), rev, server_modified: `2024-01-01T00:00:${String(revCounter % 60).padStart(2, '0')}Z` });
        return makeResponse(200, meta(key, files.get(key)));
      }
      case 'files/upload_session/start': {
        const id = `ses${(revCounter += 1)}`;
        sessions.set(id, await bodyText(init.body));
        return makeResponse(200, { session_id: id });
      }
      case 'files/upload_session/append_v2': {
        const { session_id: id, offset } = arg.cursor;
        if (sessions.get(id)?.length !== offset) return makeResponse(409, { error_summary: 'incorrect_offset/' });
        sessions.set(id, sessions.get(id) + await bodyText(init.body));
        return makeResponse(200, null);
      }
      case 'files/upload_session/finish': {
        const { session_id: id, offset } = arg.cursor;
        if (sessions.get(id)?.length !== offset) return makeResponse(409, { error_summary: 'incorrect_offset/' });
        const key = String(arg.commit.path).toLowerCase();
        const rev = `r${(revCounter += 1)}`;
        files.set(key, { path_display: arg.commit.path, content: sessions.get(id) + await bodyText(init.body), rev, server_modified: '2024-01-02T00:00:00Z' });
        sessions.delete(id);
        log.push('session-commit');
        return makeResponse(200, meta(key, files.get(key)));
      }
      case 'files/get_temporary_link': {
        const key = String(json.path).toLowerCase();
        const f = files.get(key);
        if (!f) return makeResponse(409, { error_summary: 'path/not_found/' });
        return makeResponse(200, { link: `https://dl.example.test${key}`, metadata: meta(key, f) });
      }
      case 'files/move_v2': {
        const from = String(json.from_path).toLowerCase();
        const to = String(json.to_path).toLowerCase();
        if (!files.has(from)) return makeResponse(409, { error_summary: 'from_lookup/not_found/' });
        if (files.has(to)) return makeResponse(409, { error_summary: 'to/conflict/' });
        const f = files.get(from);
        files.delete(from);
        files.set(to, { ...f, path_display: json.to_path, rev: `r${(revCounter += 1)}` });
        return makeResponse(200, { metadata: meta(to, files.get(to)) });
      }
      case 'files/delete_batch': {
        const entries = json.entries.map(({ path }) => {
          const key = String(path).toLowerCase();
          if (!files.has(key)) return { '.tag': 'failure', failure: { '.tag': 'path_lookup', path_lookup: { '.tag': 'not_found' } } };
          files.delete(key);
          return { '.tag': 'success', metadata: { path_lower: key } };
        });
        // Como la API real: devuelve un trabajo asíncrono que se consulta con /check
        const jobId = `job${(revCounter += 1)}`;
        jobs.set(jobId, entries);
        return makeResponse(200, { '.tag': 'async_job_id', async_job_id: jobId });
      }
      case 'files/delete_batch/check': {
        const entries = jobs.get(json.async_job_id);
        if (!entries) return makeResponse(409, { error_summary: 'invalid_async_job_id/' });
        return makeResponse(200, { '.tag': 'complete', entries });
      }
      case 'files/delete_v2': {
        const key = String(json.path).toLowerCase();
        if (!files.has(key)) return makeResponse(409, 'path_lookup/not_found/');
        files.delete(key);
        return makeResponse(200, { metadata: { path_lower: key } });
      }
      default:
        return makeResponse(400, `unsupported ${endpoint}`);
    }
  }
  return { fetchImpl, files, log };
}

// ---------- WebDAV simulado ----------

function createFakeWebdav(files) {
  // files: Map url -> { content, etag }
  let etagCounter = 100;
  const folders = new Set([DAV_BASE, `${DAV_BASE}/audio`, `${DAV_BASE}/Playlists`]);
  const log = [];
  const hrefOf = url => url.replace(DAV_ORIGIN, '');
  async function fetchImpl(url, init = {}) {
    const method = (init.method || 'GET').toUpperCase();
    url = String(url).startsWith('/') ? `${DAV_ORIGIN}${url}` : String(url);
    log.push(`${method} ${url.replace(DAV_BASE, '')}`);
    const headers = init.headers || {};
    const clean = url.replace(/\/$/, '');
    switch (method) {
      case 'PROPFIND': {
        if (!folders.has(clean)) return makeResponse(404);
        const children = [...files.entries()].filter(([k]) => k.startsWith(`${clean}/`) && !k.slice(clean.length + 1).includes('/'));
        const resp = (href, etag, len, isCol) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${etag ? `<d:getetag>"${etag}"</d:getetag>` : ''}${len != null ? `<d:getcontentlength>${len}</d:getcontentlength>` : ''}<d:resourcetype>${isCol ? '<d:collection/>' : ''}</d:resourcetype></d:prop></d:propstat></d:response>`;
        const xml = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${resp(`${hrefOf(clean)}/`, null, null, true)}${children.map(([k, f]) => resp(hrefOf(k), f.etag, f.content.length, false)).join('')}</d:multistatus>`;
        return makeResponse(207, xml);
      }
      case 'MKCOL': {
        if (folders.has(clean)) return makeResponse(405);
        folders.add(clean);
        return makeResponse(201);
      }
      case 'GET': {
        const f = files.get(url);
        return f ? makeResponse(200, f.content, { ETag: `"${f.etag}"` }) : makeResponse(404);
      }
      case 'HEAD': {
        const f = files.get(url);
        return f ? makeResponse(200, '', { ETag: `"${f.etag}"` }) : makeResponse(404);
      }
      case 'PUT': {
        const existing = files.get(url);
        const ifMatch = headers['If-Match'];
        if (ifMatch && (!existing || existing.etag !== ifMatch)) return makeResponse(412);
        const etag = `e${(etagCounter += 1)}`;
        files.set(url, { content: await bodyText(init.body), etag });
        return makeResponse(existing ? 204 : 201, '', { ETag: `"${etag}"` });
      }
      case 'DELETE': {
        if (!files.has(url)) return makeResponse(404);
        files.delete(url);
        return makeResponse(204);
      }
      default:
        return makeResponse(405);
    }
  }
  return { fetchImpl, files, log };
}

// ---------- Escenario común ----------

const AUTO_PLAYLISTS = {
  allTracks: { id: 'auto-all-tracks', name: 'Todas las pistas' },
  favorites: { id: 'auto-favorites', name: 'Favoritos' },
};

function track(id, name, provider, extra = {}) {
  const t = { id, name, fileName: `${name}.mp3`, artist: '', album: '', isFavorite: false, rating: 0, duration: 60, updatedAt: 100, size: 1000, ...extra };
  if (provider === 'dropbox') Object.assign(t, { dropboxPath: `/tracks/${id}.mp3`, dropboxRev: `rv-${id}`, dropboxSize: 1000, isRemote: true });
  else Object.assign(t, { webdavPath: `${DAV_BASE}/audio/${id}_${name}.mp3`, webdavEtag: `et-${id}`, webdavSize: 1000, isRemote: true });
  return t;
}

function playlistDoc(id, name, updatedAt, tracks) {
  return JSON.stringify({ version: 2, id, name, updatedAt, tracks, isAudiobook: false });
}

function buildScenario(provider) {
  const T = (...a) => track(...a.slice(0, 2), provider, a[2]);
  const serialize = createTrackDataHelpers({ coerceDropboxBoolean: v => (typeof v === 'boolean' ? v : null), coerceDropboxNumber: v => (Number.isFinite(v) ? v : null), syncTracksFromActivePlaylist: () => {} }).serializeTrack;
  const local = [
    // Cambiada en otro dispositivo (se descarga y se fusiona)
    { id: 'pl-rock', name: 'Rock', updatedAt: 1000, isAuto: false, tracks: [T('t1', 'Uno', { updatedAt: 100, rating: 2 }), T('t2', 'Dos', { updatedAt: 300, rating: 4 })] },
    // Sin cambios remotos y renombrada en local (se mueve el fichero)
    { id: 'pl-clas', name: 'Clasica Nueva', updatedAt: 2000, isAuto: false, tracks: [T('t5', 'Cinco')] },
    // Nueva en local
    { id: 'pl-jazz', name: 'Jazz', updatedAt: 3000, isAuto: false, tracks: [T('t3', 'Tres')] },
    // Su fichero ya no existe en remoto: borrada en otro dispositivo
    { id: 'pl-old', name: 'Viejo', updatedAt: 500, isAuto: false, tracks: [T('t6', 'Seis')] },
    { id: 'auto-favorites', name: 'Favoritos', isAuto: true, autoType: 'favorites', tracks: [] },
  ];
  const remoteRock = [
    { ...serialize(T('t1', 'Uno remoto', { updatedAt: 200, rating: 2 })), userRenamed: true },
    serialize(T('t2', 'Dos', { updatedAt: 250, rating: 1, isFavorite: true })),
    serialize(T('t4', 'Cuatro', { updatedAt: 400, rating: 5 })),
  ];
  const docs = {
    rock: playlistDoc('pl-rock', 'Rock', 5000, remoteRock),
    clas: playlistDoc('pl-clas', 'Clasica', 2000, [serialize(T('t5', 'Cinco'))]),
    rem: playlistDoc('pl-rem', 'Remota', 4000, [serialize(T('t7', 'Siete'))]),
    del: playlistDoc('pl-del', 'Borrada', 4000, [serialize(T('t8', 'Ocho'))]),
    settings: JSON.stringify({ version: 1, fadeDuration: 5, autoLoop: true }),
    audiobook: JSON.stringify({ version: 1, books: { b1: { position: 10 } } }),
  };
  return { local, docs };
}

// ---------- Dependencias de la app ----------

function buildDeps(provider, local) {
  const helpers = createTrackDataHelpers({
    coerceDropboxBoolean: v => (typeof v === 'boolean' ? v : (v === 'true' ? true : v === 'false' ? false : null)),
    coerceDropboxNumber: v => (Number.isFinite(v) ? v : (typeof v === 'string' && Number.isFinite(Number(v)) ? Number(v) : null)),
    syncTracksFromActivePlaylist: () => {},
  });
  const state = { playlists: local, activePlaylistId: 'pl-rock', tracks: local[0].tracks, autoSync: false, fadeDuration: 2, autoLoop: false, shuffle: false, preferLocalSource: false, playbackRate: 1, normalizationEnabled: true };
  const deleted = new Set(['pl-del']);
  const calls = { applied: [], audiobookMerged: [], errors: [], statusChanges: 0 };
  const audiobookLocal = { version: 1, books: { b1: { position: 20 } } };
  let idCounter = 0;
  const deps = {
    state,
    pendingUploads: new Map(),
    getAllTracks: () => state.playlists.flatMap(pl => pl.tracks),
    getActivePlaylist: () => state.playlists.find(pl => pl.id === state.activePlaylistId),
    serializeTrack: helpers.serializeTrack,
    deserializeTrack: helpers.deserializeTrack,
    persistLocalPlaylist: () => {},
    renderPlaylist: () => {},
    updateControls: () => {},
    schedulePlaylistRender: () => {},
    scheduleStorageStatsUpdate: () => {},
    storeTrackFile: async () => {},
    loadTrackFile: async () => null,
    formatBytes: n => `${n} B`,
    sleep: async () => {},
    isNetworkError: () => false,
    generateId: prefix => `${prefix}-gen${(idCounter += 1)}`,
    applyRemoteDocumentToState: () => {},
    mergePlaylistDocuments: (a) => a,
    createPlaylistObject: (name) => ({ id: `pl-${name}`, name, tracks: [] }),
    showAppChoice: async () => null,
    loadDeletedPlaylistIds: () => new Set(deleted),
    recordDeletedPlaylistId: id => deleted.add(id),
    AUTO_PLAYLISTS,
    getTrackArtist: t => t.artist || '',
    ensureTrackMetadata: async () => false,
    ensureSharedTrackReferences: () => helpers.ensureSharedTrackReferences(state.playlists),
    ensurePlaylistsInitialized: () => {},
    onStatusChange: () => { calls.statusChanges += 1; },
    onError: msg => calls.errors.push(msg),
    applyFetchedSettings: json => calls.applied.push(json),
    getAudiobookData: () => audiobookLocal,
    mergeAudiobookData: remote => { calls.audiobookMerged.push(remote); return true; },
    updateSpeedUI: () => {},
    ensureEqState: () => ({ bass: false, mid: false, treble: false }),
    normalizeEqBoost: v => v,
    updateEqUI: () => {},
    applyEqSettingsToAll: () => {},
  };
  return { deps, state, deleted, calls };
}

// ---------- Instantánea ----------

function snapshotState(state, pathField) {
  return state.playlists.map(pl => ({
    id: pl.id,
    name: pl.name,
    isAuto: !!pl.isAuto,
    tracks: pl.tracks.map(t => ({ id: t.id, name: t.name, userRenamed: !!t.userRenamed, rating: t.rating, isFavorite: !!t.isFavorite, updatedAt: t.updatedAt, path: t[pathField] ?? null })),
  }));
}

function snapshotRemote(entries) {
  return Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)).map(([path, content]) => {
    let parsed = null;
    try { parsed = JSON.parse(content); } catch {}
    if (parsed && Array.isArray(parsed.tracks)) {
      return [path, { id: parsed.id, name: parsed.name, updatedAt: parsed.updatedAt, tracks: parsed.tracks.map(t => `${t.id}:${t.name}:${t.rating}`) }];
    }
    if (parsed && 'fadeDuration' in parsed) return [path, { fadeDuration: parsed.fadeDuration, autoLoop: parsed.autoLoop, hasAudiobook: !!parsed.audiobook }];
    return [path, parsed ?? content];
  }));
}

export async function runDropboxScenario(createDropboxSync) {
  installGlobals();
  const { local, docs } = buildScenario('dropbox');
  const files = new Map();
  const put = (p, content, rev, sm) => files.set(p.toLowerCase(), { path_display: p, content, rev, server_modified: sm });
  put('/Playlists/Rock.json', docs.rock, 'r-rock-new', '2024-01-01T10:00:00Z');
  put('/Playlists/Clasica.json', docs.clas, 'r-clas', '2024-01-01T09:00:00Z');
  put('/Playlists/Remota.json', docs.rem, 'r-rem', '2024-01-01T09:00:00Z');
  put('/Playlists/Borrada.json', docs.del, 'r-del', '2024-01-01T09:00:00Z');
  put('/Playlists/_settings.json', docs.settings, 'r-set', '2024-01-01T09:00:00Z');
  put('/Playlists/_audiobook.json', docs.audiobook, 'r-ab', '2024-01-01T09:00:00Z');
  const fake = createFakeDropbox(files);
  globalThis.fetch = fake.fetchImpl;
  localStorage.setItem('edumix-dropbox-auth', JSON.stringify({ accessToken: 'tok', refreshToken: 'ref', expiresAt: NOW + 3600_000 }));
  const { deps, state, deleted, calls } = buildDeps('dropbox', local);
  const sync = createDropboxSync(deps);
  sync.loadPersistedState({
    perListMeta: {
      'pl-rock': { path: '/playlists/rock.json', rev: 'r-rock-old', serverModified: '2023-12-31T00:00:00Z', savedUpdatedAt: 1000 },
      'pl-clas': { path: '/playlists/clasica.json', rev: 'r-clas', serverModified: '2024-01-01T09:00:00Z', savedUpdatedAt: 1500 },
      'pl-old': { path: '/playlists/viejo.json', rev: 'r-old', serverModified: '2023-01-01T00:00:00Z', savedUpdatedAt: 500 },
    },
    settingsMeta: { rev: 'r-set', serverModified: '2024-01-01T09:00:00Z' },
  });
  await sync.performSync({ loadRemote: true });
  const meta = sync.getPerListMeta();
  return {
    state: snapshotState(state, 'dropboxPath'),
    remote: snapshotRemote([...files.values()].map(f => [f.path_display, f.content])),
    perListMeta: Object.fromEntries(Object.keys(meta).sort().map(k => [k, meta[k].path])),
    deletedPlaylistIds: [...deleted].sort(),
    pendingDeletions: [...sync.getPendingDeletions()].sort(),
    applied: calls.applied,
    audiobookMerged: calls.audiobookMerged,
    errors: calls.errors,
    syncError: sync.getState().error ? String(sync.getState().error) : null,
    lastSync: sync.getState().lastSync,
  };
}

export async function runWebdavScenario(createWebdavSync) {
  installGlobals();
  const { local, docs } = buildScenario('webdav');
  const files = new Map();
  const url = name => `${DAV_BASE}/Playlists/${name}`;
  files.set(url('pl-rock_Rock.json'), { content: docs.rock, etag: 'e-rock-new' });
  files.set(url('pl-clas_Clasica.json'), { content: docs.clas, etag: 'e-clas' });
  files.set(url('pl-rem_Remota.json'), { content: docs.rem, etag: 'e-rem' });
  files.set(url('pl-del_Borrada.json'), { content: docs.del, etag: 'e-del' });
  files.set(url('_settings.json'), { content: docs.settings, etag: 'e-set' });
  files.set(url('_audiobook.json'), { content: docs.audiobook, etag: 'e-ab' });
  const fake = createFakeWebdav(files);
  globalThis.fetch = fake.fetchImpl;
  localStorage.setItem('edumix-webdav-auth', JSON.stringify({ serverUrl: DAV_ORIGIN, username: 'ana', appPassword: 'secreto' }));
  const { deps, state, deleted, calls } = buildDeps('webdav', local);
  const sync = createWebdavSync(deps);
  const href = name => `${DAV_BASE}/Playlists/${name}`;
  sync.loadPersistedState({
    webdavPerListMeta: {
      'pl-rock': { path: href('pl-rock_Rock.json'), etag: 'e-rock-old', savedUpdatedAt: 1000 },
      'pl-clas': { path: href('pl-clas_Clasica.json'), etag: 'e-clas', savedUpdatedAt: 1500 },
      'pl-old': { path: href('pl-old_Viejo.json'), etag: 'e-old', savedUpdatedAt: 500 },
    },
    webdavSettingsMeta: { etag: 'e-set' },
  });
  await sync.performSync({ loadRemote: true });
  const meta = sync.getPerListMeta();
  return {
    state: snapshotState(state, 'webdavPath'),
    remote: snapshotRemote([...files.entries()].map(([k, f]) => [k.replace(DAV_BASE, ''), f.content])),
    perListMeta: Object.fromEntries(Object.keys(meta).sort().map(k => [k, String(meta[k].path).replace(DAV_ORIGIN, '')])),
    deletedPlaylistIds: [...deleted].sort(),
    pendingDeletions: [...sync.getPendingDeletions()].map(p => String(p).replace(DAV_ORIGIN, '')).sort(),
    applied: calls.applied,
    audiobookMerged: calls.audiobookMerged,
    errors: calls.errors,
    syncError: sync.getState().error ? String(sync.getState().error) : null,
    lastSync: sync.getState().lastSync,
  };
}

// ---------- Pistas: subida, descarga y ficheros desaparecidos ----------
// Mismo escenario en los dos proveedores (Dropbox y WebDAV).
const U = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const BIG = 9 * 1024 * 1024; // por encima del umbral de subida por trozos de Dropbox

export async function runTrackScenario(provider, createSync) {
  installGlobals();
  const isDropbox = provider === 'dropbox';
  const fields = isDropbox
    ? { path: 'dropboxPath', version: 'dropboxRev', size: 'dropboxSize' }
    : { path: 'webdavPath', version: 'webdavEtag', size: 'webdavSize' };
  const files = new Map();
  const remoteAudio = (id, name, content) => {
    if (isDropbox) {
      const p = `/tracks/${id}-${name}`;
      files.set(p.toLowerCase(), { path_display: p, content, rev: `rv-${id.slice(-2)}`, server_modified: '2024-01-01T00:00:00Z' });
      return { [fields.path]: p.toLowerCase(), [fields.version]: `rv-${id.slice(-2)}`, [fields.size]: content.length };
    }
    const u = `${DAV_BASE}/audio/${id}_${name}`;
    files.set(u, { content, etag: `et-${id.slice(-2)}` });
    return { [fields.path]: u, [fields.version]: `et-${id.slice(-2)}`, [fields.size]: content.length };
  };
  const base = (id, name, extra = {}) => ({ id, name, fileName: name, updatedAt: 100, size: null, isRemote: false, ...extra });
  // ya en la nube
  const r1 = base(U(1), 'uno.mp3', { ...remoteAudio(U(1), 'uno.mp3', 'AUDIO-UNO'), isRemote: true });
  // su fichero desapareció del servidor, con copia local pendiente / sin copia local
  const r2 = base(U(2), 'dos.mp3', { [fields.path]: isDropbox ? '/tracks/no-existe-2' : `${DAV_BASE}/audio/no-existe-2`, isRemote: true });
  const r3 = base(U(3), 'tres.mp3', { [fields.path]: isDropbox ? '/tracks/no-existe-3' : `${DAV_BASE}/audio/no-existe-3`, isRemote: true });
  // por subir: pequeña en memoria, grande en memoria, guardada en IndexedDB, sin copia
  const u4 = base(U(4), 'cuatro.mp3');
  const u5 = base(U(5), 'cinco grande.mp3');
  const u6 = base(U(6), 'seis.mp3');
  const u7 = base(U(7), 'siete.mp3');
  // ya existe en remoto con su uuid (WebDAV la adopta sin subir)
  const u8 = base(U(8), 'ocho.mp3');
  remoteAudio(U(8), 'ocho.mp3', 'AUDIO-OCHO-PREVIO');
  const tracks = [r1, r2, r3, u4, u5, u6, u7, u8];
  const playlist = { id: 'pl-a', name: 'A', updatedAt: 10, isAuto: false, tracks };
  const fake = isDropbox ? createFakeDropbox(files) : createFakeWebdav(files);
  globalThis.fetch = fake.fetchImpl;
  if (isDropbox) localStorage.setItem('edumix-dropbox-auth', JSON.stringify({ accessToken: 'tok', refreshToken: 'ref', expiresAt: NOW + 3600_000 }));
  else localStorage.setItem('edumix-webdav-auth', JSON.stringify({ serverUrl: DAV_ORIGIN, username: 'ana', appPassword: 'secreto' }));
  const { deps, state, calls } = buildDeps(provider, [playlist]);
  const stored = [];
  deps.pendingUploads.set(u4.id, new File(['AUDIO-CUATRO'], 'cuatro.mp3', { type: 'audio/mpeg' }));
  deps.pendingUploads.set(u5.id, new File(['G'.repeat(BIG)], 'cinco grande.mp3', { type: 'audio/mpeg' }));
  deps.pendingUploads.set(r2.id, new File(['AUDIO-DOS'], 'dos.mp3', { type: 'audio/mpeg' }));
  deps.loadTrackFile = async id => (id === u6.id ? { buffer: new TextEncoder().encode('AUDIO-SEIS').buffer, type: 'audio/mpeg', name: 'seis.mp3', lastModified: 5 } : null);
  deps.storeTrackFile = async (id, file) => { stored.push([id, await file.text()]); };
  const requested = [];
  const sync = createSync(deps);
  const origRequest = sync.requestSync;
  await sync.performSync({ onlyTrackIds: [u4.id, u5.id, u6.id, u7.id, u8.id] });
  const progress = { ...sync.getState() };
  // descargas: dos peticiones simultáneas de la misma pista se agrupan
  const [a, b] = await Promise.all([sync.ensureTrackUrl(r1), sync.ensureTrackUrl(r1)]);
  const again = await sync.ensureTrackUrl(r1);
  const missingWithCopy = await sync.ensureTrackUrl(r2);
  const missingNoCopy = await sync.ensureTrackUrl(r3);
  const retryAfter = await sync.ensureTrackUrl(r3);
  const rel = v => (typeof v === 'string' ? v.replace(DAV_BASE, '').toLowerCase() : v);
  return {
    tracks: tracks.map(t => ({
      id: t.id.slice(-2),
      path: rel(t[fields.path]) ?? null,
      version: t[fields.version] ? 'set' : null,
      size: t[fields.size] ?? null,
      isRemote: !!t.isRemote,
      hasBlobUrl: typeof t.url === 'string' && t.url.startsWith('blob:'),
      sync: t._sync ?? null,
      retryInMs: t._remoteRetryAt ? t._remoteRetryAt - NOW : null,
      fileName: t.fileName,
    })),
    pendingUploads: [...deps.pendingUploads.keys()].map(id => id.slice(-2)).sort(),
    remoteAudio: Object.fromEntries([...files.entries()]
      .filter(([k]) => /\/(tracks|audio)\//.test(k))
      .map(([k, f]) => [rel(k), f.content.length])
      .sort(([x], [y]) => x.localeCompare(y))),
    downloads: { a, b, again, missingWithCopy, missingNoCopy, retryAfter },
    stored: stored.map(([id, content]) => [id.slice(-2), content]),
    requests: fake.log.filter(e => /download-link|get_temporary_link|upload|session|^GET \/audio|^PUT \/audio|^PROPFIND \/audio/.test(e)),
    progress: { lastSync: progress.lastSync, error: progress.error ? String(progress.error) : null },
    errors: calls.errors,
    unused: [origRequest === sync.requestSync, requested.length],
  };
}
