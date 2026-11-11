import mongoose from "mongoose";
import { MaterialRequest, WorkOrder } from "../../models/index.js";
import { renderPurchaseOrderPdf } from "../pdf/purchaseOrderPdf.js";
import { loadLetterhead } from "../companySettings.js";
import { pickPlant } from "../plantDocuments.js";
import {
  FONT,
  createDocument,
  drawHeader,
  drawKeyValueGrid,
  finalise,
  toBuffer,
  contentWidth,
  bottomLimit,
} from "../pdf/letterhead.js";
import { fmtMoneyPlain, fmtNumPlain, fmtDatePlain } from "./format.js";

/**
 * The PDF that rides along with a notification.
 *
 * The purchase order already has a proper renderer — it goes to a supplier and
 * gets quoted back in disputes, so it earns bespoke layout. The internal
 * documents do not. A requisition emailed to an approver needs to show what is
 * being asked for, for what, and roughly what it costs.
 *
 * So one generic renderer takes a plain spec — title, meta pairs, a table, a
 * footer note — and every internal document describes itself as data. Adding the
 * next one is fifteen lines in `SPECS`.
 *
 * ── Header ────────────────────────────────────────────────────────────────
 *
 * Drawn by the shared letterhead kit from the document's OWN plant (logo,
 * name, GSTIN, accent, footer, page numbers), exactly as downloaded documents
 * are. An emailed copy and a downloaded copy of the same requisition can no
 * longer carry different headers, and a Baddi requisition can never go out on
 * the National letterhead.
 *
 * Returns null rather than throwing when a document cannot be rendered —
 * including when its plant's document profile is missing or incomplete. A
 * missing attachment is a degraded email; an exception here would take down a
 * notification that was otherwise fine. The reason is logged.
 */

function renderGeneric(spec, lh) {
  return (async () => {
    const doc = await createDocument(lh, { title: `${spec.title} ${spec.footer || ""}`.trim() });
    const x = doc.page.margins.left;
    const W = contentWidth(doc);
    const header = () => drawHeader(doc, lh, { title: spec.title.toUpperCase(), subtitle: spec.footer });

    let y = header();

    /* Meta */
    const meta = (spec.meta || []).filter((m) => m && m[1] != null && m[1] !== "");
    if (meta.length) y = drawKeyValueGrid(doc, x, y, W, meta, { columns: 3 }) + 10;

    /* Table */
    if (spec.table?.rows?.length) {
      const cols = spec.table.columns;
      const fixed = cols.reduce((a, c) => a + (c.width || 0), 0);
      const flexCount = cols.filter((c) => !c.width).length || 1;
      let cx = 0;
      const resolved = cols.map((c) => {
        const w = c.width || (W - fixed) / flexCount;
        const col = { ...c, w, x: cx };
        cx += w;
        return col;
      });

      const head = () => {
        doc.save().rect(x, y, W, 17).fill(lh.settings.accentColor).restore();
        doc.font(FONT.BOLD).fontSize(7.2).fillColor("#FFFFFF");
        for (const c of resolved) {
          doc.text(c.header.toUpperCase(), x + c.x + 4, y + 5.5, { width: c.w - 8, align: c.align || "left", lineBreak: false });
        }
        y += 17;
      };
      head();

      spec.table.rows.forEach((row, i) => {
        if (y + 18 > bottomLimit(doc)) {
          doc.addPage();
          y = header();
          head();
        }
        if (i % 2 === 1) doc.save().rect(x, y, W, 17).fill("#F8FAFC").restore();
        doc.font(FONT.REG).fontSize(8).fillColor("#0F172A");
        resolved.forEach((c, ci) => {
          /* One line per cell: PDFKit truncates with "…" only when given a height. */
          doc.text(String(row[ci] ?? "—"), x + c.x + 4, y + 5, {
            width: c.w - 8,
            height: 10,
            align: c.align || "left",
            ellipsis: true,
          });
        });
        y += 17;
        doc.save().moveTo(x, y).lineTo(x + W, y).lineWidth(0.4).strokeColor("#E2E8F0").stroke().restore();
      });
    }

    if (spec.total) {
      y += 8;
      doc.font(FONT.BOLD).fontSize(10).fillColor("#0F172A").text(spec.total, x, y, { width: W, align: "right" });
      y = doc.y;
    }

    if (spec.note) {
      y += 12;
      if (y + 30 > bottomLimit(doc)) { doc.addPage(); y = header(); }
      doc.font(FONT.REG).fontSize(7.8).fillColor("#64748B").text(spec.note, x, y, { width: W });
    }

    finalise(doc, lh, { documentNumber: spec.footer });
    return toBuffer(doc);
  })();
}

/* -------------------------------------------------------------------------- *
 * One spec per internal document
 * -------------------------------------------------------------------------- */

