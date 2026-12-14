import mongoose from 'mongoose';

/**
 * The bytes behind a product's images, datasheets and drawings.
 *
 * The product (Item) keeps its slots as references to FileAsset — that is what
 * the Product Master screens already read and populate. Each upload creates a
 * FileAsset whose url points at /api/media/product/<blob id>, and the bytes
 * live here. Stored in the database rather than on local disk: a server move
 * or a container restart cannot orphan a product's photo, and it backs up with
 * everything else.
 *
 * Shared master data (see SHARED in tenancy/plantScope.js): a product's photo
 * is the same for every plant.
 */
const register = (name, schema) => mongoose.models[name] || mongoose.model(name, schema);

export const MEDIA_SLOTS = {
  images: { label: 'Product image', mime: ['image/png', 'image/jpeg'], maxBytes: 2 * 1024 * 1024 },
  datasheets: { label: 'Datasheet', mime: ['application/pdf', 'image/png', 'image/jpeg'], maxBytes: 10 * 1024 * 1024 },
  drawings: { label: 'Drawing', mime: ['application/pdf', 'image/png', 'image/jpeg'], maxBytes: 10 * 1024 * 1024 },
  gtps: {label:'GTP',mime:['application/pdf','image/png','image/jpeg'],maxBytes:10*1024*1024,private:true},
  videos: {label:'Product video',mime:['video/mp4'],maxBytes:10*1024*1024,private:true},
  technicalDocuments: {label:'Technical document',mime:['application/pdf','image/png','image/jpeg'],maxBytes:10*1024*1024,private:true},
};

const productMediaBlobSchema = new mongoose.Schema(
  {
    item: { type: mongoose.Schema.Types.ObjectId, ref: 'Item', required: true, index: true },
    slot: { type: String, enum: Object.keys(MEDIA_SLOTS), required: true },
    fileAsset: { type: mongoose.Schema.Types.ObjectId, ref: 'FileAsset', index: true },
    fileName: { type: String, required: true, maxlength: 200 },
    mimeType: { type: String, required: true },
    size: { type: Number, required: true },
    sha256: { type: String, required: true },
    data: { type: Buffer, required: function () { return !this.cloudinaryBlob?.publicId; } },
    cloudinaryBlob: { publicId: String, size: Number, sha256: String },
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    /* Removed from the product — kept, because issued documents still show it. */
    detachedAt: { type: Date, default: null },
    detachedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true, collection: 'product_media_blobs' },
);

export const ProductMediaBlob = register('ProductMediaBlob', productMediaBlobSchema);
export default ProductMediaBlob;
