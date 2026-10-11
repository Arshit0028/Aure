/**
 * Approval policies for the sales module, written against the roles this application
 * actually has.
 *
 * Names and value bands for SalesOrder match the two policies in your own seed exactly, so
 * seeding upserts onto them rather than creating rivals. That matters more than it looks:
 * the engine resolves by priority then recency, so a second "Sales order — standard" with a
 * different band would quietly take over whenever it happened to sort first.
 *
 * Approver roles are limited to what exists: MANAGEMENT signs off commercially, ACCOUNTS
 * signs off financially. There is no separate sales-manager or finance-controller role to
 * chain through, so three-level chains collapse to two rather than inventing a role nobody
 * is attached to — a step whose role has no members blocks the document permanently.
 */

export const SALES_APPROVAL_POLICIES = [
  /* ------------------------------- Quotations ------------------------------- */
  {
    module: "sales",
    documentType: "Quotation",
    name: "Quotation — auto approve small deals",
    minAmount: 0,
    maxAmount: 100000,
    priority: 0,
    steps: [],
  },
  {
    module: "sales",
    documentType: "Quotation",
    name: "Quotation — standard",
    minAmount: 100001,
    maxAmount: 1000000,
    priority: 10,
    steps: [
      {
        order: 1,
        name: "Sales head",
        approverType: "ROLE",
        roleCode: "MANAGEMENT",
        slaHours: 24,
      },
    ],
  },
  {
    module: "sales",
    documentType: "Quotation",
    name: "Quotation — high value",
    minAmount: 1000001,
    maxAmount: 10000000,
    priority: 20,
    steps: [
      {
        order: 1,
        name: "Sales head",
        approverType: "ROLE",
        roleCode: "MANAGEMENT",
        slaHours: 12,
      },
      {
        order: 2,
        name: "Finance sign-off",
        approverType: "ROLE",
        roleCode: "ACCOUNTS",
        slaHours: 24,
      },
    ],
  },
  {
    module: "sales",
    documentType: "Quotation",
    name: "Quotation — strategic",
    minAmount: 10000001,
    maxAmount: Number.MAX_SAFE_INTEGER,
    priority: 30,
    steps: [
      {
        order: 1,
        name: "Sales head",
        approverType: "ROLE",
        roleCode: "MANAGEMENT",
        slaHours: 8,
      },
      {
        order: 2,
        name: "Finance sign-off",
        approverType: "ROLE",
        roleCode: "ACCOUNTS",
        slaHours: 12,
      },
    ],
  },
  {
    /** Discount-driven rather than value-driven; the high priority is what makes it win. */
    module: "sales",
    documentType: "Quotation",
    name: "Quotation — deep discount",
    minAmount: 0,
    maxAmount: Number.MAX_SAFE_INTEGER,
    priority: 50,
    steps: [
      {
        order: 1,
        name: "Sales head — discount release",
        approverType: "ROLE",
        roleCode: "MANAGEMENT",
        slaHours: 8,
      },
    ],
  },

  /* ---------------------------- Quotation revision --------------------------- */
  {
    module: "sales",
    documentType: "QuotationRevision",
    name: "Quotation revision",
    minAmount: 0,
    maxAmount: Number.MAX_SAFE_INTEGER,
    priority: 10,
    steps: [
      {
        order: 1,
        name: "Sales head",
        approverType: "ROLE",
        roleCode: "MANAGEMENT",
        slaHours: 12,
      },
    ],
  },

  /* ---------------------------- Proforma invoices ---------------------------- */
  {
    module: "sales",
    documentType: "ProformaInvoice",
    name: "Proforma invoice",
    minAmount: 0,
    maxAmount: 2000000,
    priority: 10,
    steps: [
      {
        order: 1,
        name: "Accounts",
        approverType: "ROLE",
        roleCode: "ACCOUNTS",
        slaHours: 24,
      },
    ],
  },
  {
    module: "sales",
    documentType: "ProformaInvoice",
    name: "Proforma invoice — high value",
    minAmount: 2000001,
    maxAmount: Number.MAX_SAFE_INTEGER,
    priority: 20,
    steps: [
      {
        order: 1,
        name: "Accounts",
        approverType: "ROLE",
        roleCode: "ACCOUNTS",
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
  /* Names and bands deliberately identical to the ones in your own seed. */
  {
    module: "sales",
    documentType: "SalesOrder",
    name: "Sales order — standard",
    minAmount: 0,
    maxAmount: 500000,
    priority: 0,
    steps: [
      {
        order: 1,
        name: "Sales head",
        approverType: "ROLE",
        roleCode: "MANAGEMENT",
        slaHours: 24,
      },
    ],
  },
  {
    module: "sales",
    documentType: "SalesOrder",
    name: "Sales order — high value",
    minAmount: 500001,
    maxAmount: Number.MAX_SAFE_INTEGER,
    priority: 10,
    steps: [
      {
        order: 1,
        name: "Sales head",
        approverType: "ROLE",
        roleCode: "MANAGEMENT",
        slaHours: 12,
      },
      {
        order: 2,
        name: "Finance sign-off",
        approverType: "ROLE",
        roleCode: "ACCOUNTS",
        slaHours: 24,
      },
    ],
  },
  {
    module: "sales",
    documentType: "SalesOrder",
    name: "Sales order — customer on credit hold",
    minAmount: 0,
    maxAmount: Number.MAX_SAFE_INTEGER,
    priority: 60,
    steps: [
      {
        order: 1,
        name: "Accounts — credit release",
        approverType: "ROLE",
        roleCode: "ACCOUNTS",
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
 * Conditions, kept in code because the ApprovalPolicy schema has no `condition` path.
 *
 * A conditional policy that loses its condition matches everything, and these carry the
 * highest priorities — so without this map every quotation would route through the deep
 * discount chain and every order through credit release. Keyed by policy name; if you add a
 * `condition` field to the schema, the stored value takes precedence.
 */
export const POLICY_CONDITIONS = {
  "Quotation — deep discount": {
    field: "discountPercentEffective",
    op: "gt",
    value: 15,
  },
  "Sales order — customer on credit hold": {
    field: "customerOnCreditHold",
    op: "eq",
    value: true,
  },
};

export default SALES_APPROVAL_POLICIES;
