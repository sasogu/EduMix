// Motor de audio: detección del modo (Web Audio o elemento <audio> directo en iOS),
// AudioContext, los dos reproductores con su cadena EQ → ganancia → compresor
// y la aplicación del ecualizador. No sabe nada de listas ni de pistas: la lógica
// de reproducción (fundidos entre pistas, avance automático) sigue en app.js.

export const EQ_BAND_BOOST = { bass: 6, mid: 4, treble: 6 };
const EQ_SMOOTHING = 0.12;
const EQ_BANDS = ['bass', 'mid', 'treble'];
const AUDIO_MODE_KEY = 'edumix.audioMode';

const NORMALIZATION_TARGET_PEAK = 0.9; // objetivo relativo [0..1]
const NORMALIZATION_MAX_GAIN = 3.16; // ~ +10 dB

export function normalizeEqBoost(value) {
  if (!value || typeof value !== 'object') {
    return { bass: false, mid: false, treble: false };
  }
  return { bass: !!value.bass, mid: !!value.mid, treble: !!value.treble };
}

// Ganancia para que el pico máximo de la forma de onda quede en el objetivo.
export function computeNormalizationFromPeaks(peaks) {
  if (!Array.isArray(peaks) || !peaks.length) return 1;
  let maxAbs = 0;
  for (let i = 0; i < peaks.length; i += 1) {
    const p = peaks[i];
    const hi = Math.max(Math.abs(p[0] || 0), Math.abs(p[1] || 0));
    if (hi > maxAbs) maxAbs = hi;
  }
  if (!Number.isFinite(maxAbs) || maxAbs <= 0) return 1;
  const gain = NORMALIZATION_TARGET_PEAK / maxAbs;
  return Math.min(Math.max(gain, 0.25), NORMALIZATION_MAX_GAIN);
}

// Imita la API mínima de AudioParam usada por los fundidos, sobre audio.volume.
export function createVolumeParam(audio) {
  const clamp = v => Math.max(0, Math.min(1, Number(v) || 0));
  return {
    get value() { return audio.volume; },
    set value(v) { try { audio.volume = clamp(v); } catch {} },
    setValueAtTime(v) { this.value = v; },
    linearRampToValueAtTime(v) { this.value = v; },
    setTargetAtTime(v) { this.value = v; },
    cancelScheduledValues() {},
  };
}

export function isIosDevice(nav) {
  return !!nav && (
    /iPad|iPhone|iPod/.test(nav.userAgent || '') ||
    (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1)
  );
}

// ?audio=direct | ?audio=webaudio fuerzan un modo en iOS; ?audio=auto vuelve al automático.
export function readAudioModeOverride(search, storage) {
  try {
    const param = new URLSearchParams(search || '').get('audio');
    if (param === 'webaudio' || param === 'direct') storage.setItem(AUDIO_MODE_KEY, param);
    if (param === 'auto') storage.removeItem(AUDIO_MODE_KEY);
    return storage.getItem(AUDIO_MODE_KEY);
  } catch {
    return null;
  }
}

// iOS/iPadOS suspende el AudioContext en segundo plano salvo que la sesión de
// audio sea 'playback' (navigator.audioSession, Safari 16.4+). Sin esa API
// reproducimos directamente con el elemento <audio> (sin fundidos ni EQ).
export function detectAudioMode({ navigator: nav, search, storage }) {
  const isIOS = isIosDevice(nav);
  let iosAudioSession = false;
  try {
    if (isIOS && nav.audioSession) {
      nav.audioSession.type = 'playback';
      iosAudioSession = true;
    }
  } catch {}
  const override = readAudioModeOverride(search, storage);
  const directMode = isIOS && (
    override === 'direct' ||
    (override !== 'webaudio' && !iosAudioSession)
  );
  return { isIOS, directMode };
}

