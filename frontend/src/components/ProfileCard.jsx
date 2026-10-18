import { Link } from "react-router-dom";
import { Building2, Mail } from "lucide-react";
import UserAvatar from "./UserAvatar.jsx";
import { useAuth } from "../context/AuthContext.jsx";
import { usePlantAccess, plantLabel } from "./PlantSwitcher.jsx";
import "../styles/myspace.css";

/**
 * The signed-in person, at the top of a dashboard: photo, name, role, plant and sign-in.
 * Reads only what the session already holds (/auth/me and /plant-access/me, both cached),
 * so it adds no request to the page.
 */
export default function ProfileCard() {
  const { user } = useAuth();
  const plants = usePlantAccess();
  if (!user) return null;
  const roles = (user.roles || []).map((r) => r.name || r.code).filter(Boolean);
  const plant = plantLabel(plants);
  /* /auth/me carries the department populated ({ name }) or as a bare id — only a name is shown. */
  const dept = typeof user.department === "object" ? user.department?.name : null;
  return (
    <section className="ms-card ms-profile" aria-label="My profile">
      <Link to="/profile" className="ms-profile__photo" aria-label="Open my profile">
        <UserAvatar url={user.avatarUrl} name={user.name} title="" className="size-12 bg-hero text-[15px] font-bold text-white" />
      </Link>
      <div className="ms-profile__who">
        <div className="ms-profile__name">{user.name}</div>
        <div className="ms-profile__role">{[roles.join(", "), dept].filter(Boolean).join(" · ") || "—"}</div>
        <div className="ms-profile__meta">
          {plant && <span><Building2 size={12} aria-hidden="true" /> {plant}</span>}
          <span className="ms-profile__mail"><Mail size={12} aria-hidden="true" /> {user.email}</span>
        </div>
      </div>
      <Link to="/profile" className="btn btn--sm btn--ghost ms-profile__open">My profile</Link>
    </section>
  );
}
