import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { I18nProvider, initLocale } from './i18n';
import { initTheme, initUiStyle } from './utils/theme';
import { initUiPalettes } from './utils/theme-palette';
import './styles/tokens.css';
import './styles/app.css';
import './styles/phase1-ux-features.css';
import './styles/phase2b-orgs.css';
import './styles/theme-swiss.css';
import './styles/theme-neumorphic.css';
import './styles/theme-cyber.css';

initTheme();
initUiStyle();
initUiPalettes();
initLocale();

/**
 * After a rebuild the hashed lazy chunks change. An already-open tab still
 * references the old chunk names and the SPA fallback returns index.html for
 * them, which makes dynamic imports fail and leaves the page blank. Reload
 * once to pick up the new build, with a short guard against reload loops.
 */
const CHUNK_RELOAD_KEY = 'flash-studio:chunk-reload-at';

function isChunkLoadFailure(reason: unknown): boolean {
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === 'string'
        ? reason
        : '';
  return /dynamically imported module|Importing a module script failed|preloadError/i.test(
    message,
  );
}

function reloadForFreshBuild(): boolean {
  try {
    const last = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) ?? 0);
    if (Number.isFinite(last) && Date.now() - last < 10_000) return false;
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
  } catch {
    // sessionStorage can be unavailable; the reload still repairs the tab.
  }
  window.location.reload();
  return true;
}

window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  reloadForFreshBuild();
});

window.addEventListener('unhandledrejection', (event) => {
  if (!isChunkLoadFailure(event.reason)) return;
  event.preventDefault();
  reloadForFreshBuild();
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <I18nProvider>
      <App />
    </I18nProvider>
  </StrictMode>,
);
