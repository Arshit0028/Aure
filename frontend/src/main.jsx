import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './index.css';

/* Do not reload on vite:preloadError: speculative route prefetches can fail
   while an employee is editing another document. The active route boundary
   offers a deliberate retry instead, so no unsaved work is discarded by a
   background download. */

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
