import test from 'node:test';import assert from 'node:assert/strict';import {correctTagline,isNemr,footerDetails,needsPage,brandAsset,officialHeader} from '../../src/services/pdf/officialBrand.js';
test('official wording and entity scope',()=>{assert.equal(correctTagline('Emplowering nation with quality products'),'Empowering nation with quality products');assert.equal(correctTagline('EMPLOWERING'),'EMPOWERING');assert.equal(isNemr('NEMR Industries Pvt. Ltd.'),true);assert.equal(isNemr('Another Industries'),false);});
test('footer uses its own plant and respects contact visibility',()=>{assert.deepEqual(footerDetails({address:{line1:'Plant 2',city:'Town'},phone:'123'},{showContact:false}),['Plant 2, Town']);assert.equal(footerDetails({address:'Plant 1',contact:'Office'})[0],'Plant 1');});
test('page break threshold',()=>{assert.equal(needsPage(100,50,150),false);assert.equal(needsPage(100,51,150),true);});
test('singular NEMR Industry legal name is recognized without matching unrelated names',()=>{assert.equal(isNemr('NEMR Industry Pvt. Ltd.'),true);assert.equal(isNemr('NEMR Industrial Services'),false);});

test('official National artwork comes only from the explicit National plant code',()=>{
 const national=brandAsset('header','NILS002'),legacy=brandAsset('header');
 assert.ok(national?.length);assert.ok(legacy?.length);assert.notDeepEqual(national,legacy);
 assert.notDeepEqual(brandAsset('logo','NILS002'),brandAsset('logo'));
 const calls=[];const doc={image:(...args)=>calls.push(args)};
 assert.equal(officialHeader(doc,'Other company',30,30,500),null);
 assert.ok(officialHeader(doc,'National profile',30,30,500,67,'NILS002')>30);
 assert.deepEqual(calls[0][0],national);
 assert.ok(officialHeader(doc,'NEMR Industries',30,30,500,67,'NEMR001')>30);
 assert.deepEqual(calls[1][0],legacy);
});

test('actual National commercial letterhead renders a PDF with embedded artwork',async()=>{
 const {createDocument,drawHeader,finalise,toBuffer}=await import('../../src/services/pdf/letterhead.js');
 const lh={plant:{code:'NILS002'},company:{legalName:'National Enterprises',address:'Test address'},settings:{showLogo:true}};
 const doc=await createDocument(lh,{title:'Purchase order'});
 drawHeader(doc,lh,{title:'Purchase order'});finalise(doc,lh,{documentNumber:'TEST-ONLY'});
 const buffer=await toBuffer(doc);assert.equal(buffer.subarray(0,4).toString(),'%PDF');assert.ok(buffer.includes(Buffer.from('/Subtype /Image')));
});

test('an unrelated plant cannot inherit an official banner by display name', () => {
  const doc={image:()=>assert.fail('foreign banner')};
  assert.equal(officialHeader(doc,'NEMR Industries',0,0,500,62,'OTHER'),null);
});
