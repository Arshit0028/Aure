import test from 'node:test';
import assert from 'node:assert/strict';
import PDFDocument from 'pdfkit';
import {pageImage,brandAsset} from '../../src/services/pdf/officialBrand.js';

test('repeated brand images belong to one PDF and are embedded once per document', async () => {
 const image=brandAsset('header');
 assert.ok(image);
 const doc=new PDFDocument(), other=new PDFDocument();
 const opened=pageImage(doc,image);
 assert.equal(pageImage(doc,image),opened);
 assert.notEqual(pageImage(other,image),opened);
 const chunks=[];
 doc.on('data',b=>chunks.push(b));
 const finished=new Promise(resolve=>doc.on('end',resolve));
 for(let i=0;i<9;i++) {
   if(i)doc.addPage();
   doc.image(pageImage(doc,image),10,10,{width:150});
 }
 doc.end();
 other.end();
 await finished;
 const data=Buffer.concat(chunks).toString('latin1');
 assert.equal(data.match(/\/Type \/Page\b/g).length,9);
 assert.ok(data.match(/\/Subtype \/Image/g).length<=2);
});
