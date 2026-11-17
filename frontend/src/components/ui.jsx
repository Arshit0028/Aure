/* =============================================================================
   UI primitives. Every screen composes from here — restyle once, the app
   follows. Replaces components/primitives.jsx; the old `Field` and `TextInput`
   names are exported unchanged so existing imports keep working.

   Tone system: each domain in the plant owns a hue. Pass tone="teal" to a Card,
   KpiTile or Pill and it picks up the tint, border and chip colour together.
   Because Tailwind needs whole class strings at build time, tones are looked up
   from static maps rather than assembled from fragments — never write
   `bg-${tone}-50`, it compiles to nothing.
   ============================================================================= */

import {
  forwardRef,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AnimatePresence,
  motion,
  useMotionValue,
  useSpring,
  useReducedMotion,
} from "framer-motion";
import { AlertTriangle, Check, Inbox, Info, Search, X } from "lucide-react";
import { cn } from "../lib/cn.js";
import { subscribe as subscribeNotify } from "../lib/notify.js";
import { fmt } from "../lib/format.js";

export { fmt };

/* --- Motion constants, shared so timing never drifts between components ---- */
export const EASE = [0.22, 1, 0.36, 1];
export const springSnappy = {
  type: "spring",
  stiffness: 520,
  damping: 34,
  mass: 0.6,
};
export const springPanel = {
  type: "spring",
  stiffness: 340,
  damping: 36,
  mass: 0.9,
};
export const springLayout = {
  type: "spring",
  stiffness: 420,
  damping: 40,
  mass: 0.8,
};

/* --- Tone maps -------------------------------------------------------------
   iris   planning, approvals      teal  live production
   amber  material and stock       rose  quality and exceptions
   cyan   commercial               emer  settled and complete
   -------------------------------------------------------------------------- */
const TONE_CARD = {
  iris: "border-iris-200/60 bg-gradient-to-b from-iris-50 to-transparent to-75%",
  teal: "border-teal-200/60 bg-gradient-to-b from-teal-50 to-transparent to-75%",
  amber:
    "border-amber-200/60 bg-gradient-to-b from-amber-50 to-transparent to-75%",
  rose: "border-rose-200/60 bg-gradient-to-b from-rose-50 to-transparent to-75%",
  cyan: "border-cyan-200/60 bg-gradient-to-b from-cyan-50 to-transparent to-75%",
  emer: "border-emer-200/60 bg-gradient-to-b from-emer-50 to-transparent to-75%",
};

const TONE_RULE = {
  iris: "from-iris-500",
  teal: "from-teal-500",
  amber: "from-amber-500",
  rose: "from-rose-500",
  cyan: "from-cyan-500",
  emer: "from-emer-500",
};

const TONE_CHIP = {
  iris: "bg-iris-500/15 text-iris-600",
  teal: "bg-teal-500/15 text-teal-600",
  amber: "bg-amber-500/15 text-amber-600",
  rose: "bg-rose-500/15 text-rose-600",
  cyan: "bg-cyan-500/15 text-cyan-600",
  emer: "bg-emer-500/15 text-emer-600",
};

const TONE_PILL = {
  neutral: "surface-3 border-line text-secondary",
  info: "bg-iris-50 border-iris-200 text-iris-600",
  live: "bg-teal-50 border-teal-200 text-teal-600",
  warn: "bg-amber-50 border-amber-200 text-amber-600",
  risk: "bg-rose-50 border-rose-200 text-rose-600",
  ok: "bg-emer-50 border-emer-200 text-emer-600",
  cyan: "bg-cyan-50 border-cyan-200 text-cyan-600",
};

const TONE_BANNER = {
  info: "bg-iris-50 border-iris-200 border-l-iris-500",
  live: "bg-teal-50 border-teal-200 border-l-teal-500",
  warn: "bg-amber-50 border-amber-200 border-l-amber-500",
  risk: "bg-rose-50 border-rose-200 border-l-rose-500",
  alert: "bg-rose-50 border-rose-200 border-l-rose-500",
  ok: "bg-emer-50 border-emer-200 border-l-emer-500",
};

const STATE_KEYLINE = {
  ok: "shadow-[inset_3px_0_0_var(--color-emer-500)]",
  live: "shadow-[inset_3px_0_0_var(--color-teal-500)]",
  warn: "shadow-[inset_3px_0_0_var(--color-amber-500)]",
  risk: "shadow-[inset_3px_0_0_var(--color-rose-500)]",
  info: "shadow-[inset_3px_0_0_var(--color-iris-500)]",
  idle: "shadow-[inset_3px_0_0_var(--line-strong)]",
};

const BAR_TONE = {
  iris: "bg-action",
  ok: "bg-gradient-to-r from-emer-500 to-emer-600",
  live: "bg-gradient-to-r from-teal-500 to-teal-600",
  warn: "bg-gradient-to-r from-amber-500 to-amber-600",
  risk: "bg-gradient-to-r from-rose-500 to-rose-600",
};

