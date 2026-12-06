// Temporizador de sueño: baja el volumen durante `fadeMs` y detiene la reproducción.
export function createSleepTimer({
  fadeMs = 10000,
  onFadeStart = () => {},
  onFinish = () => {},
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = id => clearTimeout(id),
} = {}) {
  let fadeId = null;
  let finishId = null;
  let deadline = null;
  let fading = false;

  function clearAll() {
    if (fadeId !== null) clearTimer(fadeId);
    if (finishId !== null) clearTimer(finishId);
    fadeId = null;
    finishId = null;
  }

  function cancel() {
    const wasFading = fading;
    clearAll();
    deadline = null;
    fading = false;
    return wasFading;
  }

  function start(totalMs) {
    cancel();
    const total = Number(totalMs);
    if (!Number.isFinite(total) || total <= 0) return false;
    deadline = now() + total;
    const fadeDelay = Math.max(0, total - fadeMs);
    fadeId = setTimer(() => {
      fadeId = null;
      fading = true;
      onFadeStart(Math.min(fadeMs, total));
    }, fadeDelay);
    finishId = setTimer(() => {
      finishId = null;
      deadline = null;
      fading = false;
      onFinish();
    }, total);
    return true;
  }

  return {
    start,
    cancel,
    isActive: () => deadline !== null,
    isFading: () => fading,
    remainingMs: () => (deadline === null ? 0 : Math.max(0, deadline - now())),
  };
}

export function formatRemaining(ms) {
  const minutes = Math.ceil(Math.max(0, ms) / 60000);
  return `${minutes} min`;
}
