/* =============================================================================
   Animated primitives. Import these instead of hand-rolling <motion.div>s —
   that is what keeps timing consistent across 40+ screens.

   If your project uses the `motion` package rather than `framer-motion`,
   change the import below to 'motion/react'. Nothing else needs to change.
   ============================================================================= */

import {
  AnimatePresence,
  MotionConfig,
  motion,
  useMotionValue,
  useSpring,
  useReducedMotion,
} from "framer-motion";
import {
  useEffect,
  useRef,
  useState,
  createContext,
  useContext,
  useId,
} from "react";
import { useLocation } from "react-router-dom";
import {
  pageV,
  staggerV,
  listV,
  riseV,
  fadeV,
  scaleInV,
  rowV,
  overlayV,
  drawerV,
  modalV,
  paletteV,
  toastV,
  press,
  lift,
  spring,
  tween,
  layoutIds,
} from "../theme/motion.js";

/* -----------------------------------------------------------------------------
   Root — wrap the app once. `reducedMotion="user"` means every animation below
   collapses to an opacity change when the OS asks for it, with no per-component
   branching.
   -------------------------------------------------------------------------- */
export function MotionRoot({ children }) {
  return (
    <MotionConfig reducedMotion="user" transition={tween.enter}>
      {children}
    </MotionConfig>
  );
}

/* -----------------------------------------------------------------------------
   Route transitions
   Usage in App.jsx:
     const location = useLocation();
     <AnimatePresence mode="wait" initial={false}>
       <Routes location={location} key={location.pathname}>…</Routes>
     </AnimatePresence>
   …then wrap each screen's body in <Page>.
   -------------------------------------------------------------------------- */
export function Page({ children, className = "page", ...rest }) {
  return (
    <motion.div
      className={className}
      variants={pageV}
      initial="initial"
      animate="animate"
      exit="exit"
      {...rest}
    >
      {children}
    </motion.div>
  );
}

/**
 * The content area of a shell: a fresh screen per address (its state never leaks
 * into the next record), arriving with a short fade. Entrance only — nothing waits
 * for the old screen to leave, so clicks feel instant. Reduced motion: no movement.
 */
export function PageSwap({ children }) {
  const { pathname } = useLocation();
  /* The same fade-and-rise as before, as a CSS animation (.page-in in index.css): the compositor
     runs it, where framer-motion stepped `y` from JavaScript while the new screen was rendering
     (round 103). Keyed by path, so each screen still enters once. */
  return (
    <div key={pathname} className="page-in">
      {children}
    </div>
  );
}

/** Drop-in for <Routes> children so the exit animation has time to run. */
export function RouteFrame({ children }) {
  const location = useLocation();
  return (
    <AnimatePresence mode="wait" initial={false}>
      <div key={location.pathname} style={{ display: "contents" }}>
        {children}
      </div>
    </AnimatePresence>
  );
}

/* -----------------------------------------------------------------------------
   Orchestration
   -------------------------------------------------------------------------- */
export function Stagger({
  children,
  gap = 0.045,
  delay = 0.04,
  className,
  ...rest
}) {
  return (
    <motion.div
      className={className}
      variants={staggerV(gap, delay)}
      initial="initial"
      animate="animate"
      exit="exit"
      {...rest}
    >
      {children}
    </motion.div>
  );
}

export function Item({ children, className, variants = riseV, ...rest }) {
  return (
    <motion.div className={className} variants={variants} {...rest}>
      {children}
    </motion.div>
  );
}

export function Fade({ children, ...rest }) {
  return (
    <motion.div
      variants={fadeV}
      initial="initial"
      animate="animate"
      exit="exit"
      {...rest}
    >
      {children}
    </motion.div>
  );
}

/** Reveals on scroll — for long report pages only, not above the fold. */
export function Reveal({ children, className, amount = 0.25, ...rest }) {
  return (
    <motion.div
      className={className}
      variants={riseV}
      initial="initial"
      whileInView="animate"
      viewport={{ once: true, amount }}
      {...rest}
    >
      {children}
    </motion.div>
  );
}

/* -----------------------------------------------------------------------------
   Interaction
   -------------------------------------------------------------------------- */
