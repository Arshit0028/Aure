import { createContext } from 'react';
import { get, getWorkingPlant } from '../api/client.js';
import { cachedGet, liveGet } from '../api/sessionCache.js';

export const WorkspaceContext = createContext(null);
export const VerifiedPlant = createContext(null);

// Start the independent reads together. Consumers await only their own gates. A failed
// optional permission lookup cannot reject the identity or skip the fresh plant check.
export function prepareWorkspace() {
  const plant = getWorkingPlant();
  const started = Date.now();
  // Strict Mode can start the same boot twice. Share only a simultaneous
  // network read. Never use a stored plant assignment to open the workspace.
  const access = liveGet('/plant-access/me');
  const sales = cachedGet('/sales/whoami');
  const joining = cachedGet('/hr/me/onboarding', undefined, { silent: true });
  // Observe all rejections immediately, including for routes without an ERP plant gate.
  void Promise.all([access, sales, joining]).catch(() => {});
  let consumed = false;
  return {
    sales, joining,
    verify() {
      if (consumed || plant !== getWorkingPlant() || Date.now() - started > 30000) {
        return get('/plant-access/me', undefined, { silent: true });
      }
      return access;
    },
    consume() { consumed = true; },
  };
}
