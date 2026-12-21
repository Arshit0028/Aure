import { prepareWorkspace, WorkspaceContext } from './WorkspaceContext.jsx';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { get, post, setTokens, clearTokens, hasSession, baseURL } from '../api/client.js';
import { sendSealed } from '../lib/passwordSeal.js';
import push from '../lib/pushNotifications.js';
import { startRealtime } from '../api/realtime.js';
import { cachedGet } from '../api/sessionCache.js';

/**
 * Session, and the single source of truth for what this user may do.
 *
 * ── Why `can` grew ────────────────────────────────────────────────────────
 *
 * There were two permission vocabularies in the browser and two functions
 * checking them. `useAuth().can` matched against `user.permissions`, which holds
 * the native two-part keys — `sales.read`, `purchase.approve`. `useCan` in
 * components/sales/primitives.jsx matched against the granular three-part keys
 * the sales module uses — `sales.quotation.revise` — which it fetches from
 * /api/sales/whoami because only the server can resolve them.
 *
 * A screen that reached for the wrong one failed silently and in the worse
 * direction: `can('sales.quotation.send')` through the auth context is a lookup
 * for a key that is never in that set, so it returns false for every user
 * including an administrator, and the button is gone. Nothing logs. The report
 * is "the send button disappeared", months later.
 *
 * So `can` now answers both vocabularies. Native keys come from the session;
 * granular sales keys come from whoami and are merged in when it resolves. A
 * screen no longer has to know which kind of key it is holding, because that
 * distinction was never one a screen should have had to care about.
 *
 * ── What this is not ──────────────────────────────────────────────────────
 *
 * It is not enforcement. Every check here has a server-side twin, and the server
 * is the one that decides. This exists so people are not shown doors that will
 * not open for them.
 */

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [workspace, setWorkspace] = useState(null);
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(hasSession());
  /** Granular sales keys, resolved server-side. Empty until whoami answers. */
  const [salesKeys, setSalesKeys] = useState(null);

  /* Round 102: true while the server cannot be reached to confirm the session (it may be waking up). */
  const [reconnecting, setReconnecting] = useState(false);
  const retry = useRef(null);

  /*
   * Who is signed in. Only a refusal of the session (401 — the API client has already tried to
   * renew it) signs the person out. A server that does not answer — waking from sleep, being
   * redeployed, a dropped connection — used to sign them out too, on every page load that met it.
   * Now the session is kept and the check is retried (2, 4, 8, 15 s …) while the screen says so.
   */
  const loadMe = useCallback(async (attempt = 0) => {
    clearTimeout(retry.current);
    if (!hasSession()) { setLoading(false); setReconnecting(false); return; }
    try {
      const identity = cachedGet('/auth/me', undefined, { silent: true });
      const pending = prepareWorkspace();
      const { data } = await identity;
      if (!hasSession()) return;
      setWorkspace(pending);
      setUser(data);
      setReconnecting(false);
      setLoading(false);
    } catch (err) {
      if (err?.status === 401 || !hasSession()) {
        clearTokens();
        setUser(null);
        setReconnecting(false);
        setLoading(false);
        return;
      }
      setReconnecting(true);
      retry.current = setTimeout(() => loadMe(attempt + 1), Math.min(15_000, 2_000 * 2 ** attempt));
    }
  }, []);

  useEffect(() => { loadMe(); return () => clearTimeout(retry.current); }, [loadMe]);
  /* Live updates for the signed-in person (reconnects itself on token changes). */
  useEffect(() => { if (user) startRealtime(); }, [user]);

  /*
   * The granular keys, fetched once per signed-in session.
   *
   * A failure is deliberately not fatal and deliberately not silent-deny: if the
   * endpoint is unreachable the module falls back to showing the action and
   * letting the API refuse it. A user who clicks and gets a clear 403 is in a
   * better position than one staring at a screen with no buttons on it.
   */
  useEffect(() => {
    if (!user) { setSalesKeys(null); return; }
    let cancelled = false;

    (workspace?.sales || cachedGet('/sales/whoami'))
      .then(({ data }) => { if (!cancelled) setSalesKeys(new Set(data?.salesPermissions || [])); })
      .catch(() => { if (!cancelled) setSalesKeys('unavailable'); });

    return () => { cancelled = true; };
  }, [user?.id, user?._id, workspace]);

  useEffect(() => {
    const onSignedOut = () => { setLoading(false); setWorkspace(null); setUser(null); setSalesKeys(null); };
    window.addEventListener('ferp:signed-out', onSignedOut);
    return () => window.removeEventListener('ferp:signed-out', onSignedOut);
  }, []);

  const signIn = useCallback(async (email, password) => {
    /* Signing in is not "saving" anything: no success toast. The password goes sealed, never as itself (lib/passwordSeal.js). */
    const { data } = await sendSealed({ password }, 'login', (secret) => post('/auth/login', { email, ...secret }, { silent: true }), { base: baseURL });
    setTokens({ accessToken: data.accessToken, refreshToken: data.refreshToken });
    setWorkspace(prepareWorkspace());
    setUser(data.user);
    /* Inside the app, file this phone against the person who just signed in.
       A no-op on the web, and it never blocks the sign-in that it follows. */
    push.start().catch(() => {});
    return data.user;
  }, []);

  /* Round 119: the one-time ticket Google's answer produced, with this tab's own value for that sign-in. */
  const signInWithGoogle = useCallback(async (ticket, client) => {
    const { data } = await post('/auth/google/finish', { ticket, client }, { silent: true });
    setTokens({ accessToken: data.accessToken, refreshToken: data.refreshToken });
    setWorkspace(prepareWorkspace());
    setUser(data.user);
    push.start().catch(() => {});
    return data.user;
  }, []);

  const signOut = useCallback(async () => {
    /* Before the token goes: a phone left registered would keep buzzing for
       someone who has signed out of it. */
    await push.stop().catch(() => {});
    try { await post('/auth/logout', undefined, { silent: true }); } catch { /* the token may already be gone */ }
    clearTokens();
    setWorkspace(null);
    setUser(null);
    setSalesKeys(null);
  }, []);

  const value = useMemo(() => {
    const native = new Set(user?.permissions || []);
    const granular = salesKeys instanceof Set ? salesKeys : null;
    const whoamiFailed = salesKeys === 'unavailable';

    /** Three parts means a granular sales key; two means a native one. */
    const isGranular = (key) => String(key).split('.').length > 2;

    const holds = (key) => {
      if (native.has(key)) return true;
      if (!isGranular(key)) return false;
      if (granular) return granular.has(key) || granular.has('sales.admin');
      // whoami has not answered yet, or could not. Show it; the API decides.
      return whoamiFailed || salesKeys === null ? true : false;
    };

    return {
      user,
      loading,
      reconnecting,
      signIn,
      signInWithGoogle,
      signOut,
      /** Patch the signed-in person's own fields after a change on My profile (e.g. the photo). */
      updateUser: (patch) => setUser((u) => (u ? { ...u, ...patch } : u)),
      /** Any-of, matching the server's `guard()`. */
      can: (...needed) => needed.some(holds),
      /** All-of, matching the server's `guardAll()`. */
      canAll: (...needed) => needed.length > 0 && needed.every(holds),
      /** True once every permission source has answered. Route guards wait for it. */
      ready: Boolean(user) && salesKeys !== null,
      roleCodes: user?.roleCodes || [],
      permissions: native
    };
  }, [user, loading, reconnecting, salesKeys, signIn, signInWithGoogle, signOut]);

  return <AuthContext.Provider value={value}>
    <WorkspaceContext.Provider value={workspace}>{children}</WorkspaceContext.Provider>
  </AuthContext.Provider>;
}

export const useAuth = () => useContext(AuthContext);
