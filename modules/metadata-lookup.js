// Enriquecimiento de metadatos (artista, álbum, título) con heurísticas y MusicBrainz.
import { applySpanishHeuristics, getCleanTrackName, maybeInferArtistFromName, repairMojibake } from './track-display.js';

export function createMetadataLookup({ onTrackMetadataEnhanced, fetchFn = (...args) => fetch(...args) }) {
  const METADATA_LOOKUP_CONCURRENCY = 2;
  const METADATA_LOOKUP_COOLDOWN_MS = 1200;
  const MUSICBRAINZ_ENDPOINT = 'https://musicbrainz.org/ws/2/recording/';
  const METADATA_CACHE_MAX = 500;
  const metadataLookupCache = new Map();
  let metadataLookupInFlight = 0;
  const metadataLookupWaiters = [];
  let metadataLookupAvailableAt = 0;

  function delay(ms) {
    return new Promise(resolve => {
      setTimeout(resolve, Math.max(0, Number(ms) || 0));
    });
  }

  async function acquireMetadataSlot() {
    if (metadataLookupInFlight >= METADATA_LOOKUP_CONCURRENCY) {
      await new Promise(resolve => metadataLookupWaiters.push(resolve));
    }
    metadataLookupInFlight += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      metadataLookupInFlight = Math.max(0, metadataLookupInFlight - 1);
      const next = metadataLookupWaiters.shift();
      if (next) {
        try { next(); } catch {}
      }
    };
  }

  async function waitForMetadataCooldown() {
    const now = Date.now();
    if (now < metadataLookupAvailableAt) {
      await delay(metadataLookupAvailableAt - now);
    }
    metadataLookupAvailableAt = Date.now() + METADATA_LOOKUP_COOLDOWN_MS;
  }

  function escapeMusicBrainzQuery(str) {
    return String(str).replace(/["\\]/g, '\\$&');
  }

  // Devuelve el resultado o null si MusicBrainz no lo encuentra; lanza si la consulta falla
  // (red, 503 por límite de peticiones…), para no guardar en caché un «no encontrado» falso.
  async function fetchRecording(title, artistHint) {
    if (!title) return null;
    const terms = [`recording:"${escapeMusicBrainzQuery(title)}"`];
    if (artistHint) {
      terms.push(`artist:"${escapeMusicBrainzQuery(artistHint)}"`);
    }
    const params = new URLSearchParams({
      query: terms.join(' AND '),
      fmt: 'json',
      limit: '1',
    });
    const releaseSlot = await acquireMetadataSlot();
    try {
      await waitForMetadataCooldown();
      const response = await fetchFn(`${MUSICBRAINZ_ENDPOINT}?${params.toString()}`, {
        headers: {
          'User-Agent': 'EduMix/1.3.5 (+https://github.com/sasogu/EduMix)',
        },
      });
      if (!response.ok) {
        throw new Error(`MusicBrainz respondió ${response.status}`);
      }
      const data = await response.json();
      if (!data || !Array.isArray(data.recordings) || !data.recordings.length) {
        return null;
      }
      const recording = data.recordings[0];
      if (typeof recording?.score === 'number' && recording.score < 60) {
        return null;
      }
      const artistCredit = Array.isArray(recording['artist-credit']) ? recording['artist-credit'] : [];
      const artistName = artistCredit
        .map(entry => entry?.name || entry?.artist?.name || '')
        .filter(Boolean)
        .join(' & ');
      const releaseTitle = Array.isArray(recording.releases) && recording.releases.length
        ? (recording.releases[0]?.title || '')
        : '';
      return {
        artist: artistName || '',
        album: releaseTitle || '',
        title: recording.title || '',
        duration: Number.isFinite(recording.length) ? recording.length : null,
      };
    } finally {
      try { releaseSlot(); } catch {}
    }
  }

  async function queryMusicBrainz(title, artistHint, durationSeconds) {
    try {
      return await fetchRecording(title, artistHint, durationSeconds);
    } catch (error) {
      try { console.warn('MusicBrainz lookup failed', error); } catch {}
      return null;
    }
  }

  // Aplica a la pista lo que aporte el resultado; true si cambió algo
  function applyLookupResult(track, result) {
    if (!result) return false;
    let changed = false;
    if (result.artist && !track.artist) {
      const artistName = applySpanishHeuristics(repairMojibake(result.artist)).trim();
      if (artistName && artistName.length >= 2) {
        track.artist = artistName;
        changed = true;
      }
    }
    if (result.album && !track.album) {
      const albumName = applySpanishHeuristics(repairMojibake(result.album)).trim();
      if (albumName) {
        track.album = albumName;
        changed = true;
      }
    }
    if (!track.userRenamed && result.title) {
      const cleanResultTitle = applySpanishHeuristics(repairMojibake(result.title)).trim();
      if (cleanResultTitle && cleanResultTitle.length > 1) {
        const currentName = getCleanTrackName(track);
        if (!currentName || currentName.length <= 1 || currentName === track.fileName) {
          track.name = cleanResultTitle;
          changed = true;
        }
      }
    }
    if (changed) onTrackMetadataEnhanced(track);
    return changed;
  }

  async function ensureTrackMetadata(track) {
    if (!track || track.artist) return false;
    if (track._metadataLookupPromise) {
      try { return await track._metadataLookupPromise; } catch { return false; }
    }

    const heuristicsApplied = maybeInferArtistFromName(track);
    if (heuristicsApplied) {
      onTrackMetadataEnhanced(track);
      return true;
    }

    const title = getCleanTrackName(track);
    if (!title) {
      return false;
    }
    const cacheKey = `${title.toLowerCase()}|${Math.round(Number(track.duration) || 0)}`;
    // En caché: un resultado (se aplica a esta pista), null («no encontrado») o una consulta en curso
    if (metadataLookupCache.has(cacheKey)) {
      const cached = metadataLookupCache.get(cacheKey);
      if (typeof cached?.then !== 'function') return applyLookupResult(track, cached);
    }

    const lookupPromise = (async () => {
      let pending = metadataLookupCache.get(cacheKey);
      if (typeof pending?.then !== 'function') {
        pending = fetchRecording(title, '', track.duration);
        metadataLookupCache.set(cacheKey, pending);
        try {
          const result = await pending;
          metadataLookupCache.delete(cacheKey);
          if (metadataLookupCache.size >= METADATA_CACHE_MAX) {
            metadataLookupCache.delete(metadataLookupCache.keys().next().value);
          }
          metadataLookupCache.set(cacheKey, result ?? null);
        } catch (error) {
          // Fallo pasajero: no se guarda, la próxima vez se vuelve a consultar
          metadataLookupCache.delete(cacheKey);
          throw error;
        }
      }
      return applyLookupResult(track, await pending);
    })()
      .catch(error => {
        try { console.warn('Metadata enrichment failed', error); } catch {}
        return false;
      })
      .finally(() => {
        track._metadataLookupPromise = null;
      });

    track._metadataLookupPromise = lookupPromise;
    return lookupPromise;
  }

  return { ensureTrackMetadata, queryMusicBrainz };
}
