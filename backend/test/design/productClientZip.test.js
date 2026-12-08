import test from 'node:test';
import assert from 'node:assert/strict';
import {crc32,zipProductFiles} from '../../src/services/productClientZip.js';
test('valid CRC and stored ZIP with sanitised distinct filenames',()=>{
 assert.equal(crc32(Buffer.from('123456789')),0xcbf43926);
 const z=zipProductFiles([{name:'../GTP.pdf',data:Buffer.from('data')},{name:'../GTP.pdf',data:Buffer.from('second')}]);
 assert.equal(z.readUInt32LE(0),0x04034b50);const end=z.length-22;assert.equal(z.readUInt32LE(end),0x06054b50);assert.equal(z.readUInt16LE(end+10),2);
 let pos=z.readUInt32LE(end+16);const names=[];
 for(let i=0;i<2;i++){assert.equal(z.readUInt32LE(pos),0x02014b50);const n=z.readUInt16LE(pos+28);names.push(z.toString('utf8',pos+46,pos+46+n));pos+=46+n;}
 assert.equal(new Set(names).size,2);assert.ok(names.every(n=>!n.includes('/')&&!n.startsWith('.')));
});
