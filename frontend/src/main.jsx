import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './index.css';

/* Do not reload on vite:preloadError: speculative route prefetches can fail
   while an employee is editing another document. The active route boundary
   offers a deliberate retry instead, so no unsaved work is discarded by a
   background download. */

// createRoot replaces the inline shell atomically on its first commit.
const container = document.getElementById('root');

createRoot(container).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
