// Minimal ZIP (stored files, UTF-8 names); no temporary disk files or external URL fetching.
const table=Uint32Array.from({length:256},(_,i)=>{let c=i;for(let j=0;j<8;j++)c=c&1?0xedb88320^(c>>>1):c>>>1;return c>>>0;});
export function crc32(buf){let c=0xffffffff;for(const b of buf)c=table[(c^b)&255]^(c>>>8);return (c^0xffffffff)>>>0;}
export function zipProductFiles(files){
 if(!Array.isArray(files)||files.length>50)throw Error('Too many package files.');
 const locals=[],central=[],names=new Set();let offset=0;
 for(const file of files){
  const data=Buffer.from(file.data);
  let name=String(file.name||'file').replace(/[^a-zA-Z0-9._-]/g,'_').replace(/^\.+/,'_').slice(0,140)||'file';
  const base=name;for(let i=2;names.has(name.toLowerCase());i++)name=i+'_'+base;
  names.add(name.toLowerCase());const n=Buffer.from(name),crc=crc32(data);
  const l=Buffer.alloc(30);l.writeUInt32LE(0x04034b50);l.writeUInt16LE(20,4);l.writeUInt16LE(0x800,6);l.writeUInt16LE(33,12);l.writeUInt32LE(crc,14);l.writeUInt32LE(data.length,18);l.writeUInt32LE(data.length,22);l.writeUInt16LE(n.length,26);
  const c=Buffer.alloc(46);c.writeUInt32LE(0x02014b50);c.writeUInt16LE(20,4);c.writeUInt16LE(20,6);c.writeUInt16LE(0x800,8);c.writeUInt16LE(33,14);c.writeUInt32LE(crc,16);c.writeUInt32LE(data.length,20);c.writeUInt32LE(data.length,24);c.writeUInt16LE(n.length,28);c.writeUInt32LE(offset,42);
  locals.push(l,n,data);central.push(c,n);offset+=l.length+n.length+data.length;
  if(offset>40*1024*1024)throw Error('Package exceeds 40 MB; select fewer documents.');
 }
 const size=central.reduce((n,b)=>n+b.length,0),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(files.length,8);end.writeUInt16LE(files.length,10);end.writeUInt32LE(size,12);end.writeUInt32LE(offset,16);
 return Buffer.concat([...locals,...central,end]);
}
