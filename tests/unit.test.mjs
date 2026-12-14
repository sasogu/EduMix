// Tests unitarios sin dependencias: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { findDuplicateTracks } from '../modules/duplicate-detector.js';
import { trackExistsInPlaylist, countTrackReferencesInManualPlaylists, countDropboxPathReferences } from '../modules/track-utils.js';
import { isResumable, saveResume, loadResume, clearResume, formatResumeTime, RESUME_KEY } from '../modules/resume-position.js';
import { createSleepTimer, formatRemaining } from '../modules/sleep-timer.js';
import { buildPlaylistSnapshot, parseSnapshotPlaylists, createDebouncedWriter } from '../modules/local-persistence.js';
import { createPlaylistState } from '../modules/playlist-state.js';
import { createMetadataLookup } from '../modules/metadata-lookup.js';
import { extractId3TextFrames } from '../modules/id3.js';
import { createAudioEngine, detectAudioMode, normalizeEqBoost, computeNormalizationFromPeaks, EQ_BAND_BOOST } from '../modules/audio-engine.js';
import { loadPinnedIds, pinnedPlaylists, PINNED_KEY } from '../modules/compact-view.js';
import { formatDuration, getCleanTrackName, getTrackArtist, getTrackDisplayTitle, repairMojibake, applySpanishHeuristics, maybeInferArtistFromName } from '../modules/track-display.js';

function fakeStorage() {
  const map = new Map();
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k),
  };
}

const playlists = [
  { id: 'p1', name: 'Rock', tracks: [
    { id: 't1', name: 'Song A', fileName: 'Song A.mp3', duration: 120, dropboxPath: '/a.mp3' },
    { id: 't2', name: 'Song B', fileName: 'Song B.mp3', duration: 200, dropboxPath: '/b.mp3' },
  ] },
  { id: 'p2', name: 'Mix', tracks: [
    { id: 't3', name: 'Otro', fileName: 'song a.mp3', duration: 121, dropboxPath: '/a2.mp3' },
    { id: 't4', name: 'Song C', fileName: 'c.mp3', duration: 180 },
    { id: 't5', name: 'Song C', fileName: 'c-live.mp3', duration: 181 },
  ] },
  { id: 'fav', name: 'Favoritas', isAuto: true, tracks: [
    { id: 't6', name: 'Song A', fileName: 'Song A.mp3', duration: 120, dropboxPath: '/a.mp3' },
  ] },
];

test('track-utils: referencias ignoran listas automáticas y la excluida', () => {
  assert.equal(trackExistsInPlaylist(playlists[0], 't1'), true);
  assert.equal(trackExistsInPlaylist(playlists[0], 'x'), false);
  assert.equal(countTrackReferencesInManualPlaylists(playlists, 't1'), 1);
  assert.equal(countTrackReferencesInManualPlaylists(playlists, 't1', 'p1'), 0);
  assert.equal(countDropboxPathReferences(playlists, '/a.mp3'), 1);
});

test('duplicate-detector: nombre de archivo y nombre+duración', () => {
  const groups = findDuplicateTracks(playlists);
  const ids = g => g.items.map(i => i.track.id).sort().join(',');
  assert.ok(groups.some(g => g.criterion === 'fileName' && ids(g) === 't1,t3'));
  assert.ok(groups.some(g => g.criterion === 'nameAndDuration' && ids(g) === 't4,t5'));
  assert.ok(!groups.some(g => g.items.some(i => i.track.id === 't6')));
});

test('resume: solo se guarda entre 5 s y el final', () => {
  assert.equal(isResumable(2, 100), false);
  assert.equal(isResumable(50, 100), true);
  assert.equal(isResumable(97, 100), false);
  assert.equal(isResumable(50, NaN), true);
  assert.equal(isResumable(NaN, 100), false);
});

test('resume: guardar, cargar y borrar', () => {
  const st = fakeStorage();
  assert.equal(saveResume(st, { playlistId: 'p1', trackId: 't1', position: 61.7, duration: 300 }), true);
  assert.deepEqual({ ...loadResume(st), updatedAt: 0 }, { playlistId: 'p1', trackId: 't1', position: 61, updatedAt: 0 });
  // una posición no reanudable borra la entrada anterior
  saveResume(st, { playlistId: 'p1', trackId: 't1', position: 299, duration: 300 });
  assert.equal(loadResume(st), null);
  st.setItem(RESUME_KEY, '{no es json');
  assert.equal(loadResume(st), null);
  st.setItem(RESUME_KEY, JSON.stringify({ playlistId: 1, trackId: 't' }));
  assert.equal(loadResume(st), null);
  clearResume(st);
  assert.equal(saveResume(st, { playlistId: '', trackId: 't', position: 50 }), false);
});

test('resume: formato de tiempo', () => {
  assert.equal(formatResumeTime(65), '1:05');
  assert.equal(formatResumeTime(3725), '1:02:05');
  assert.equal(formatResumeTime(-3), '0:00');
});

test('sleep-timer: fundido y parada con temporizadores simulados', () => {
  let t = 0;
  const timers = [];
  const events = [];
  const timer = createSleepTimer({
    fadeMs: 1000,
    now: () => t,
    setTimer: (fn, ms) => { timers.push({ fn, at: t + ms, id: timers.length, off: false }); return timers.length - 1; },
    clearTimer: id => { if (timers[id]) timers[id].off = true; },
    onFadeStart: ms => events.push(['fade', ms]),
    onFinish: () => events.push(['finish']),
  });
  const advance = to => {
    t = to;
    timers.filter(x => !x.off && x.at <= t).sort((a, b) => a.at - b.at).forEach(x => { x.off = true; x.fn(); });
  };
  assert.equal(timer.start(5000), true);
  assert.equal(timer.isActive(), true);
  assert.equal(timer.remainingMs(), 5000);
  advance(3999);
  assert.deepEqual(events, []);
  advance(4000);
  assert.deepEqual(events, [['fade', 1000]]);
  assert.equal(timer.isFading(), true);
  advance(5000);
  assert.deepEqual(events, [['fade', 1000], ['finish']]);
  assert.equal(timer.isActive(), false);
});

test('sleep-timer: cancelar evita el final y avisa si estaba en fundido', () => {
  let t = 0;
  const timers = [];
  const events = [];
  const timer = createSleepTimer({
    fadeMs: 1000,
    now: () => t,
    setTimer: (fn, ms) => { timers.push({ fn, at: ms, off: false }); return timers.length - 1; },
    clearTimer: id => { timers[id].off = true; },
    onFadeStart: () => events.push('fade'),
    onFinish: () => events.push('finish'),
  });
  timer.start(3000);
  assert.equal(timer.cancel(), false);
  assert.ok(timers.every(x => x.off));
  timer.start(3000);
  timers[2].off = true; timers[2].fn(); // dispara el fundido
  assert.equal(timer.cancel(), true);
  assert.equal(timer.isActive(), false);
  assert.equal(timer.start(0), false);
  assert.equal(timer.start(-5), false);
});

test('sleep-timer: formato de tiempo restante', () => {
  assert.equal(formatRemaining(61000), '2 min');
  assert.equal(formatRemaining(60000), '1 min');
  assert.equal(formatRemaining(-1), '0 min');
});

