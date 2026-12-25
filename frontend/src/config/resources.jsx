import {
  StatusPill,
  fmtDate,
  fmtMoney,
  fmtNum,
} from "../components/primitives.jsx";
import ItemCell from "../components/ItemCell.jsx";
import BulkTaxButton from "../components/BulkTaxButton.jsx";
import ItemMakeTidy from "../components/ItemMakeTidy.jsx";
import BulkGroupButton from "../components/BulkGroupButton.jsx";
import StandardChartButton from "../components/StandardChartButton.jsx";
import ItemRecordSummary from "../components/ItemRecordSummary.jsx";
import SupplierImportButton, { MSME_CATEGORIES, TDS_SECTIONS } from "../components/SupplierImportButton.jsx";

/**
 * Declarative config for the list screens that follow the standard
 * list → drawer-create → detail shape. Flow-heavy screens (work orders, GRNs,
 * design) have their own pages instead.
 */

const money = (key) => ({
  key,
  align: "right",
  mono: true,
  render: (r) => fmtMoney(pick(r, key)),
});
const qty = (key, d = 2) => ({
  key,
  align: "right",
  mono: true,
  render: (r) => fmtNum(pick(r, key), d),
});
const date = (key) => ({
  key,
  mono: true,
  render: (r) => fmtDate(pick(r, key)),
});
/* A column of status pills under a blank heading: fine to skim on a desktop,
   but on a phone the list stacks into labelled cards and an unlabelled pill has
   nothing to say what it is. A resource that wants its own wording still
   overrides it — { ...status("type"), header: "Type" }. */
const status = (key = "status", header = "Status") => ({
  key,
  header,
  render: (r) => <StatusPill value={pick(r, key)} />,
});
const pick = (obj, path) =>
  path.split(".").reduce((a, k) => (a == null ? a : a[k]), obj);

