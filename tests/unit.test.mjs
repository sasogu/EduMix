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
  await ensureTrackMetadata(t3);
  assert.equal(calls, 1, 'la segunda pista idéntica sale de la caché');
  // Comportamiento heredado: un acierto de caché ya resuelto devuelve true sin aplicar los datos a la pista.
  assert.equal(enhanced.length, 2);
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