test('service worker: precachea todos los módulos que se importan', () => {
  const sw = readFileSync(new URL('../service-worker.js', import.meta.url), 'utf8');
  const shell = new Set([...sw.matchAll(/'\.\/(modules\/[^']+\.js)'/g)].map(m => m[1]));
  const files = readdirSync(new URL('../modules/', import.meta.url)).filter(f => f.endsWith('.js'));
  const missing = files.filter(f => !shell.has(`modules/${f}`));
  assert.deepEqual(missing, [], `Faltan en APP_SHELL: ${missing.join(', ')}`);
});

test('innerHTML: solo vacía contenedores o escapa los datos', () => {
  const root = new URL('../', import.meta.url);
  const files = ['app.js', ...readdirSync(new URL('modules/', root)).map(f => `modules/${f}`)];
  for (const f of files) {
    const lines = readFileSync(new URL(f, root), 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!/\.innerHTML\s*=/.test(line) || /\.innerHTML\s*=\s*(''|"");?/.test(line)) return;
      const block = lines.slice(i, i + 4).join('\n');
      const ok = /app-dialog\.js/.test(f) || /escapeHtml\(/.test(block);
      assert.ok(ok, `${f}:${i + 1} usa innerHTML sin escapar`);
    });
  }
});

test('track-display: formato de duración', () => {
  assert.equal(formatDuration(65), '1:05');
  assert.equal(formatDuration(NaN), '');
});

test('track-display: limpia ruta, extensión y guiones bajos', () => {
  assert.equal(getCleanTrackName({ name: 'carpeta/Mi_cancion.mp3' }), 'Mi cancion');
  assert.equal(getCleanTrackName({ name: 'Mi_Nombre.mp3', userRenamed: true }), 'Mi Nombre');
  assert.equal(getCleanTrackName(null), '');
});

test('track-display: repara mojibake y recupera ñ/ión', () => {
  assert.equal(repairMojibake('CanciÃ³n'), 'Canción');
  assert.equal(applySpanishHeuristics('Se\uFFFDor'), 'Señor');
  assert.equal(applySpanishHeuristics('canci\uFFFDn'), 'canción');
});

test('track-display: artista y título mostrado', () => {
  assert.equal(getTrackArtist({ artist: '  Ana  ' }), 'Ana');
  assert.equal(getTrackDisplayTitle({ name: 'Ana - Hola.mp3', artist: 'Ana' }).includes('Hola'), true);
  const t = { name: 'Ana - Hola' };
  assert.equal(maybeInferArtistFromName(t), true);
  assert.equal(t.artist, 'Ana');
  assert.equal(t.name, 'Hola');
});

function id3Frame(id, text) {
  const body = [3, ...Buffer.from(text, 'utf8')]; // codificación 3 = UTF-8
  const size = body.length;
  return [...Buffer.from(id), 0, 0, 0, size, 0, 0, ...body];
}

test('id3: lee título, artista y álbum (ID3v2.3)', () => {
  const frames = [...id3Frame('TIT2', 'Canción'), ...id3Frame('TPE1', 'Ana'), ...id3Frame('TALB', 'Disco')];
  const size = frames.length;
  const header = [0x49, 0x44, 0x33, 3, 0, 0, 0, 0, (size >> 7) & 0x7f, size & 0x7f];
  const buf = new Uint8Array([...header, ...frames]).buffer;
  assert.deepEqual(extractId3TextFrames(buf), { title: 'Canción', artist: 'Ana', album: 'Disco' });
  assert.equal(extractId3TextFrames(new Uint8Array(20).buffer), null);
});

test('metadata-lookup: heurística sin red y búsqueda con MusicBrainz simulado', async () => {
  let calls = 0;
  const fetchFn = async url => {
    calls += 1;
    assert.match(String(url), /musicbrainz\.org/);
    return { ok: true, json: async () => ({ recordings: [{ score: 95, title: 'Hola', length: 1000, 'artist-credit': [{ name: 'Ana' }], releases: [{ title: 'Disco' }] }] }) };
  };
  const enhanced = [];
  const { ensureTrackMetadata } = createMetadataLookup({ onTrackMetadataEnhanced: t => enhanced.push(t), fetchFn });

  const t1 = { id: 'a', name: 'Beto - Adiós.mp3' };
  assert.equal(await ensureTrackMetadata(t1), true);
  assert.equal(t1.artist, 'Beto');
  assert.equal(calls, 0, 'la heurística no usa la red');

  const t2 = { id: 'b', name: 'Hola', duration: 10 };
  assert.equal(await ensureTrackMetadata(t2), true);
  assert.equal(t2.artist, 'Ana');
  assert.equal(t2.album, 'Disco');
  const t3 = { id: 'c', name: 'Hola', duration: 10 };
  assert.equal(await ensureTrackMetadata(t3), true);
  assert.equal(calls, 1, 'la segunda pista idéntica sale de la caché');
  assert.equal(t3.artist, 'Ana', 'el acierto de caché se aplica a la pista');
  assert.equal(t3.album, 'Disco');
  assert.equal(enhanced.length, 3);
});

test('metadata-lookup: un acierto de caché sin datos nuevos devuelve false', async () => {
  const fetchFn = async () => ({ ok: true, json: async () => ({ recordings: [{ score: 95, title: 'Hola', 'artist-credit': [{ name: 'Ana' }] }] }) });
  const { ensureTrackMetadata } = createMetadataLookup({ onTrackMetadataEnhanced() {}, fetchFn });
  await ensureTrackMetadata({ id: 'a', name: 'Hola', duration: 10 });
  const repetida = { id: 'z', name: 'Hola', duration: 10, artist: '' };
  repetida.artist = 'Ya tenía';
  assert.equal(await ensureTrackMetadata(repetida), false, 'con artista no hace nada');
  let empty = 0;
  const sinDatos = createMetadataLookup({ onTrackMetadataEnhanced() {}, fetchFn: async () => { empty += 1; return { ok: true, json: async () => ({ recordings: [] }) }; } });
  assert.equal(await sinDatos.ensureTrackMetadata({ id: 'b', name: 'Nada', duration: 1 }), false);
  assert.equal(await sinDatos.ensureTrackMetadata({ id: 'c', name: 'Nada', duration: 1 }), false);
  assert.equal(empty, 1, '«no encontrado» queda en caché');
});

test('metadata-lookup: dos pistas iguales a la vez hacen una consulta y ambas reciben los datos', async () => {
  let calls = 0;
  const fetchFn = async () => { calls += 1; return { ok: true, json: async () => ({ recordings: [{ score: 99, title: 'Par', 'artist-credit': [{ name: 'Leo' }], releases: [{ title: 'LP' }] }] }) }; };
  const { ensureTrackMetadata } = createMetadataLookup({ onTrackMetadataEnhanced() {}, fetchFn });
  const a = { id: 'p1', name: 'Par', duration: 4 };
  const b = { id: 'p2', name: 'Par', duration: 4 };
  const [ra, rb] = await Promise.all([ensureTrackMetadata(a), ensureTrackMetadata(b)]);
  assert.deepEqual([ra, rb, a.artist, b.artist, b.album, calls], [true, true, 'Leo', 'Leo', 'LP', 1]);
});

test('metadata-lookup: un fallo de red o un 503 no se guardan en caché y se reintenta', async () => {
  let calls = 0;
  let mode = 'offline';
  const fetchFn = async () => {
    calls += 1;
    if (mode === 'offline') throw new Error('offline');
    if (mode === '503') return { ok: false, status: 503, json: async () => ({}) };
    return { ok: true, json: async () => ({ recordings: [{ score: 95, title: 'Tema', 'artist-credit': [{ name: 'Eva' }] }] }) };
  };
  const { ensureTrackMetadata } = createMetadataLookup({ onTrackMetadataEnhanced() {}, fetchFn });
  const t = { id: 'r', name: 'Tema', duration: 3 };
  assert.equal(await ensureTrackMetadata(t), false);
  mode = '503';
  assert.equal(await ensureTrackMetadata(t), false);
  mode = 'ok';
  assert.equal(await ensureTrackMetadata(t), true);
  assert.equal(t.artist, 'Eva');
  assert.equal(calls, 3, 'cada intento fallido vuelve a consultar');
});

