// Tema claro/oscuro con persistencia en localStorage.
function applyTheme(theme) {
  const root = document.documentElement;
  if (theme === 'dark') {
    root.setAttribute('data-theme', 'dark');
  } else if (theme === 'light') {
    root.setAttribute('data-theme', 'light');
  } else {
    root.removeAttribute('data-theme');
  }
}

function getSystemPrefersDark() {
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export function initTheme({ toggle, storageKey }) {
  function setToggleUI(isDark) {
    if (!toggle) return;
    toggle.setAttribute('aria-pressed', String(isDark));
    toggle.textContent = isDark ? '🌙' : '🌞';
    toggle.title = isDark ? 'Tema oscuro' : 'Tema claro';
  }

  try {
    const saved = localStorage.getItem(storageKey);
    const theme = (saved === 'dark' || saved === 'light') ? saved : null;
    applyTheme(theme);
    setToggleUI(theme ? theme === 'dark' : getSystemPrefersDark());
  } catch {}

  toggle?.addEventListener('click', () => {
    const isDark = toggle.getAttribute('aria-pressed') === 'true';
    const next = isDark ? 'light' : 'dark';
    applyTheme(next);
    setToggleUI(!isDark);
    try { localStorage.setItem(storageKey, next); } catch {}
  });
}
