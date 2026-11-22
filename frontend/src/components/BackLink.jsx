import { ArrowLeft } from "lucide-react";
import { useLocation, useNavigate } from "react-router-dom";

/**
 * The way back off a detail screen.
 *
 * Fourteen of the twenty-one detail screens had none. On a desktop that is an
 * annoyance — the browser's own back button is there. Inside the Android app
 * there is no browser chrome at all, so opening a sales order was a dead end:
 * the only way out was the hardware back button, which on a single-page app
 * lands wherever the history happens to point, or the hamburger menu.
 *
 * `to` is a fallback, not the destination. Going back should return you to the
 * list you came from, with its filters and scroll position, so history wins
 * when there is any. `to` is for the cases where there is none — a link
 * someone sent you, a notification tapped from the lock screen, a reload.
 *
 * `idx > 0` is how we know the history is ours: React Router counts entries it
 * created, so a fresh tab opened straight onto this URL has idx 0 and gets the
 * list instead of being thrown out of the app.
 */
export default function BackLink({ to, label = "Back", className = "" }) {
  const navigate = useNavigate();
  const location = useLocation();
  const hasHistory = (location.key && location.key !== "default") || (window.history.state?.idx ?? 0) > 0;

  return (
    <button
      type="button"
      className={`btn btn-ghost btn-sm backlink ${className}`.trim()}
      onClick={() => (hasHistory ? navigate(-1) : navigate(to || "/"))}
    >
      <ArrowLeft size={15} aria-hidden="true" /> {label}
    </button>
  );
}