export const RESOURCES = {
  /* ---------------------------------- Sales -------------------------------- */
  leads: {
    title: "Leads",
    eyebrow: "Sales",
    url: "/sales/leads",
    module: "sales",
    subtitle: "Enquiries before they become quotations.",
    columns: [
      { key: "number", header: "Number", mono: true },
      { key: "title", header: "Title" },
      { key: "companyName", header: "Company" },
      { key: "contactName", header: "Contact" },
      { ...status("stage"), header: "Stage" },
      { ...money("expectedValue"), header: "Expected value" },
      { ...date("nextFollowUp"), header: "Follow up" },
    ],
    filters: [
      {
        key: "stage",
        label: "Stage",
        options: ["NEW", "QUALIFIED", "QUOTED", "WON", "LOST"],
      },
    ],
    form: [
      { name: "title", label: "Title", required: true },
      { name: "companyName", label: "Company" },
      { name: "contactName", label: "Contact person" },
      { name: "email", label: "Email", type: "email" },
      { name: "phone", label: "Phone" },
      { name: "expectedValue", label: "Expected value", type: "number" },
      {
        name: "source",
        label: "Source",
        type: "select",
        options: [
          "WEB",
          "REFERRAL",
          "EXHIBITION",
          "COLD_CALL",
          "EXISTING",
          "OTHER",
        ],
      },
      { name: "nextFollowUp", label: "Next follow up", type: "date" },
      { name: "notes", label: "Notes", type: "textarea" },
    ],
  },

  customers: {
    title: "Customers",
    eyebrow: "Sales",
    url: "/masters/customers",
    module: "sales",
    columns: [
      { key: "code", header: "Code", mono: true },
      { key: "name", header: "Name" },
      { key: "city", header: "City" },
      { key: "gstin", header: "GSTIN", mono: true },
      { ...money("creditLimit"), header: "Credit limit" },
      { ...money("outstanding"), header: "Outstanding" },
      {
        key: "creditHold",
        header: "Hold",
        render: (r) =>
          r.creditHold ? (
            <StatusPill value="ON HOLD" tone="alert" />
          ) : (
            <span className="muted">—</span>
          ),
      },
    ],
    form: [
      { name: "code", label: "Customer code", required: true },
      { name: "name", label: "Name", required: true },
      { name: "gstin", label: "GSTIN" },
      { name: "stateCode", label: "GST state code (if no GSTIN)" },
      { name: "email", label: "Email", type: "email" },
      { name: "phone", label: "Phone" },
      { name: "contactPerson", label: "Contact person" },
      { name: "billingAddress", label: "Billing address (building, street, area)", type: "textarea" },
      { name: "city", label: "City" },
      { name: "state", label: "State" },
      { name: "pincode", label: "PIN code" },
      { name: "country", label: "Country" },
      { name: "shippingAddress", label: "Delivery address (if different)", type: "textarea" },
      { name: "creditLimit", label: "Credit limit", type: "number" },
      {
        name: "paymentTermDays",
        label: "Payment terms (days)",
        type: "number",
      },
    ],
  },

  quotations: {
    title: "Quotations",
    eyebrow: "Sales",
    url: "/sales/quotations",
    module: "sales",
    detailPath: (r) => `/sales/quotations/${r._id}`,
    columns: [
      { key: "number", header: "Number", mono: true },
      { key: "customer.name", header: "Customer" },
      { key: "revision", header: "Rev", mono: true, align: "right" },
      { ...date("date"), header: "Date" },
      { ...date("validUntil"), header: "Valid until" },
      { ...money("grandTotal"), header: "Total" },
      status(),
    ],
    filters: [
      {
        key: "status",
        label: "Status",
        options: [
          "DRAFT",
          "PENDING_APPROVAL",
          "APPROVED",
          "REJECTED",
          "CANCELLED",
        ],
      },
    ],
  },

  salesOrders: {
    title: "Sales orders",
    eyebrow: "Sales",
    url: "/sales/orders",
    module: "sales",
    subtitle: "Approved orders drive MRP, reservations and work orders.",
    detailPath: (r) => `/sales/orders/${r._id}`,
    columns: [
      { key: "number", header: "Number", mono: true },
      { key: "customer.name", header: "Customer" },
      { key: "customerPoNumber", header: "Customer PO", mono: true },
      { ...date("date"), header: "Date" },
      { ...date("promisedDate"), header: "Promised" },
      { ...money("grandTotal"), header: "Total" },
      { ...status("deliveryStatus"), header: "Delivery" },
      status(),
    ],
    filters: [
      {
        key: "status",
        label: "Status",
        options: [
          "DRAFT",
          "PENDING_APPROVAL",
          "APPROVED",
          "PARTIAL",
          "COMPLETED",
          "REJECTED",
          "CANCELLED",
        ],
      },
    ],
  },

  invoices: {
    title: "Sales invoices",
    eyebrow: "Sales",
    url: "/sales/invoices",
    module: "sales",
    columns: [
      { key: "number", header: "Number", mono: true },
      { key: "customer.name", header: "Customer" },
      { ...date("date"), header: "Date" },
      { ...date("dueDate"), header: "Due" },
      { ...money("grandTotal"), header: "Total" },
      { ...money("outstanding"), header: "Outstanding" },
      status(),
    ],
    filters: [
      {
        key: "status",
        label: "Status",
        options: ["DRAFT", "POSTED", "CLOSED", "CANCELLED"],
      },
    ],
    actions: [
      {
        label: "Post to ledger",
        path: (r) => `/sales/invoices/${r._id}/post`,
        permission: "accounts.post",
        when: (r) => r.status === "DRAFT",
      },
    ],
  },

  receipts: {
    title: "Customer receipts",
    eyebrow: "Finance",
    url: "/sales/receipts",
    module: "accounts",
    createPath: "/sales/receipts/new",
    createLabel: "New receipt",
    /* Sales records receipts and advances; Finance posts them. */
    createPermissions: ["accounts.create", "sales.create"],
    subtitle: "Money received — recorded against the customer's accepted quotation; the order and its invoices inherit it. Sales or Finance records; Finance checks the bank and posts.",
    detailPath: (r) => `/sales/receipts/${r._id}`,
    columns: [
      { key: "number", header: "Number", mono: true },
      { key: "customer.name", header: "Customer" },
      { key: "quotationNumber", header: "Quotation", mono: true },
      { key: "salesOrder.number", header: "Sales order", mono: true },
      { key: "purpose", header: "For", render: (r) => ({ ADVANCE: "Advance", AGAINST_INVOICE: "Invoice", ON_ACCOUNT: "On account" })[r.purpose] || "Invoice" },
      { ...date("date"), header: "Date" },
      { key: "mode", header: "Mode" },
      { key: "referenceNo", header: "Reference", mono: true },
      { ...money("amount"), header: "Amount" },
      status(),
    ],
    actions: [
      {
        label: "Post",
        path: (r) => `/sales/receipts/${r._id}/post`,
        permission: "accounts.post",
        when: (r) => r.status === "DRAFT",
      },
    ],
  },

  /* -------------------------------- Purchase ------------------------------- */
  suppliers: {
    title: "Suppliers",
    eyebrow: "Purchase",
    url: "/masters/suppliers",
    module: "purchase",
    subtitle: "Open a supplier for its 360: approved items, POs, receipts, bills, payments and what is owed.",
    detailPath: (r) => `/purchase/suppliers/${r._id}`,
    /* Import the supplier list from Excel — the old system's export as it is (services/supplierIngest.js). */
    headerExtra: () => <SupplierImportButton />,
    filters: [
      { key: "msmeCategory", label: "MSME categories", options: MSME_CATEGORIES },
      { key: "tdsSection", label: "TDS sections", options: TDS_SECTIONS },
    ],
    columns: [
      { key: "code", header: "Code", mono: true },
      { key: "name", header: "Name" },
      { key: "city", header: "City", render: (r) => [r.city, r.state && r.state !== r.city ? r.state : null].filter(Boolean).join(", ") || "—" },
      { key: "gstin", header: "GSTIN", mono: true },
      { key: "registrationStatus", header: "Registration", render:r=>r.registrationStatus||"Legacy review" },
      { key: "msmeCategory", header: "MSME", render: (r) => (r.msmeCategory ? String(r.msmeCategory).replace(/^MSME-/, "") : "—") },
      { key: "paymentTerms", header: "Terms", render: (r) => r.paymentTerms || (r.paymentTermDays != null ? `${r.paymentTermDays} days` : "—") },
      { ...qty("rating", 1), header: "Rating" },
      { ...qty("onTimeDeliveryPct", 0), header: "On time %" },
      { ...money("outstanding"), header: "Outstanding" },
    ],
    form: [
      { name: "code", label: "Supplier code", required: true, hint: "Keep the old system's code (e.g. V000410) so bills and records match." },
      { name: "name", label: "Name", required: true },
      { name: "gstin", label: "GSTIN", hint: "State, GST state code and PAN are read from it. Leave blank for an unregistered supplier." },
      { name: "pan", label: "PAN" },
      { name: "registrationCategories", label: "Supply categories", type:"textarea" },
      { name: "contactPerson", label: "Contact person" },
      { name: "phone", label: "Phone" },
      { name: "alternatePhone", label: "Alternate phone" },
      { name: "email", label: "Email", type: "email" },
      { name: "billingAddress", label: "Address", type: "textarea" },
      { name: "city", label: "City" },
      { name: "state", label: "State", hint: "Only needed without a GSTIN." },
      { name: "pincode", label: "PIN code" },
      { name: "msmeCategory", label: "MSME category", type: "select", options: MSME_CATEGORIES, hint: "Micro and small enterprises must be paid within 45 days (MSMED Act)." },
      { name: "udyamNumber", label: "Udyam number" },
      { name: "tdsSection", label: "TDS section", type: "select", options: TDS_SECTIONS },
      { name: "paymentTerms", label: "Payment terms", hint: "As agreed, e.g. 45 Days from the Date of Invoice, 100% Advance, As Per PO." },
      { name: "paymentTermDays", label: "Payment days", type: "number", hint: "Days a bill is due in. Blank: the PO's terms apply." },
      { name: "advancePercent", label: "Advance %", type: "number" },
      { name: "deliveryLeadTime", label: "Delivery time (TAT)" },
      { name: "buyerName", label: "Buyer" },
      { name: "bankAccountNumber", label: "Bank account no." },
      { name: "bankIfsc", label: "IFSC" },
      { name: "bankName", label: "Bank", hint: "Read from the IFSC when blank." },
      { name: "notes", label: "Notes", type: "textarea" },
    ],
  },

  materialRequests: {
    title: "Material requests",
    eyebrow: "Purchase",
    url: "/purchase/material-requests",
    module: "purchase",
    columns: [
      { key: "number", header: "Number", mono: true },
      { ...date("date"), header: "Raised" },
      { ...date("requiredBy"), header: "Required by" },
      { key: "source", header: "Source" },
      {
        key: "lines",
        header: "Lines",
        align: "right",
        mono: true,
        render: (r) => r.lines?.length || 0,
      },
      status(),
    ],
  },

  purchaseOrders: {
    defaultQuery: { register: "purchaseOrders" },
    title: "Purchase orders",
    eyebrow: "Purchase",
    url: "/purchase/orders",
    module: "purchase",
    subtitle: "Orders consolidated from accepted requisitions, or manual with a reason. GST comes from the Item Master.",
    createPath: "/purchase/orders/new",
    createLabel: "New PO",
    createPermissions: ["purchase.create"],
    detailPath: (r) => `/purchase/orders/${r._id}`,
    columns: [
      { key: "number", header: "Number", mono: true },
      { key: "supplier.name", header: "Supplier" },
      { ...date("date"), header: "Date" },
      { ...date("expectedDate"), header: "Expected" },
      { ...money("grandTotal"), header: "Total" },
      { ...status("receiptStatus"), header: "Receipt" },
      { ...status("billingStatus"), header: "Billing" },
      { key: "manual", header: "Source", render: (r) => (r.poType === "SERVICE" ? "Service" : r.manual ? "Manual" : (r.materialRequests || []).length > 1 ? `${r.materialRequests.length} PRs` : r.materialRequest || (r.materialRequests || []).length ? "PR" : "—") },
      status(),
    ],
    filters: [
      { key: "poType", label: "Types", options: ["MATERIAL", "SERVICE"] },
      {
        key: "status",
        label: "Status",
        options: [
          "DRAFT",
          "PENDING_APPROVAL",
          "APPROVED",
          "PARTIAL",
          "COMPLETED",
          "REJECTED",
          "CANCELLED",
        ],
      },
    ],
  },

  /* Service POs: the same orders (one collection), only poType SERVICE — job work, installation, testing … */
  servicePurchaseOrders: {
    title: "Service purchase orders",
    eyebrow: "Purchase",
    url: "/purchase/orders",
    module: "purchase",
    defaultQuery: { poType: "SERVICE", register: "servicePurchaseOrders" },
    subtitle: "Orders for work, not goods. They carry the Service PO terms from Setup, are completed on the order (no gate, no stock), then billed and paid as usual.",
    createPath: "/purchase/service-orders/new",
    createLabel: "New service PO",
    createPermissions: ["purchase.create"],
    detailPath: (r) => `/purchase/orders/${r._id}`,
    columns: [
      { key: "number", header: "Number", mono: true },
      { key: "supplier.name", header: "Supplier" },
      { ...date("date"), header: "Date" },
      { ...date("expectedDate"), header: "Due" },
      { key: "for", header: "For", render: (r) => [r.salesOrder?.number, r.workOrder?.number].filter(Boolean).join(" / ") || "—" },
      { ...money("grandTotal"), header: "Total" },
      { ...status("receiptStatus"), header: "Completed" },
      { ...status("billingStatus"), header: "Billing" },
      status(),
    ],
    filters: [
      { key: "status", label: "Status", options: ["DRAFT", "PENDING_APPROVAL", "APPROVED", "PARTIAL", "COMPLETED", "REJECTED", "CANCELLED"] },
    ],
  },

  grns: {
    defaultQuery: { register: "grns" },
    title: "Goods receipts (GRN)",
    eyebrow: "Store",
    url: "/purchase/grns",
    module: "inventory",
    subtitle:
      "The store records the vehicle at the gate, creates the GRN from the gate entry, and posts it — only accepted quantity reaches stock. Purchase and Accounts read them here.",
    createPath: "/inventory/grns/from-gate",
    createLabel: "GRN from gate entry",
    createPermissions: ["inventory.create", "inventory.update"],
    detailPath: (r) => `/inventory/grns/${r._id}`,
    columns: [
      { key: "number", header: "Number", mono: true },
      { key: "supplier.name", header: "Supplier" },
      { key: "warehouse.code", header: "Warehouse", mono: true },
      { ...date("date"), header: "Date" },
      { key: "gateEntryNumber", header: "Gate entry", mono: true },
      { key: "supplierDcNumber", header: "Supplier DC", mono: true },
      { ...status("qcStatus"), header: "QC" },
      status(),
    ],
    filters: [
      {
        key: "status",
        label: "Status",
        options: ["DRAFT", "POSTED", "CANCELLED"],
      },
    ],
  },

  vendorBills: {
    defaultQuery: { register: "vendorBills" },
    title: "Vendor bills",
    eyebrow: "Purchase",
    url: "/purchase/bills",
    module: "purchase",
    subtitle: "Supplier invoices booked against posted receipts. The PO–GRN–invoice match is checked when a bill is posted; a supplier's invoice number is booked once.",
    createPath: "/purchase/bills/new",
    createLabel: "Bill from receipts",
    createPermissions: ["accounts.create", "purchase.create", "inventory.create", "inventory.update", "inventory.post"],
    detailPath: (r) => `/purchase/bills/${r._id}`,
    columns: [
      { key: "number", header: "Number", mono: true },
      { key: "supplierBillNo", header: "Supplier bill", mono: true },
      { key: "supplier.name", header: "Supplier" },
      { ...date("date"), header: "Date" },
      { ...money("grandTotal"), header: "Total" },
      {
        key: "match.priceVariance",
        header: "Rate variance",
        align: "right",
        mono: true,
        render: (r) => {
          const v = Number(r.match?.priceVariance || 0);
          if (Math.abs(v) <= 0.005) return "—";
          return <span style={{ color: v > 0 ? "var(--alert, #dc2626)" : "var(--ok, #16a34a)", fontWeight: 600 }}>{v > 0 ? "+" : ""}₹{v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>;
        },
      },
      { ...money("outstanding"), header: "Outstanding" },
      { key: "match.status", header: "Match", render: (r) => ({ MATCHED: "Matched", EXCEPTION: "Variance / Hold", OVERRIDDEN: "Accepted", NOT_CHECKED: "—" })[r.match?.status] || "—" },
      status(),
    ],
    filters: [
      { key: "status", label: "Status", options: ["DRAFT", "APPROVED", "POSTED", "CLOSED", "CANCELLED"] },
    ],
  },

  /* -------------------------------- Inventory ------------------------------ */
  items: {
    title: "Item master",
    eyebrow: "Store",
    /*
     * Materials and stock items — the complement of the Product Master.
     *
     * One collection, two masters. A storekeeper maintaining reorder levels on
     * copper strip and a sales engineer writing a transformer specification are
     * doing unrelated work on unrelated rows. /masters/materials is the Item
     * Master only, enforced by the server: products never appear in this list,
     * cannot be opened or edited from it, and a row added here is a material.
     */
    url: "/masters/materials",
    module: "inventory",
    /* A new unit on an item already on documents is changed everywhere it is used (round 112). */
    unitChange: true,
    /* Raw-material group tabs (Transformer, Assets …) with item counts. */
    groupTabs: true,
    /* Click a row to open the item; with inventory.update it can be edited (GST, HSN, reorder …). */
    editable: true,
    headerExtra: ({ query, reload, can }) => (can("inventory.update", "admin.update") ? (
      <>
        <BulkGroupButton from={query.materialGroup || "none"} onDone={reload} />
        <BulkTaxButton group={query.materialGroup && query.materialGroup !== "none" ? query.materialGroup : ""} onDone={reload} />
        {/* Items named "description (make)" → the description, makes listed on the item (round 115). */}
        <ItemMakeTidy onDone={reload} />
      </>
    ) : null),
    recordExtra: (r) => <ItemRecordSummary item={r} />,
    columns: [
      /* The makes and specification under the name — "Make: SIEMENS/SCHNEIDER" (round 115). */
      { key: "name", header: "Item", render: (r) => <ItemCell item={r} extra={r.description ? (r.description.length > 90 ? `${r.description.slice(0, 90)}…` : r.description) : undefined} /> },
      { key: "catalogueNo", header: "Cat. no.", render: r => r.catalogueNo ? <span className="mono">{r.catalogueNo}{r.catalogueMake && <span className="muted"> · {r.catalogueMake}</span>}</span> : <span className="muted">—</span> },
      { ...status("type"), header: "Type" },
      { key: "materialGroup.name", header: "Group", render: (r) => r.materialGroup ? <span className="grp-tag"><b>{r.materialGroup.code}</b> {r.materialGroup.name}</span> : <span className="muted">—</span> },
      { key: "category", header: "Category" },
      { key: "uom.code", header: "UOM", mono: true },
      { key: "tax.rate", header: "GST", render: (r) => (r.tax ? `${r.tax.rate ?? "—"}%` : <span className="muted" title="Set the tax so purchase orders can be raised for this item">not set</span>) },
      { key: "approvedSuppliers", header: "Approved suppliers", align: "right", render: (r) => { const n = new Set([...(r.approvedSuppliers || []).map((a) => String(a.supplier?._id || a.supplier)), ...(r.preferredSupplier ? [String(r.preferredSupplier?._id || r.preferredSupplier)] : [])]).size; return n || <span className="muted">none</span>; } },
      { ...money("movingAverageCost"), header: "Avg cost" },
      { ...qty("reorderLevel", 0), header: "Reorder at" },
    ],
    filters: [
      {
        key: "type",
        label: "Type",
        options: [
          "RAW",
          "WIP",
          "FG",
          "CONSUMABLE",
          "SPARE",
          "ASSET",
          "SERVICE",
        ],
      },
    ],
    form: [
      {
        name: "materialGroup",
        label: "Material group",
        type: "lookup",
        source: "/masters/material-groups",
        labelFormat: (g) => `${g.code} — ${g.name}`,
        hint: "Groups the item for searching and filtering, and sets its code series.",
      },
      { name: "sku", label: "Item code", type: "itemCode", groupField: "materialGroup", lockOnEdit: true },
      { name: "name", label: "Description", required: true, hint: "What the material is — not who makes it. The make goes below." },
      { name: "catalogueNo", label: "Catalogue / part number", hint: "Manufacturer's exact identifier, not the ERP item code. Preserve leading zeros." },
      { name: "catalogueMake", label: "Catalogue make / manufacturer", hint: "Identifies the make for this catalogue number." },
      /* Makes are a detail of the item, not part of its name (round 115). */
      { name: "description", label: "Makes and specification", type: "textarea", hint: "e.g. Make: SIEMENS/SCHNEIDER · Cat. no.: 5SL6106-7. Several makes: Makes: SIEMENS/SCHNEIDER; L&T." },
      {
        name: "type",
        label: "Type",
        type: "select",
        options: [
          "RAW",
          "WIP",
          "FG",
          "CONSUMABLE",
          "SPARE",
          "ASSET",
          "SERVICE",
        ],
        required: true,
      },
      {
        name: "uom",
        label: "Unit of measure",
        type: "lookup",
        source: "/masters/uoms",
        labelKey: "code",
        required: true,
      },
      { name: "category", label: "Category" },
      { name: "hsnSac", label: "HSN / SAC" },
      {
        name: "tax",
        label: "GST rate",
        type: "lookup",
        source: "/masters/taxes",
        labelFormat: (t) => `${t.name || t.code} — ${t.rate}%`,
        hint: "Purchase orders take GST from here; an item without it cannot be ordered.",
      },
      { name: "standardCost", label: "Standard cost", type: "number" },
      { name: "sellingPrice", label: "Selling price", type: "number" },
      { name: "reorderLevel", label: "Reorder level", type: "number" },
      { name: "reorderQty", label: "Reorder quantity", type: "number" },
      { name: "leadTimeDays", label: "Lead time (days)", type: "number" },
      { name: "isBatchTracked", label: "Batch tracked", type: "boolean" },
      { name: "isSerialTracked", label: "Serial tracked", type: "boolean" },
    ],
  },

  materialGroups: {
    title: "Material groups",
    eyebrow: "Store",
    subtitle: "Raw-material groups for the Item Master. The group code is the middle of the item code: TRF gives RM-TRF-0001, RM-TRF-0002 …",
    url: "/masters/material-groups",
    module: "inventory",
    columns: [
      { key: "code", header: "Code", mono: true },
      { key: "name", header: "Name" },
      { key: "codePrefix", header: "Code series", mono: true, render: (r) => `${r.codePrefix || "RM"}-${r.code}-${"0".repeat((r.digits || 4) - 1)}1` },
      { key: "description", header: "Description" },
    ],
    form: [
      { name: "code", label: "Group code", required: true, hint: "2–8 letters or digits, e.g. TRF. Becomes part of every item code in the group." },
      { name: "name", label: "Name", required: true, hint: "e.g. Transformer" },
      { name: "codePrefix", label: "Code prefix", hint: "Normally RM (raw material)." },
      { name: "digits", label: "Digits in the number", type: "number", hint: "4 gives RM-TRF-0001." },
      { name: "description", label: "Description", type: "textarea" },
    ],
  },

  movements: {
    title: "Stock movements",
    eyebrow: "Store",
    url: "/inventory/movements",
    module: "inventory",
    subtitle:
      "Receipts, issues, transfers and adjustments. Posting writes the ledger.",
    createPath: "/inventory/movements/new",
    createLabel: "Transfer / adjust / count",
    columns: [
      { key: "number", header: "Number", mono: true },
      { ...status("type"), header: "Type" },
      { ...date("date"), header: "Date" },
      { key: "fromWarehouse.code", header: "From", mono: true },
      { key: "toWarehouse.code", header: "To", mono: true },
      {
        key: "lines",
        header: "Lines",
        align: "right",
        mono: true,
        render: (r) => r.lines?.length || 0,
      },
      status(),
    ],
    filters: [
      {
        key: "type",
        label: "Type",
        options: ["RECEIPT", "ISSUE", "TRANSFER", "ADJUSTMENT", "OPENING"],
      },
    ],
    actions: [
      {
        label: "Post",
        path: (r) => `/inventory/movements/${r._id}/post`,
        permission: "inventory.post",
        when: (r) => r.status === "DRAFT",
      },
    ],
  },

  /* ------------------------------- Production ------------------------------ */
  boms: {
    defaultQuery: { register: "boms" },
    title: "Bills of material",
    eyebrow: "Production",
    url: "/production/boms",
    module: "production",
    createPath: "/production/boms/new",
    createLabel: "New BOM",
    detailPath: (r) => `/production/boms/${r._id}`,
    columns: [
      { key: "number", header: "BOM no.", mono: true },
      { key: "code", header: "Code", mono: true },
      { key: "item.name", header: "Product", render: (r) => <ItemCell item={r.item} /> },
      {
        key: "customerName",
        header: "Customer",
        render: (r) =>
          r.customerName ? (
            <span>
              {r.customerName}
              {r.customerCode ? <span className="mono" style={{ opacity: 0.7 }}> · {r.customerCode}</span> : null}
              {r.salesOrderNumber ? <div className="mono" style={{ fontSize: 11, opacity: 0.7 }}>{r.salesOrderNumber}</div> : null}
            </span>
          ) : (
            <span style={{ opacity: 0.5 }}>Standard</span>
          ),
      },
      { key: "version", header: "Ver", align: "right", mono: true },
      { key: "kind", header: "Kind" },
      {
        key: "components",
        header: "Components",
        align: "right",
        mono: true,
        render: (r) => r.componentCount ?? r.components?.length ?? 0,
      },
      status(),
    ],
    filters: [
      {
        key: "status",
        label: "Status",
        options: ["DRAFT", "PENDING_APPROVAL", "APPROVED", "REJECTED", "OBSOLETE"],
      },
    ],
  },

  workOrders: {
    title: "Work orders",
    eyebrow: "Production",
    url: "/production/work-orders",
    module: "production",
    subtitle:
      "A work order cannot be released until its design and material prerequisites clear.",
    detailPath: (r) => `/production/work-orders/${r._id}`,
    columns: [
      { key: "number", header: "Number", mono: true },
      { key: "item.name", header: "Product", render: (r) => <ItemCell item={r.item} /> },
      { ...qty("quantity", 0), header: "Qty" },
      { ...qty("producedQty", 0), header: "Produced" },
      { ...qty("scrapQty", 0), header: "Scrap" },
      { ...status("priority"), header: "Priority" },
      { ...date("plannedEnd"), header: "Planned end" },
      status(),
    ],
    filters: [
      {
        key: "status",
        label: "Status",
        options: [
          "DRAFT",
          "PENDING_APPROVAL",
          "APPROVED",
          "RELEASED",
          "PARTIAL",
          "COMPLETED",
          "CLOSED",
        ],
      },
      {
        key: "priority",
        label: "Priority",
        options: ["LOW", "NORMAL", "HIGH", "URGENT"],
      },
    ],
  },

  productionEntries: {
    title: "Production entries",
    eyebrow: "Production",
    url: "/production/entries",
    module: "production",
    columns: [
      { key: "number", header: "Number", mono: true },
      { key: "workOrder.number", header: "Work order", mono: true },
      { ...date("date"), header: "Date" },
      { key: "operationSeq", header: "Op", align: "right", mono: true },
      { ...qty("okQty", 0), header: "OK" },
      { ...qty("scrapQty", 0), header: "Scrap" },
      { ...qty("downtimeMinutes", 0), header: "Downtime (min)" },
      status(),
    ],
    actions: [
      {
        label: "Post",
        path: (r) => `/production/entries/${r._id}/post`,
        permission: "production.post",
        when: (r) => r.status === "DRAFT",
      },
    ],
  },

  /* --------------------------------- Quality ------------------------------- */
  inspections: {
    title: "Inspections",
    eyebrow: "Quality",
    url: "/quality/inspections",
    module: "quality",
    /* Rows open the detail screen — which is where reports are attached, and
       until now there was nowhere to attach them from. `detailPath` is the
       key ResourcePage already reads; inventing a second name for it would
       have failed silently. */
    detailPath: (row) => `/quality/inspections/${row._id}`,
    columns: [
      { key: "number", header: "Number", mono: true },
      { ...status("stage"), header: "Stage" },
      { key: "item.name", header: "Item", render: (r) => <ItemCell item={r.item} /> },
      { key: "referenceNumber", header: "Against", mono: true },
      { ...qty("acceptedQty", 0), header: "Accepted" },
      { ...qty("rejectedQty", 0), header: "Rejected" },
      { ...status("verdict"), header: "Verdict" },
    ],
    filters: [
      {
        key: "stage",
        label: "Stage",
        options: ["INCOMING", "IN_PROCESS", "FINAL"],
      },
      {
        key: "verdict",
        label: "Verdict",
        options: ["PENDING", "PASS", "FAIL", "PARTIAL"],
      },
    ],
  },

  ncrs: {
    title: "Non-conformance reports",
    eyebrow: "Quality",
    url: "/quality/ncrs",
    module: "quality",
    columns: [
      { key: "number", header: "Number", mono: true },
      { key: "item.name", header: "Item", render: (r) => <ItemCell item={r.item} /> },
      { key: "defect", header: "Defect" },
      { ...status("severity"), header: "Severity" },
      { ...status("disposition"), header: "Disposition" },
      { ...date("dueDate"), header: "Due" },
      status(),
    ],
    form: [
      {
        name: "item",
        label: "Item",
        type: "lookup",
        source: "/masters/items",
        labelKey: "sku",
      },
      { name: "quantity", label: "Quantity", type: "number" },
      {
        name: "severity",
        label: "Severity",
        type: "select",
        options: ["MINOR", "MAJOR", "CRITICAL"],
      },
      { name: "defect", label: "Defect", type: "textarea", required: true },
      { name: "rootCause", label: "Root cause", type: "textarea" },
      {
        name: "correctiveAction",
        label: "Corrective action",
        type: "textarea",
      },
      {
        name: "preventiveAction",
        label: "Preventive action",
        type: "textarea",
      },
      { name: "dueDate", label: "Due date", type: "date" },
    ],
  },

  /* ------------------------------- Maintenance ----------------------------- */
  machines: {
    title: "Machines",
    eyebrow: "Maintenance",
    url: "/production/machines",
    module: "production",
    columns: [
      { key: "code", header: "Code", mono: true },
      { key: "name", header: "Name" },
      { key: "workCenter.name", header: "Work centre" },
      status(),
      { ...date("lastMaintenanceAt"), header: "Last service" },
      { ...date("nextMaintenanceAt"), header: "Next due" },
    ],
    form: [
      { name: "code", label: "Machine code", required: true },
      { name: "name", label: "Name", required: true },
      {
        name: "workCenter",
        label: "Work centre",
        type: "lookup",
        source: "/admin/work-centers",
        labelKey: "name",
      },
      { name: "manufacturer", label: "Manufacturer" },
      { name: "serialNo", label: "Serial number" },
      { name: "hourlyRate", label: "Hourly rate", type: "number" },
      {
        name: "status",
        label: "Status",
        type: "select",
        options: ["RUNNING", "IDLE", "BREAKDOWN", "MAINTENANCE", "OFFLINE"],
      },
    ],
  },

  tickets: {
    title: "Breakdown tickets",
    eyebrow: "Maintenance",
    url: "/maintenance/tickets",
    module: "maintenance",
    columns: [
      { key: "number", header: "Number", mono: true },
      { key: "machine.code", header: "Machine", mono: true },
      { ...status("severity"), header: "Severity" },
      { key: "symptom", header: "Symptom" },
      { key: "assignedTo.name", header: "Technician" },
      { ...qty("downtimeMinutes", 0), header: "Downtime (min)" },
      status(),
    ],
    form: [
      {
        name: "machine",
        label: "Machine",
        type: "lookup",
        source: "/production/machines",
        labelKey: "code",
        required: true,
      },
      {
        name: "severity",
        label: "Severity",
        type: "select",
        options: ["LOW", "MEDIUM", "HIGH", "LINE_DOWN"],
      },
      {
        name: "symptom",
        label: "What is wrong",
        type: "textarea",
        required: true,
      },
      { name: "downtimeReason", label: "Downtime reason" },
    ],
  },

  shipments: {
    defaultQuery: { register: "shipments" },
    title: "Shipments",
    eyebrow: "Dispatch",
    url: "/dispatch/shipments",
    module: "dispatch",
    columns: [
      { key: "number", header: "Number", mono: true },
      { key: "customer.name", header: "Customer" },
      { ...date("date"), header: "Date" },
      { key: "transporter", header: "Transporter" },
      { key: "vehicleNumber", header: "Vehicle", mono: true },
      { key: "lrNumber", header: "LR", mono: true },
      status(),
    ],
    form: [
      {
        name: "customer",
        label: "Customer",
        type: "lookup",
        source: "/masters/customers",
        labelKey: "name",
      },
      { name: "transporter", label: "Transporter" },
      { name: "vehicleNumber", label: "Vehicle number" },
      { name: "driverName", label: "Driver" },
      { name: "driverPhone", label: "Driver phone" },
      { name: "lrNumber", label: "LR number" },
      { name: "freightCost", label: "Freight", type: "number" },
    ],
  },

  /* -------------------------------- Finance -------------------------------- */
  chart: {
    title: "Chart of accounts",
    eyebrow: "Finance",
    url: "/accounts/accounts",
    module: "accounts",
    /* Missing standard codes (1200, 1300, 2000, 4000 …) are created here; existing accounts are left as they are. */
    headerExtra: ({ reload, can }) => <StandardChartButton onDone={reload} canApply={can("admin.update", "accounts.approve")} />,
    /* Click an account to correct it; the server refuses a new type or code once it has postings. */
    editable: true,
    columns: [
      { key: "code", header: "Code", mono: true },
      { key: "name", header: "Account", render: (r) => <>{r.name}{r.isBank ? <span className="muted cr-small"> · cash / bank</span> : null}</> },
      { ...status("type"), header: "Type" },
      { key: "parent.name", header: "Parent" },
      { ...money("currentBalance"), header: "Balance" },
    ],
    filters: [
      {
        key: "type",
        label: "Type",
        options: ["ASSET", "LIABILITY", "EQUITY", "INCOME", "EXPENSE"],
      },
    ],
    form: [
      { name: "code", label: "Account code", required: true },
      { name: "name", label: "Account name", required: true },
      {
        name: "type",
        label: "Type",
        type: "select",
        options: ["ASSET", "LIABILITY", "EQUITY", "INCOME", "EXPENSE"],
        required: true,
      },
      { name: "isBank", label: "Cash or bank account (shows in Receipts and Supplier payments)", type: "boolean", hint: "A bank or cash account is an ASSET (a cash-credit / overdraft account may be a LIABILITY)." },
      { name: "openingBalance", label: "Opening balance", type: "number" },
    ],
  },

  expenses: {
    title: "Expenses",
    eyebrow: "Finance",
    url: "/accounts/expenses",
    module: "accounts",
    columns: [
      { key: "number", header: "Number", mono: true },
      { ...date("date"), header: "Date" },
      { key: "category", header: "Category" },
      { key: "description", header: "Description" },
      { key: "order", header: "For order", render: (r) => [r.salesOrder?.number, r.workOrder?.number].filter(Boolean).join(" / ") || "—" },
      { ...money("amount"), header: "Amount" },
      status(),
    ],
    form: [
      { name: "date", label: "Date", type: "date" },
      { name: "category", label: "Category" },
      /* Optional: book it to an order — once posted it counts in that order's cost and profit. */
      { name: "salesOrder", label: "For sales order (optional)", type: "lookup", source: "/accounts/cost-targets/sales-orders", labelKey: "label", hint: "Counts in the order's cost once posted. Freight on shipments and service POs are counted already — don't book them here too." },
      { name: "workOrder", label: "For work order (optional)", type: "lookup", source: "/accounts/cost-targets/work-orders", labelKey: "label", hint: "A work order brings its sales order." },
      {
        name: "account",
        label: "Expense account",
        type: "lookup",
        source: "/accounts/accounts",
        labelKey: "name",
        required: true,
      },
      {
        name: "paidThrough",
        label: "Paid through",
        type: "lookup",
        source: "/accounts/accounts",
        labelKey: "name",
      },
      { name: "amount", label: "Amount", type: "number", required: true },
      { name: "taxAmount", label: "Tax", type: "number" },
      { name: "description", label: "Description", type: "textarea" },
    ],
    actions: [
      {
        label: "Submit",
        path: (r) => `/accounts/expenses/${r._id}/submit`,
        permission: "accounts.create",
        when: (r) => r.status === "DRAFT",
      },
      {
        label: "Post",
        path: (r) => `/accounts/expenses/${r._id}/post`,
        permission: "accounts.post",
        when: (r) => r.status === "APPROVED",
      },
    ],
  },

  /* ---------------------------------- Admin -------------------------------- */
  users: {
    title: "Employee accounts",
    editable: true,
    explicitEdit: true,
    changedFieldsOnly: true,
    defaultQuery: { workingPlantOnly: true },
    subtitle: "Edit employee details here. Manage roles, plant access and shop floors in Assign employee access.",
    eyebrow: "Administration",
    url: "/admin/users",
    module: "admin",
    /* The starting password goes sealed (lib/passwordSeal.js, purpose "user-password"). */
    sealPasswords: "user-password",
    columns: [
      { key: "name", header: "Name" },
      { key: "email", header: "Email", mono: true },
      {
        key: "roles",
        header: "Roles",
        render: (r) => (r.roles || []).map((x) => x.code).join(", ") || "—",
      },
      { key: "department.name", header: "Department" },
      {
        key: "isActive",
        header: "Active",
        render: (r) => (
          <StatusPill
            value={r.isActive ? "ACTIVE" : "DISABLED"}
            tone={r.isActive ? "ok" : "neutral"}
          />
        ),
      },
    ],
    form: [
      { name: "name", label: "Full name", required: true },
      { name: "email", label: "Work email", type: "email", required: true },
      {
        name: "password",
        label: "Starting password",
        type: "password",
        createOnly: true,
        required: true,
        hint: "The user is asked to change this at first sign-in.",
      },
      {
        name: "roles",
        createOnly: true,
        label: "Roles",
        type: "multilookup",
        source: "/admin/roles",
        labelKey: "code",
      },
      {
        name: "department",
        label: "Department",
        type: "lookup",
        source: "/admin/departments",
        labelKey: "name",
      },
      { name: "employeeCode", label: "Employee code" },
      { name: "phone", label: "Phone" },
      /* Plant access is set here only when the user is created (afterCreate saves it as their
         plant access); later changes are made in Setup › Access › Plants. With strict plant
         access a user without a plant sees no plant records, and with one plant the server
         assigns it when none is ticked. */
      {
        name: "accessPlants",
        label: "Plants",
        type: "multilookup",
        source: "/plant-access/plants",
        labelFormat: (p) => [p.code, p.name].filter(Boolean).join(" · "),
        createOnly: true,
        hint: "The plants whose records this person works on. Leave empty when the company has one plant; it is assigned automatically.",
      },
      { name: "accessAllPlants", label: "All plants", type: "boolean", createOnly: true, hint: "Sees every plant (for people who work across plants)." },
      /* Divisions (Transformer, Medical …) when division isolation is used: without one a person sees
         no division's records and cannot raise a general store requisition. Saved on create only;
         changed later in Setup › Divisions & isolation. */
      {
        name: "accessDivisions",
        label: "Business security boundaries",
        type: "multilookup",
        source: "/access/divisions",
        labelKey: "name",
        createOnly: true,
        hint: "Select the existing security boundary first. The first selected is the primary boundary.",
      },
      { name: "accessAllDivisions", label: "All business boundaries", type: "boolean", createOnly: true, hint: "Explicitly grant access across business boundaries, subject to plant and module permissions." },
      { name: "accessOperationalDivisions", label: "Operational divisions / shop floors", type: "multilookup", source: "/access/operational-divisions", labelFormat: d => `${d.name} · ${d.plantFloor ? "Selected plant" : d.parent || "Shared service"}`, optionDisabled: (d, values) => d.plantFloor ? (values.accessAllPlants || (values.accessPlants || []).length !== 1 || !(values.accessPlants || []).map(String).includes(String(d.plant))) : !d.boundaryIds?.length || (!values.accessAllDivisions && !(values.accessDivisions || []).some(x => d.boundaryIds.includes(String(x)))), createOnly: true, hint: "Choose individual product lines within the selected business boundaries. Required for floor-restricted Production and Design work. Leave empty for shared departments where no floor restriction is intended." },
    ],
  },

  roles: {
    title: "Roles",
    eyebrow: "Administration",
    url: "/admin/roles",
    module: "admin",
    columns: [
      { key: "code", header: "Code", mono: true },
      { key: "name", header: "Name" },
      {
        key: "permissions",
        header: "Permissions",
        align: "right",
        mono: true,
        render: (r) =>
          r.permissions?.includes("*") ? "all" : r.permissions?.length || 0,
      },
      {
        key: "isSystem",
        header: "System",
        render: (r) =>
          r.isSystem ? <StatusPill value="SYSTEM" tone="info" /> : "—",
      },
    ],
    form: [
      { name: "code", label: "Role code", required: true },
      { name: "name", label: "Display name", required: true },
      { name: "description", label: "Description", type: "textarea" },
      { name: "permissions", label: "Permissions", type: "permissions" },
    ],
  },

  approvalPolicies: {
    title: "Approval policies",
    eyebrow: "Administration",
    url: "/admin/approval-policies",
    module: "admin",
    subtitle: "Which documents need sign-off, from whom, and at what value.",
    columns: [
      { key: "name", header: "Policy" },
      { key: "module", header: "Module", mono: true },
      { key: "documentType", header: "Document", mono: true },
      { ...money("minAmount"), header: "From" },
      {
        key: "maxAmount",
        header: "To",
        align: "right",
        mono: true,
        render: (r) =>
          r.maxAmount >= Number.MAX_SAFE_INTEGER
            ? "no cap"
            : fmtMoney(r.maxAmount),
      },
      {
        key: "steps",
        header: "Steps",
        align: "right",
        mono: true,
        render: (r) => r.steps?.length || 0,
      },
      {
        key: "enabled",
        header: "State",
        render: (r) => (
          <StatusPill
            value={r.enabled ? "ENABLED" : "DISABLED"}
            tone={r.enabled ? "ok" : "neutral"}
          />
        ),
      },
    ],
    form: [
      { name: "name", label: "Policy name", required: true },
      {
        name: "module",
        label: "Module",
        type: "select",
        options: [
          "sales",
          "purchase",
          "production",
          "accounts",
          "design",
          "quality",
          "inventory",
        ],
        required: true,
      },
      {
        name: "documentType",
        label: "Document type",
        required: true,
        hint: "Model name, e.g. SalesOrder, PurchaseOrder, WorkOrder, DesignRevision",
      },
      { name: "minAmount", label: "Applies from", type: "number" },
      { name: "maxAmount", label: "Applies up to", type: "number" },
      { name: "enabled", label: "Enabled", type: "boolean" },
      {
        name: "allowAdminOverride",
        label: "Allow admin override",
        type: "boolean",
      },
    ],
  },

  auditLog: {
    title: "Audit log",
    eyebrow: "Administration",
    url: "/admin/audit-events",
    module: "admin",
    subtitle:
      "Append-only. Entries cannot be edited or deleted, including by an admin.",
    readOnly: true,
    columns: [
      {
        key: "createdAt",
        header: "When",
        mono: true,
        render: (r) => new Date(r.createdAt).toLocaleString("en-IN"),
      },
      { ...status("action"), header: "Action" },
      { key: "entityType", header: "Entity" },
      { key: "entityNumber", header: "Number", mono: true },
      { key: "actor.name", header: "By" },
      { key: "message", header: "Detail" },
    ],
    filters: [
      {
        key: "module",
        label: "Module",
        options: [
          "sales",
          "purchase",
          "inventory",
          "production",
          "accounts",
          "design",
          "quality",
          "maintenance",
          "dispatch",
          "admin",
          "files",
          "ai",
        ],
      },
      {
        key: "action",
        label: "Action",
        options: [
          "CREATE",
          "UPDATE",
          "DELETE",
          "SUBMIT",
          "APPROVE",
          "REJECT",
          "POST",
          "RELEASE",
          "CANCEL",
          "OVERRIDE",
          "LOGIN",
          "IMPORT",
          "UPLOAD",
        ],
      },
    ],
  },
};


