import {useSearchParams} from "react-router-dom";
import {useAuth} from "../../context/AuthContext.jsx";
import DesignInquiries from "./DesignInquiries.jsx";
import DesignDesk from "./DesignDesk.jsx";
import DesignWorkbench from "./DesignWorkbench.jsx";
import DocumentInbox from "./DocumentInbox.jsx";
import "../../styles/focused-workspace.css";
export default function UnifiedDesignWorkspace(){
 const {can,roleCodes}=useAuth();const [sp,setSp]=useSearchParams();
 const head=can("design.approve","approvals.approve","admin.update")||(roleCodes.includes("DESIGN_COORDINATOR")&&can("design.read"));
 const views=[["orders","Sales Orders",DesignDesk],["requests","Pre-sales requests",DesignInquiries],["my","My assignments",()=> <DesignWorkbench view="me"/>],...(head?[["team","Team assignments",()=> <DesignWorkbench view="head"/>]]:[]),["documents","Document exchange",DocumentInbox]];
 const selected=views.find(t=>t[0]===sp.get("view"))||views[0],View=selected[2];
 return <><div className="focus-workspace-nav"><label>Design work area<select className="input" value={selected[0]} onChange={e=>setSp({view:e.target.value})}>{views.map(([key,label])=><option key={key} value={key}>{label}</option>)}</select></label><span>Open a Sales Order and complete its next permitted action without leaving this work desk.</span></div><View key={selected[0]}/></>;
}
