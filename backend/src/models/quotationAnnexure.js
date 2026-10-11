import mongoose from 'mongoose';

/**
 * A PDF or Excel file attached to a quotation, printed into the quotation PDF
 * as its own annexure (D, E, …): Excel sheets drawn as tables in the
 * document's style, PDFs merged in as pages.
 *
 * Plant-owned through its quotation (tenancy/plantScope.js derives the plant
 * from the `quotation` reference).
 */
const register = (name, schema) => mongoose.models[name] || mongoose.model(name, schema);

export const ANNEXURE_KINDS = ['pdf', 'xlsx'];
export const ANNEXURE_MAX_BYTES = 15 * 1024 * 1024;

const quotationAnnexureSchema = new mongoose.Schema(
  {
    quotation: { type: mongoose.Schema.Types.ObjectId, ref: 'Quotation', required: true, index: true },
    title: { type: String, required: true, trim: true, maxlength: 120 },
    kind: { type: String, enum: ANNEXURE_KINDS, required: true },
    fileName: { type: String, required: true, maxlength: 200 },
    size: { type: Number, required: true },
    sha256: { type: String, required: true },
    pageCount: Number, // PDFs
    sheetNames: [String], // workbooks
    order: { type: Number, default: 0 },
    data: { type: Buffer, required: true },
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    detachedAt: { type: Date, default: null },
    detachedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true, collection: 'quotation_annexures' },
);
quotationAnnexureSchema.index({ quotation: 1, detachedAt: 1, order: 1 });

export const QuotationAnnexure = register('QuotationAnnexure', quotationAnnexureSchema);
export default QuotationAnnexure;
