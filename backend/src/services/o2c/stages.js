/**
 * The order-to-cash process, step by step, as the plant's flowchart draws it.
 *
 * Every box and decision on the chart has a stable code here. The codes are what the tracker,
 * the board, the audit history and the reports use, so they never change meaning: a new step
 * gets a new code, a retired one keeps its number unused.
 *
 *   O2C-1xx  Sales & order intake          O2C-5xx  Production & quality
 *   O2C-2xx  Engineering                   O2C-6xx  Dispatch
 *   O2C-3xx  Costing, approval & release   O2C-7xx  Finance & closure
 *   O2C-4xx  Planning & materials
 *
 * kind:  TASK      a piece of work with an owner
 *        DECISION  a yes / no on the chart; `yes` and `no` name where each answer leads
 *        LOOP      the work done on the "no" branch before the flow comes back
 * source: DOCUMENT  read from an existing document (quotation, work order, GRN, shipment …)
 *         RECORD    a record kept on the order lifecycle (services/o2c/lifecycle.js)
 */

export const PHASES = [
  { key: 'SALES', code: 'O2C-1', name: 'Sales & order intake', department: 'Sales' },
  { key: 'ENGINEERING', code: 'O2C-2', name: 'Engineering', department: 'Design' },
  { key: 'COSTING', code: 'O2C-3', name: 'Costing, approval & release', department: 'Costing / Management' },
  { key: 'MATERIALS', code: 'O2C-4', name: 'Planning & materials', department: 'Production / Store / Purchase' },
  { key: 'PRODUCTION', code: 'O2C-5', name: 'Production & quality', department: 'Production / Quality' },
  { key: 'DISPATCH', code: 'O2C-6', name: 'Dispatch', department: 'Dispatch / Accounts' },
  { key: 'FINANCE', code: 'O2C-7', name: 'Finance & closure', department: 'Accounts / Sales' },
];

const T = (code, key, name, department, extra = {}) => ({ code, key, name, department, kind: 'TASK', source: 'DOCUMENT', ...extra });
const D = (code, key, name, department, yes, no, extra = {}) => ({ code, key, name, department, kind: 'DECISION', source: 'DOCUMENT', yes, no, ...extra });
const L = (code, key, name, department, extra = {}) => ({ code, key, name, department, kind: 'LOOP', source: 'DOCUMENT', ...extra });

