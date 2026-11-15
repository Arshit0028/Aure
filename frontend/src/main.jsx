import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './index.css';

/* A tab opened before a new release still points at the old screen files, which the release
   replaced: the next screen it opens fails to load. Reload once onto the new release instead
   (at most once a minute, so a real outage still shows the "failed to load" screen). */
window.addEventListener('vite:preloadError', () => {
  try {
    const last = Number(sessionStorage.getItem('erp-release-reload') || 0);
    if (Date.now() - last < 60_000) return;
    sessionStorage.setItem('erp-release-reload', String(Date.now()));
  } catch {
    return;
  }
  window.location.reload();
});

/* The boot shell in index.html is what the browser paints first. Take it away the moment React
   has something of its own to show, so the two are never on screen together. */
const container = document.getElementById('root');
const boot = document.getElementById('boot');
if (boot) requestAnimationFrame(() => boot.remove());

createRoot(container).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
