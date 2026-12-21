import { Suspense, useLayoutEffect, useRef } from "react";
import { Outlet, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { ArrowLeft } from "lucide-react";
import RequirePermission from "../../auth/RequirePermission.jsx";
import "./designSurface.css";

// Keep the originating list and each parent record mounted. Only existing
// detail routes are eligible. Editors, exports and external links keep their URLs.
const record = /^\/(design\/(?:orders|inquiries|library|packages)|engineering\/packages(?:\/order)?|costing\/(?:requests|work-orders|inquiries)|production\/(?:boms|work-orders)|o2c\/orders)\/[a-f\d]{24}(?:\/revisions)?$/i;

export default function DesignSurface({ screens }) {
  const location = useLocation();
  const navigate = useNavigate();
  const trail = location.state?.designTrail || [];
  const current = trail.at(-1)?.path;
  const backLinks = {
    "/design/inquiries": "/design/workspace",
    "/design/library": "/design/library",
    "/engineering/packages": "/engineering/packages",
    "/costing/inquiries": "/costing/inquiries",
    "/costing/requests": "/costing/requests",
  };
  const depth = trail.length;
  const previous = useRef(depth);
  const triggers = useRef([]);
  const top = useRef(null);
  const busy = useRef(false);

  useLayoutEffect(() => {
    busy.current = false;
    if (previous.current > depth) {
      const el = triggers.current[depth];
      if (el?.isConnected) {
        el.focus({ preventScroll: true });
        el.scrollIntoView({ block: "center" });
      }
    } else if (depth) {
      top.current?.focus({ preventScroll: true });
      top.current?.scrollIntoView({ block: "start" });
    }
    previous.current = depth;
  }, [location.key, depth]);

  function follow(event) {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const anchor = event.target.closest?.("a[href]");
    if (!anchor || !event.currentTarget.contains(anchor) || anchor.target || anchor.hasAttribute("download")) return;
    const url = new URL(anchor.href);
    if (url.origin !== window.location.origin || url.hash || url.search) return;
    const path = url.pathname;
    if (current && backLinks[current.slice(0, current.lastIndexOf("/"))] === path) {
      event.preventDefault();
      event.stopPropagation();
      navigate(-1);
      return;
    }
    if (!record.test(path)) return;
    if (path.endsWith("/revisions") && !path.startsWith("/production/boms/")) return;
    const existing = [location.pathname, ...trail.map(t => t.path)].indexOf(path);
    event.preventDefault();
    event.stopPropagation();
    if (busy.current || existing === depth) return;
    busy.current = true;
    if (existing >= 0) return navigate(existing - depth);
    triggers.current[depth] = anchor;
    const entry = { path, section: anchor.dataset.section || null };
    navigate(location.pathname + location.search + location.hash, {
      state: { ...location.state, designTrail: [...trail, entry] },
      preventScrollReset: true,
    });
  }

  return <div className="design-surface" onClickCapture={follow}>
    <div hidden={depth !== 0}><Outlet /></div>
    {trail.map(({ path, section }, i) => (
      <div hidden={i + 1 !== depth} key={path}>
        <div className="design-return" ref={i + 1 === depth ? top : null} tabIndex={-1}>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => navigate(-1)}>
            <ArrowLeft size={15} /> {i ? "Back to previous task" : "Back to list"}
          </button>
          <a href={path} target="_blank" rel="noopener noreferrer">Open in new tab</a>
        </div>
        <Suspense fallback={<p role="status">Opening record…</p>}>
          <Routes location={{ pathname: path, state: { designSection: section, inDesk: true } }}>
            {Object.entries(screens).map(([route, element]) =>
              <Route key={route} path={route} element={<RequirePermission fallback={<p role="status">Checking access…</p>}>{element}</RequirePermission>} />
            )}
          </Routes>
        </Suspense>
      </div>
    ))}
  </div>;
}
