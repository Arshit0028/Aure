import { useState } from "react";

/** "Admin User" → "AU" */
export const initialsOf = (name) => (name || "User").split(" ").filter(Boolean).map((w) => w[0]).slice(0, 2).join("").toUpperCase();

/**
 * The person's profile photo, or their initials when there is none (or it fails to load).
 * `className` sizes and colours the circle; the photo fills it.
 */
export default function UserAvatar({ url, name, className = "", title }) {
  const [broken, setBroken] = useState(null);
  const showPhoto = url && broken !== url;
  return (
    <span title={title ?? name} className={`grid place-items-center overflow-hidden rounded-full ${className}`}>
      {showPhoto
        ? <img src={url} alt={name ? `${name}'s photo` : "Profile photo"} className="size-full object-cover" onError={() => setBroken(url)} />
        : initialsOf(name)}
    </span>
  );
}