export const STAGES = [
  /* ------------------------------ 1. Sales & order intake ------------------------------ */
  T('O2C-101', 'ENQUIRY', 'Customer Enquiry', 'Sales', { phase: 'SALES', next: 'O2C-102' }),
  T('O2C-102', 'QUOTATION', 'Sales Department: Prepare Quotation', 'Sales', { phase: 'SALES', next: 'O2C-103' }),
  D('O2C-103', 'QUOTATION_ACCEPTED', 'Quotation Accepted?', 'Sales', 'O2C-105', 'O2C-104', { phase: 'SALES' }),
  L('O2C-104', 'QUOTATION_REVISE', 'Revise Quotation / Close Enquiry', 'Sales', { phase: 'SALES', next: 'O2C-102' }),
  T('O2C-105', 'CUSTOMER_PO', 'Receive Customer PO / Work Order', 'Sales', { phase: 'SALES', next: 'O2C-106' }),
  T('O2C-106', 'COMMERCIAL_REVIEW', 'Sales: Review Commercial Terms, Scope and Delivery', 'Sales', { phase: 'SALES', source: 'RECORD', next: 'O2C-107' }),
  D('O2C-107', 'PO_CLEAR', 'PO Clear and Complete?', 'Sales', 'O2C-109', 'O2C-108', { phase: 'SALES', source: 'RECORD' }),
  L('O2C-108', 'PO_CLARIFICATION', 'Obtain Clarification / Revised PO from Customer', 'Sales', { phase: 'SALES', source: 'RECORD', next: 'O2C-106' }),
  T('O2C-109', 'SALES_ORDER', 'Create Sales Order in ERP', 'Sales', { phase: 'SALES', next: 'O2C-110' }),
  T('O2C-110', 'DESIGN_HANDOVER', 'Sales Handover to Design Department', 'Sales', { phase: 'SALES', source: 'RECORD', next: 'O2C-201' }),

  /* ------------------------------------ 2. Engineering ---------------------------------- */
  T('O2C-201', 'TECHNICAL_REVIEW', 'Design: Technical Review of PO and Specifications', 'Design', { phase: 'ENGINEERING', source: 'RECORD', next: 'O2C-202' }),
  D('O2C-202', 'TECHNICAL_COMPLETE', 'Technical Inputs Complete?', 'Design', 'O2C-205', 'O2C-203', { phase: 'ENGINEERING', source: 'RECORD' }),
  L('O2C-203', 'TECHNICAL_CLARIFICATION', 'Raise Technical Clarification through Sales', 'Design / Sales', { phase: 'ENGINEERING', source: 'RECORD', next: 'O2C-204' }),
  L('O2C-204', 'CUSTOMER_CLARIFICATION', 'Customer Clarification / Approval', 'Sales', { phase: 'ENGINEERING', source: 'RECORD', next: 'O2C-201' }),
  T('O2C-205', 'FINAL_DRAWINGS', 'Prepare Final Drawings', 'Design', { phase: 'ENGINEERING', next: 'O2C-206' }),
  T('O2C-206', 'FINAL_BOM', 'Prepare Final Bill of Material', 'Design', { phase: 'ENGINEERING', next: 'O2C-301' }),

  /* ------------------------------ 3. Costing, approval & release -------------------------- */
  /* Costing is the design department's: the design engineer finalises the actual cost (BOM, cost
     sheet and the other cost heads) and submits it with the margin. */
  T('O2C-301', 'PRODUCT_COSTING', 'Prepare Detailed Product Costing', 'Design', { phase: 'COSTING', next: 'O2C-302' }),
  T('O2C-302', 'ORDER_MARGIN', 'Calculate Order Margin', 'Design', { phase: 'COSTING', source: 'RECORD', next: 'O2C-303' }),
  T('O2C-303', 'SUBMIT_TO_MANAGEMENT', 'Submit Costing and Margin to Management', 'Design', { phase: 'COSTING', source: 'RECORD', next: 'O2C-304' }),
  D('O2C-304', 'MANAGEMENT_APPROVAL', 'Management Approval?', 'Management', 'O2C-308', 'O2C-305', { phase: 'COSTING', source: 'RECORD' }),
  L('O2C-305', 'COST_OPTIMISATION', 'Cost Optimization / Commercial Review', 'Design / Sales', { phase: 'COSTING', source: 'RECORD', next: 'O2C-306' }),
  D('O2C-306', 'CUSTOMER_REVISION', 'Customer Revision Required?', 'Management / Sales', 'O2C-307', 'O2C-205', { phase: 'COSTING', source: 'RECORD' }),
  L('O2C-307', 'SALES_AMENDMENT', 'Sales Negotiation / Amendment', 'Sales', { phase: 'COSTING', source: 'RECORD', next: 'O2C-201' }),
  T('O2C-308', 'FREEZE', 'Freeze Drawings and Final BOM', 'Design', { phase: 'COSTING', source: 'RECORD', next: 'O2C-309' }),
  T('O2C-309', 'PRODUCTION_HANDOVER', 'Design Handover to Production Department', 'Design', { phase: 'COSTING', source: 'RECORD', next: 'O2C-401' }),

  /* -------------------------------- 4. Planning & materials ------------------------------ */
  T('O2C-401', 'PRODUCTION_PLANNING', 'Production Planning and Scheduling', 'Production', { phase: 'MATERIALS', source: 'RECORD', next: 'O2C-402' }),
  T('O2C-402', 'MRP', 'Material Requirement Planning', 'Store', { phase: 'MATERIALS', next: 'O2C-403' }),
  D('O2C-403', 'MATERIAL_AVAILABLE', 'Material Available?', 'Store', 'O2C-407', 'O2C-404', { phase: 'MATERIALS' }),
  T('O2C-404', 'PURCHASE_REQUISITION', 'Raise Purchase Requisition', 'Store', { phase: 'MATERIALS', next: 'O2C-405' }),
  T('O2C-405', 'PURCHASE_RECEIPT', 'Purchase and Material Receipt', 'Purchase', { phase: 'MATERIALS', next: 'O2C-406' }),
  T('O2C-406', 'INCOMING_QC', 'Incoming QC and Store Entry', 'Quality / Store', { phase: 'MATERIALS', next: 'O2C-407' }),
  T('O2C-407', 'MATERIAL_ISSUE', 'Issue Material to Production', 'Store', { phase: 'MATERIALS', next: 'O2C-501' }),

  /* -------------------------------- 5. Production & quality ------------------------------ */
  T('O2C-501', 'MANUFACTURING', 'Manufacturing / Assembly', 'Production', { phase: 'PRODUCTION', next: 'O2C-502' }),
  T('O2C-502', 'STAGE_INSPECTION', 'Stage Inspection and Testing', 'Quality', { phase: 'PRODUCTION', next: 'O2C-503' }),
  D('O2C-503', 'QC_ACCEPTED', 'QC Accepted?', 'Quality', 'O2C-505', 'O2C-504', { phase: 'PRODUCTION' }),
  L('O2C-504', 'REWORK', 'Rework / Rectification', 'Production', { phase: 'PRODUCTION', next: 'O2C-502' }),
  T('O2C-505', 'FINAL_INSPECTION_PACKING', 'Final Inspection and Packing', 'Quality / Dispatch', { phase: 'PRODUCTION', next: 'O2C-601' }),

  /* ------------------------------------- 6. Dispatch -------------------------------------- */
  T('O2C-601', 'DISPATCH_CLEARANCE', 'Dispatch Clearance', 'Sales / Dispatch', { phase: 'DISPATCH', next: 'O2C-602' }),
  T('O2C-602', 'CHALLAN_GATE_PASS', 'Delivery Challan / Gate Pass', 'Dispatch', { phase: 'DISPATCH', next: 'O2C-603' }),
  T('O2C-603', 'TAX_INVOICE_EWAY', 'Tax Invoice and E-Way Bill', 'Accounts', { phase: 'DISPATCH', next: 'O2C-604' }),
  T('O2C-604', 'DISPATCH', 'Dispatch to Customer', 'Dispatch / Gate', { phase: 'DISPATCH', next: 'O2C-605' }),
  T('O2C-605', 'POD', 'Delivery Acknowledgement / POD', 'Dispatch', { phase: 'DISPATCH', next: 'O2C-701' }),

  /* --------------------------------- 7. Finance & closure --------------------------------- */
  T('O2C-701', 'GST_ACCOUNTING', 'Sales and GST Accounting', 'Accounts', { phase: 'FINANCE', next: 'O2C-702' }),
  T('O2C-702', 'INVENTORY_RECEIVABLES', 'Update Inventory and Receivables', 'Accounts / Store', { phase: 'FINANCE', next: 'O2C-703' }),
  T('O2C-703', 'PAYMENT_FOLLOW_UP', 'Payment Follow-up', 'Accounts / Sales', { phase: 'FINANCE', next: 'O2C-704' }),
  D('O2C-704', 'PAYMENT_RECEIVED', 'Payment Received?', 'Accounts', 'O2C-706', 'O2C-705', { phase: 'FINANCE' }),
  L('O2C-705', 'OUTSTANDING_REMINDER', 'Outstanding Reminder and Ageing', 'Accounts / Sales', { phase: 'FINANCE', next: 'O2C-703' }),
  T('O2C-706', 'RECEIPT_ADJUSTMENT', 'Receipt Entry and Invoice Adjustment', 'Accounts', { phase: 'FINANCE', next: 'O2C-707' }),
  T('O2C-707', 'CLOSE_SALES_ORDER', 'Close Sales Order', 'Sales', { phase: 'FINANCE', source: 'RECORD' }),
];

