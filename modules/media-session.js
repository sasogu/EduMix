// Media Session: controles del sistema (pantalla de bloqueo, auriculares) y metadatos.
import { applySpanishHeuristics, getCleanTrackName, getTrackArtist, repairMojibake } from './track-display.js';

export function createMediaSession({
  state,
  players,
  getActivePlayerIndex,
  getPrevIndex,
  getNextIndex,
  playTrack,
  stopPlayback,
  ensureContextRunning,
  scheduleAutoAdvance,
  cancelAutoAdvance,
  updateControls,
  getSeekOffsets = () => ({ back: 10, forward: 10 }),
  stepChapter = () => false,
  // Ganchos opcionales: si devuelven true, la acción ya está gestionada (p. ej. audiolibros)
  onPlay = () => false,
  onPause = () => false,
}) {
  let mediaSessionSetup = false;

  function hasMediaSession() {
    return typeof navigator !== 'undefined' && 'mediaSession' in navigator;
  }

  function setupMediaSession() {
    if (!hasMediaSession() || mediaSessionSetup) return;
    mediaSessionSetup = true;
    const ms = navigator.mediaSession;
  
    console.log('🎵 Configurando Media Session para controles en segundo plano');
  
    // Controles básicos
    try { ms.setActionHandler('play', () => handleMediaPlay()); } catch {}
    try { ms.setActionHandler('pause', () => handleMediaPause()); } catch {}
    try { ms.setActionHandler('stop', () => stopPlayback()); } catch {}
  
    // Navegación de pistas
    try { 
      ms.setActionHandler('previoustrack', () => { 
        console.log('🎵 Media Session: Pista anterior');
        if (stepChapter(-1)) return;
        const i = getPrevIndex(); 
        if (i !== -1) playTrack(i).catch(console.error); 
      }); 
    } catch {}
    try { 
      ms.setActionHandler('nexttrack', () => { 
        console.log('🎵 Media Session: Siguiente pista');
        if (stepChapter(1)) return;
        const i = getNextIndex(); 
        if (i !== -1) playTrack(i).catch(console.error); 
      }); 
    } catch {}
  
    // Controles de búsqueda (seeking)
    try { ms.setActionHandler('seekbackward', (details) => {
      console.log('🎵 Media Session: Retroceder', details?.seekOffset || 10, 's');
      seekRelative(-(details?.seekOffset || getSeekOffsets().back));
    }); } catch {}
    try { ms.setActionHandler('seekforward', (details) => {
      console.log('🎵 Media Session: Avanzar', details?.seekOffset || 10, 's');
      seekRelative(+(details?.seekOffset || getSeekOffsets().forward));
    }); } catch {}
    try { ms.setActionHandler('seekto', (details) => {
      console.log('🎵 Media Session: Buscar a', details?.seekTime, 's');
      seekTo(details?.seekTime);
    }); } catch {}
  
    // Controles adicionales para mejor experiencia en tablet
    try { 
      ms.setActionHandler('skipad', () => {
        console.log('🎵 Media Session: Saltar anuncio (próxima pista)');
        const i = getNextIndex(); 
        if (i !== -1) playTrack(i).catch(console.error);
      }); 
    } catch {}
  }

  function handleMediaPlay() {
    if (onPlay()) return;
    if (state.currentIndex === -1) {
      const start = getNextIndex();
      if (start !== -1) {
        playTrack(start).catch(console.error);
      }
      return;
    }
    const p = players[getActivePlayerIndex()];
    if (!p) return;
    ensureContextRunning()
      .then(() => p.audio.play())
      .then(() => {
        state.isPlaying = true;
        scheduleAutoAdvance(p, state.currentIndex);
        updateControls();
        updateMediaSessionPlaybackState();
      })
      .catch(console.error);
  }

  function handleMediaPause() {
    const p = players[getActivePlayerIndex()];
    if (!p) return;
    if (onPause(p)) return;
    p.audio.pause();
    state.isPlaying = false;
    cancelAutoAdvance(p);
    updateControls();
    updateMediaSessionPlaybackState();
  }

  function seekRelative(seconds) {
    const p = players[getActivePlayerIndex()];
    if (!p) return;
    if (!Number.isFinite(p.audio.currentTime)) return;
    const dur = Number.isFinite(p.audio.duration) ? p.audio.duration : 0;
    const next = Math.max(0, Math.min(dur || Infinity, (p.audio.currentTime || 0) + (Number(seconds) || 0)));
    p.audio.currentTime = next;
    updateMediaSessionPosition(p);
  }

  function seekTo(position) {
    const p = players[getActivePlayerIndex()];
    if (!p || !Number.isFinite(position)) return;
    const dur = Number.isFinite(p.audio.duration) ? p.audio.duration : 0;
    const pos = Math.max(0, Math.min(dur || Infinity, Number(position)));
    p.audio.currentTime = pos;
    updateMediaSessionPosition(p);
  }

  function updateMediaSessionMetadata(track) {
    if (!hasMediaSession()) return;
    const t = track || state.tracks[state.currentIndex] || null;
    if (!t) {
      try { 
        navigator.mediaSession.metadata = null; 
        console.log('🎵 Media Session: Metadatos limpiados');
      } catch {}
      return;
    }
  
    // Preparar artwork con múltiples tamaños para mejor compatibilidad
    const artwork = [];
    if (t.coverUrl) {
      artwork.push({ src: t.coverUrl, sizes: '512x512', type: 'image/png' });
      artwork.push({ src: t.coverUrl, sizes: '256x256', type: 'image/png' });
    }
    // Fallback a iconos de la app con múltiples tamaños
    artwork.push({ src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' });
    artwork.push({ src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' });
    artwork.push({ src: 'icons/icon-192.png', sizes: '96x96', type: 'image/png' });
  
    const trackTitle = getCleanTrackName(t) || 'Pista';
    const trackArtist = getTrackArtist(t) || 'Artista Desconocido';
    const trackAlbum = (() => {
      if (!t.album) return 'EduMix';
      try { return applySpanishHeuristics(repairMojibake(String(t.album))).trim() || 'EduMix'; }
      catch { return String(t.album) || 'EduMix'; }
    })();
  
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: trackTitle,
        artist: trackArtist,
        album: trackAlbum,
        artwork,
      });
      console.log('🎵 Media Session: Metadatos actualizados -', trackTitle, 'por', trackArtist);
    } catch (error) {
      console.warn('Error actualizando metadatos Media Session:', error);
    }
  }

  function updateMediaSessionPlaybackState() {
    if (!hasMediaSession()) return;
    try {
      if (state.currentIndex === -1) {
        navigator.mediaSession.playbackState = 'none';
      } else {
        navigator.mediaSession.playbackState = state.isPlaying ? 'playing' : 'paused';
      }
    } catch {}
  }

  function updateMediaSessionPosition(player) {
    if (!hasMediaSession() || typeof navigator.mediaSession.setPositionState !== 'function') return;
    const p = player || players[getActivePlayerIndex()];
    if (!p || !p.audio) return;
  
    const duration = Number.isFinite(p.audio.duration) ? p.audio.duration : 0;
    const position = Math.max(0, Number(p.audio.currentTime) || 0);
    const playbackRate = Number(state.playbackRate) || 1;
  
    if (!duration || position > duration) return;
  
    try {
      navigator.mediaSession.setPositionState({
        duration: duration,
        playbackRate: playbackRate,
        position: position,
      });
    } catch (error) {
      console.warn('Error actualizando posición Media Session:', error);
    }
  }

  return {
    hasMediaSession,
    setupMediaSession,
    updateMediaSessionMetadata,
    updateMediaSessionPlaybackState,
    updateMediaSessionPosition,
  };
}
