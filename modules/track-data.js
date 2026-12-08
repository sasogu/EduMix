export function createTrackDataHelpers(deps) {
  const {
    coerceDropboxBoolean,
    coerceDropboxNumber,
    syncTracksFromActivePlaylist,
  } = deps;

  function ensureSharedTrackReferences(playlists) {
    const map = new Map();
    for (const playlist of playlists || []) {
      if (!playlist || !Array.isArray(playlist.tracks)) continue;
      for (let i = 0; i < playlist.tracks.length; i += 1) {
        const track = playlist.tracks[i];
        if (!track || !track.id) continue;
        const existing = map.get(track.id);
        if (existing) {
          if ((track.updatedAt ?? 0) > (existing.updatedAt ?? 0)) {
            const fields = [
              'name', 'userRenamed', 'fileName',
              'artist', 'album', 'isFavorite', 'duration', 'updatedAt', 'rating',
              'normalizationGain', 'size', 'lastModified',
              'dropboxPath', 'dropboxRev', 'dropboxSize', 'dropboxUpdatedAt',
              'webdavPath', 'webdavEtag', 'webdavSize', 'webdavUpdatedAt',
              'waveformStatus', 'chapters',
            ];
            for (const f of fields) {
              if (track[f] !== undefined) existing[f] = track[f];
            }
          }
          playlist.tracks[i] = existing;
        } else {
          map.set(track.id, track);
        }
      }
    }
    syncTracksFromActivePlaylist();
  }

  function serializeTrack(track) {
    return {
      id: track.id,
      name: track.name,
      userRenamed: !!track.userRenamed,
      fileName: track.fileName,
      artist: track.artist ?? null,
      album: track.album ?? null,
      isFavorite: !!track.isFavorite,
      duration: track.duration,
      updatedAt: track.updatedAt ?? null,
      rating: Number.isFinite(track.rating) ? track.rating : 0,
      normalizationGain: Number.isFinite(track.normalizationGain) ? track.normalizationGain : null,
      size: track.size ?? null,
      lastModified: track.lastModified ?? null,
      dropboxPath: track.dropboxPath ?? null,
      dropboxRev: track.dropboxRev ?? null,
      dropboxSize: track.dropboxSize ?? null,
      dropboxUpdatedAt: track.dropboxUpdatedAt ?? null,
      webdavPath: track.webdavPath ?? null,
      webdavEtag: track.webdavEtag ?? null,
      webdavSize: track.webdavSize ?? null,
      webdavUpdatedAt: track.webdavUpdatedAt ?? null,
      waveformStatus: track.waveformStatus ?? null,
      chapters: Array.isArray(track.chapters) ? track.chapters : null,
    };
  }

  function serializeTrackLocal(track) {
    return {
      id: track.id,
      name: track.name,
      userRenamed: !!track.userRenamed,
      fileName: track.fileName,
      artist: track.artist ?? null,
      album: track.album ?? null,
      isFavorite: !!track.isFavorite,
      duration: track.duration,
      updatedAt: track.updatedAt ?? null,
      rating: Number.isFinite(track.rating) ? track.rating : 0,
      normalizationGain: Number.isFinite(track.normalizationGain) ? track.normalizationGain : null,
      size: track.size ?? null,
      lastModified: track.lastModified ?? null,
      dropboxPath: track.dropboxPath ?? null,
      dropboxRev: track.dropboxRev ?? null,
      dropboxSize: track.dropboxSize ?? null,
      dropboxUpdatedAt: track.dropboxUpdatedAt ?? null,
      webdavPath: track.webdavPath ?? null,
      webdavEtag: track.webdavEtag ?? null,
      webdavSize: track.webdavSize ?? null,
      webdavUpdatedAt: track.webdavUpdatedAt ?? null,
      waveformStatus: track.waveformStatus ?? null,
      chapters: Array.isArray(track.chapters) ? track.chapters : null,
    };
  }

  function deserializeTrack(entry) {
    const normalizedFavorite = coerceDropboxBoolean(entry?.isFavorite);
    const normalizedRating = coerceDropboxNumber(entry?.rating);
    const normalizedGain = coerceDropboxNumber(entry?.normalizationGain);
    return {
      id: entry.id,
      name: entry.name,
      userRenamed: !!entry.userRenamed,
      fileName: entry.fileName ?? entry.name,
      artist: entry.artist || '',
      album: entry.album || '',
      isFavorite: normalizedFavorite !== null ? normalizedFavorite : false,
      url: null,
      duration: entry.duration ?? null,
      updatedAt: entry.updatedAt ?? null,
      rating: normalizedRating !== null ? normalizedRating : 0,
      normalizationGain: normalizedGain !== null ? normalizedGain : null,
      size: entry.size ?? null,
      lastModified: entry.lastModified ?? null,
      dropboxPath: entry.dropboxPath ?? null,
      dropboxRev: entry.dropboxRev ?? null,
      dropboxSize: entry.dropboxSize ?? null,
      dropboxUpdatedAt: entry.dropboxUpdatedAt ?? null,
      webdavPath: entry.webdavPath ?? null,
      webdavEtag: entry.webdavEtag ?? null,
      webdavSize: entry.webdavSize ?? null,
      webdavUpdatedAt: entry.webdavUpdatedAt ?? null,
      waveform: null,
      waveformStatus: entry.waveformStatus ?? null,
      chapters: Array.isArray(entry.chapters) ? entry.chapters : null,
      urlExpiresAt: 0,
      isRemote: Boolean(entry.dropboxPath || entry.webdavPath),
    };
  }

  return {
    ensureSharedTrackReferences,
    serializeTrack,
    serializeTrackLocal,
    deserializeTrack,
  };
}
