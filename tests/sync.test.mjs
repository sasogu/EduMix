// Caracterización de la sincronización: Dropbox y WebDAV simulados (tests/sync-harness.mjs).
// La instantánea de referencia (tests/fixtures/sync-baseline.json) se generó con el código
// anterior a la unificación: cualquier cambio de comportamiento hace fallar este test.
// Para regenerarla tras un cambio intencionado: UPDATE_SYNC_BASELINE=1 node --test tests/sync.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { runDropboxScenario, runWebdavScenario, runTrackScenario } from './sync-harness.mjs';
import { createDropboxSync } from '../modules/dropbox-sync.js';
import { createWebdavSync } from '../modules/webdav-sync.js';
import { createSyncRunner, createSyncState, PROVIDER_FIELDS, createUploadEstimator, mergeRemotePlaylists, applyRemoteTrackEntry, planPlaylistSaves, keepActivePlaylistFiles, adoptRemoteAudio, createInFlight, handleMissingRemoteAudio } from '../modules/cloud-sync-core.js';

const BASELINE = new URL('./fixtures/sync-baseline.json', import.meta.url);

test('sincronización: Dropbox y WebDAV mantienen el comportamiento de referencia', async () => {
  const actual = {
    dropbox: await runDropboxScenario(createDropboxSync),
    webdav: await runWebdavScenario(createWebdavSync),
  };
  if (process.env.UPDATE_SYNC_BASELINE) {
    writeFileSync(BASELINE, `${JSON.stringify(actual, null, 1)}\n`);
  }
  const expected = JSON.parse(readFileSync(BASELINE, 'utf8'));
  assert.deepEqual(actual.dropbox, expected.dropbox);
  assert.deepEqual(actual.webdav, expected.webdav);
});

test('sincronización: ambos proveedores fusionan las listas igual', async () => {
  const pick = r => r.state.map(pl => ({ id: pl.id, name: pl.name, tracks: pl.tracks.map(({ path, ...t }) => t) }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const dbx = await runDropboxScenario(createDropboxSync);
  const dav = await runWebdavScenario(createWebdavSync);
  assert.deepEqual(pick(dbx), pick(dav));
  assert.deepEqual(dbx.deletedPlaylistIds, dav.deletedPlaylistIds);
});

// ---------- Orquestación común (createSyncRunner) ----------

function runnerFixture({ run, tracks, autoSync = true, isNetworkError = () => false } = {}) {
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true, writable: true });
  const state = { tracks: tracks || [], playlists: [], autoSync };
  const syncState = createSyncState();
  const errors = [];
  const pendingUploads = new Map();
  const { estimateUploadPlan } = createUploadEstimator({ pendingUploads, fields: PROVIDER_FIELDS.dropbox });
  const runner = createSyncRunner({
    state, syncState, fields: PROVIDER_FIELDS.dropbox,
    isConnected: () => true,
    getAllTracks: () => state.tracks,
    getActivePlaylist: () => ({ tracks: state.tracks }),
    estimateUploadPlan,
    schedulePlaylistRender: () => {},
    onStatusChange: () => {},
    onError: msg => errors.push(msg),
    isNetworkError,
    errorMessage: 'fallo',
    logLabel: 'test',
    run,
  });
  return { runner, syncState, errors, state };
}

test('runner: el límite automático pausa sin subir y avisa', async () => {
  let ran = 0;
  const big = { id: 'a', size: 200 * 1024 * 1024 };
  const { runner, syncState } = runnerFixture({ tracks: [big], run: async () => { ran += 1; } });
  runner.requestSync();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(ran, 0);
  assert.equal(syncState.largeSyncNotice.reason, 'auto-limit');
  assert.equal(syncState.largeSyncNotice.count, 1);
  // Manual sí sincroniza
  await runner.performSync({ loadRemote: true });
  assert.equal(ran, 1);
  assert.equal(syncState.largeSyncNotice, null);
});

test('runner: sin sincronización automática requestSync no hace nada', async () => {
  let ran = 0;
  const { runner } = runnerFixture({ autoSync: false, run: async () => { ran += 1; } });
  runner.requestSync();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(ran, 0);
});

