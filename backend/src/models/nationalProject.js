import { registerWorkspaceIndexes } from './workspaceIndexes.js';
import mongoose from 'mongoose';
import { makeSchema, model } from './base.js';
import { STATUSES, DOCUMENT_TYPES, MAX_POINTS } from '../modules/projects/policy.js';
const {Schema}=mongoose;
const oid=(ref,required=true)=>({type:Schema.Types.ObjectId,ref,required});
const cents=(required=true)=>({type:Number,required,min:0,validate:Number.isSafeInteger});
const positive={type:Number,required:true,min:0.000001,max:1e12};
const takeoff=new Schema({item:oid('Item'),sku:String,name:String,uom:String,planned:positive,issued:{type:Number,default:0},approvedLimit:{type:Number,default:0},source:String},{_id:false});
const point=new Schema({
  code:{type:String,required:true}, description:{type:String,required:true},kind:{type:String,enum:['WORK','PRODUCT','MATERIAL']},
  scopePart:{type:String,enum:['CIVIL','SUPPLY','ERECTION','SITC','OM']},
  annexure:String,
  executionMode:{type:String,enum:['IN_HOUSE','SUBCONTRACT','MIXED'],default:'IN_HOUSE'},
  subcontractBudget:{...cents(false),default:0},preferredVendor:{type:String,trim:true,maxlength:180},
  item:oid('Item'),sku:String,uom:String,hsnSac:String, quantity:positive,rate:{type:Number,required:true,min:0},amount:cents(),printedRate:{type:Number,min:0},rateBasis:{type:String,enum:['PRINTED_AMOUNT']},gst:{type:Number,min:0,max:100},tax:cents(false),
  source:String, manager:oid('User',false),budget:{...cents(false),default:0},executed:{type:Number,default:0},billed:{type:Number,default:0},
  executedLimit:{type:Number,default:0},materialCost:{...cents(false),default:0},expenses:{...cents(false),default:0},
  materials:{type:[takeoff],default:[]}
});
const awardItem=new Schema({label:{type:String,required:true},source:String,scopePart:{type:String,enum:['CIVIL','SUPPLY','ERECTION','SITC','OM']},annexure:String,amount:cents()},{_id:false});
const termClause=new Schema({
  id:String,
  category:{type:String,enum:['PAYMENT','DELIVERY','BG_SECURITY','LD_PENALTY','TAXES_GST','WARRANTY_DLP','INSPECTION_QC','SCOPE_RESPONSIBILITY','GENERAL'],default:'GENERAL'},
  clauseNo:String,
  title:String,
  text:{type:String,required:true},
  sourceId:String,
  sourceName:String,
  page:String,
  annexure:String,
},{_id:false});
const projectSchema=makeSchema({
  deletedAt:Date, deletedBy:oid('User',false),
  archivedKeys:{contractKey:String,sourceSelectionKey:String},
  plant:oid('Plant'),number:{type:String,required:true},contractKey:{type:String,required:true},name:{type:String,required:true},
  clientName:{type:String,required:true},tenderNo:String,awardNo:String,poNo:String,schedule:String,site:String,awardDate:Date,completionDate:Date,
  salesOrder:oid('SalesOrder',false),manager:oid('User'),viewers:[oid('User',false)],status:{type:String,enum:STATUSES,default:'TENDERING'},
  revision:{type:Number,default:1},version:{type:Number,default:0},sourceHash:String,sourceSelectionKey:{type:String,required:true},sourceName:String,sourceReview:Schema.Types.Mixed,
  points:{type:[point],validate:v=>v.length>0&&v.length<=MAX_POINTS},contractValue:cents(),contractTax:cents(false),taxComplete:Boolean,taxMethod:{type:String,enum:["GROUP","LINE","SCHEDULE"],default:"GROUP"},
  awardValue:cents(false),awardTaxBasis:{type:String,enum:['INCL_GST','EXCL_GST','UNSPECIFIED'],default:'UNSPECIFIED'},awardBreakdown:{type:[awardItem],default:undefined},
  termsAndConditions:{type:[termClause],default:[]},
  totalBilled:{...cents(false),default:0},totalDiscount:{...cents(false),default:0},totalExpense:{...cents(false),default:0},totalMaterial:{...cents(false),default:0},cashOut:{...cents(false),default:0},cashIn:{...cents(false),default:0},
  approvalMatrix:{revisionApprover:oid('User',false),excessApprover:oid('User',false),expenseApprover:oid('User',false),finalApprover:oid('User',false),expenseLimit:{...cents(false),default:0},approvers:[oid('User',false)]},closedAt:Date,closedBy:oid('User',false)
});
// Keep deleted projects out of cards, lookups, detail, reports and reminders.
projectSchema.pre(/^find|^countDocuments$/, function () {
  this.where({ deletedAt: null });
});
projectSchema.index({plant:1,contractKey:1},{unique:true});
projectSchema.index({plant:1,number:1},{unique:true});
projectSchema.index({plant:1,sourceSelectionKey:1},{unique:true});
projectSchema.index({plant:1,status:1,updatedAt:-1});
registerWorkspaceIndexes(projectSchema, 'nationalprojects');
export const NationalProject=model('NationalProject',projectSchema);

const eventSchema=makeSchema({
  plant:oid('Plant'),project:oid('NationalProject'),point:Schema.Types.ObjectId,requestKey:{type:String,required:true},sourceKey:String,
  kind:{type:String,enum:['EXPENSE','ISSUE','EXECUTION','EXCESS','REVISION','RA_BILL','PAYMENT','ASSIGNMENT','STATUS','BUDGET','MATERIAL_PLAN'],required:true},
  accountingKey:String, accountingRef:Schema.Types.ObjectId, accountingKind:{type:String,enum:['SalesInvoice','JournalEntry']},
  status:{type:String,enum:['PENDING','APPROVED','REJECTED','POSTED'],required:true},date:{type:Date,default:Date.now},
  description:String,amount:{...cents(false),default:0},cash:{...cents(false),default:0},data:Schema.Types.Mixed,decidedBy:oid('User',false),decidedAt:Date
});
eventSchema.index({plant:1,project:1,requestKey:1},{unique:true});
eventSchema.index({plant:1,sourceKey:1},{unique:true,partialFilterExpression:{sourceKey:{$type:'string'}}});
eventSchema.index({plant:1,project:1,createdAt:-1});
eventSchema.index({plant:1,accountingKey:1},{unique:true,partialFilterExpression:{accountingKey:{$type:'string'}}});
export const NationalProjectEvent=model('NationalProjectEvent',eventSchema);

const docSchema=makeSchema({
  plant:oid('Plant'),project:oid('NationalProject'),kind:{type:String,enum:DOCUMENT_TYPES,required:true},documentKey:{type:String,required:true,default:'DEFAULT'},revision:{type:Number,required:true},
  status:{type:String,enum:['DRAFT','SUBMITTED','APPROVED','REVISE'],default:'DRAFT'},name:{type:String,required:true},mime:{type:String,required:true},checksum:{type:String,required:true},
  bytes:{type:Number,required:true},content:{type:Buffer,select:false,required:function(){return !this.gridfsId;}},gridfsId:{type:Schema.Types.ObjectId,select:false},clientReference:String,
  bgNumber:String,bank:String,bgValue:cents(false),validityDate:Date,approvedBy:oid('User',false),approvedAt:Date
});
docSchema.index({plant:1,project:1,kind:1,documentKey:1,revision:1},{unique:true});
docSchema.index({plant:1,project:1,kind:1,checksum:1},{unique:true});
export const NationalProjectDocument=model('NationalProjectDocument',docSchema);

