/**
 * Configurable multi-level approval policies for the sales module.
 *
 * These are seed rows for the existing ApprovalPolicy collection, not hard-coded rules —
 * everything here is editable from the admin screen at runtime. Resolution picks the
 * highest-priority policy whose module, documentType and value band match the document.
 *
 * `roleCode` is resolved to a real Role _id by the seeder.
 */

export const SALES_APPROVAL_POLICIES = [
  /* ------------------------------- Quotations ------------------------------- */
  {
    code: "QT-AUTO",
    module: "sales",
    documentType: "Quotation",
    name: "Quotation — auto approve small deals",
    description:
      "Below the threshold a salesperson may send without waiting on anyone.",
    minAmount: 0,
    maxAmount: 100000,
    priority: 0,
    autoApprove: true,
    steps: [],
  },
  {
    code: "QT-STD",
    module: "sales",
    documentType: "Quotation",
    name: "Quotation — standard",
    minAmount: 100001,
    maxAmount: 1000000,
    priority: 10,
    steps: [
      {
        order: 1,
        name: "Sales Manager",
        approverType: "ROLE",
        roleCode: "SALES_MANAGER",
        slaHours: 24,
        allowDelegate: true,
      },
    ],
  },
  {
    code: "QT-HIGH",
    module: "sales",
    documentType: "Quotation",
    name: "Quotation — high value",
    minAmount: 1000001,
    maxAmount: 10000000,
    priority: 20,
    steps: [
      {
        order: 1,
        name: "Sales Manager",
        approverType: "ROLE",
        roleCode: "SALES_MANAGER",
        slaHours: 12,
      },
      {
        order: 2,
        name: "Finance sign-off",
        approverType: "ROLE",
        roleCode: "FINANCE",
        slaHours: 24,
      },
    ],
  },
  {
    code: "QT-STRATEGIC",
    module: "sales",
    documentType: "Quotation",
    name: "Quotation — strategic",
    minAmount: 10000001,
    maxAmount: Number.MAX_SAFE_INTEGER,
    priority: 30,
    steps: [
      {
        order: 1,
        name: "Sales Manager",
        approverType: "ROLE",
        roleCode: "SALES_MANAGER",
        slaHours: 8,
      },
      {
        order: 2,
        name: "Finance sign-off",
        approverType: "ROLE",
        roleCode: "FINANCE",
        slaHours: 12,
      },
      {
        order: 3,
        name: "Management",
        approverType: "ROLE",
        roleCode: "MANAGEMENT",
        slaHours: 24,
      },
    ],
  },
  {
    /**
     * Discount-driven rather than value-driven. `condition` is evaluated against the document
     * by resolvePolicy(); it beats the value bands because of its higher priority.
     */
    code: "QT-DISCOUNT",
    module: "sales",
    documentType: "Quotation",
    name: "Quotation — deep discount",
    description:
      "Any quotation discounting more than 15% needs management regardless of value.",
    minAmount: 0,
    maxAmount: Number.MAX_SAFE_INTEGER,
    priority: 50,
    condition: { field: "discountPercentEffective", op: "gt", value: 15 },
    steps: [
      {
        order: 1,
        name: "Sales Manager",
        approverType: "ROLE",
        roleCode: "SALES_MANAGER",
        slaHours: 8,
      },
      {
        order: 2,
        name: "Management",
        approverType: "ROLE",
        roleCode: "MANAGEMENT",
        slaHours: 24,
      },
    ],
  },

  /* ---------------------------- Quotation revision --------------------------- */
  {
    code: "QT-REV",
    module: "sales",
    documentType: "QuotationRevision",
    name: "Quotation revision",
    description:
      "Revisions re-enter approval, but only one step unless the value grew.",
    minAmount: 0,
    maxAmount: Number.MAX_SAFE_INTEGER,
    priority: 10,
    steps: [
      {
        order: 1,
        name: "Sales Manager",
        approverType: "ROLE",
        roleCode: "SALES_MANAGER",
        slaHours: 12,
      },
    ],
  },

  /* ---------------------------- Proforma invoices ---------------------------- */
  {
    code: "PI-STD",
    module: "sales",
    documentType: "ProformaInvoice",
    name: "Proforma invoice",
    minAmount: 0,
    maxAmount: 2000000,
    priority: 10,
    steps: [
      {
        order: 1,
        name: "Finance",
        approverType: "ROLE",
        roleCode: "FINANCE",
        slaHours: 24,
      },
    ],
  },
  {
    code: "PI-HIGH",
    module: "sales",
    documentType: "ProformaInvoice",
    name: "Proforma invoice — high value",
    minAmount: 2000001,
    maxAmount: Number.MAX_SAFE_INTEGER,
    priority: 20,
    steps: [
      {
        order: 1,
        name: "Finance",
        approverType: "ROLE",
        roleCode: "FINANCE",
        slaHours: 12,
      },
      {
        order: 2,
        name: "Management",
        approverType: "ROLE",
        roleCode: "MANAGEMENT",
        slaHours: 24,
      },
    ],
  },

  /* ------------------------------- Sales orders ------------------------------ */
  {
    code: "SO-STD",
    module: "sales",
    documentType: "SalesOrder",
    name: "Sales order — standard",
    minAmount: 0,
    maxAmount: 1000000,
    priority: 10,
    steps: [
      {
        order: 1,
        name: "Sales Manager",
        approverType: "ROLE",
        roleCode: "SALES_MANAGER",
        slaHours: 24,
      },
    ],
  },
  {
    code: "SO-HIGH",
    module: "sales",
    documentType: "SalesOrder",
    name: "Sales order — high value",
    minAmount: 1000001,
    maxAmount: Number.MAX_SAFE_INTEGER,
    priority: 20,
    steps: [
      {
        order: 1,
        name: "Sales Manager",
        approverType: "ROLE",
        roleCode: "SALES_MANAGER",
        slaHours: 12,
      },
      {
        order: 2,
        name: "Finance — credit check",
        approverType: "ROLE",
        roleCode: "FINANCE",
        slaHours: 12,
      },
      {
        order: 3,
        name: "Management",
        approverType: "ROLE",
        roleCode: "MANAGEMENT",
        slaHours: 24,
      },
    ],
  },
  {
    code: "SO-CREDIT-HOLD",
    module: "sales",
    documentType: "SalesOrder",
    name: "Sales order — customer on credit hold",
    description:
      "Finance must clear any order for a customer flagged on credit hold.",
    minAmount: 0,
    maxAmount: Number.MAX_SAFE_INTEGER,
    priority: 60,
    condition: { field: "customerOnCreditHold", op: "eq", value: true },
    steps: [
      {
        order: 1,
        name: "Finance — credit release",
        approverType: "ROLE",
        roleCode: "FINANCE",
        slaHours: 8,
      },
      {
        order: 2,
        name: "Management",
        approverType: "ROLE",
        roleCode: "MANAGEMENT",
        slaHours: 24,
      },
    ],
  },
];

/**
 * Conditions, kept in code as well as on the policy document.
 *
 * The ApprovalPolicy schema in this repo has no `condition` path, so a condition written
 * into the seed is stripped on save. That is worse than it sounds: a conditional policy that
 * loses its condition matches *everything* and, because these carry high priority, would
 * route every quotation through the deep-discount chain.
 *
 * resolvePolicy() consults this map whenever the stored document has no condition of its
 * own, keyed by policy name. Add `condition` to your ApprovalPolicy schema and this becomes
 * redundant — the stored value takes precedence.
 */
export const POLICY_CONDITIONS = {
  "Quotation — deep discount": {
    field: "discountPercentEffective",
    op: "gt",
    value: 15,
  },
  /* Opt-in: an administrator who adds an approval policy with this exact name (Setup › approval
     policies, Quotation) sends every quotation whose terms differ from the approved template to
     that policy's approvers. Nothing changes until such a policy exists. */
  "Quotation — non-standard terms": {
    field: "termsDeviated",
    op: "eq",
    value: true,
  },
  "Sales order — customer on credit hold": {
    field: "customerOnCreditHold",
    op: "eq",
    value: true,
  },
};

export default SALES_APPROVAL_POLICIES;