test('runner: una sincronización durante otra se encola y fusiona ids', async () => {
  const calls = [];
  let release;
  const gate = new Promise(r => { release = r; });
  const { runner, syncState } = runnerFixture({
    tracks: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    run: async ({ effective, candidates }) => {
      calls.push({ loadRemote: effective.loadRemote, ids: candidates.map(t => t.id) });
      if (calls.length === 1) await gate;
    },
  });
  const first = runner.performSync({ onlyTrackIds: ['a'] });
  await runner.performSync({ onlyTrackIds: ['b'] });
  await runner.performSync({ loadRemote: true, onlyTrackIds: ['c'] });
  assert.deepEqual(syncState.syncQueued, { loadRemote: true, onlyTrackIds: ['b', 'c'] });
  release();
  await first;
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(calls, [{ loadRemote: false, ids: ['a'] }, { loadRemote: true, ids: ['b', 'c'] }]);
});

test('runner: tres fallos de red seguidos pausan 30 s; run() false no marca lastSync', async () => {
  const { runner, syncState, errors } = runnerFixture({
    isNetworkError: () => true,
    run: async () => { throw new Error('NetworkError'); },
  });
  for (let i = 0; i < 3; i += 1) await runner.performSync();
  assert.equal(syncState.netStrikes, 3);
  assert.ok(syncState.pausedUntil > Date.now());
  await runner.performSync();
  assert.match(errors.at(-1), /Red inestable/);
  assert.equal(syncState.lastSync, null);
  const ok = runnerFixture({ run: async () => false });
  await ok.runner.performSync();
  assert.equal(ok.syncState.lastSync, null, 'sin token no cuenta como sincronizado');
  assert.equal(ok.syncState.isSyncing, false);
});

// ---------- Correcciones de comportamientos heredados ----------

function mergeFixture({ local, downloaded = [], remotePaths = [], perListMeta = {} }) {
  const deleted = new Set();
  const dropped = [];
  const next = mergeRemotePlaylists({
    state: { playlists: local },
    downloaded,
    remotePaths: new Set(remotePaths),
    perListMeta,
    fields: PROVIDER_FIELDS.webdav,
    deserializeTrack: e => ({ ...e }),
    generateId: p => `${p}-x`,
    loadDeletedPlaylistIds: () => new Set(deleted),
    recordDeletedPlaylistId: id => deleted.add(id),
    AUTO_PLAYLISTS: {},
    getTrackArtist: () => 'a',
    ensureTrackMetadata: async () => {},
    onTracksDropped: tracks => dropped.push(...tracks.map(t => t.id)),
  });
  return { next, deleted, dropped };
}

test('fusión: una lista borrada en otro dispositivo no se vuelve a crear', () => {
  const shared = { id: 's', name: 'Compartida', webdavPath: 'https://x/s.mp3' };
  const local = [
    { id: 'old', name: 'Vieja', tracks: [{ id: 'v1', name: 'En la nube', webdavPath: 'https://x/v1.mp3' }, shared] },
    { id: 'keep', name: 'Sigue', tracks: [shared] },
  ];
  const { next, deleted } = mergeFixture({
    local,
    remotePaths: ['keep.json'],
    perListMeta: { old: { path: 'old.json' }, keep: { path: 'keep.json' } },
  });
  assert.deepEqual([...deleted], ['old']);
  assert.deepEqual(next.map(pl => pl.id), ['keep'], 'no reaparece «Vieja»');
  assert.deepEqual(next[0].tracks.map(t => t.id), ['s'], 'la pista compartida sigue en la otra lista');
});

test('fusión: al borrarse la lista en otro dispositivo, se libera la copia local de sus pistas huérfanas', () => {
  const shared = { id: 's', webdavPath: 'https://x/s.mp3' };
  const local = [
    { id: 'old', name: 'Vieja', tracks: [{ id: 'v1', webdavPath: 'https://x/v1.mp3' }, shared] },
    { id: 'keep', name: 'Sigue', tracks: [shared] },
  ];
  const { dropped } = mergeFixture({ local, remotePaths: ['keep.json'], perListMeta: { old: { path: 'old.json' }, keep: { path: 'keep.json' } } });
  assert.deepEqual(dropped, ['v1'], 'solo la huérfana; la compartida no');
});