test('metadata-lookup: puntuación baja o error de red no cambian la pista', async () => {
  const low = createMetadataLookup({
    onTrackMetadataEnhanced() {},
    fetchFn: async () => ({ ok: true, json: async () => ({ recordings: [{ score: 10, title: 'X' }] }) }),
  });
  const t = { id: 'd', name: 'Solo titulo' };
  assert.equal(await low.ensureTrackMetadata(t), false);
  const fail = createMetadataLookup({ onTrackMetadataEnhanced() {}, fetchFn: async () => { throw new Error('offline'); } });
  assert.equal(await fail.ensureTrackMetadata({ id: 'e', name: 'Otro titulo' }), false);
});

function makePlaylistState(initial) {
  const state = { playlists: initial, activePlaylistId: null, tracks: [] };
  let n = 0;
  const calls = { shuffleReset: 0 };
  const api = createPlaylistState({
    state,
    AUTO_PLAYLISTS: { allTracks: { id: 'auto-all-tracks', name: 'Todas' }, favorites: { id: 'auto-favorites', name: 'Favoritas' } },
    generateId: p => `${p}-${++n}`,
    getAllTracks: ({ includeAuto } = {}) => state.playlists.filter(pl => includeAuto !== false || !pl.isAuto).flatMap(pl => pl.tracks),
    renderPlaylistPicker() {},
    schedulePlaylistRender() {},
    updateControls() {},
    resetShuffleState: () => { calls.shuffleReset += 1; },
  });
  return { state, api, calls };
}

test('playlist-state: crea Lista 1 y las listas automáticas al inicializar', () => {
  const { state, api, calls } = makePlaylistState([]);
  api.ensurePlaylistsInitialized();
  const ids = state.playlists.map(p => p.id);
  assert.ok(ids.includes('auto-all-tracks') && ids.includes('auto-favorites'));
  assert.equal(state.playlists.find(p => !p.isAuto).name, 'Lista 1');
  assert.ok(state.playlists.some(p => p.id === state.activePlaylistId));
  assert.ok(calls.shuffleReset >= 1, 'cambiar de lista reinicia el aleatorio');
});

test('playlist-state: Favoritas refleja las pistas marcadas sin duplicados', () => {
  const t1 = { id: 't1', isFavorite: true };
  const t2 = { id: 't2', isFavorite: false };
  const { state, api } = makePlaylistState([
    { id: 'p1', name: 'A', tracks: [t1, t2] },
    { id: 'p2', name: 'B', tracks: [t1] },
  ]);
  api.ensureFavoritesPlaylist();
  const fav = api.getAutoPlaylistByType('favorites');
  assert.deepEqual(fav.tracks.map(t => t.id), ['t1']);
  t2.isFavorite = true;
  api.refreshFavoritesPlaylist();
  assert.deepEqual(fav.tracks.map(t => t.id).sort(), ['t1', 't2']);
  assert.equal(api.getActivePlaylist(), null);
  state.activePlaylistId = 'p1';
  assert.equal(api.getActivePlaylist().name, 'A');
});

test('playlist-state: Todas las pistas se coloca la primera y no repite pistas', () => {
  const t1 = { id: 't1' };
  const { state, api } = makePlaylistState([
    { id: 'p1', name: 'A', tracks: [t1] },
    { id: 'p2', name: 'B', tracks: [t1, { id: 't3' }] },
  ]);
  api.ensureAllTracksPlaylist();
  assert.equal(state.playlists[0].id, 'auto-all-tracks');
  assert.deepEqual(state.playlists[0].tracks.map(t => t.id), ['t1', 't3']);
});

test('local-persistence: la instantánea no guarda las pistas de «Todas» y conserva el resto', () => {
  const state = {
    playlists: [
      { id: 'auto-all-tracks', name: 'Todas', isAuto: true, autoType: 'allTracks', tracks: [{ id: 't1' }] },
      { id: 'p1', name: 'A', tracks: [{ id: 't1' }, { id: 't2' }] },
    ],
    activePlaylistId: 'p1', fadeDuration: 3, autoLoop: false, shuffle: true, preferLocalSource: true,
    playbackRate: 1, normalizationEnabled: true, autoSync: false,
    viewPageSize: 0, viewPageIndex: 2, viewSort: 'none', viewMinRating: 0,
  };
  const snap = buildPlaylistSnapshot({
    state, serializeTrack: t => ({ id: t.id }), eqBoost: { bass: true },
    extraState: { dropboxToken: 'x' }, selectedForSyncIds: ['t2'], now: 123,
  });
  assert.deepEqual(snap.playlists[0].tracks, []);
  assert.deepEqual(snap.playlists[1].tracks, [{ id: 't1' }, { id: 't2' }]);
  assert.equal(snap.view.pageSizeExplicit, true);
  assert.equal(snap.dropboxToken, 'x');
  assert.equal(snap.updatedAt, 123);
  assert.deepEqual(snap.selectedForSyncIds, ['t2']);
});

test('local-persistence: ida y vuelta de listas, ids de listas automáticas y formato antiguo', () => {
  const deps = {
    AUTO_PLAYLISTS: { allTracks: { id: 'auto-all-tracks', name: 'Todas' }, favorites: { id: 'auto-favorites', name: 'Favoritas' } },
    generateId: () => 'gen',
    deserializeTrack: t => ({ ...t, ok: true }),
    createPlaylistObject: (name, tracks) => ({ id: 'new', name, tracks }),
  };
  const parsed = parseSnapshotPlaylists({
    activePlaylistId: 'old-fav',
    playlists: [
      { id: 'old-fav', autoType: 'favorites', name: 'x', tracks: [{ id: 't1' }] },
      { name: 'Sin id' },
    ],
  }, deps);
  assert.equal(parsed.playlists[0].id, 'auto-favorites');
  assert.equal(parsed.playlists[0].name, 'Favoritas');
  assert.equal(parsed.playlists[0].tracks[0].ok, true);
  assert.equal(parsed.playlists[1].id, 'gen');
  assert.equal(parsed.activePlaylistId, 'auto-favorites');
  const legacy = parseSnapshotPlaylists({ tracks: [{ id: 'a' }] }, deps);
  assert.equal(legacy.playlists[0].name, 'Lista 1');
  assert.equal(legacy.activePlaylistId, 'new');
  assert.equal(parseSnapshotPlaylists({}, deps), null);
  assert.equal(parseSnapshotPlaylists({ activePlaylistId: 'zzz', playlists: [{ id: 'a' }] }, deps).activePlaylistId, null);
});

test('local-persistence: el escritor agrupa llamadas y permite forzar', () => {
  const timers = [];
  let writes = 0;
  const w = createDebouncedWriter({
    write: () => { writes += 1; },
    delayMs: 250,
    setTimer: fn => { timers.push({ fn, off: false }); return timers.length; }, // ids 1-based, como setTimeout
    clearTimer: id => { timers[id - 1].off = true; },
  });
  w.schedule(); w.schedule(); w.schedule();
  assert.equal(timers.filter(t => !t.off).length, 1, 'solo queda un temporizador vivo');
  const live = timers.find(t => !t.off);
  live.fn();
  assert.equal(writes, 1);
  w.schedule();
  w.schedule({ immediate: true });
  assert.equal(writes, 2);
  assert.equal(timers.filter(t => !t.off).length, 0);
});