export function createAudioEngine({
  navigator: nav = globalThis.navigator,
  search = globalThis.location?.search,
  storage = globalThis.localStorage,
  AudioContextImpl = globalThis.AudioContext || globalThis.webkitAudioContext,
  createAudio = () => new Audio(),
  isPlaying = () => false,
  getPlaybackRate = () => 1,
  getEqState = () => normalizeEqBoost(null),
  onTimeUpdate = () => {},
  onMetadata = () => {},
  onError = () => {},
} = {}) {
  const { isIOS, directMode } = detectAudioMode({ navigator: nav, search, storage });
  let context = null;
  const players = [];

  function getContext() {
    if (!context) {
      context = new AudioContextImpl();
      // iOS pasa a 'interrupted' con llamadas o Siri; al terminar hay que reanudar
      context.addEventListener?.('statechange', () => {
        if (isPlaying() && context.state !== 'running' && context.state !== 'closed') {
          context.resume().catch(() => {});
        }
      });
    }
    return context;
  }

  const hasContext = () => !!context;

  function now() {
    return directMode ? 0 : getContext().currentTime;
  }

  async function ensureRunning() {
    if (directMode) return;
    const ctx = getContext();
    if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
      try { await ctx.resume(); } catch (error) { console.warn('No se pudo reanudar el AudioContext', error); }
    }
  }

  function applyEq(player) {
    if (!player || !player.eq) return;
    const eqState = getEqState();
    const ctx = context;
    const t = ctx?.currentTime || 0;
    EQ_BANDS.forEach(band => {
      const filter = player.eq[band];
      if (!filter) return;
      const target = eqState[band] ? EQ_BAND_BOOST[band] || 0 : 0;
      try {
        if (ctx && typeof filter.gain.setTargetAtTime === 'function') {
          filter.gain.setTargetAtTime(target, t, EQ_SMOOTHING);
        } else if (typeof filter.gain.setValueAtTime === 'function' && ctx) {
          filter.gain.setValueAtTime(target, t);
        } else {
          filter.gain.value = target;
        }
      } catch {
        filter.gain.value = target;
      }
    });
  }

  function applyEqToAll() {
    players.forEach(applyEq);
  }

  function bindEvents(player) {
    const { audio } = player;
    audio.addEventListener('timeupdate', () => onTimeUpdate(player));
    audio.addEventListener('loadedmetadata', () => onMetadata(player));
    audio.addEventListener('error', () => onError(player));
  }

  function createPlayer() {
    const audio = createAudio();
    audio.preload = 'auto';
    audio.crossOrigin = 'anonymous';
    // Velocidad y tono
    try {
      audio.playbackRate = getPlaybackRate();
      if ('preservesPitch' in audio) audio.preservesPitch = true;
      if ('mozPreservesPitch' in audio) audio.mozPreservesPitch = true;
      if ('webkitPreservesPitch' in audio) audio.webkitPreservesPitch = true;
    } catch {}
    const base = { audio, stopTimeout: null, advanceHandler: null, trackId: null };

    if (directMode) {
      const player = { ...base, gain: { gain: createVolumeParam(audio) }, compressor: null, eq: null };
      bindEvents(player);
      return player;
    }

    const ctx = getContext();
    const source = ctx.createMediaElementSource(audio);
    const eq = {
      bass: ctx.createBiquadFilter(),
      mid: ctx.createBiquadFilter(),
      treble: ctx.createBiquadFilter(),
    };
    try {
      eq.bass.type = 'lowshelf';
      eq.bass.frequency.value = 120;
      eq.bass.gain.value = 0;
    } catch {}
    try {
      eq.mid.type = 'peaking';
      eq.mid.frequency.value = 1000;
      eq.mid.Q.value = 1.1;
      eq.mid.gain.value = 0;
    } catch {}
    try {
      eq.treble.type = 'highshelf';
      eq.treble.frequency.value = 6000;
      eq.treble.gain.value = 0;
    } catch {}
    const gain = ctx.createGain();
    gain.gain.value = 0;
    const compressor = ctx.createDynamicsCompressor();
    try {
      compressor.threshold.value = -6;
      compressor.knee.value = 4;
      compressor.ratio.value = 4;
      compressor.attack.value = 0.01;
      compressor.release.value = 0.25;
    } catch {}
    source.connect(eq.bass);
    eq.bass.connect(eq.mid);
    eq.mid.connect(eq.treble);
    eq.treble.connect(gain);
    gain.connect(compressor);
    compressor.connect(ctx.destination);
    const player = { ...base, gain, compressor, eq };
    applyEq(player);
    bindEvents(player);
    return player;
  }

  // Dos reproductores alternos para poder hacer fundidos cruzados.
  function ensurePlayers() {
    if (players.length >= 2) return;
    players.push(createPlayer(), createPlayer());
  }

  return {
    isIOS,
    directMode,
    players,
    getContext,
    hasContext,
    now,
    ensureRunning,
    ensurePlayers,
    applyEq,
    applyEqToAll,
  };
}