export const Pressable = motion.button;

/** <Btn className="btn btn--primary">Release order</Btn> */
export function Btn({ children, className = "btn", ...rest }) {
  return (
    <motion.button className={className} {...press} {...rest}>
      {children}
    </motion.button>
  );
}

/** Card that rises a hair on hover. Use only where the whole card is clickable. */
export function LiftCard({ children, className = "card", ...rest }) {
  return (
    <motion.div className={className} {...lift} {...rest}>
      {children}
    </motion.div>
  );
}

/* -----------------------------------------------------------------------------
   AnimatedNumber — springs to the value instead of cutting to it, so a KPI that
   refreshes on a poll shows the direction of travel. Honours reduced motion.
   -------------------------------------------------------------------------- */
export function AnimatedNumber({
  value = 0,
  format = (n) => n.toLocaleString(),
  className = "kpi__value",
}) {
  const reduced = useReducedMotion();
  const mv = useMotionValue(value);
  const sp = useSpring(mv, spring.figure);
  const [shown, setShown] = useState(value);

  useEffect(() => {
    mv.set(value);
  }, [value, mv]);
  useEffect(() => {
    if (reduced) {
      setShown(value);
      return;
    }
    return sp.on("change", (v) => setShown(v));
  }, [sp, reduced, value]);

  return <span className={className}>{format(reduced ? value : shown)}</span>;
}

/* -----------------------------------------------------------------------------
   Tabs with a shared-layout underline. `group` keeps layoutIds unique when two
   tab strips are on screen at once.
   -------------------------------------------------------------------------- */
export function Tabs({ tabs = [], value, onChange, group }) {
  const auto = useId();
  const id = `${layoutIds.tabUnderline}-${group || auto}`;
  return (
    <div className="tabs" role="tablist">
      {tabs.map((t) => {
        const key = t.value ?? t;
        const active = key === value;
        return (
          <button
            key={key}
            role="tab"
            aria-selected={active}
            data-active={active}
            className="tab"
            onClick={() => onChange?.(key)}
          >
            {t.label ?? t}
            {active && (
              <motion.span
                className="tab__underline"
                layoutId={id}
                transition={spring.layout}
              />
            )}
          </button>
        );
      })}
    </div>
  );
}

/* -----------------------------------------------------------------------------
   Overlays. Esc closes, scroll locks, focus returns to the trigger.
   -------------------------------------------------------------------------- */
function useDismiss(open, onClose) {
  const restore = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    restore.current = document.activeElement;
    const onKey = (e) => {
      if (e.key === "Escape") onClose?.();
    };
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
      restore.current?.focus?.();
    };
  }, [open, onClose]);
}

export function Drawer({ open, onClose, title, footer, children, width }) {
  useDismiss(open, onClose);
  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div
            className="overlay"
            variants={overlayV}
            initial="initial"
            animate="animate"
            exit="exit"
            onClick={onClose}
          />
          <motion.aside
            className="drawer"
            style={width ? { width } : undefined}
            variants={drawerV}
            initial="initial"
            animate="animate"
            exit="exit"
            role="dialog"
            aria-modal="true"
            aria-label={typeof title === "string" ? title : undefined}
          >
            {title && (
              <div className="drawer__head">
                <h2>{title}</h2>
                <button
                  className="btn btn--ghost btn--icon"
                  onClick={onClose}
                  aria-label="Close"
                >
                  ✕
                </button>
              </div>
            )}
            <div className="drawer__body">{children}</div>
            {footer && <div className="drawer__foot">{footer}</div>}
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}

export function Modal({ open, onClose, children }) {
  useDismiss(open, onClose);
  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div
            className="overlay"
            variants={overlayV}
            initial="initial"
            animate="animate"
            exit="exit"
            onClick={onClose}
          />
          <motion.div
            className="modal"
            variants={modalV}
            initial="initial"
            animate="animate"
            exit="exit"
            role="dialog"
            aria-modal="true"
          >
            {children}
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}