import { createPlaybackOrder } from '../modules/playback-order.js';

function orderFixture(n, extra = {}) {
  const state = { tracks: Array.from({ length: n }, (_, i) => ({ id: `t${i}` })), currentIndex: -1, shuffle: false, autoLoop: false, ...extra };
  let seed = 7;
  const random = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  return { state, order: createPlaybackOrder({ state, random }) };
}

test('playback-order: orden lineal, final de lista y anterior', () => {
  const { state, order } = orderFixture(3);
  assert.equal(order.getStartIndex(), 0);
  state.currentIndex = 0;
  assert.equal(order.getNextIndex(), 1);
  state.currentIndex = 2;
  assert.equal(order.getNextIndex(), -1);
  assert.equal(order.getPrevIndex(), 1);
  state.currentIndex = 0;
  assert.equal(order.getPrevIndex(), -1);
});

test('playback-order: el bucle repite la pista actual', () => {
  const { state, order } = orderFixture(3, { autoLoop: true, currentIndex: 1 });
  assert.equal(order.getNextIndex(), 1);
  assert.equal(order.peekNextIndex(), 1);
});

test('playback-order: aleatorio recorre todas las pistas sin repetir y rehace la cola', () => {
  const { state, order } = orderFixture(5, { shuffle: true, currentIndex: 0 });
  order.setShuffle(true);
  const seen = [0];
  for (let k = 0; k < 4; k += 1) {
    const next = order.getNextIndex();
    assert.ok(!seen.includes(next), `repetida ${next}`);
    seen.push(next);
    state.currentIndex = next;
    order.markPlayed(next);
  }
  assert.equal(new Set(seen).size, 5);
  // cola agotada: se reconstruye sin incluir la actual
  const again = order.getNextIndex();
  assert.notEqual(again, state.currentIndex);
  assert.ok(again >= 0 && again < 5);
});

test('playback-order: peek no consume y prev recorre el historial del aleatorio', () => {
  const { state, order } = orderFixture(4, { shuffle: true, currentIndex: 0 });
  order.setShuffle(true);
  const peeked = order.peekNextIndex();
  assert.equal(order.getNextIndex(), peeked);
  assert.equal(order.hasHistory(), true);
  state.currentIndex = peeked;
  assert.equal(order.getPrevIndex(), 0);
  assert.equal(order.hasHistory(), false);
  assert.equal(order.getPrevIndex(), -1);
});

test('playback-order: una sola pista en aleatorio y reset', () => {
  const { state, order } = orderFixture(1, { shuffle: true, currentIndex: 0 });
  assert.equal(order.getNextIndex(), -1);
  assert.equal(order.getStartIndex(), 0);
  order.reset();
  assert.equal(order.hasHistory(), false);
});

import { createPlayQueue } from '../modules/play-queue.js';

test('play-queue: añadir, a continuación, mover, quitar y vaciar', () => {
  const q = createPlayQueue();
  q.add('a'); q.add('b'); q.add('c');
  assert.deepEqual(q.items(), ['a', 'b', 'c']);
  q.add('a'); // no duplica: pasa al final
  assert.deepEqual(q.items(), ['b', 'c', 'a']);
  q.playNext('a');
  assert.deepEqual(q.items(), ['a', 'b', 'c']);
  assert.equal(q.move('c', -1), true);
  assert.deepEqual(q.items(), ['a', 'c', 'b']);
  assert.equal(q.move('a', -1), false, 'no sube más allá del principio');
  assert.equal(q.move('b', 1), false, 'no baja más allá del final');
  assert.equal(q.remove('c'), true);
  assert.equal(q.remove('zzz'), false);
  assert.equal(q.size(), 2);
  q.clear();
  assert.equal(q.size(), 0);
  assert.equal(q.add(''), false);
});

test('play-queue: takeNext salta ids que ya no existen y peek no consume', () => {
  const q = createPlayQueue();
  q.add('x'); q.add('gone'); q.add('y');
  const tracks = ['y', 'x'];
  const resolve = id => tracks.indexOf(id);
  assert.equal(q.peekNext(resolve), 1);
  assert.equal(q.size(), 3);
  assert.equal(q.takeNext(resolve), 1);
  assert.equal(q.takeNext(resolve), 0, 'salta «gone»');
  assert.equal(q.takeNext(resolve), -1);
  q.add('x'); q.add('gone');
  q.prune(resolve);
  assert.deepEqual(q.items(), ['x']);
});

test('playback-order: la cola va antes que el bucle, el aleatorio y el orden de la lista', () => {
  const queue = createPlayQueue();
  const state = { tracks: [{ id: 't0' }, { id: 't1' }, { id: 't2' }, { id: 't3' }], currentIndex: 0, shuffle: false, autoLoop: true };
  const order = createPlaybackOrder({ state, queue });
  queue.add('t3'); queue.add('t2');
  assert.equal(order.peekNextIndex(), 3);
  assert.equal(order.getNextIndex(), 3);
  state.currentIndex = 3;
  assert.equal(order.getNextIndex(), 2);
  state.currentIndex = 2;
  // cola vacía: vuelve el comportamiento normal (bucle)
  assert.equal(order.getNextIndex(), 2);
  state.autoLoop = false;
  assert.equal(order.getNextIndex(), 3);
  // en aleatorio, tirar de la cola alimenta el historial de «anterior»
  state.shuffle = true;
  state.currentIndex = 1;
  queue.add('t0');
  assert.equal(order.getNextIndex(), 0);
  state.currentIndex = 0;
  assert.equal(order.getPrevIndex(), 1);
});

// ---- Audiolibros ----
import { createAudiobookStore, clampRate, isChapterDone, AUDIOBOOK_KEY } from '../modules/audiobook-progress.js';

test('audiobook: guarda y recupera la posición por capítulo', () => {
  const st = fakeStorage();
  const ab = createAudiobookStore(st);
  assert.equal(ab.recordPosition('b1', 'c1', 120.7, 600), true);
  assert.equal(ab.getStartPosition('b1', 'c1'), 120);
  assert.equal(ab.getCurrentTrackId('b1'), 'c1');
  // persiste entre sesiones
  assert.equal(createAudiobookStore(st).getStartPosition('b1', 'c1'), 120);
});

test('audiobook: capítulo casi acabado queda hecho y reinicia en 0', () => {
  const ab = createAudiobookStore(fakeStorage());
  ab.recordPosition('b1', 'c1', 595, 600);
  assert.equal(ab.getChapter('b1', 'c1').done, true);
  assert.equal(ab.getStartPosition('b1', 'c1'), 0);
  assert.equal(isChapterDone(500, 600), false);
  assert.equal(isChapterDone(20, 30), false); // pista corta: margen del 5 %
  assert.equal(isChapterDone(29, 30), true);
});

test('audiobook: ignora posiciones inválidas o demasiado cortas', () => {
  const ab = createAudiobookStore(fakeStorage());
  assert.equal(ab.recordPosition('b1', 'c1', 0.5, 600), false);
  assert.equal(ab.recordPosition('', 'c1', 50, 600), false);
  assert.equal(ab.recordPosition('b1', 'c1', NaN, 600), false);
});

test('audiobook: velocidad por libro con límites 0,5–3×', () => {
  const ab = createAudiobookStore(fakeStorage());
  assert.equal(ab.getRate('b1'), 1);
  ab.setRate('b1', 2.34567);
  assert.equal(ab.getRate('b1'), 2.35);
  assert.equal(clampRate(10), 3);
  assert.equal(clampRate(0.1), 0.5);
  assert.equal(clampRate('x'), 1);
  assert.equal(ab.getRate('b2'), 1);
});

