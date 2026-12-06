// Utilidades de nombres/títulos de pista: limpieza, reparación de mojibake y título mostrado.

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) {
    return '';
  }
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60)
    .toString()
    .padStart(2, '0');
  return `${mins}:${secs}`;
}

// Normaliza el título mostrado: quita carpetas, extensión y reemplaza '_' por espacios
export function getCleanTrackName(track) {
  if (!track) return '';
  // Si el usuario renombró la pista, respetar su nombre por encima de fileName/ID3
  if (track.userRenamed && track.name) {
    let s = String(track.name);
    s = repairMojibake(s);
    s = applySpanishHeuristics(s);
    s = s.split(/[/\\]/).pop();
    s = s.replace(/\.(mp3|m4a|aac|flac|wav|ogg|opus|oga|aiff|alac)$/i, '');
    s = s.replace(/_/g, ' ');
    s = s.replace(/\s+/g, ' ').trim();
    return s;
  }
  const raw = pickBestRawName(track);
  if (!raw) return '';
  let s = repairMojibake(raw);
  s = applySpanishHeuristics(s);
  // quitar ruta si la hubiera
  s = s.split(/[/\\]/).pop();
  // quitar extensión común de audio
  s = s.replace(/\.(mp3|m4a|aac|flac|wav|ogg|opus|oga|aiff|alac)$/i, '');
  // reemplazar guiones bajos por espacios
  s = s.replace(/_/g, ' ');
  // colapsar espacios múltiples y trim
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

export function getTrackArtist(track) {
  if (!track || !track.artist) return '';
  try {
    const fixed = applySpanishHeuristics(repairMojibake(String(track.artist)));
    return fixed.trim();
  } catch {
    return String(track.artist).trim();
  }
}

export function trackTitleAlreadyPrefixed(title, artist) {
  if (!title || !artist) return false;
  const t = title.toLowerCase();
  const a = artist.toLowerCase();
  if (t === a) return true;
  const separators = [' -', ' –', ' —', ' ·', ':', ' – ', ' — ', ' · '];
  return separators.some(sep => t.startsWith(`${a}${sep}`));
}

export function getTrackDisplayTitle(track) {
  const title = getCleanTrackName(track);
  const artist = getTrackArtist(track);
  if (artist && title) {
    if (trackTitleAlreadyPrefixed(title, artist)) {
      return title;
    }
    return `${artist} — ${title}`;
  }
  if (title) return title;
  return artist;
}

export function appendFavoriteIndicator(element, track) {
  if (!element || !track?.isFavorite) return;
  const badge = document.createElement('span');
  badge.className = 'favorite-indicator';
  badge.textContent = '❤️';
  badge.setAttribute('aria-label', 'Favorita');
  badge.setAttribute('role', 'img');
  element.append(' ');
  element.append(badge);
}

export function maybeInferArtistFromName(track) {
  if (!track || track.artist) return false;
  const sources = [];
  if (track.name) sources.push({ value: track.name, kind: 'name' });
  if (track.fileName && track.fileName !== track.name) sources.push({ value: track.fileName, kind: 'file' });
  if (track.dropboxPath) {
    const base = String(track.dropboxPath).split('/').pop();
    if (base) sources.push({ value: base, kind: 'dropbox' });
  }
  for (const source of sources) {
    if (!source?.value) continue;
    let raw = String(source.value);
    raw = raw.replace(/^[\\/]+/, '');
    raw = raw.split(/[/\\]/).pop();
    raw = raw.replace(/\.(mp3|m4a|aac|flac|wav|ogg|opus|oga|aiff|alac)$/i, '');
    raw = applySpanishHeuristics(repairMojibake(raw)).trim();
    if (!raw) continue;
    const match = raw.match(/^(.{2,80}?)\s*[-–—]\s*(.+)$/);
    if (!match) continue;
    const candidateArtist = match[1].trim();
    const candidateTitle = match[2].trim();
    if (!candidateArtist || !candidateTitle) {
      continue;
    }
    if (/^\d{1,3}$/.test(candidateArtist)) {
      continue;
    }
    track.artist = candidateArtist;
    if (!track.userRenamed && source.kind === 'name' && candidateTitle.length) {
      track.name = candidateTitle;
    }
    return true;
  }
  return false;
}

export function isNameMojibake(str) {
  return /[ÂÃ�]/.test(String(str || ''));
}

export function nameQualityScore(str) {
  if (!str) return -Infinity;
  const s = String(str);
  let score = 0;
  const rep = (s.match(/�/g) || []).length;
  const moj = (s.match(/[ÂÃ]/g) || []).length;
  score -= rep * 100;
  score -= moj * 10;
  if (/[ñáéíóúüÑÁÉÍÓÚÜ]/.test(s)) score += 2;
  // prefer strings without path separators
  if (/[\/]/.test(s)) score -= 1;
  return score;
}

export function pickBestRawName(track) {
  const candidates = [];
  // provided name
  if (track.name) candidates.push(String(track.name));
  // file name
  if (track.fileName) candidates.push(String(track.fileName));
  // dropbox path basename
  if (track.dropboxPath) {
    const base = String(track.dropboxPath).split('/').pop();
    if (base) candidates.push(base);
  }
  if (!candidates.length) return '';
  // choose highest score after tentative repair
  let best = candidates[0];
  let bestScore = nameQualityScore(repairMojibake(best));
  for (let i = 1; i < candidates.length; i += 1) {
    const cand = candidates[i];
    const score = nameQualityScore(repairMojibake(cand));
    if (score > bestScore) {
      best = cand;
      bestScore = score;
    }
  }
  return best;
}

// Intenta reparar mojibake común (UTF-8 interpretado como Latin-1)
export function repairMojibake(str) {
  try {
    if (!str) return str;
    const hasArtifacts = /[ÂÃ�]/.test(str);
    if (!hasArtifacts) return str;
    const fixed = decodeURIComponent(escape(str));
    // Elegir si reduce caracteres problemáticos
    const score = s => (s.match(/[ÂÃ�]/g) || []).length;
    return score(fixed) <= score(str) ? fixed : str;
  } catch {
    return str;
  }
}

// Heurísticas en español para recuperar acentos/ñ cuando hay '�'
export function applySpanishHeuristics(str) {
  if (!str) return str;
  let s = String(str);
  // i�n -> ión (y mayúsculas)
  s = s.replace(/i�n/g, 'ión');
  s = s.replace(/I�N/g, 'IÓN');
  // a�n -> aún; e�n -> eón
  s = s.replace(/a�n/g, 'aún');
  s = s.replace(/A�N/g, 'AÚN');
  s = s.replace(/e�n/g, 'eón');
  s = s.replace(/E�N/g, 'EÓN');
  // '�' entre vocales => ñ (Señor, año, niño, mañana, baño, cañón, etc.)
  s = s.replace(/([AEIOUÁÉÍÓÚaeiouáéíóú])�([AEIOUÁÉÍÓÚaeiouáéíóú])/g, (m, a, b) => {
    const isUpper = a === a.toUpperCase() && b === b.toUpperCase();
    return a + (isUpper ? 'Ñ' : 'ñ') + b;
  });
  // Inicio de palabra: "�" + vocal -> Ñ + vocal (DJ �aco -> DJ Ñaco)
  s = s.replace(/(^|[\s\-\(\[])+�([aeiouáéíóú])/g, (m, pre, v) => (pre || '') + 'Ñ' + v);
  s = s.replace(/(^|[\s\-\(\[])+�([AEIOUÁÉÍÓÚ])/g, (m, pre, v) => (pre || '') + 'Ñ' + v);
  // Final de palabra: estimar vocal acentuada a partir de la última vocal previa (Decid� -> Decidí)
  s = s.replace(/([A-Za-zÁÉÍÓÚáéíóú]+)�\b/g, (m, word) => {
    const lastVowel = (word.match(/[AaEeIiOoUuÁÉÍÓÚáéíóú](?!.*[AaEeIiOoUuÁÉÍÓÚáéíóú])/))?.[0] || '';
    const accented = accentLike(lastVowel || 'i');
    return word + accented;
  });
  return s;
}

export function accentLike(ch) {
  const map = {
    'a': 'á', 'e': 'é', 'i': 'í', 'o': 'ó', 'u': 'ú',
    'A': 'Á', 'E': 'É', 'I': 'Í', 'O': 'Ó', 'U': 'Ú',
    'á': 'á', 'é': 'é', 'í': 'í', 'ó': 'ó', 'ú': 'ú',
    'Á': 'Á', 'É': 'É', 'Í': 'Í', 'Ó': 'Ó', 'Ú': 'Ú',
  };
  return map[ch] || 'í';
}