export const STAGE = Object.fromEntries(STAGES.map((s) => [s.code, s]));
export const STAGE_BY_KEY = Object.fromEntries(STAGES.map((s) => [s.key, s]));
export const codeOf = (key) => STAGE_BY_KEY[key]?.code;

/**
 * Contract review of the customer's PO (ISO 9001 8.2.3): each point OK, not OK or not applicable.
 * A "not OK" anywhere makes the PO unclear — a clarification is raised with the customer.
 */
export const COMMERCIAL_CHECKLIST = [
  { key: 'PO_MATCHES_OFFER', label: 'PO references our quotation and its revision; items and quantities match' },
  { key: 'PRICE', label: 'Prices, discounts and order value match the accepted offer' },
  { key: 'SCOPE', label: 'Scope of supply, specifications and accessories are stated and agreed' },
  { key: 'DELIVERY', label: 'Delivery schedule is stated and achievable' },
  { key: 'PAYMENT', label: 'Payment terms (advance, credit days) are agreed' },
  { key: 'TAXES_FREIGHT', label: 'Taxes, freight, packing, insurance and delivery basis are stated' },
  { key: 'WARRANTY_LD', label: 'Warranty, guarantee and penalty / LD clauses are acceptable' },
  { key: 'INSPECTION_DOCS', label: 'Inspection, testing and document requirements are understood' },
  { key: 'PARTY_DETAILS', label: 'Billing / shipping address and GSTIN are correct' },
];

/** Design's review of the PO and specifications: are the technical inputs complete? */
export const TECHNICAL_CHECKLIST = [
  { key: 'SPECIFICATION', label: 'Technical specification / datasheet received' },
  { key: 'STANDARDS', label: 'Applicable standards (IS / IEC) and ratings identified' },
  { key: 'PARAMETERS', label: 'Key parameters (rating, voltage, losses, impedance, dimensions) confirmed' },
  { key: 'GTP_DRAWINGS', label: 'GTP / drawings for customer approval identified (if required)' },
  { key: 'TESTS', label: 'Routine / type / special tests and witness requirements known' },
  { key: 'ACCESSORIES', label: 'Fittings, accessories, finish and packing requirements known' },
  { key: 'FEASIBILITY', label: 'Manufacturable with our design, materials and facilities' },
];

export default { PHASES, STAGES, STAGE, STAGE_BY_KEY, codeOf, COMMERCIAL_CHECKLIST, TECHNICAL_CHECKLIST };