test('audiobook: resumen de progreso del libro', () => {
  const ab = createAudiobookStore(fakeStorage());
  const tracks = [{ id: 'c1', duration: 100 }, { id: 'c2', duration: 100 }, { id: 'c3', duration: 200 }];
  ab.markDone('b1', 'c1', 100);
  ab.recordPosition('b1', 'c2', 50, 100);
  const s = ab.getSummary('b1', tracks);
  assert.deepEqual({ total: s.total, listened: s.listened, doneCount: s.doneCount, percent: s.percent }, { total: 400, listened: 150, doneCount: 1, percent: 38 });
  assert.equal(ab.getSummary('nuevo', tracks).percent, 0);
});

test('audiobook: marcadores añadir, listar y eliminar', () => {
  const ab = createAudiobookStore(fakeStorage(), () => 1000);
  const bm = ab.addBookmark('b1', 'c1', 42.9, '  Cita importante  ');
  assert.equal(bm.position, 42);
  assert.equal(bm.note, 'Cita importante');
  assert.equal(ab.getBookmarks('b1').length, 1);
  assert.equal(ab.addBookmark('b1', 'c1', -1), null);
  assert.equal(ab.removeBookmark('b1', bm.id), true);
  assert.equal(ab.getBookmarks('b1').length, 0);
});

test('audiobook: almacenamiento corrupto no rompe', () => {
  const st = fakeStorage();
  st.setItem(AUDIOBOOK_KEY, '{no json');
  const ab = createAudiobookStore(st);
  assert.equal(ab.getRate('x'), 1);
  assert.equal(ab.recordPosition('x', 't', 30, 100), true);
});

test('playback-order: en modo secuencial ignora aleatorio y bucle', () => {
  const state = { tracks: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], currentIndex: 0, shuffle: true, autoLoop: true };
  let seq = true;
  const order = createPlaybackOrder({ state, isSequential: () => seq });
  assert.equal(order.getNextIndex(), 1);
  state.currentIndex = 1;
  assert.equal(order.getPrevIndex(), 0);
  assert.equal(order.getStartIndex(), 0);
  state.currentIndex = 2;
  assert.equal(order.getNextIndex(), -1);
  seq = false;
  assert.equal(order.getNextIndex(), 2); // con bucle activo repite la pista
});

test('persistencia: la marca de audiolibro se guarda y se restaura', () => {
  const state = { playlists: [{ id: 'p', name: 'Libro', tracks: [], isAudiobook: true }], activePlaylistId: 'p' };
  const snap = buildPlaylistSnapshot({ state, serializeTrack: t => t, eqBoost: {} });
  assert.equal(snap.playlists[0].isAudiobook, true);
  const parsed = parseSnapshotPlaylists(snap, { AUTO_PLAYLISTS: {}, generateId: () => 'x', deserializeTrack: t => t, createPlaylistObject: () => ({}) });
  assert.equal(parsed.playlists[0].isAudiobook, true);
});

// ---- Capítulos internos y sincronización de audiolibros ----
import { parseChplFromMoov, parseId3Chapters, extractChaptersFromFile, chapterIndexAt, chapterStepTarget } from '../modules/chapters.js';

const be32 = n => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const atom = (type, ...parts) => { const body = parts.flat(); return [...be32(8 + body.length), ...[...type].map(c => c.charCodeAt(0)), ...body]; };
const enc = s => [...new TextEncoder().encode(s)];
function chplEntry(seconds, title) { const t = BigInt(Math.round(seconds * 1e7)); const b = []; for (let i = 7; i >= 0; i -= 1) b.push(Number((t >> BigInt(8 * i)) & 255n)); return [...b, enc(title).length, ...enc(title)]; }
const chpl = atom('chpl', [1, 0, 0, 0], [0, 0, 0, 0], [3], chplEntry(0, 'Introducción'), chplEntry(61.5, 'Capítulo 1'), chplEntry(300, 'Capítulo 2'));
const moovBytes = atom('moov', atom('mvhd', new Array(20).fill(0)), atom('udta', chpl));

test('chapters: lee el átomo chpl de un M4B', () => {
  const ch = parseChplFromMoov(new Uint8Array(atom('udta', chpl)));
  assert.deepEqual(ch, [{ start: 0, title: 'Introducción' }, { start: 61.5, title: 'Capítulo 1' }, { start: 300, title: 'Capítulo 2' }]);
});

test('chapters: extractChaptersFromFile recorre ftyp/mdat y encuentra moov al final', async () => {
  const bytes = new Uint8Array([...atom('ftyp', enc('M4B '), [0, 0, 0, 0]), ...atom('mdat', new Array(500).fill(7)), ...moovBytes]);
  const fakeFile = { size: bytes.length, slice: (a, b) => ({ arrayBuffer: async () => bytes.slice(a, b).buffer }) };
  const ch = await extractChaptersFromFile(fakeFile);
  assert.equal(ch.length, 3);
  assert.equal(ch[1].title, 'Capítulo 1');
});

test('chapters: una sola marca o un archivo sin capítulos devuelve vacío', async () => {
  const one = atom('chpl', [1, 0, 0, 0], [0, 0, 0, 0], [1], chplEntry(0, 'Único'));
  assert.deepEqual(parseChplFromMoov(new Uint8Array(atom('udta', one))), []);
  assert.deepEqual(await extractChaptersFromFile({ size: 4, slice: () => ({ arrayBuffer: async () => new Uint8Array(4).buffer }) }), []);
  assert.deepEqual(parseChplFromMoov(new Uint8Array([1, 2, 3])), []);
});

test('chapters: lee tramas CHAP de ID3v2.3', () => {
  const frame = (id, body) => [...enc(id), ...be32(body.length), 0, 0, ...body];
  const chap = (eid, startMs, title) => frame('CHAP', [...enc(eid), 0, ...be32(startMs), ...be32(startMs + 1000), ...be32(0xffffffff), ...be32(0xffffffff), ...frame('TIT2', [3, ...enc(title)])]);
  const frames = [...chap('c1', 0, 'Uno'), ...chap('c2', 90000, 'Dos')];
  const size = frames.length;
  const tag = [0x49, 0x44, 0x33, 3, 0, 0, (size >> 21) & 127, (size >> 14) & 127, (size >> 7) & 127, size & 127, ...frames];
  assert.deepEqual(parseId3Chapters(new Uint8Array(tag)), [{ start: 0, title: 'Uno' }, { start: 90, title: 'Dos' }]);
});

test('chapters: capítulo actual y saltos siguiente/anterior', () => {
  const ch = [{ start: 0, title: 'a' }, { start: 100, title: 'b' }, { start: 200, title: 'c' }];
  assert.equal(chapterIndexAt(ch, 150), 1);
  assert.equal(chapterIndexAt([], 5), -1);
  assert.equal(chapterStepTarget(ch, 150, 1), 200);
  assert.equal(chapterStepTarget(ch, 250, 1), null);
  assert.equal(chapterStepTarget(ch, 150, -1), 100);
  assert.equal(chapterStepTarget(ch, 101, -1), 0);
});

