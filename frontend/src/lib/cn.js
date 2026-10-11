import { clsx } from "clsx";
import { twMerge } from "tailwind-merge";

/**
 * Merge class names with Tailwind conflict resolution.
 * cn("px-3 py-2", isWide && "px-6")  →  "py-2 px-6"
 *
 * Without twMerge, a `className` prop passed into a component can't override
 * the component's own padding — both classes land in the DOM and the one that
 * wins is whichever Tailwind emitted last. This makes overrides predictable.
 */
export function cn(...inputs) {
  return twMerge(clsx(inputs));
}