test('fusión: las pistas que solo existen en este dispositivo no se pierden aunque borren su lista', () => {
  const local = [{ id: 'old', name: 'Vieja', tracks: [{ id: 'up', webdavPath: 'https://x/up.mp3' }, { id: 'solo', name: 'Sin subir' }] }];
  const { next, deleted, dropped } = mergeFixture({ local, perListMeta: { old: { path: 'old.json' } } });
  assert.deepEqual([...deleted], ['old']);
  assert.deepEqual(next.map(pl => [pl.id, pl.tracks.map(t => t.id)]), [['old', ['solo']]], 'se recrea solo con la pista sin subir');
  assert.deepEqual(dropped, ['up']);
});

test('fusión: una lista nueva en local con pistas se conserva', () => {
  const local = [{ id: 'new', name: 'Nueva', tracks: [{ id: 'n1' }] }];
  const { next, deleted } = mergeFixture({ local });
  assert.deepEqual(next.map(pl => pl.id), ['new']);
  assert.equal(deleted.size, 0);
});

test('fusión: updatedAt de la pista se queda con el más reciente', () => {
  const t = { id: 't', name: 'A', updatedAt: 300, rating: 4 };
  applyRemoteTrackEntry(t, { id: 't', name: 'A', updatedAt: 250, rating: 1 }, PROVIDER_FIELDS.webdav);
  assert.equal(t.rating, 4, 'gana la valoración local, más reciente');
  assert.equal(t.updatedAt, 300, 'no retrocede a la fecha remota');
  applyRemoteTrackEntry(t, { id: 't', name: 'A', updatedAt: 900, rating: 2 }, PROVIDER_FIELDS.webdav);
  assert.equal(t.rating, 2);
  assert.equal(t.updatedAt, 900);
  const n = { id: 'n', name: 'B', updatedAt: null };
  applyRemoteTrackEntry(n, { id: 'n', name: 'B', updatedAt: 50 }, PROVIDER_FIELDS.webdav);
  assert.equal(n.updatedAt, 50);
  const m = { id: 'm', name: 'C', updatedAt: 70 };
  applyRemoteTrackEntry(m, { id: 'm', name: 'C' }, PROVIDER_FIELDS.webdav);
  assert.equal(m.updatedAt, 70);
});

test('escenario: la lista borrada no se recrea ni se vuelve a subir y el fichero renombrado se borra en la misma sincronización', async () => {
  for (const [name, run, create] of [['dropbox', runDropboxScenario, createDropboxSync], ['webdav', runWebdavScenario, createWebdavSync]]) {
    const r = await run(create);
    assert.ok(!r.state.some(pl => pl.id === 'pl-old'), `${name}: «Viejo» no reaparece`);
    assert.ok(!Object.keys(r.remote).some(p => /viejo/i.test(p)), `${name}: no se vuelve a subir`);
    assert.deepEqual(r.pendingDeletions, [], `${name}: sin borrados pendientes`);
    assert.ok(!Object.keys(r.remote).some(p => /clasica(\.json|_Clasica\.json)$/i.test(p) && !/nueva/i.test(p)), `${name}: el fichero con el nombre antiguo ya no está: ${Object.keys(r.remote)}`);
  }
});

// ---------- Pistas: subida y descarga (referencia propia) ----------
const TRACK_BASELINE = new URL('./fixtures/sync-tracks-baseline.json', import.meta.url);

test('pistas: subida, descarga y ficheros desaparecidos mantienen el comportamiento de referencia', async () => {
  const snapshot = {
    dropbox: await runTrackScenario('dropbox', createDropboxSync),
    webdav: await runTrackScenario('webdav', createWebdavSync),
  };
  if (process.env.UPDATE_SYNC_BASELINE) {
    writeFileSync(TRACK_BASELINE, `${JSON.stringify(snapshot, null, 2)}\n`);
    return;
  }
  const expected = JSON.parse(readFileSync(TRACK_BASELINE, 'utf8'));
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), expected);
});

// ---------- Piezas comunes de la fase 2 ----------
const lower = p => String(p).toLowerCase();