test('audiobook sync: fusión por capítulo más reciente, marcadores por unión y borrados', () => {
  const a = createAudiobookStore(fakeStorage(), () => 1000);
  const b = createAudiobookStore(fakeStorage(), () => 2000);
  a.recordPosition('b1', 'c1', 50, 600);
  const bmA = a.addBookmark('b1', 'c1', 10, 'A');
  b.recordPosition('b1', 'c1', 300, 600);
  b.setRate('b1', 1.8);
  b.addBookmark('b1', 'c2', 5, 'B');
  assert.equal(a.mergeRemote(b.exportData()), true);
  assert.equal(a.getStartPosition('b1', 'c1'), 300);
  assert.equal(a.getRate('b1'), 1.8);
  assert.equal(a.getBookmarks('b1').length, 2);
  // un capítulo local más reciente no se pisa
  const old = createAudiobookStore(fakeStorage(), () => 10);
  old.recordPosition('b1', 'c1', 20, 600);
  a.mergeRemote(old.exportData());
  assert.equal(a.getStartPosition('b1', 'c1'), 300);
  // el borrado se propaga
  a.removeBookmark('b1', bmA.id);
  b.mergeRemote(a.exportData());
  assert.equal(b.getBookmarks('b1').some(m => m.id === bmA.id), false);
  assert.equal(a.mergeRemote(null), false);
});

// ---- Audiolibros: rebobinado, identificadores y comparación estable ----
import { rewindSecondsAfterPause, stableStringify } from '../modules/audiobook-progress.js';

test('audiobook: rebobinado según el tiempo en pausa', () => {
  assert.equal(rewindSecondsAfterPause(5000), 0);
  assert.equal(rewindSecondsAfterPause(60000), 3);
  assert.equal(rewindSecondsAfterPause(20 * 60000), 10);
  assert.equal(rewindSecondsAfterPause(3 * 3600000), 20);
  assert.equal(rewindSecondsAfterPause(NaN), 0);
});

test('audiobook: marcadores creados a la vez en dos dispositivos no chocan', () => {
  let n = 0;
  const a = createAudiobookStore(fakeStorage(), () => 5000, () => {}, () => `a${n++}`);
  const b = createAudiobookStore(fakeStorage(), () => 5000, () => {}, () => `b${n++}`);
  const ma = a.addBookmark('b1', 'c1', 10, 'A');
  const mb = b.addBookmark('b1', 'c1', 20, 'B');
  assert.notEqual(ma.id, mb.id);
  a.mergeRemote(b.exportData());
  assert.equal(a.getBookmarks('b1').length, 2);
});

test('audiobook: cambiar de capítulo actualiza la fecha del libro (para sincronizar)', () => {
  let t = 100;
  const ab = createAudiobookStore(fakeStorage(), () => t);
  ab.setCurrentTrackId('b1', 'c1');
  t = 200;
  ab.setCurrentTrackId('b1', 'c2');
  assert.equal(ab.getBookUpdatedAt('b1'), 200);
  const other = createAudiobookStore(fakeStorage(), () => 150);
  other.setCurrentTrackId('b1', 'c1');
  other.mergeRemote(ab.exportData());
  assert.equal(other.getCurrentTrackId('b1'), 'c2');
});

test('stableStringify: no depende del orden de las claves', () => {
  assert.equal(stableStringify({ b: 1, a: [{ y: 2, x: 1 }] }), stableStringify({ a: [{ x: 1, y: 2 }], b: 1 }));
  assert.notEqual(stableStringify({ a: 1 }), stableStringify({ a: 2 }));
});

// ---- Sincronización del progreso de audiolibros contra un WebDAV simulado ----
import { createWebdavSync } from '../modules/webdav-sync.js';

function makeFakeDav() {
  const files = new Map();
  const log = [];
  let failGet = false;
  const fetchImpl = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    log.push(method);
    if (method === 'GET') {
      if (failGet) return { ok: false, status: 500, json: async () => null };
      if (!files.has(url)) return { ok: false, status: 404, json: async () => null };
      const body = files.get(url);
      return { ok: true, status: 200, json: async () => JSON.parse(body) };
    }
    if (method === 'PUT') { files.set(url, opts.body); return { ok: true, status: 201 }; }
    return { ok: false, status: 405 };
  };
  return { files, log, fetchImpl, setFailGet: v => { failGet = v; } };
}

function makeDevice(dav, now) {
  const storage = fakeStorage();
  // Credenciales ficticias de prueba (servidor simulado, nada real)
  storage.setItem('edumix-webdav-auth', JSON.stringify({ serverUrl: 'https://dav.test', username: 'u', appPassword: 'p' }));
  globalThis.localStorage = storage;
  const store = createAudiobookStore(storage, now);
  const sync = createWebdavSync({
    state: { playlists: [], tracks: [] },
    getAudiobookData: () => store.exportData(),
    mergeAudiobookData: remote => store.mergeRemote(remote),
  });
  return { store, sync };
}

test('webdav: el progreso viaja entre dos dispositivos y no se resube si no cambia', async () => {
  const dav = makeFakeDav();
  const prevFetch = globalThis.fetch;
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  globalThis.fetch = dav.fetchImpl;
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true, writable: true });
  try {
    const a = makeDevice(dav, () => 1000);
    const b = makeDevice(dav, () => 500);
    a.store.recordPosition('libro', 'cap3', 754, 1800);
    assert.equal(await a.sync.syncAudiobookOnly(), true);
    assert.equal(dav.files.size, 1);

    assert.equal(await b.sync.syncAudiobookOnly(), true);
    assert.equal(b.store.getStartPosition('libro', 'cap3'), 754);
    assert.equal(b.store.getCurrentTrackId('libro'), 'cap3');

    // Sin cambios: solo lee, no vuelve a escribir
    dav.log.length = 0;
    await b.sync.syncAudiobookOnly();
    assert.deepEqual(dav.log, ['GET']);

    // Si el servidor falla al leer, no se sobrescribe a ciegas
    dav.setFailGet(true);
    dav.log.length = 0;
    a.store.recordPosition('libro', 'cap3', 900, 1800);
    assert.equal(await a.sync.syncAudiobookOnly(), false);
    assert.deepEqual(dav.log, ['GET']);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav); else delete globalThis.navigator;
    delete globalThis.localStorage;
  }
});

// ---- Controlador de audiolibros (sin DOM) ----
import { createAudiobookController } from '../modules/audiobook-ui.js';

function makeController({ isAudiobook = true, chapters = null } = {}) {
  let t = 1_000_000;
  const calls = [];
  const playlist = { id: 'libro', name: 'Libro', isAudiobook, tracks: [] };
  const state = { tracks: [{ id: 'c1', duration: 600, chapters }, { id: 'c2', duration: 600 }, { id: 'c3', duration: 600 }], currentIndex: -1, isPlaying: false };
  const player = { trackId: null, audio: { currentTime: 0, duration: 600, play: async () => {} } };
  const noop = () => {};
  const ctrl = createAudiobookController({
    state,
    storage: fakeStorage(),
    document: null,
    getActivePlaylist: () => playlist,
    getActiveSync: () => null,
    getActivePlayer: () => player,
    getTrackLabel: tr => tr.id,
    playTrack: async (i, o) => { calls.push(['playTrack', i, o]); },
    getNextIndex: () => (state.currentIndex + 1 < state.tracks.length ? state.currentIndex + 1 : -1),
    ensureContextRunning: async () => {},
    scheduleAutoAdvance: noop,
    updateControls: noop,
    updateMediaSessionPlaybackState: noop,
    updateSpeedUI: noop,
    renderPlaylist: noop,
    persistLocalPlaylist: noop,
    resetPlaybackOrder: noop,
    finishSleepTimer: () => calls.push(['finishSleepTimer']),
    showAppPrompt: async () => '',
    now: () => t,
  });
  const playAt = (index, position) => { state.currentIndex = index; player.trackId = state.tracks[index].id; player.audio.currentTime = position; };
  return { ctrl, state, player, playlist, calls, advance: ms => { t += ms; }, playAt };
}

