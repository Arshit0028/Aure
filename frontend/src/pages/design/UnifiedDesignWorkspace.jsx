import {useSearchParams,Link} from "react-router-dom";
import {useAuth} from "../../context/AuthContext.jsx";
import DesignInquiries from "./DesignInquiries.jsx";
import DesignDesk from "./DesignDesk.jsx";
import DesignWorkbench from "./DesignWorkbench.jsx";
import DocumentInbox from "./DocumentInbox.jsx";
import "../../styles/tower.css";
export default function UnifiedDesignWorkspace(){
 const {can,roleCodes}=useAuth();const [sp,setSp]=useSearchParams();
 const head=can("design.approve","approvals.approve","admin.update")||(roleCodes.includes("DESIGN_COORDINATOR")&&can("design.read"));
 const tabs=[["requests","Sales requests",DesignInquiries],["orders","Order design",DesignDesk],["my","My assignments",()=> <DesignWorkbench view="me"/>],...(head?[["team","Team queue",()=> <DesignWorkbench view="head"/>]]:[]),["documents","Document exchange",DocumentInbox]];
 const selected=tabs.find(t=>t[0]===sp.get("view"))||tabs[0];
 const View=selected[2];
 return <><nav className="design-workspace-tabs" aria-label="Design work views">{tabs.map(([key,label])=><button className="btn" key={key} aria-current={selected[0]===key?"page":undefined} onClick={()=>setSp({view:key})}>{label}</button>)}<Link className="btn btn--ghost" to="/design/library">Product library</Link></nav><View key={selected[0]}/></>;
}