const SPECS = {
  async MaterialRequest(id) {
    const d = await MaterialRequest.findById(id)
      .populate("lines.item", "sku name")
      .populate("lines.uom", "code")
      .populate("workOrder", "number plant")
      .populate("salesOrder", "number")
      .populate("warehouse", "code name plant")
      .lean();
    if (!d) return null;

    return {
      title: "Purchase requisition",
      footer: d.number,
      plant: pickPlant(d.plant, d.workOrder?.plant, d.warehouse?.plant),
      meta: [
        ["Requisition", d.number],
        ["Raised", fmtDatePlain(d.date)],
        ["Work order", d.workOrder?.number || d.workOrderNumber],
        ["Sales order", d.salesOrder?.number],
        ["Needed by", fmtDatePlain(d.requiredBy)],
        ["Priority", d.priority],
        [
          "Store",
          d.warehouse ? `${d.warehouse.code} — ${d.warehouse.name}` : null,
        ],
        ["Approval", d.status],
      ],
      table: {
        columns: [
          { header: "#", width: 24 },
          { header: "Item" },
          { header: "BOM needs", width: 66, align: "right" },
          { header: "Free stock", width: 66, align: "right" },
          { header: "Requested", width: 70, align: "right" },
          { header: "Needed by", width: 70, align: "right" },
        ],
        rows: (d.lines || []).map((l, i) => [
          i + 1,
          `${l.item?.sku || ""}  ${l.item?.name || l.description || ""}`.trim(),
          fmtNumPlain(l.bomQty) || "—",
          fmtNumPlain(l.availableQty) || "—",
          `${fmtNumPlain(l.quantity)} ${l.uom?.code || ""}`.trim(),
          fmtDatePlain(l.requiredBy || d.requiredBy) || "—",
        ]),
      },
      /* A requisition is a request: no price on it (round 65) — the purchase team prices the order. */
      total: `${(d.lines || []).length} line(s)${d.requiredBy ? ` · needed by ${fmtDatePlain(d.requiredBy)}` : ""}`,
      note: d.remarks || undefined,
    };
  },

  async WorkOrder(id) {
    const d = await WorkOrder.findById(id)
      .populate("item", "sku name")
      .populate("components.item", "sku name")
      .populate("components.uom", "code")
      .populate("customer", "name")
      .lean();
    if (!d) return null;

    return {
      title: "Work order",
      footer: d.number,
      plant: pickPlant(d.plant),
      meta: [
        ["Work order", d.number],
        ["Product", `${d.item?.sku || ""} ${d.item?.name || ""}`.trim()],
        ["Quantity", fmtNumPlain(d.quantity, 0)],
        ["Sales order", d.salesOrderNumber],
        ["Customer", d.customer?.name],
        ["BOM", d.bomVersion ? `v${d.bomVersion}` : null],
        ["Drawing", d.designRevisionNo],
        ["Needed by", fmtDatePlain(d.requiredBy)],
      ],
      table: {
        columns: [
          { header: "#", width: 24 },
          { header: "Component" },
          { header: "Required", width: 70, align: "right" },
          { header: "Issued", width: 60, align: "right" },
          { header: "Short", width: 60, align: "right" },
        ],
        rows: (d.components || []).map((c, i) => [
          i + 1,
          `${c.item?.sku || ""}  ${c.item?.name || ""}`.trim(),
          `${fmtNumPlain(c.requiredQty)} ${c.uom?.code || ""}`.trim(),
          fmtNumPlain(c.issuedQty || 0),
          c.shortageQty > 0 ? fmtNumPlain(c.shortageQty) : "—",
        ]),
      },
      note: "Material figures are a snapshot from the last store check, not a live stock position.",
    };
  },
};

/**
 * Builds the nodemailer attachment for a document, or null.
 *
 * The purchase order delegates to its own renderer so the supplier-facing layout
 * and the emailed copy can never diverge — there is only one of them.
 */
export async function buildAttachment(entityType, doc) {
  const att = await buildPlainAttachment(entityType, doc);
  if (!att?.content) return att;
  /* What goes out by e-mail leaves locked and registered, like a download (pdf/protect.js). */
  try {
    const { protectPdf } = await import("../pdf/protect.js");
    const KIND = { PurchaseOrder: "PURCHASE_ORDER", MaterialRequest: "REQUISITION", WorkOrder: "WORK_ORDER", Grn: "GRN", VendorBill: "VENDOR_BILL", StoreRequisition: "STORE_REQUISITION", MroIssue: "MRO_ISSUE" };
    att.content = await protectPdf(att.content, { kind: KIND[entityType] || entityType, number: String(att.filename || "").replace(/\.pdf$/i, ""), channel: "EMAIL" });
  } catch (err) {
    console.error(`[notify] could not protect ${entityType} PDF:`, err.message);
  }
  return att;
}

async function buildPlainAttachment(entityType, doc) {
  try {
    const id = doc?._id || doc;
    if (!mongoose.isValidObjectId(String(id))) return null;

    if (entityType === "PurchaseOrder") {
      const { getPurchaseOrder } = await import("../procurementWorkflow.js");
      const po = await getPurchaseOrder(id);
      const approved =
        ["APPROVED", "PARTIAL", "COMPLETED"].includes(po.status) ||
        Boolean(po.approvedAt);
      const buffer = await renderPurchaseOrderPdf(po, { draft: !approved });
      return {
        filename: `${String(po.number).replace(/[^A-Za-z0-9._-]/g, "-")}${approved ? "" : "-DRAFT"}.pdf`,
        content: buffer,
        contentType: "application/pdf",
      };
    }

    /* The same renderer as the printed copy (pdf/internalDocuments.js), so the
       emailed and downloaded documents are identical. */
    const internal = await import("../pdf/internalDocuments.js");
    if (internal.SPECS[entityType]) {
      const { buffer, filename } = await internal.renderInternal(entityType, id);
      return { filename, content: buffer, contentType: "application/pdf" };
    }

    const build = SPECS[entityType];
    if (!build) return null;
    const spec = await build(id);
    if (!spec) return null;

    const lh = await loadLetterhead({ plant: spec.plant, documentLabel: spec.footer });
    const buffer = await renderGeneric(spec, lh);
    const number = spec.footer || entityType;
    return {
      filename: `${String(number).replace(/[^A-Za-z0-9._-]/g, "-")}.pdf`,
      content: buffer,
      contentType: "application/pdf",
    };
  } catch (err) {
    console.error(`[notify] could not build ${entityType} PDF:`, err.message);
    return null;
  }
}

export default { buildAttachment };