test('controlador: fuera de un audiolibro no interviene', () => {
  const { ctrl } = makeController({ isAudiobook: false });
  assert.equal(ctrl.isActive(), false);
  assert.equal(ctrl.play(), false);
  assert.equal(ctrl.getRate(), null);
  assert.equal(ctrl.setRate(2), false);
  assert.deepEqual(ctrl.prepareTrackStart({ id: 'c1' }, { startAt: 7 }), { fade: true, startAt: 7 });
  assert.deepEqual(ctrl.getSeekOffsets(), { back: 10, forward: 10 });
  assert.equal(ctrl.getStartTrackIndex(), -1);
});

test('controlador: guarda la posición y continúa por el capítulo con rebobinado', () => {
  const { ctrl, state, playAt, advance } = makeController();
  playAt(1, 300);
  ctrl.persistCurrent();
  assert.equal(ctrl.getStartTrackIndex(), 1);
  state.currentIndex = -1; // app recargada: no suena nada
  advance(20 * 60000); // 20 min después: retrocede 10 s
  assert.deepEqual(ctrl.prepareTrackStart(state.tracks[1]), { fade: false, startAt: 290 });
  // una posición explícita (marcador) se respeta tal cual
  assert.deepEqual(ctrl.prepareTrackStart(state.tracks[1], { startAt: 42 }), { fade: false, startAt: 42 });
  assert.equal(ctrl.trackMetaLabel(state.tracks[1], { id: 'libro', isAudiobook: true }), '50%');
});

test('controlador: al acabar un capítulo queda escuchado y el temporizador lo detiene', () => {
  const { ctrl, state, playAt, calls, player } = makeController();
  playAt(0, 599);
  assert.equal(ctrl.handleTrackEnded(0, player), false); // sin temporizador: sigue
  assert.equal(ctrl.trackMetaLabel(state.tracks[0], { id: 'libro', isAudiobook: true }), '✓ escuchado');
  ctrl.armStopAtChapterEnd();
  assert.equal(ctrl.sleepStatusText(), 'Se detiene al acabar la pista');
  assert.equal(ctrl.handleTrackEnded(0, player), true);
  assert.equal(ctrl.getStartTrackIndex(), 1); // el siguiente «Reproducir» empieza en el capítulo 2
  assert.deepEqual(calls.at(-1), ['finishSleepTimer']);
});

test('controlador: capítulos internos — navegar y parar al final del capítulo', () => {
  const chapters = [{ start: 0, title: 'a' }, { start: 100, title: 'b' }, { start: 200, title: 'c' }];
  const { ctrl, state, playAt, player, calls } = makeController({ chapters });
  playAt(0, 150);
  assert.equal(ctrl.stepChapter(1), true);
  assert.equal(player.audio.currentTime, 200);
  assert.equal(ctrl.stepChapter(1), false); // último capítulo: pasa a la pista siguiente
  player.audio.currentTime = 120;
  ctrl.armStopAtChapterEnd();
  assert.equal(ctrl.sleepStatusText(), 'Se detiene al acabar el capítulo');
  state.isPlaying = true;
  player.audio.currentTime = 150;
  ctrl.onTimeUpdate(player);
  assert.equal(calls.length, 0);
  player.audio.currentTime = 199.9;
  ctrl.onTimeUpdate(player);
  assert.deepEqual(calls.at(-1), ['finishSleepTimer']);
  assert.equal(player.audio.currentTime, 200);
});

test('controlador: velocidad propia del libro', () => {
  const { ctrl } = makeController();
  assert.equal(ctrl.getRate(), 1);
  ctrl.setRate(2.5);
  assert.equal(ctrl.getRate(), 2.5);
  assert.deepEqual(ctrl.getSeekOffsets(), { back: 15, forward: 30 });
});

test('controlador: «Reproducir» desde cero sin nube empieza por el capítulo guardado', async () => {
  const { ctrl, state, playAt, calls } = makeController();
  playAt(2, 50);
  ctrl.persistCurrent();
  state.currentIndex = -1;
  assert.equal(ctrl.play(), true);
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(calls.at(-1), ['playTrack', 2, undefined]);
});

// ---------- Motor de audio ----------

function fakeAudioParam(value = 0) {
  const param = { value, calls: [] };
  param.setTargetAtTime = (v, t, k) => { param.value = v; param.calls.push(['target', v, t, k]); };
  param.setValueAtTime = (v) => { param.value = v; };
  return param;
}

function fakeAudioContextClass() {
  const created = [];
  class FakeCtx {
    constructor() {
      this.state = 'running';
      this.currentTime = 5;
      this.destination = { name: 'destination' };
      this.listeners = {};
      this.resumes = 0;
      this.links = [];
      created.push(this);
    }
    addEventListener(type, fn) { this.listeners[type] = fn; }
    resume() { this.resumes += 1; this.state = 'running'; return Promise.resolve(); }
    node(name, extra = {}) {
      const ctx = this;
      return { name, ...extra, connect(target) { ctx.links.push([name, target.name]); } };
    }
    createMediaElementSource() { return this.node('source'); }
    createBiquadFilter() {
      const n = this.links.length + Math.random();
      return this.node(`biquad-${n}`, { frequency: fakeAudioParam(), Q: fakeAudioParam(), gain: fakeAudioParam() });
    }
    createGain() { return this.node('gain', { gain: fakeAudioParam(1) }); }
    createDynamicsCompressor() {
      return this.node('compressor', { threshold: fakeAudioParam(), knee: fakeAudioParam(), ratio: fakeAudioParam(), attack: fakeAudioParam(), release: fakeAudioParam() });
    }
  }
  return { FakeCtx, created };
}

function fakeAudioElement() {
  const listeners = {};
  return { volume: 1, preservesPitch: false, listeners, addEventListener(t, fn) { listeners[t] = fn; } };
}

