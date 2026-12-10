import { useRef } from "react";
import { useSearchParams } from "react-router-dom";
import { ClipboardList, FileCheck2, ShoppingCart, UserCheck, Users } from "lucide-react";
import { useAuth } from "../../context/AuthContext.jsx";
import DesignInquiries from "./DesignInquiries.jsx";
import DesignDesk from "./DesignDesk.jsx";
import DesignWorkbench from "./DesignWorkbench.jsx";
import DocumentInbox from "./DocumentInbox.jsx";
import "../../styles/focused-workspace.css";
import "../../styles/design-workspace.css";

/**
 * The Design work desk (/design/workspace?view=…): one place for the department's work, a view per
 * kind of work. Round 124 shows the views as tabs — they were options of a drop-down, so most
 * people never found anything but the first one. The views, their addresses and what each does are
 * unchanged.
 */
const MyWork = () => <DesignWorkbench view="me" />;
const TeamWork = () => <DesignWorkbench view="head" />;

export default function UnifiedDesignWorkspace() {
  const { can, roleCodes } = useAuth();
  const [sp, setSp] = useSearchParams();
  const head = can("design.approve", "approvals.approve", "admin.update") || (roleCodes.includes("DESIGN_COORDINATOR") && can("design.read"));
  const views = [
    { key: "orders", label: "Sales orders", icon: ShoppingCart, View: DesignDesk },
    { key: "requests", label: "Pre-sales requests", icon: ClipboardList, View: DesignInquiries },
    { key: "my", label: "My assignments", icon: UserCheck, View: MyWork },
    ...(head ? [{ key: "team", label: "Team assignments", icon: Users, View: TeamWork }] : []),
    { key: "documents", label: "Document exchange", icon: FileCheck2, View: DocumentInbox },
  ];
  const selected = views.find((v) => v.key === sp.get("view")) || views[0];
  const { View } = selected;
  const tabs = useRef(null);
  /* Arrow keys move between the tabs, as in any tab strip. */
  const onKey = (e) => {
    const i = views.findIndex((v) => v.key === selected.key);
    const to = e.key === "ArrowRight" ? (i + 1) % views.length : e.key === "ArrowLeft" ? (i - 1 + views.length) % views.length : e.key === "Home" ? 0 : e.key === "End" ? views.length - 1 : null;
    if (to == null) return;
    e.preventDefault();
    setSp({ view: views[to].key });
    setTimeout(() => tabs.current?.querySelectorAll('[role="tab"]')[to]?.focus(), 0);
  };

  return (
    <>
      <div className="dz-views" role="tablist" aria-label="Design work desk" ref={tabs} onKeyDown={onKey}>
        {views.map(({ key, label, icon: Icon }) => (
          <button key={key} type="button" role="tab" id={`dz-tab-${key}`} aria-selected={selected.key === key} aria-controls="dz-view-panel"
            tabIndex={selected.key === key ? 0 : -1} className="dz-view" onClick={() => setSp({ view: key })}>
            <Icon size={15} aria-hidden="true" /> {label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="dz-view-panel" aria-labelledby={`dz-tab-${selected.key}`}>
        <View key={selected.key} />
      </div>
    </>
  );
}