test('planPlaylistSaves: solo las cambiadas o renombradas; en Dropbox no distingue mayúsculas', () => {
  const getPlaylistPath = pl => `/Playlists/${pl.name}.json`;
  const playlists = [
    { id: 'a', name: 'Igual', updatedAt: 5 },
    { id: 'b', name: 'Cambiada', updatedAt: 9 },
    { id: 'c', name: 'Nuevo nombre', updatedAt: 5 },
    { id: 'd', name: 'Nueva', updatedAt: 1 },
    { id: 'auto', name: 'Fav', isAuto: true },
  ];
  const perListMeta = {
    a: { path: '/playlists/igual.json', rev: 'r', savedUpdatedAt: 5 },
    b: { path: '/Playlists/Cambiada.json', rev: 'r', savedUpdatedAt: 3 },
    c: { path: '/Playlists/Viejo.json', rev: 'r', savedUpdatedAt: 5 },
  };
  const plan = planPlaylistSaves({ playlists, perListMeta, getPlaylistPath, versionKey: 'rev', normalizePath: lower });
  assert.deepEqual(plan.map(p => [p.playlist.id, p.pathChanged]), [['b', false], ['c', true], ['d', false]]);
  const strict = planPlaylistSaves({ playlists, perListMeta, getPlaylistPath, versionKey: 'rev' });
  assert.ok(strict.some(p => p.playlist.id === 'a'), 'sin normalizar, la diferencia de mayúsculas cuenta como cambio');
});

test('keepActivePlaylistFiles: no borra el fichero actual de ninguna lista', () => {
  const pending = new Set(['/playlists/rock.json', '/playlists/viejo.json']);
  keepActivePlaylistFiles(pending, [{ id: 'r', name: 'Rock' }], pl => `/Playlists/${pl.name}.json`, lower);
  assert.deepEqual([...pending], ['/playlists/viejo.json']);
});

test('adoptRemoteAudio: enlaza por id el audio ya subido y no toca las que ya tienen ruta', () => {
  const id = '00000000-0000-4000-8000-0000000000aa';
  const pendingUploads = new Map([[id, {}]]);
  const t = { id }; const other = { id: '00000000-0000-4000-8000-0000000000bb', dropboxPath: '/tracks/x' };
  const n = adoptRemoteAudio([t, other], [
    { name: `${id}-cancion.mp3`, path: `/tracks/${id}-cancion.mp3`, version: 'r1', size: 7 },
    { name: 'sin-uuid.mp3', path: '/tracks/sin-uuid.mp3' },
    { name: '00000000-0000-4000-8000-0000000000bb-otra.mp3', path: '/tracks/otra' },
  ], PROVIDER_FIELDS.dropbox, { pendingUploads });
  assert.equal(n, 1);
  assert.equal(t.dropboxPath, `/tracks/${id}-cancion.mp3`);
  assert.equal(t.dropboxRev, 'r1');
  assert.equal(other.dropboxPath, '/tracks/x');
  assert.equal(pendingUploads.size, 0);
});

test('createInFlight: agrupa peticiones simultáneas y libera al acabar', async () => {
  const inflight = createInFlight();
  let calls = 0;
  const task = () => new Promise(r => setTimeout(() => r(++calls), 5));
  const [a, b] = await Promise.all([inflight.run('k', task), inflight.run('k', task)]);
  assert.deepEqual([a, b, calls], [1, 1, 1]);
  assert.equal(inflight.has('k'), false);
  assert.equal(await inflight.run('k', task), 2);
});

test('handleMissingRemoteAudio: re-sube si hay copia local; si no, espera 5 minutos', () => {
  const calls = [];
  const deps = (pending) => ({
    pendingUploads: new Map(pending), persistLocalPlaylist: () => calls.push('persist'), onStatusChange: () => {},
    requestSync: o => calls.push(o.onlyTrackIds), onError: m => calls.push(m), message: 'falta',
  });
  const a = { id: 'a', webdavPath: 'x', webdavEtag: 'e', isRemote: true };
  handleMissingRemoteAudio(a, PROVIDER_FIELDS.webdav, deps([['a', {}]]));
  assert.equal(a.webdavPath, null);
  assert.equal(a._sync, 'queued');
  assert.deepEqual(calls, ['persist', ['a'], 'falta']);
  const b = { id: 'b', webdavPath: 'y' };
  handleMissingRemoteAudio(b, PROVIDER_FIELDS.webdav, deps([]));
  assert.equal(b.webdavPath, 'y');
  assert.ok(b._remoteRetryAt > Date.now());
});