const IPAD = { userAgent: 'Mozilla/5.0 (Macintosh)', platform: 'MacIntel', maxTouchPoints: 5 };
const DESKTOP = { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', platform: 'Linux x86_64', maxTouchPoints: 0 };

test('motor de audio: modo directo solo en iOS sin audioSession o forzado', () => {
  assert.equal(detectAudioMode({ navigator: DESKTOP, search: '', storage: fakeStorage() }).directMode, false);
  assert.equal(detectAudioMode({ navigator: { ...IPAD }, search: '', storage: fakeStorage() }).directMode, true);
  const withSession = { ...IPAD, audioSession: { type: 'auto' } };
  assert.equal(detectAudioMode({ navigator: withSession, search: '', storage: fakeStorage() }).directMode, false);
  assert.equal(withSession.audioSession.type, 'playback');
  const storage = fakeStorage();
  assert.equal(detectAudioMode({ navigator: { ...IPAD, audioSession: {} }, search: '?audio=direct', storage }).directMode, true);
  // se recuerda hasta ?audio=auto
  assert.equal(detectAudioMode({ navigator: { ...IPAD, audioSession: {} }, search: '', storage }).directMode, true);
  assert.equal(detectAudioMode({ navigator: { ...IPAD, audioSession: {} }, search: '?audio=auto', storage }).directMode, false);
  assert.equal(detectAudioMode({ navigator: { ...IPAD }, search: '?audio=webaudio', storage: fakeStorage() }).directMode, false);
});

test('motor de audio: Web Audio monta EQ → ganancia → compresor y aplica el EQ', () => {
  const { FakeCtx, created } = fakeAudioContextClass();
  const eq = { bass: true, mid: false, treble: true };
  const seen = [];
  const engine = createAudioEngine({
    navigator: DESKTOP, search: '', storage: fakeStorage(), AudioContextImpl: FakeCtx,
    createAudio: fakeAudioElement, getPlaybackRate: () => 1.5, getEqState: () => eq,
    onTimeUpdate: p => seen.push(['time', p]), onMetadata: p => seen.push(['meta', p]), onError: p => seen.push(['error', p]),
  });
  engine.ensurePlayers();
  engine.ensurePlayers();
  assert.equal(engine.players.length, 2);
  assert.equal(created.length, 1, 'un solo AudioContext');
  const [p] = engine.players;
  assert.equal(p.audio.playbackRate, 1.5);
  assert.equal(p.audio.preservesPitch, true);
  assert.equal(p.gain.gain.value, 0, 'empieza en silencio para el fundido');
  assert.equal(p.eq.bass.type, 'lowshelf');
  assert.equal(p.eq.mid.type, 'peaking');
  assert.equal(p.eq.treble.type, 'highshelf');
  assert.equal(p.eq.bass.gain.value, EQ_BAND_BOOST.bass);
  assert.equal(p.eq.mid.gain.value, 0);
  assert.equal(p.eq.treble.gain.value, EQ_BAND_BOOST.treble);
  const links = created[0].links;
  assert.deepEqual(links.slice(-2), [['gain', 'compressor'], ['compressor', 'destination']]);
  eq.bass = false;
  engine.applyEqToAll();
  assert.equal(engine.players[1].eq.bass.gain.value, 0);
  p.audio.listeners.timeupdate();
  p.audio.listeners.loadedmetadata();
  p.audio.listeners.error();
  assert.deepEqual(seen.map(([k]) => k), ['time', 'meta', 'error']);
  assert.equal(seen[0][1], p);
  assert.equal(engine.now(), 5);
});

test('motor de audio: modo directo usa audio.volume sin AudioContext', async () => {
  let constructed = 0;
  const engine = createAudioEngine({
    navigator: { ...IPAD }, search: '', storage: fakeStorage(),
    AudioContextImpl: class { constructor() { constructed += 1; } },
    createAudio: fakeAudioElement,
  });
  assert.equal(engine.directMode, true);
  engine.ensurePlayers();
  const [p] = engine.players;
  assert.equal(p.eq, null);
  p.gain.gain.linearRampToValueAtTime(0.4);
  assert.equal(p.audio.volume, 0.4);
  p.gain.gain.value = 7;
  assert.equal(p.audio.volume, 1, 'se limita a [0, 1]');
  assert.equal(engine.now(), 0);
  await engine.ensureRunning();
  assert.equal(constructed, 0);
  assert.equal(engine.hasContext(), false);
});

test('motor de audio: reanuda el contexto tras una interrupción mientras suena', async () => {
  const { FakeCtx, created } = fakeAudioContextClass();
  let playing = true;
  const engine = createAudioEngine({
    navigator: DESKTOP, search: '', storage: fakeStorage(), AudioContextImpl: FakeCtx,
    createAudio: fakeAudioElement, isPlaying: () => playing,
  });
  const ctx = engine.getContext();
  ctx.state = 'interrupted';
  ctx.listeners.statechange();
  assert.equal(ctx.resumes, 1);
  playing = false;
  ctx.state = 'interrupted';
  ctx.listeners.statechange();
  assert.equal(ctx.resumes, 1, 'sin reproducción no se reanuda');
  await engine.ensureRunning();
  assert.equal(ctx.resumes, 2);
  assert.equal(created.length, 1);
});

test('motor de audio: normalización y EQ guardado', () => {
  assert.equal(computeNormalizationFromPeaks([]), 1);
  assert.equal(computeNormalizationFromPeaks([[-0.45, 0.3]]), 2);
  assert.equal(computeNormalizationFromPeaks([[0, 0.01]]), 3.16);
  assert.equal(computeNormalizationFromPeaks([[0, 9]]), 0.25);
  assert.deepEqual(normalizeEqBoost({ bass: 1, extra: true }), { bass: true, mid: false, treble: false });
  assert.deepEqual(normalizeEqBoost(null), { bass: false, mid: false, treble: false });
});

// ---------- Vista compacta ----------

test('vista compacta: listas fijadas', () => {
  const storage = fakeStorage();
  assert.deepEqual(loadPinnedIds(storage), []);
  storage.setItem(PINNED_KEY, 'no es json');
  assert.deepEqual(loadPinnedIds(storage), []);
  storage.setItem(PINNED_KEY, JSON.stringify(['b', 3, '', 'a']));
  assert.deepEqual(loadPinnedIds(storage), ['b', 'a']);
  const playlists = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }];
  // orden de la app, sin listas borradas
  assert.deepEqual(pinnedPlaylists(playlists, ['b', 'zz', 'a']).map(pl => pl.id), ['a', 'b']);
  assert.deepEqual(pinnedPlaylists(null, ['a']), []);
});

// ---------- Próximas pistas (columna «A continuación») ----------

// Simula getNextIndex n veces sobre una copia para comparar con peekUpcoming
function realNext(build, n) {
  const { state, order } = build();
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const next = order.getNextIndex();
    if (next === -1) break;
    out.push(next);
    state.currentIndex = next;
    order.markPlayed(next);
  }
  return out;
}

test('peekUpcoming: lista en orden, con cola, sin consumir nada', () => {
  const build = () => {
    const queue = createPlayQueue();
    const state = { tracks: Array.from({ length: 8 }, (_, i) => ({ id: `t${i}` })), currentIndex: 1, shuffle: false, autoLoop: false };
    const order = createPlaybackOrder({ state, queue });
    queue.add('t5'); queue.add('gone');
    return { state, order, queue };
  };
  const { order, queue } = build();
  const up = order.peekUpcoming(4);
  assert.deepEqual(up, [
    { index: 5, fromQueue: true },
    { index: 6, fromQueue: false },
    { index: 7, fromQueue: false },
  ], 'tras la cola, la lista sigue desde la pista encolada');
  assert.equal(queue.size(), 2, 'no consume la cola');
  assert.deepEqual(up.map(u => u.index), realNext(build, 4));
  assert.deepEqual(order.peekUpcoming(0), []);
});

test('peekUpcoming: aleatorio coincide con lo que sonará', () => {
  const build = () => {
    const queue = createPlayQueue();
    const { state, order } = (() => {
      const st = { tracks: Array.from({ length: 6 }, (_, i) => ({ id: `t${i}` })), currentIndex: 2, shuffle: true, autoLoop: false };
      let seed = 11;
      const random = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
      return { state: st, order: createPlaybackOrder({ state: st, queue, random }) };
    })();
    order.setShuffle(true);
    queue.add('t0');
    return { state, order };
  };
  const { order } = build();
  const first = order.peekUpcoming(5).map(u => u.index);
  assert.deepEqual(order.peekUpcoming(5).map(u => u.index), first, 'estable entre llamadas');
  assert.equal(new Set(first).size, first.length, 'sin repetidas');
  assert.ok(!first.includes(2), 'no incluye la que suena');
  assert.deepEqual(first, realNext(build, 5));
});

test('peekUpcoming: bucle repite la actual y lista vacía', () => {
  const { state, order } = orderFixture(4, { currentIndex: 2, autoLoop: true });
  assert.deepEqual(order.peekUpcoming(3), [{ index: 2, fromQueue: false }]);
  state.tracks = [];
  assert.deepEqual(order.peekUpcoming(3), []);
});
