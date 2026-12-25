/**
 * Query-aware active link and breadcrumb matching for ModuleShell.
 *
 * Keeps standard pathname matching 100% identical for routes without query strings
 * while allowing sibling sidebar links on the same route (e.g. /sop, /sop?tab=prod,
 * /sop?tab=supervisor) to highlight accurately without conflicting.
 */

function parseTo(to) {
  const [rawPath = "/", rawQuery = ""] = String(to || "/").split("?");
  const path = rawPath.replace(/\/+$/, "") || "/";
  return { path, params: rawQuery ? new URLSearchParams(rawQuery) : null };
}

function normPath(pathname) {
  return String(pathname || "/").split("?")[0].replace(/\/+$/, "") || "/";
}

/** True when a navigation item matches the current location pathname and query string. */
export function isNavItemActive(item, pathname, search = "", siblingItems = []) {
  const currentPath = normPath(pathname);
  const { path, params } = parseTo(item.to);

  if (params) {
    if (currentPath !== path) return false;
    const currentParams = new URLSearchParams(search || "");
    for (const [k, v] of params.entries()) {
      if (currentParams.get(k) !== v) return false;
    }
    return true;
  }

  const pathMatch = item.end
    ? currentPath === path
    : path === "/"
      ? currentPath === "/"
      : currentPath === path || currentPath.startsWith(`${path}/`);
  if (!pathMatch) return false;

  // If a sibling item with the same base path matches explicit query params on this URL,
  // defer active highlight to that more specific sibling instead of highlighting both.
  if (search && siblingItems.length) {
    const currentParams = new URLSearchParams(search);
    for (const sib of siblingItems) {
      if (sib === item || !sib?.to || !String(sib.to).includes("?")) continue;
      const parsed = parseTo(sib.to);
      if (parsed.path !== path || !parsed.params) continue;
      let allMatch = true;
      for (const [k, v] of parsed.params.entries()) {
        if (currentParams.get(k) !== v) { allMatch = false; break; }
      }
      if (allMatch) return false;
    }
  }
  return true;
}

/** Computes [Module Label, Active Screen Label] breadcrumbs for the Topbar. */
export function activeCrumbs(module, pathname, search = "") {
  const items = (module?.sections || []).flatMap((s) => s.items || []);
  const matched = items
    .filter((i) => isNavItemActive(i, pathname, search, items))
    .sort((a, b) => {
      const aQ = String(a.to).includes("?") ? 1 : 0;
      const bQ = String(b.to).includes("?") ? 1 : 0;
      if (bQ !== aQ) return bQ - aQ;
      return String(b.to).length - String(a.to).length;
    })[0];
  return matched ? [module.label, matched.label] : [module.label];
}
