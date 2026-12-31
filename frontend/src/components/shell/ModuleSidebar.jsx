import { memo, useMemo } from "react";
import { NavLink } from "react-router-dom";
import { motion } from "framer-motion";
import { PanelLeftClose } from "lucide-react";
import { cn } from "../../lib/cn.js";
import { spring } from "../../theme/motion.js";
import { Button } from "../ui.jsx";
import { isNavItemActive } from "./navMatch.js";

const SideLink = memo(function SideLink({ item, moduleId, active, count, onNavigate }) {
  const Icon = item.icon;
  const prefetchPath = String(item.to || "").split("?")[0];

  return (
    <NavLink
      to={item.to}
      end={item.end}
      data-prefetch={prefetchPath}
      state={{ module: moduleId }}
      onClick={onNavigate}
      aria-current={active ? "page" : undefined}
      className={cn(
        "ms-side-link group relative flex gap-2.5 leading-snug outline-none",
        item.hint ? "items-start" : "items-center",
        active && "ms-side-link--active",
      )}
    >
      {active && (
        <motion.span
          layoutId={`ms-side-active-${moduleId}`}
          transition={spring.layout}
          className="ms-side-pill"
          aria-hidden="true"
        />
      )}
      <span className={cn("ms-side-icon relative z-10", item.hint && "mt-px")}>
        <Icon className="size-[16px]" strokeWidth={1.8} aria-hidden="true" />
      </span>
      <span className="relative z-10 min-w-0 flex-1 break-words">
        {item.label}
        {item.hint && (
          <span className="mt-0.5 block text-[11.5px] font-normal leading-snug text-tertiary">
            {item.hint}
          </span>
        )}
      </span>
      {count > 0 && (
        <span
          className={cn(
            "relative z-10 ml-auto grid h-4.5 min-w-5 place-items-center rounded-full px-1.5 font-mono text-[10.5px] font-semibold",
            item.tone === "risk"
              ? "bg-rose-500 text-white"
              : item.tone === "warn"
                ? "bg-amber-500 text-ink-900"
                : "bg-ink-100 text-secondary",
          )}
        >
          {count}
        </span>
      )}
    </NavLink>
  );
});

/**
 * Secondary module sidebar displaying the screens inside the active module.
 * Supports both standard pathname matching and query-parameter tabs (?tab=...) cleanly.
 */
const ModuleSidebar = memo(function ModuleSidebar({
  module,
  pathname,
  search,
  counts,
  onNavigate,
  hidden,
  onCollapse,
  sidebarShortcut,
}) {
  const ModuleIcon = module.icon;
  const allItems = useMemo(
    () => (module.sections || []).flatMap((s) => s.items.filter((i) => !i.hidden)),
    [module.sections],
  );

  return (
    <div
      id="module-sidebar"
      inert={hidden}
      className={cn(
        "h-full shrink-0 overflow-hidden transition-[width] duration-200 ease-out motion-reduce:transition-none",
        hidden ? "w-0" : "w-[min(224px,calc(100vw-88px))]",
      )}
    >
      <div data-hue={module.hue || "iris"} className="ms-sidebar flex h-full w-[min(224px,calc(100vw-88px))] flex-col">
        <div className="ms-side-header">
          <div className="flex items-center gap-2">
            <span className="ms-module-emblem" aria-hidden="true">
              {ModuleIcon ? <ModuleIcon size={18} strokeWidth={1.8} /> : <span className="size-2 rounded-full bg-current" />}
            </span>
            <span className="ms-module-title min-w-0 flex-1 truncate">
              {module.label}
            </span>
            {onCollapse && (
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={onCollapse}
                aria-label="Collapse sidebar"
                aria-controls="module-sidebar"
                aria-expanded="true"
                title={`Collapse sidebar (${sidebarShortcut})`}
                className="-mr-1.5 hidden text-tertiary hover:text-primary lg:inline-flex"
              >
                <PanelLeftClose />
              </Button>
            )}
          </div>
          <p className="ms-module-caption">
            {module.caption}
          </p>
        </div>

        <motion.nav
          key={module.id}
          initial={{ opacity: 0, x: -6 }}
          animate={{ opacity: 1, x: 0 }}
          transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
          aria-label={`${module.label} navigation`}
          className="ms-side-nav min-h-0 flex-1 space-y-4 overflow-y-auto"
        >
          {module.sections.map((section, i) => (
            <div key={section.label || i}>
              {section.label && (
                <div className="ms-section-label">
                  {section.label}
                </div>
              )}
              <div className="space-y-0.5">
                {section.items.filter((item) => !item.hidden).map((item) => (
                  <SideLink
                    key={item.to}
                    item={item}
                    moduleId={module.id}
                    active={isNavItemActive(item, pathname, search, allItems)}
                    count={item.badge ? counts?.[item.badge] : undefined}
                    onNavigate={onNavigate}
                  />
                ))}
              </div>
            </div>
          ))}
        </motion.nav>
      </div>
    </div>
  );
});

export default ModuleSidebar;