export function PaletteShell({ open, onClose, children }) {
  useDismiss(open, onClose);
  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div
            className="overlay"
            variants={overlayV}
            initial="initial"
            animate="animate"
            exit="exit"
            onClick={onClose}
          />
          <motion.div
            className="palette"
            variants={paletteV}
            initial="initial"
            animate="animate"
            exit="exit"
            role="dialog"
            aria-modal="true"
          >
            {children}
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}

/* -----------------------------------------------------------------------------
   Animated table body. Rows fade up in an 18ms cascade and animate out on
   filter change, which is what makes server-side search feel responsive.
   -------------------------------------------------------------------------- */
export function AnimatedRows({
  items = [],
  rowKey = (r, i) => r?._id ?? r?.id ?? i,
  children,
}) {
  return (
    <motion.tbody variants={listV} initial="initial" animate="animate">
      <AnimatePresence initial={false}>
        {items.map((item, i) => (
          <motion.tr
            key={rowKey(item, i)}
            variants={rowV}
            initial="initial"
            animate="animate"
            exit="exit"
            layout="position"
            transition={spring.layout}
            data-state={item?.uiState}
          >
            {children(item, i)}
          </motion.tr>
        ))}
      </AnimatePresence>
    </motion.tbody>
  );
}

/* -----------------------------------------------------------------------------
   Toasts — pair with your existing ToastProvider by rendering this viewport.
   -------------------------------------------------------------------------- */
export function ToastViewport({ toasts = [], onDismiss }) {
  return (
    <div className="toast-viewport">
      <AnimatePresence initial={false}>
        {toasts.map((t) => (
          <motion.div
            key={t.id}
            className={`toast toast--${t.tone || "info"}`}
            variants={toastV}
            initial="initial"
            animate="animate"
            exit="exit"
            layout
            onClick={() => onDismiss?.(t.id)}
          >
            <div>
              {t.title && <div className="toast__title">{t.title}</div>}
              {t.body && <div className="toast__body">{t.body}</div>}
            </div>
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}

/* -----------------------------------------------------------------------------
   Skeletons — one shimmer, staggered, so loading has the same rhythm as content
   -------------------------------------------------------------------------- */
export function SkeletonRows({ rows = 6, cols = 5 }) {
  return (
    <tbody>
      {Array.from({ length: rows }).map((_, r) => (
        <tr key={r}>
          {Array.from({ length: cols }).map((__, c) => (
            <td key={c}>
              <div
                className="skeleton"
                style={{ width: `${50 + ((r * 7 + c * 13) % 45)}%` }}
              />
            </td>
          ))}
        </tr>
      ))}
    </tbody>
  );
}

/* -----------------------------------------------------------------------------
   Theme
   -------------------------------------------------------------------------- */
const ThemeCtx = createContext({ theme: "light", setTheme: () => {} });

export function ThemeProvider({ children, defaultTheme = "light" }) {
  const [theme, setTheme] = useState(() => {
    if (typeof window === "undefined") return defaultTheme;
    const saved = window.localStorage?.getItem("erp-theme");
    if (saved) return saved;
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches
      ? "dark"
      : defaultTheme;
  });

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    try {
      window.localStorage?.setItem("erp-theme", theme);
    } catch {
      /* storage blocked */
    }
  }, [theme]);

  return (
    <ThemeCtx.Provider value={{ theme, setTheme }}>
      {children}
    </ThemeCtx.Provider>
  );
}

export const useTheme = () => useContext(ThemeCtx);

export function ThemeToggle() {
  const { theme, setTheme } = useTheme();
  const dark = theme === "dark";
  return (
    <button
      className="btn btn--ghost btn--icon"
      onClick={() => setTheme(dark ? "light" : "dark")}
      aria-label={dark ? "Switch to light theme" : "Switch to dark theme"}
      title={dark ? "Light theme" : "Dark theme"}
    >
      <motion.span
        key={theme}
        initial={{ opacity: 0, rotate: -35, scale: 0.8 }}
        animate={{ opacity: 1, rotate: 0, scale: 1 }}
        transition={spring.snappy}
        style={{ display: "grid", placeItems: "center" }}
      >
        {dark ? "☾" : "☀"}
      </motion.span>
    </button>
  );
}

export { AnimatePresence, motion, scaleInV, riseV, fadeV };
