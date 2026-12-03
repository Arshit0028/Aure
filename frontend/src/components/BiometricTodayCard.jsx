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
  return (
    <Link to="/hr/biometric" className="hr-card bio-today">
      <span className="bio-today__title"><Fingerprint size={15} /> Biometric today</span>
      <span><b>{t.punchedIn}</b> punched in of {t.people}</span>
      {t.missingOut > 0 && <span className="hr-warn-text">{t.missingOut} missing out-punch</span>}
      {t.halfDay > 0 && <span>{t.halfDay} half day</span>}
      {t.leave > 0 && <span>{t.leave} on leave</span>}
      <span className="hr-muted">synced {ago(d.lastHeartbeat)}</span>
    </Link>
  );
}
