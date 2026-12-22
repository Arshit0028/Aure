import PriceDesk from "./PriceDesk.jsx";
import {useSearchParams} from "react-router-dom";
import {useAuth} from "../../context/AuthContext.jsx";
import CostingRequests from "./CostingRequests.jsx";
import {InquiryCostingList} from "./InquiryCosting.jsx";
import WoCosting from "./WoCosting.jsx";
import "../../styles/tower.css";
export default function CostingWorkspace(){
 const {can}=useAuth();const [sp,setSp]=useSearchParams();
 const tabs=[["requests","Costing requests",CostingRequests],...(can("costing.update","costing.approve","profit.read")?[["inquiries","Inquiry estimates",InquiryCostingList]]:[]),["work","Work Order actuals",WoCosting],...(can("costing.update","costing.import")?[["pricing","Panel quotations",PriceDesk]]:[])];
 const selected=tabs.find(t=>t[0]===sp.get("view"))||tabs[0];const View=selected[2];
 return <><nav className="design-workspace-tabs" aria-label="Costing views">{tabs.map(([key,label])=><button key={key} className="btn" aria-current={selected[0]===key?"page":undefined} onClick={()=>setSp({view:key})}>{label}</button>)}</nav><View key={selected[0]}/></>;
}
