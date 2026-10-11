/* =============================================================================
   Motion tokens and variants — the single source of truth for animation.

   Rules this file encodes:
   1. Springs for anything the user caused (press, drag, open, layout).
      Tweens for anything the system caused (page load, data arrival).
   2. Nothing moves more than 10px. Enterprise software should feel quick and
      dense, not bouncy — distance reads as latency.
   3. Exits are always faster than entrances (~0.6x). Waiting to leave is the
      most common way an interface feels slow.
   4. Opacity + transform only. Never animate width/height/top/left in a list.
   ============================================================================= */

export const duration = {
  instant: 0.09,
  fast: 0.14,
  base: 0.22,
  slow: 0.34,
  page: 0.26,
};

export const ease = {
  out: [0.22, 1, 0.36, 1], // decelerate — entrances
  in: [0.4, 0, 1, 1], // accelerate — exits
  inOut: [0.4, 0, 0.2, 1], // both — layout shifts
};

export const spring = {
  /** Buttons, toggles, anything under the cursor. */
  snappy: { type: "spring", stiffness: 520, damping: 34, mass: 0.6 },
  /** Drawers, modals, palette. Weight without wobble. */
  panel: { type: "spring", stiffness: 340, damping: 36, mass: 0.9 },
  /** Shared-layout moves: tab underline, selected row marker. */
  layout: { type: "spring", stiffness: 420, damping: 40, mass: 0.8 },
  /** Counters and gauges. Slower settle reads as "measured". */
  figure: { type: "spring", stiffness: 90, damping: 22, mass: 1 },
};

export const tween = {
  enter: { duration: duration.base, ease: ease.out },
  exit: { duration: duration.fast, ease: ease.in },
  page: { duration: duration.page, ease: ease.out },
};

/* --- Route level ---------------------------------------------------------- */
export const pageV = {
  initial: { opacity: 0, y: 8 },
  animate: { opacity: 1, y: 0, transition: tween.page },
  exit: { opacity: 0, y: -4, transition: tween.exit },
};

/* --- Orchestration -------------------------------------------------------- */
/** Parent that releases children in sequence. `delayChildren` lets the page
 *  header land before the content behind it starts. */
export const staggerV = (stagger = 0.045, delayChildren = 0.04) => ({
  initial: {},
  animate: {
    transition: { staggerChildren: stagger, delayChildren },
  },
  exit: {
    transition: { staggerChildren: stagger * 0.4, staggerDirection: -1 },
  },
});

/** Table rows: fast enough that 50 of them still finish inside 400ms. */
export const listV = staggerV(0.018, 0.02);

export const riseV = {
  initial: { opacity: 0, y: 10 },
  animate: { opacity: 1, y: 0, transition: tween.enter },
  exit: { opacity: 0, y: -6, transition: tween.exit },
};

export const fadeV = {
  initial: { opacity: 0 },
  animate: { opacity: 1, transition: tween.enter },
  exit: { opacity: 0, transition: tween.exit },
};

export const scaleInV = {
  initial: { opacity: 0, scale: 0.97 },
  animate: { opacity: 1, scale: 1, transition: spring.snappy },
  exit: { opacity: 0, scale: 0.98, transition: tween.exit },
};

export const rowV = {
  initial: { opacity: 0, y: 6 },
  animate: {
    opacity: 1,
    y: 0,
    transition: { duration: duration.fast, ease: ease.out },
  },
  exit: { opacity: 0, transition: { duration: duration.instant } },
};

/* --- Overlays ------------------------------------------------------------- */
export const overlayV = {
  initial: { opacity: 0 },
  animate: {
    opacity: 1,
    transition: { duration: duration.base, ease: ease.out },
  },
  exit: { opacity: 0, transition: { duration: duration.fast, ease: ease.in } },
};

export const drawerV = {
  initial: { x: "100%" },
  animate: { x: 0, transition: spring.panel },
  exit: { x: "100%", transition: { duration: duration.base, ease: ease.in } },
};

export const modalV = {
  initial: { opacity: 0, scale: 0.96, y: 8 },
  animate: { opacity: 1, scale: 1, y: 0, transition: spring.panel },
  exit: { opacity: 0, scale: 0.98, y: 4, transition: tween.exit },
};

export const paletteV = {
  initial: { opacity: 0, scale: 0.98, y: -6 },
  animate: { opacity: 1, scale: 1, y: 0, transition: spring.panel },
  exit: { opacity: 0, scale: 0.99, y: -4, transition: tween.exit },
};

export const toastV = {
  initial: { opacity: 0, y: 14, scale: 0.97 },
  animate: { opacity: 1, y: 0, scale: 1, transition: spring.panel },
  exit: { opacity: 0, x: 24, scale: 0.97, transition: tween.exit },
};

/* --- Interaction primitives ---------------------------------------------- */
export const press = {
  whileHover: { y: -1 },
  whileTap: { scale: 0.975, y: 0 },
  transition: spring.snappy,
};

export const lift = {
  whileHover: { y: -2, transition: spring.snappy },
};

/** Shared layoutId namespace — keeps ids unique across the app. */
export const layoutIds = {
  tabUnderline: "erp-tab-underline",
  navMarker: "erp-nav-marker",
  segmented: "erp-segmented-thumb",
};
