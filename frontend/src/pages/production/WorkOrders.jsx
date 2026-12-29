import { PageHeader } from "../../components/primitives.jsx";
import ShopfloorWorkOrders from "./ShopfloorWorkOrders.jsx";

export default function WorkOrders() {
  return <>
    <PageHeader eyebrow="Production" title="Production work desk"
      subtitle="Confirmed orders appear here immediately. You can plan and start work after Design hands them over." />
    <ShopfloorWorkOrders embedded />
  </>;
}
