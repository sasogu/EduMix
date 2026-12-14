// Caracterización de la sincronización: Dropbox y WebDAV simulados (tests/sync-harness.mjs).
// La instantánea de referencia (tests/fixtures/sync-baseline.json) se generó con el código
// anterior a la unificación: cualquier cambio de comportamiento hace fallar este test.
// Para regenerarla tras un cambio intencionado: UPDATE_SYNC_BASELINE=1 node --test tests/sync.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { runDropboxScenario, runWebdavScenario } from './sync-harness.mjs';
import { createDropboxSync } from '../modules/dropbox-sync.js';
import { createWebdavSync } from '../modules/webdav-sync.js';
import { createSyncRunner, createSyncState, PROVIDER_FIELDS, createUploadEstimator } from '../modules/cloud-sync-core.js';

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