/* -----------------------------------------------------------------------------
   Type
   -------------------------------------------------------------------------- */
export function Eyebrow({ children, className }) {
  return (
    <div
      className={cn(
        "font-display text-[10px] font-bold uppercase tracking-[0.15em] text-iris-600",
        className,
      )}
    >
      {children}
    </div>
  );
}

export function PageHead({ eyebrow, title, subtitle, actions, className }) {
  return (
    <div
      className={cn(
        "mb-5 flex flex-wrap items-end justify-between gap-4 border-b border-line pb-4",
        className,
      )}
    >
      <div className="min-w-0">
        {eyebrow && <Eyebrow>{eyebrow}</Eyebrow>}
        <h1 className="mt-1.5 text-2xl text-primary">{title}</h1>
        {subtitle && (
          <p className="mt-1.5 max-w-[64ch] text-[13px] text-secondary">
            {subtitle}
          </p>
        )}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
  );
}

/* -----------------------------------------------------------------------------
   Button
   -------------------------------------------------------------------------- */
const BTN_BASE =
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg font-medium " +
  "transition-[background-color,border-color,box-shadow,filter] duration-150 " +
  "focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-iris-500/25 " +
  "disabled:pointer-events-none disabled:opacity-45";

const BTN_VARIANT = {
  primary:
    "bg-action text-white border border-transparent shadow-iris hover:brightness-110",
  secondary:
    "surface border border-line-strong text-primary hover:bg-iris-50 hover:border-iris-200 hover:text-iris-700",
  ghost:
    "border border-transparent text-secondary hover:bg-iris-50 hover:text-iris-700",
  subtle:
    "surface-3 border border-transparent text-primary hover:bg-iris-50 hover:text-iris-700",
  danger:
    "bg-rose-600 text-white border border-rose-600 hover:bg-rose-700 hover:border-rose-700",
};

const BTN_SIZE = {
  sm: "h-7.5 px-3 text-xs",
  md: "h-9 px-3.5 text-[13px]",
  lg: "h-10 px-5 text-sm",
  icon: "h-9 w-9 p-0",
  "icon-sm": "h-7.5 w-7.5 p-0",
};

export const Button = forwardRef(function Button(
  {
    variant = "secondary",
    size = "md",
    className,
    children,
    disabled,
    ...rest
  },
  ref,
) {
  return (
    <motion.button
      ref={ref}
      disabled={disabled}
      whileHover={disabled ? undefined : { y: -1 }}
      whileTap={disabled ? undefined : { scale: 0.985 }}
      transition={springSnappy}
      className={cn(BTN_BASE, BTN_VARIANT[variant], BTN_SIZE[size], className)}
      {...rest}
    >
      {children}
    </motion.button>
  );
});

/* -----------------------------------------------------------------------------
   Inputs. `TextInput` and `Field` keep their old names and signatures.
   -------------------------------------------------------------------------- */
const INPUT_BASE =
  "w-full rounded-lg border border-line-strong surface px-3 text-[13px] text-primary " +
  "placeholder:text-tertiary transition-[border-color,box-shadow] duration-150 " +
  "hover:border-iris-300 focus:border-iris-500 focus:outline-none focus:ring-3 focus:ring-iris-500/25 " +
  "disabled:opacity-50 aria-invalid:border-rose-500";

export const TextInput = forwardRef(function TextInput(
  { className, ...rest },
  ref,
) {
  return (
    <input ref={ref} className={cn(INPUT_BASE, "h-9", className)} {...rest} />
  );
});

export const Textarea = forwardRef(function Textarea(
  { className, ...rest },
  ref,
) {
  return (
    <textarea
      ref={ref}
      className={cn(INPUT_BASE, "min-h-22 py-2.5 leading-relaxed", className)}
      {...rest}
    />
  );
});

export const Select = forwardRef(function Select(
  { className, children, ...rest },
  ref,
) {
  return (
    <select
      ref={ref}
      className={cn(INPUT_BASE, "h-9 pr-8", className)}
      {...rest}
    >
      {children}
    </select>
  );
});

export function Field({ label, hint, error, children, className }) {
  return (
    <label className={cn("mb-3.5 block", className)}>
      {label && (
        <span className="mb-1.5 block text-xs font-medium text-secondary">
          {label}
        </span>
      )}
      {children}
      {hint && !error && (
        <span className="mt-1.5 block text-[11.5px] text-tertiary">{hint}</span>
      )}
      {error && (
        <span className="mt-1.5 block text-[11.5px] text-rose-600">
          {error}
        </span>
      )}
    </label>
  );
}

export function SearchInput({ icon, className, ...rest }) {
  return (
    <div className={cn("relative flex items-center", className)}>
      {icon && (
        <span className="pointer-events-none absolute left-3 text-tertiary [&>svg]:size-4">
          {icon}
        </span>
      )}
      <TextInput className={icon ? "pl-9" : undefined} {...rest} />
    </div>
  );
}

