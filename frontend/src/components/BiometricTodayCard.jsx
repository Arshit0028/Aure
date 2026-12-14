import { Link } from "react-router-dom";
import { Fingerprint } from "lucide-react";
import { useResource } from "../api/hooks.js";
import { useAuth } from "../context/AuthContext.jsx";
import "../styles/biometric.css";

/* Round 119 — kept out of the biometric page so the HR dashboard does not load it. */
const ago = (d) => {
  if (!d) return "never";
  const s = Math.max(0, (Date.now() - new Date(d)) / 1000);
  return s < 90 ? "just now" : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 172800 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`;
};

/** The HR dashboard's card: today's punches in one line. */
export default function BiometricTodayCard() {
  const { can } = useAuth();
  const { data: d } = useResource(can("hr.read") ? "/hr/biometric/today" : null, undefined, { live: true });
  if (!d?.configured || !d.totals) return null;
  const t = d.totals;
  const heartbeat = d.lastHeartbeat ? Date.parse(d.lastHeartbeat) : NaN;
  const stale = !Number.isFinite(heartbeat) || Date.now() - heartbeat > 30 * 60 * 1000;
  return (
    <Link to="/hr/biometric" className="hr-card bio-today">
      <span className="bio-today__title"><Fingerprint size={18} /> Biometric today · active OnTime employees</span>
      <span className="bio-today__metrics"><span className="bio-today__metric"><b>{t.punchedIn} / {t.people}</b><small>Punched in</small></span><span className="bio-today__metric"><b>{d.ontimeDay ? t.present : "—"}</b><small>OnTime present</small></span><span className="bio-today__metric"><b>{d.ontimeDay ? t.absent : "—"}</b><small>OnTime absent</small></span><span className="bio-today__metric"><b>{t.missingOut}</b><small>No out-punch yet</small></span><span className="bio-today__metric"><b>{d.ontimeDay ? `${t.halfDay} / ${t.leave}` : "—"}</b><small>Half day / leave</small></span></span>
      <span className={stale ? "hr-warn-text" : "hr-muted"}>{stale ? "Sync delayed · " : ""}Synced {ago(d.lastHeartbeat)} · View register ›</span>
    </Link>
  );
}
