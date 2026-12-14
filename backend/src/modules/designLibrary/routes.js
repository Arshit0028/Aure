import {Router} from 'express';
import mongoose from 'mongoose';
import multer from 'multer';
import {authenticate,requirePermission} from '../../middleware/auth.js';
import {asyncHandler,ok} from '../../utils/http.js';
import {badRequest,notFound} from '../../utils/errors.js';
import media, { blobBytes } from '../../services/productMedia.js';
import {ProductMediaBlob,MEDIA_SLOTS} from '../../models/productMedia.js';
import {zipProductFiles} from '../../services/productClientZip.js';
import {recordAudit} from '../../services/audit.js';
const M=n=>mongoose.model(n);
const router=Router();
const read=requirePermission('design.read');
const write=requirePermission('design.update','inventory.update');
const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:10*1024*1024,files:1}}).single('file');
const S=v=>String(v?._id??v??'');
const fields='sku name category subCategory productStatus isActive isManufactured specifications specSheet primaryImage images datasheets drawings gtps videos technicalDocuments';
const safeName=s=>String(s||'product').replace(/[^a-zA-Z0-9._-]/g,'_').slice(0,100);
async function product(id){
 if(!mongoose.isValidObjectId(id))throw notFound('Product not found.');
 const p=await M('Item').findOne({_id:id,isProduct:true}).select(fields).lean();
 if(!p)throw notFound('Product not found.');
 return p;
}
function attached(p,id){return Object.keys(MEDIA_SLOTS).some(k=>(p[k]||[]).some(v=>S(v)===S(id)));}
const bytes=blobBytes;
router.use(authenticate);
router.get('/',read,asyncHandler(async(req,res)=>{
 const page=Math.max(1,Math.min(10000,Math.floor(Number(req.query.page)||1))),limit=48;
 const q={isProduct:true};
 const term=String(req.query.q||'').trim().slice(0,100);
 // Literal regex, not user-provided pattern syntax.
 if(term){const rx=new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'i');q.$or=[{sku:rx},{name:rx},{category:rx},{subCategory:rx}];}
 const [rows,total]=await Promise.all([M('Item').find(q).select(fields.replace('specifications specSheet ','')).populate('primaryImage','filename url').sort({sku:1,_id:1}).skip((page-1)*limit).limit(limit).lean(),M('Item').countDocuments(q)]);
 ok(res,{rows,total,page,pages:Math.max(1,Math.ceil(total/limit))});
}));
router.get('/:id',read,asyncHandler(async(req,res)=>{
 const p=await product(req.params.id);
 const [files,boms,designs]=await Promise.all([
  media.listMedia(p._id),
  M('Bom').find({item:p._id,orderPackage:null,salesOrder:null}).select('code number version status isDefault').sort({version:-1}).lean(),
  M('DesignPackage').find({item:p._id,orderPackage:null,workOrder:null,customer:null,salesOrderNumber:{$in:[null,'']}}).select('code number title status currentRevision').populate('currentRevision','revisionNo status').sort({updatedAt:-1}).lean()
 ]);
 ok(res,{product:p,files,boms,designs});
}));
router.post('/:id/media/:slot',read,write,asyncHandler(async(req,res)=>{
 await product(req.params.id);
 await new Promise((resolve,reject)=>upload(req,res,err=>err?reject(badRequest(err.code==='LIMIT_FILE_SIZE'?'File exceeds 10 MB.':err.message)):resolve()));
 ok(res,await media.uploadMedia(req.params.id,req.params.slot,req.file,req.user));
}));
router.delete('/:id/media/:assetId',read,write,asyncHandler(async(req,res)=>{await product(req.params.id);ok(res,await media.removeMedia(req.params.id,req.params.assetId,req.user));}));
router.get('/:id/files/:assetId',read,asyncHandler(async(req,res)=>{
 const p=await product(req.params.id);const id=req.params.assetId;
 if(!mongoose.isValidObjectId(id)||!attached(p,id))throw notFound('File not on product.');
 const b=await ProductMediaBlob.findOne({item:p._id,fileAsset:id,detachedAt:null}).lean();
 if(!b)throw notFound('File not available in the ERP media store.');
 const data=await bytes(b);
 res.set({'Content-Type':b.mimeType,'Content-Disposition':'attachment; filename="'+safeName(b.fileName)+'"','Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}).send(data);
}));
router.post('/:id/client-package',read,write,asyncHandler(async(req,res)=>{
 const p=await product(req.params.id);
 const ids=req.body?.fileIds;
 if(req.body?.confirmClientSafe!==true||!Array.isArray(ids)||!ids.length||ids.length>40||new Set(ids).size!==ids.length||ids.some(id=>!mongoose.isValidObjectId(id)||!attached(p,id)))throw badRequest('Select files on this product and confirm they are approved for the intended client.');
 // Metadata first to bound memory. No arbitrary FileAsset URL is fetched.
 const q={item:p._id,fileAsset:{$in:ids},detachedAt:null};
 const meta=await ProductMediaBlob.find(q).select('size fileAsset').lean();
 if(meta.length!==ids.length||meta.reduce((n,b)=>n+Number(b.size||0),0)>38*1024*1024)throw badRequest('Select ERP-stored files totalling at most 38 MB.');
 const docs=await ProductMediaBlob.find(q).lean();
 if(docs.length!==ids.length||docs.reduce((n,b)=>n+Number(b.size||0),0)>38*1024*1024)throw badRequest('Selected files changed or exceed the package limit.');
 const description=[p.sku,p.name,p.specifications||'',...(p.specSheet||[]).map(r=>r.label+': '+r.value)].join('\n');
 const files=[]; let total=0;
 for(const b of docs){const data=await bytes(b);total+=data.length;if(total>38*1024*1024)throw badRequest('Selected files exceed the package limit.');files.push({name:b.fileName,data});}
 const zip=zipProductFiles([{name:'Product-specification.txt',data:Buffer.from(description)},...files]);
 await recordAudit({action:'EXPORT',module:'design',entityType:'Item',entityId:p._id,entityNumber:p.sku,actor:req.user,message:'Client package prepared: '+docs.length+' explicitly selected file(s)'});
 res.set({'Content-Type':'application/zip','Content-Disposition':'attachment; filename="'+safeName(p.sku)+'-client-package.zip"','Cache-Control':'private, no-store'}).send(zip);
}));
export default router;