export function Kbd({ children, className }) {
  return (
    <kbd
      className={cn(
        "inline-flex h-5 items-center rounded border border-b-2 border-line-strong surface-2 px-1.5 font-mono text-[11px] text-secondary",
        className,
      )}
    >
      {children}
    </kbd>
  );
}

export function Switch({ checked, onChange, label, className }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange?.(!checked)}
      className={cn(
        "relative h-5.5 w-10 shrink-0 rounded-full transition-colors duration-200",
        "focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-iris-500/25",
        checked ? "bg-action" : "bg-[var(--line-strong)]",
        className,
      )}
    >
      <motion.span
        className="absolute top-0.5 left-0.5 size-4.5 rounded-full bg-white shadow-xs"
        animate={{ x: checked ? 18 : 0 }}
        transition={springSnappy}
      />
    </button>
  );
}

export function Segmented({ options = [], value, onChange, className }) {
  const id = useId();
  return (
    <div
      className={cn(
        "inline-flex gap-0.5 rounded-lg surface-3 p-0.5",
        className,
      )}
    >
      {options.map((opt) => {
        const key = opt.value ?? opt;
        const active = key === value;
        return (
          <button
            key={key}
            type="button"
            onClick={() => onChange?.(key)}
            className={cn(
              "relative h-7 rounded-md px-3 text-xs font-medium transition-colors",
              active ? "text-iris-700" : "text-secondary hover:text-primary",
            )}
          >
            {active && (
              <motion.span
                layoutId={`seg-${id}`}
                transition={springLayout}
                className="absolute inset-0 rounded-md surface shadow-xs"
              />
            )}
            <span className="relative">{opt.label ?? opt}</span>
          </button>
        );
      })}
    </div>
  );
}

/* -----------------------------------------------------------------------------
   Surfaces
   -------------------------------------------------------------------------- */
export function Card({ tone, className, children, ...rest }) {
  return (
    <div
      className={cn(
        "relative overflow-hidden rounded-2xl border border-line surface shadow-xs",
        tone && TONE_CARD[tone],
        className,
      )}
      {...rest}
    >
      {tone && (
        <span
          className={cn(
            "absolute inset-x-0 top-0 h-[3px] bg-gradient-to-r to-transparent",
            TONE_RULE[tone],
          )}
        />
      )}
      {children}
    </div>
  );
}

export function CardHead({ title, actions, className, children }) {
  return (
    <div
      className={cn(
        "flex items-center justify-between gap-3 border-b border-line px-4 py-3.5",
        className,
      )}
    >
      {children ?? <h2 className="text-sm text-primary">{title}</h2>}
      {actions}
    </div>
  );
}

export const CardBody = ({ className, children }) => (
  <div className={cn("p-4", className)}>{children}</div>
);
export const CardFoot = ({ className, children }) => (
  <div
    className={cn(
      "flex items-center justify-end gap-2 border-t border-line surface-2 px-4 py-3",
      className,
    )}
  >
    {children}
  </div>
);

