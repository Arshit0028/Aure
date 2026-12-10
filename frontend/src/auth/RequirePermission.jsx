import { useMemo } from 'react';
import { useLocation, Link } from 'react-router-dom';
import { ShieldOff } from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { MODULES } from '../config/modules.jsx';

/**
 * Route-level authorization.
 *
 * Until now `Protected` checked one thing — that a user object exists. Every
 * screen in the application was reachable by typing its URL, including
 * /admin/users and the finance journals. The server refuses the data, so this is
 * not a breach; what it is, is a storekeeper landing on an admin screen that
 * renders empty tables and a row of red toasts, and reasonably concluding the
 * system is broken.
 *
 * ── Where the rules come from ─────────────────────────────────────────────
 *
 * Nowhere new. `config/modules.jsx` already carries a `perm` on every nav item
 * and a `visibleWith` on every module — that is what builds the sidebar. This
 * reads the same structure and turns it into a path → permission index.
 *
 * That matters more than the guard itself. A separate route-permission table
 * would be a second list to maintain, and the second list is always the one that
 * drifts: someone adds a screen, adds it to the sidebar, and the route table
 * still says nothing, so the guard passes everyone. Deriving it means a screen
 * that is hidden from the rail is also refused at the URL, automatically, and
 * the failure mode of forgetting is a screen nobody can navigate to rather than
 * a screen everybody can reach.
 *
 * ── Matching ──────────────────────────────────────────────────────────────
 *
 * Longest prefix wins, so /sales/quotations/new inherits from
 * /sales/quotations rather than from /sales. A path with no entry is allowed —
 * this closes the doors the nav knows about and does not invent rules for the
 * ones it does not.
 */

/** Flattens MODULES into [path, permissions[]] pairs, longest path first. */
function buildIndex() {
  const rules = [];

  for (const mod of MODULES) {
    for (const section of mod.sections || []) {
      for (const item of section.items || []) {
        if (!item.to || !item.perm) continue;
        /* A screen listed in two modules (costing requests: Sales raises them, Design works them)
           opens with either module's permission — not just the first one listed. */
        const same = rules.find((r) => r.path === item.to);
        if (same) same.any = [...new Set([...same.any, ...[].concat(item.perm)])];
        else rules.push({ path: item.to, any: [].concat(item.perm) });
      }
    }
    /*
     * A module's own landing path falls back to `visibleWith` — the permissions
     * that make the module appear in the rail at all. Without this, /workflow
     * itself is unguarded while every screen inside it is guarded, which is the
     * exact gap somebody would find by deleting a path segment.
     */
    if (mod.home && mod.visibleWith?.length && !rules.some((r) => r.path === mod.home)) {
      rules.push({ path: mod.home, any: [...mod.visibleWith] });
    }
  }

  return rules.sort((a, b) => b.path.length - a.path.length);
}

const INDEX = buildIndex();

const matches = (pathname, rulePath) =>
  pathname === rulePath || pathname.startsWith(rulePath.endsWith('/') ? rulePath : `${rulePath}/`);

export function permissionsFor(pathname) {
  const rule = INDEX.find((r) => r.path !== '/' && matches(pathname, r.path));
  return rule ? rule.any : null;
}

export function Refused({ needed }) {
  return (
    <div className="refusal">
      <div className="card refusal__card">
        <div className="card__body">
          <span className="refusal__mark">
            <ShieldOff size={20} aria-hidden="true" />
          </span>
          <h1>This screen belongs to another desk</h1>
          <p>
            Nothing has gone wrong. This part of the plant is not part of your role,
            so there is nothing here for you to act on.
          </p>
          <p>If you need it, an administrator can add it on the Access screen.</p>
          <p className="refusal__keys">
            Opens with <code className="mono-xs">{needed.join(needed.length > 1 ? " or " : "")}</code>
          </p>
          <Link className="btn btn--primary" to="/" style={{ marginTop: 14 }}>
            Back to your dashboard
          </Link>
        </div>
      </div>
    </div>
  );
}

/**
 * Wraps the routed area. `fallback` is what renders while permissions resolve —
 * pass the same boot skeleton the rest of the shell uses so the page does not
 * flash a refusal at a user who is in fact allowed.
 */
export default function RequirePermission({ children, fallback = null }) {
  const { can, ready, user } = useAuth();
  const { pathname } = useLocation();

  const needed = useMemo(() => permissionsFor(pathname), [pathname]);

  if (!needed) return children;
  /*
   * Granular sales keys arrive on a second request. Rendering the refusal before
   * it lands would show "not part of your role" to a salesperson for a beat, on
   * every navigation, which is worse than a moment of skeleton.
   */
  if (user && !ready) return fallback;
  if (can(...needed)) return children;

  return <Refused needed={needed} />;
}
