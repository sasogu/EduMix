// Reanudar la reproducción: guarda pista y posición para continuar donde se dejó.
export const RESUME_KEY = 'edumix-resume';
export const MIN_RESUME_SECONDS = 5;
export const END_MARGIN_SECONDS = 5;

export function isResumable(position, duration) {
  if (!Number.isFinite(position) || position < MIN_RESUME_SECONDS) return false;
  if (Number.isFinite(duration) && duration > 0 && position > duration - END_MARGIN_SECONDS) return false;
  return true;
}

export function saveResume(storage, { playlistId, trackId, position, duration }) {
  if (!storage || !playlistId || !trackId) return false;
  if (!isResumable(position, duration)) {
    clearResume(storage);
    return false;
  }
  try {
    storage.setItem(RESUME_KEY, JSON.stringify({
      playlistId,
      trackId,
      position: Math.floor(position),
      updatedAt: Date.now(),
    }));
    return true;
  } catch {
    return false;
  }
}

export function loadResume(storage) {
  try {
    const raw = storage?.getItem(RESUME_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || typeof data.playlistId !== 'string' || typeof data.trackId !== 'string') return null;
    if (!Number.isFinite(data.position) || data.position < 0) return null;
    return data;
  } catch {
    return null;
  }
}

export function clearResume(storage) {
  try { storage?.removeItem(RESUME_KEY); } catch {}
}

export function formatResumeTime(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}