export function ToneChip({ tone = "iris", className, children }) {
  return (
    <span
      className={cn(
        "grid size-8 place-items-center rounded-[10px] [&>svg]:size-4",
        TONE_CHIP[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

/* --- KPI tile. One hero per screen, maximum. ------------------------------ */
export function KpiTile({
  label,
  value,
  meta,
  icon,
  tone = "iris",
  hero = false,
  format,
  className,
}) {
  return (
    <Card
      tone={hero ? undefined : tone}
      className={cn(
        "flex min-h-29 flex-col gap-2.5 p-4",
        hero && "border-transparent bg-hero text-white shadow-iris-lg",
        className,
      )}
    >
      <div className="flex items-start justify-between gap-2.5">
        <span
          className={cn(
            "font-display text-[10.5px] font-bold uppercase tracking-[0.12em]",
            hero ? "text-white/78" : "text-secondary",
          )}
        >
          {label}
        </span>
        {icon && (
          <span
            className={cn(
              "grid size-8 place-items-center rounded-[10px] [&>svg]:size-4",
              hero ? "bg-white/18 text-white" : TONE_CHIP[tone],
            )}
          >
            {icon}
          </span>
        )}
      </div>

      <div
        className={cn(
          "font-mono text-[29px] font-medium leading-none tracking-tight tabular",
          hero ? "text-white" : "text-primary",
        )}
      >
        {typeof value === "number" ? (
          <AnimatedNumber value={value} format={format} />
        ) : (
          value
        )}
      </div>

      {meta && (
        <div
          className={cn(
            "mt-auto flex items-center gap-1.5 text-xs",
            hero ? "text-white/82" : "text-secondary",
          )}
        >
          {meta}
        </div>
      )}
    </Card>
  );
}

export function Delta({ value, suffix = "%", className }) {
  const up = value >= 0;
  return (
    <span
      className={cn(
        "font-mono text-xs font-medium tabular",
        up ? "text-emer-600" : "text-rose-600",
        className,
      )}
    >
      {up ? "▲" : "▼"} {Math.abs(value)}
      {suffix}
    </span>
  );
}

/** Springs to the value instead of cutting to it, so a polled KPI shows
 *  direction of travel. Collapses to a plain number under reduced motion. */
export function AnimatedNumber({
  value = 0,
  format = (n) => Math.round(n).toLocaleString("en-IN"),
}) {
  const reduced = useReducedMotion();
  const mv = useMotionValue(value);
  const sp = useSpring(mv, { stiffness: 90, damping: 22, mass: 1 });
  const [shown, setShown] = useState(value);

  useEffect(() => {
    mv.set(value);
  }, [value, mv]);
  useEffect(() => {
    if (reduced) {
      setShown(value);
      return;
    }
    return sp.on("change", setShown);
  }, [sp, reduced, value]);

  return <>{format(reduced ? value : shown)}</>;
}

/* -----------------------------------------------------------------------------
   Status vocabulary
   -------------------------------------------------------------------------- */
export function Pill({ tone = "neutral", pulse, className, children }) {
  return (
    <span
      className={cn(
        "inline-flex h-5.5 items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-semibold",
        TONE_PILL[tone],
        className,
      )}
    >
      <span
        className={cn(
          "size-1.5 rounded-full bg-current",
          (pulse ?? tone === "live") && "animate-breathe",
        )}
      />
      {children}
    </span>
  );
}

export function Badge({ className, children }) {
  return (
    <span
      className={cn(
        "inline-flex h-5 items-center rounded-md bg-iris-50 px-1.5 font-mono text-[11px] font-medium text-iris-700",
        className,
      )}
    >
      {children}
    </span>
  );
}

export function Banner({ tone = "info", icon, className, children }) {
  return (
    <div
      className={cn(
        "flex gap-2.5 rounded-lg border border-l-[3px] px-3.5 py-3 text-[13px] text-primary",
        TONE_BANNER[tone],
        className,
      )}
    >
      {icon && <span className="mt-0.5 shrink-0 [&>svg]:size-4">{icon}</span>}
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/* -----------------------------------------------------------------------------
   Table. Rows carry a state keyline so the floor reads peripherally.
   -------------------------------------------------------------------------- */
export const Table = ({ className, children }) => (
  <div className="w-full overflow-x-auto">
    <table
      className={cn(
        "w-full border-separate border-spacing-0 text-[13px]",
        className,
      )}
    >
      {children}
    </table>
  </div>
);

export const Th = ({ className, num, children }) => (
  <th
    className={cn(
      "sticky top-0 z-1 whitespace-nowrap border-b border-line bg-gradient-to-b from-iris-50 to-[var(--surface-2)]",
      "px-3.5 py-2.5 font-display text-[10.5px] font-bold uppercase tracking-[0.1em] text-secondary",
      num ? "text-right" : "text-left",
      className,
    )}
  >
    {children}
  </th>
);

export const Td = ({ className, num, children, ...rest }) => (
  <td
    className={cn(
      "border-b border-line px-3.5 py-2.5 align-middle text-primary",
      num && "text-right font-mono tabular",
      className,
    )}
    {...rest}
  >
    {children}
  </td>
);

/** Animated body: rows cascade in at 18ms steps and animate out on filter
 *  change, which is what makes server-side search feel instant. */
export function TableBody({
  items = [],
  rowKey = (r, i) => r?._id ?? r?.id ?? i,
  children,
  className,
}) {
  return (
    <motion.tbody
      className={className}
      initial="initial"
      animate="animate"
      variants={{
        animate: {
          transition: { staggerChildren: 0.018, delayChildren: 0.02 },
        },
      }}
    >
      <AnimatePresence initial={false}>
        {items.map((item, i) => (
          <motion.tr
            key={rowKey(item, i)}
            layout="position"
            variants={{
              initial: { opacity: 0, y: 6 },
              animate: {
                opacity: 1,
                y: 0,
                transition: { duration: 0.14, ease: EASE },
              },
            }}
            exit={{ opacity: 0, transition: { duration: 0.09 } }}
            transition={springLayout}
            className="transition-colors hover:bg-iris-50"
          >
            {children(item, i)}
          </motion.tr>
        ))}
      </AnimatePresence>
    </motion.tbody>
  );
}

/** Put on the first <Td> of a row to draw the state keyline:
 *  <Td className={keyline(row.state)}>…</Td> */
export const keyline = (state) => (state ? STATE_KEYLINE[state] : undefined);

export function Toolbar({ className, children }) {
  return (
    <div
      className={cn(
        "flex items-center gap-2 border-b border-line px-3.5 py-3",
        className,
      )}
    >
      {children}
    </div>
  );
}

export function Pagination({
  summary,
  onPrev,
  onNext,
  canPrev,
  canNext,
  className,
}) {
  return (
    <div
      className={cn(
        "flex items-center justify-between gap-3 border-t border-line px-3.5 py-3 text-xs text-secondary",
        className,
      )}
    >
      <span>{summary}</span>
      <div className="flex gap-2">
        <Button size="sm" onClick={onPrev} disabled={!canPrev}>
          Previous
        </Button>
        <Button size="sm" onClick={onNext} disabled={!canNext}>
          Next
        </Button>
      </div>
    </div>
  );
}

/* -----------------------------------------------------------------------------
   Tabs — shared-layout underline
   -------------------------------------------------------------------------- */
export function Tabs({ tabs = [], value, onChange, className }) {
  const id = useId();
  return (
    <div
      className={cn("mb-4 flex gap-0.5 border-b border-line", className)}
      role="tablist"
    >
      {tabs.map((t) => {
        const key = t.value ?? t;
        const active = key === value;
        return (
          <button
            key={key}
            role="tab"
            aria-selected={active}
            onClick={() => onChange?.(key)}
            className={cn(
              "relative h-9 px-3.5 text-[13px] transition-colors",
              active
                ? "font-semibold text-iris-700"
                : "font-medium text-secondary hover:text-iris-600",
            )}
          >
            {t.label ?? t}
            {active && (
              <motion.span
                layoutId={`tab-${id}`}
                transition={springLayout}
                className="absolute inset-x-2 -bottom-px h-[2.5px] rounded-full bg-action"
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
    const onKey = (e) => e.key === "Escape" && onClose?.();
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

function Overlay({ onClick }) {
  return (
    <motion.div
      onClick={onClick}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.18 }}
      className="fixed inset-0 z-60 bg-ink-950/45 backdrop-blur-[3px]"
    />
  );
}

export function Drawer({ open, onClose, title, footer, children, className }) {
  useDismiss(open, onClose);
  return (
    <AnimatePresence>
      {open && (
        <>
          <Overlay onClick={onClose} />
          <motion.aside
            role="dialog"
            aria-modal="true"
            initial={{ x: "100%" }}
            animate={{ x: 0, transition: springPanel }}
            exit={{
              x: "100%",
              transition: { duration: 0.2, ease: [0.4, 0, 1, 1] },
            }}
            className={cn(
              "fixed inset-y-0 right-0 z-61 flex w-[min(540px,92vw)] flex-col border-l border-line surface shadow-lg",
              className,
            )}
          >
            <div className="flex items-center justify-between gap-3 border-b border-line px-4.5 py-4">
              <h2 className="text-base text-primary">{title}</h2>
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={onClose}
                aria-label="Close"
              >
                <X />
              </Button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-4.5">
              {children}
            </div>
            {footer && (
              <div className="flex justify-end gap-2 border-t border-line surface-2 px-4.5 py-3.5">
                {footer}
              </div>
            )}
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}

export function Modal({ open, onClose, children, className }) {
  useDismiss(open, onClose);
  return (
    <AnimatePresence>
      {open && (
        <>
          <Overlay onClick={onClose} />
          <motion.div
            role="dialog"
            aria-modal="true"
            initial={{ opacity: 0, scale: 0.96, y: 8, x: "-50%" }}
            animate={{
              opacity: 1,
              scale: 1,
              y: 0,
              x: "-50%",
              transition: springPanel,
            }}
            exit={{
              opacity: 0,
              scale: 0.98,
              y: 4,
              x: "-50%",
              transition: { duration: 0.14 },
            }}
            className={cn(
              "fixed left-1/2 top-1/2 z-61 w-[min(540px,92vw)] -translate-y-1/2 overflow-hidden",
              "rounded-2xl border border-line surface shadow-lg",
              className,
            )}
          >
            {children}
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}

/* -----------------------------------------------------------------------------
   Loading and emptiness
   -------------------------------------------------------------------------- */
export function Skeleton({ className, style }) {
  return (
    <div
      className={cn(
        "relative h-3 overflow-hidden rounded-md surface-3",
        className,
      )}
      style={style}
    >
      <div className="absolute inset-0 -translate-x-full animate-shimmer bg-gradient-to-r from-transparent via-iris-100/80 to-transparent" />
    </div>
  );
}

export function SkeletonRows({ rows = 6, cols = 5 }) {
  return (
    <tbody>
      {Array.from({ length: rows }).map((_, r) => (
        <tr key={r}>
          {Array.from({ length: cols }).map((__, c) => (
            <td key={c} className="border-b border-line px-3.5 py-3">
              <Skeleton style={{ width: `${50 + ((r * 7 + c * 13) % 45)}%` }} />
            </td>
          ))}
        </tr>
      ))}
    </tbody>
  );
}

/** An empty screen is an invitation to act — always give it the action. */
export function EmptyState({ icon, title, body, action, className }) {
  return (
    <div
      className={cn(
        "flex flex-col items-center gap-2 px-6 py-14 text-center",
        className,
      )}
    >
      {icon && (
        <span className="mb-1.5 grid size-11 place-items-center rounded-2xl bg-iris-50 text-iris-600 [&>svg]:size-5">
          {icon}
        </span>
      )}
      <h3 className="text-base text-primary">{title}</h3>
      {body && (
        <p className="max-w-[46ch] text-[13px] text-secondary">{body}</p>
      )}
      {action && <div className="mt-2.5">{action}</div>}
    </div>
  );
}

export function Progress({ value = 0, tone = "iris", className }) {
  return (
    <div
      className={cn("h-1.5 overflow-hidden rounded-full surface-3", className)}
    >
      <motion.div
        className={cn("h-full rounded-full", BAR_TONE[tone])}
        initial={{ width: 0 }}
        animate={{ width: `${Math.min(100, Math.max(0, value))}%` }}
        transition={{ duration: 0.5, ease: EASE }}
      />
    </div>
  );
}

export function Meter({ name, value, tone, className }) {
  return (
    <div
      className={cn(
        "grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1",
        className,
      )}
    >
      <span className="text-xs text-primary">{name}</span>
      <span className="font-mono text-xs text-secondary tabular">{value}%</span>
      <Progress
        value={value}
        tone={tone ?? (value > 90 ? "risk" : value > 60 ? "live" : "ok")}
        className="col-span-2"
      />
    </div>
  );
}

/* -----------------------------------------------------------------------------
   StatusPill — maps the status strings the API actually returns onto tones, so
   screens don't each invent their own mapping. Unknown values fall through to
   neutral with the raw string humanised, which is honest: a status nobody
   styled should look unstyled, not silently green.
   -------------------------------------------------------------------------- */
const STATUS_TONE = {
  // settled
  approved: "ok",
  complete: "ok",
  completed: "ok",
  closed: "ok",
  posted: "ok",
  received: "ok",
  passed: "ok",
  paid: "ok",
  dispatched: "ok",
  delivered: "ok",
  active: "ok",
  released: "ok",
  // in flight
  running: "live",
  in_progress: "live",
  inprogress: "live",
  partial: "live",
  open: "live",
  started: "live",
  wip: "live",
  // waiting on a human
  pending: "warn",
  submitted: "warn",
  awaiting_approval: "warn",
  on_hold: "warn",
  hold: "warn",
  overdue: "warn",
  low: "warn",
  due: "warn",
  // gone wrong
  rejected: "risk",
  cancelled: "risk",
  canceled: "risk",
  failed: "risk",
  breakdown: "risk",
  quarantine: "risk",
  blocked: "risk",
  expired: "risk",
  // not started
  draft: "info",
  new: "info",
  planned: "info",
  scheduled: "info",
  // commercial
  invoiced: "cyan",
  billed: "cyan",
  quoted: "cyan",
};

export function StatusPill({ status, tone, label, className }) {
  const key = String(status ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  return (
    <Pill tone={tone ?? STATUS_TONE[key] ?? "neutral"} className={className}>
      {label ?? fmt.label(status)}
    </Pill>
  );
}

/* -----------------------------------------------------------------------------
   Toasts. Wrap the app in <ToastProvider> once, then call useToast() anywhere.

     const toast = useToast();
     toast.success("Output booked", "418 pcs moved to finished goods.");
     toast.error(err.message);
     toast.push({ tone: "warn", title: "…", body: "…", duration: 8000 });

   Errors stay on screen longer than the rest, but they do clear on their own —
   leaving them up until dismissed by hand meant a stale failure sat over the
   screen through the next three things the person did. Pass duration: 0 on a
   single toast that genuinely must be acknowledged.
   -------------------------------------------------------------------------- */
const ToastCtx = createContext(null);

const TOAST_ACCENT = {
  ok: "border-l-emer-500",
  info: "border-l-iris-500",
  warn: "border-l-amber-500",
  risk: "border-l-rose-500",
};

const TOAST_ICON = {
  ok: <Check className="size-4 text-emer-600" />,
  info: <Info className="size-4 text-iris-600" />,
  warn: <AlertTriangle className="size-4 text-amber-600" />,
  risk: <AlertTriangle className="size-4 text-rose-600" />,
};

export function ToastProvider({ children, max = 4 }) {
  const [toasts, setToasts] = useState([]);
  const timers = useRef(new Map());

  const dismiss = useCallback((id) => {
    setToasts((list) => list.filter((t) => t.id !== id));
    const timer = timers.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timers.current.delete(id);
    }
  }, []);

  const push = useCallback(
    (input) => {
      const t = typeof input === "string" ? { title: input } : input;
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const tone = t.tone || "info";
      /* Errors (risk) linger longer so they are not missed, but they do auto-dismiss —
         12 seconds, against 5 for everything else — unless a caller explicitly sets 0. */
      const duration = t.duration ?? (tone === "risk" ? 12000 : 5000);

      setToasts((list) => [...list, { ...t, id, tone }].slice(-max));
      if (duration > 0)
        timers.current.set(
          id,
          setTimeout(() => dismiss(id), duration),
        );
      return id;
    },
    [dismiss, max],
  );

  useEffect(
    () => () => {
      timers.current.forEach(clearTimeout);
      timers.current.clear();
    },
    [],
  );

  /* Bridge from the notification bus: anything the API layer publishes lands
     here. Identical titles within 2.5s collapse to one toast, so a failing
     poll doesn't stack twenty copies of the same error. */
  const recent = useRef(new Map());
  useEffect(
    () =>
      subscribeNotify((t) => {
        const key = `${t.tone || "info"}:${t.title || ""}`;
        const last = recent.current.get(key);
        const now = Date.now();
        if (last && now - last < 2500) return;
        recent.current.set(key, now);
        if (recent.current.size > 30) {
          const cutoff = now - 10000;
          recent.current.forEach((v, k) => {
            if (v < cutoff) recent.current.delete(k);
          });
        }
        push(t);
      }),
    [push],
  );

  const api = useMemo(
    () => ({
      push,
      dismiss,
      success: (title, body) => push({ tone: "ok", title, body }),
      /* 30 screens pass the caught error itself; rendering an Error object crashed the page
         ("Objects are not valid as a React child"). Show what the server said instead. */
      error: (title, body) => push({ tone: "risk", title: typeof title === "string" ? title : (title?.response?.data?.error?.message || title?.message || "That did not work."), body }),
      warn: (title, body) => push({ tone: "warn", title, body }),
      info: (title, body) => push({ tone: "info", title, body }),
    }),
    [push, dismiss],
  );

  return (
    <ToastCtx.Provider value={api}>
      {children}
      <div className="pointer-events-none fixed bottom-4 right-4 z-70 flex w-[min(23rem,calc(100vw-2rem))] flex-col gap-2">
        <AnimatePresence initial={false}>
          {toasts.map((t) => (
            <motion.div
              key={t.id}
              layout
              initial={{ opacity: 0, y: 14, scale: 0.97 }}
              animate={{ opacity: 1, y: 0, scale: 1, transition: springPanel }}
              exit={{
                opacity: 0,
                x: 24,
                scale: 0.97,
                transition: { duration: 0.14 },
              }}
              className={cn(
                "pointer-events-auto flex items-start gap-2.5 rounded-xl border border-l-[3px] border-line surface px-3.5 py-3 text-[13px] shadow-md",
                TOAST_ACCENT[t.tone],
              )}
            >
              <span className="mt-0.5 shrink-0">{TOAST_ICON[t.tone]}</span>
              <div className="min-w-0 flex-1">
                {t.title && (
                  <div className="font-semibold text-primary">{t.title}</div>
                )}
                {t.body && (
                  <div className="mt-0.5 text-secondary">{t.body}</div>
                )}
              </div>
              <button
                onClick={() => dismiss(t.id)}
                aria-label="Dismiss"
                className="-mr-1 shrink-0 rounded p-1 text-tertiary transition-colors hover:bg-iris-50 hover:text-iris-700"
              >
                <X className="size-3.5" />
              </button>
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </ToastCtx.Provider>
  );
}

export function useToast() {
  const ctx = useContext(ToastCtx);
  if (!ctx)
    throw new Error(
      "useToast must be used inside <ToastProvider>. Wrap your app in main.jsx.",
    );
  return ctx;
}

/* -----------------------------------------------------------------------------
   DataTable — the list screen in one component. Server-driven: it renders what
   you hand it and reports intent back through callbacks, so pagination and
   search stay on the API where they belong.

     <DataTable
       columns={[
         { key: "code", header: "Work order", mono: true, render: (r) => <Link…/> },
         { key: "qty", header: "Planned", num: true, render: (r) => fmt.number(r.qty) },
       ]}
       rows={rows}
       loading={loading}
       total={total} page={page} pageSize={25}
       onPageChange={setPage}
       search={q} onSearchChange={setQ}
       rowState={(r) => STATE_FOR[r.status]}
       onRowClick={(r) => navigate(`/work-orders/${r._id}`)}
     />
   -------------------------------------------------------------------------- */
export function DataTable({
  columns = [],
  rows = [],
  loading = false,
  total,
  page = 1,
  pageSize = 25,
  onPageChange,
  search,
  onSearchChange,
  searchPlaceholder = "Search…",
  filters,
  actions,
  rowKey = (r, i) => r?._id ?? r?.id ?? i,
  rowState,
  onRowClick,
  empty,
  className,
}) {
  const count = total ?? rows.length;
  const from = count === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(page * pageSize, count);
  const hasToolbar = onSearchChange || filters || actions;

  return (
    <Card className={className}>
      {hasToolbar && (
        <Toolbar>
          {onSearchChange && (
            <SearchInput
              icon={<Search />}
              value={search ?? ""}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder={searchPlaceholder}
              className="w-full max-w-80"
            />
          )}
          {filters && <div className="flex items-center gap-2">{filters}</div>}
          {actions && (
            <div className="ml-auto flex items-center gap-2">{actions}</div>
          )}
        </Toolbar>
      )}

      <Table>
        <thead>
          <tr>
            {columns.map((c) => (
              <Th key={c.key} num={c.num} className={c.headerClassName}>
                {c.header}
              </Th>
            ))}
          </tr>
        </thead>

        {loading ? (
          <SkeletonRows rows={6} cols={columns.length} />
        ) : rows.length === 0 ? (
          <tbody>
            <tr>
              <td colSpan={columns.length}>
                {empty ?? (
                  <EmptyState
                    icon={<Inbox />}
                    title="Nothing here yet"
                    body={
                      search
                        ? `Nothing matches “${search}”. Try a shorter search.`
                        : "Records will appear here once they're created."
                    }
                  />
                )}
              </td>
            </tr>
          </tbody>
        ) : (
          <TableBody items={rows} rowKey={rowKey}>
            {(row, i) =>
              columns.map((c, ci) => (
                <Td
                  key={c.key}
                  num={c.num}
                  onClick={onRowClick ? () => onRowClick(row, i) : undefined}
                  className={cn(
                    c.mono && "font-mono",
                    onRowClick && "cursor-pointer",
                    ci === 0 && rowState && keyline(rowState(row, i)),
                    c.className,
                  )}
                >
                  {c.render ? c.render(row, i) : (row[c.key] ?? "—")}
                </Td>
              ))
            }
          </TableBody>
        )}
      </Table>

      {onPageChange && count > pageSize && (
        <Pagination
          summary={`${count} record${count === 1 ? "" : "s"} · showing ${from}–${to}`}
          onPrev={() => onPageChange(page - 1)}
          onNext={() => onPageChange(page + 1)}
          canPrev={page > 1}
          canNext={to < count}
        />
      )}
    </Card>
  );
}

/* -----------------------------------------------------------------------------
   Timeline
   -------------------------------------------------------------------------- */
const DOT_TONE = {
  ok: "bg-emer-500 ring-emer-200",
  risk: "bg-rose-500 ring-rose-200",
  live: "bg-teal-500 ring-teal-200",
  info: "bg-iris-500 ring-iris-200",
  idle: "bg-[var(--line-strong)] ring-[var(--line)]",
};

export function Timeline({ children, className }) {
  return <div className={cn("flex flex-col", className)}>{children}</div>;
}

export function TimelineItem({ state = "idle", title, meta, last, children }) {
  return (
    <div className="relative flex gap-3 pb-4.5 pl-6 last:pb-0">
      {!last && (
        <span className="absolute left-[5px] top-4 bottom-0 w-0.5 rounded bg-[var(--line)]" />
      )}
      <span
        className={cn(
          "absolute left-0 top-1.5 size-3 rounded-full ring-2",
          DOT_TONE[state],
        )}
      />
      <div className="min-w-0">
        <div className="text-[13px] text-primary">{title}</div>
        {meta && (
          <div className="font-mono text-[11.5px] text-tertiary">{meta}</div>
        )}
        {children}
      </div>
    </div>
  );
}

/* -----------------------------------------------------------------------------
   Page wrapper — route enter/exit
   -------------------------------------------------------------------------- */
export function Page({ children, className }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -4 }}
      transition={{ duration: 0.26, ease: EASE }}
      className={cn("mx-auto w-full max-w-[1460px] p-6", className)}
    >
      {children}
    </motion.div>
  );
}

/** Releases children in sequence — header, then tiles, then rows. */
export function Stagger({ gap = 0.045, delay = 0.04, className, children }) {
  return (
    <motion.div
      initial="initial"
      animate="animate"
      variants={{
        animate: { transition: { staggerChildren: gap, delayChildren: delay } },
      }}
      className={className}
    >
      {children}
    </motion.div>
  );
}

export function StaggerItem({ className, children }) {
  return (
    <motion.div
      variants={{
        initial: { opacity: 0, y: 10 },
        animate: {
          opacity: 1,
          y: 0,
          transition: { duration: 0.22, ease: EASE },
        },
      }}
      className={className}
    >
      {children}
    </motion.div>
  );
}

/* -----------------------------------------------------------------------------
   Aliases for names the app already imports. Cheap to keep, and they stop a
   rename cascade across 40 screens.
   -------------------------------------------------------------------------- */
export const Input = TextInput;
export const Label = ({ className, children }) => (
  <span
    className={cn("mb-1.5 block text-xs font-medium text-secondary", className)}
  >
    {children}
  </span>
);
export const Divider = ({ className }) => (
  <hr className={cn("my-4 border-line", className)} />
);
export const Spinner = ({ className }) => (
  <span
    role="status"
    aria-label="Loading"
    className={cn(
      "inline-block size-4 animate-spin rounded-full border-2 border-iris-200 border-t-iris-600",
      className,
    )}
  />
);
