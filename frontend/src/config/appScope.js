/**
 * Which part of the ERP this build is.
 *
 * The web app ships the whole ERP. The Android app ships one module, because a salesperson on a
 * phone should open to their orders, not to a plant dashboard with eleven modules they cannot use.
 * Set at build time, so the shipped bundle really is that module rather than the full ERP with the
 * rest hidden behind a menu:
 *
 *   VITE_APP_SCOPE=sales npm run build        the Sales app (what the APK wraps)
 *   npm run build                             the full ERP (unchanged, this is the default)
 *
 * Permissions still decide what a person may actually do — this only decides what the build offers.
 * A scoped build is not a security boundary: the server refuses anything the signed-in role may not
 * do, exactly as it does on the web.
 */

export const APP_SCOPE = String(import.meta.env.VITE_APP_SCOPE || 'full').trim().toLowerCase();
export const IS_SCOPED = APP_SCOPE !== 'full';

/** Module labels (as config/modules.jsx names them) each scope keeps. */
const SCOPES = {
  sales: ['Sales'],
};

/** Where a scoped build lands after sign-in, instead of the all-module dashboard. */
const HOMES = {
  sales: '/sales/orders',
};

export const SCOPE_MODULES = SCOPES[APP_SCOPE] || null;
export const SCOPE_HOME = HOMES[APP_SCOPE] || null;

/** True when this build offers the module. Always true for the full ERP. */
export const inScope = (label) => !SCOPE_MODULES || SCOPE_MODULES.includes(label);

export default { APP_SCOPE, IS_SCOPED, SCOPE_MODULES, SCOPE_HOME, inScope };
