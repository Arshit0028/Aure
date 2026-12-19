// Local nearest-neighbour classifier for damaged and unfamiliar PDF headers.
// Training examples contain column labels only. No tender data is retained.
const examples = {
  point: ['s no','ss no','sr no','sequence no','serial no','sl number','item ref','boq ref','item identifier','क्रम संख्या','क्र सं','मद संख्या'],
  description: ['particulars of the work','description of the item','sub head item of work','nomenclature of item','scope and specifications','description of supplies','description of labour','item particulars','कार्य का विवरण','मद का विवरण','विवरण'],
  uom: ['unit','unit of issue','unit of measurement','unit of measure','measuring unit','units','uom','इकाई','मापक इकाई'],
  quantity: ['qty','approximate quantity','estimated qty','quantities','tendered quantity','total quantity','required quantity','quantity','मात्रा','अनुमानित मात्रा'],
  rate: ['rate','basic rate in figures','rate in figures','unit price','price per unit','quoted unit rate','basic rate','unit rates','unit rate','दर','प्रति इकाई दर','इकाई दर'],
  amount: ['amount','total amount in figures','extended value','line value','gross amount','basic amount','total amount','कुल राशि','धनराशि','राशि','कुल मूल्य'],
  ignore: ['rate in words','total in words','gst amount','tax amount','amount including gst','unit weight','unit number','item code','total quantity supplied','quantity executed','balance quantity','rebate','discount','remarks','make','tax rate']
};
function features(text){
  const s=' '+text+' ';
  const out=new Set();
  for(const size of [2,3])for(let i=0;i+size<=s.length;i++)out.add(s.slice(i,i+size));
  return out;
}
const training=Object.entries(examples).flatMap(([label,values])=>values.map(v=>({label,grams:features(v)})));
const postings=new Map();
training.forEach(({grams},i)=>{
  for(const gram of grams){
    if(!postings.has(gram))postings.set(gram,[]);
    postings.get(gram).push(i);
  }
});

export function headerRole(raw){
  if(typeof raw!=='string'||raw.length>90||/[0-9]/.test(raw))return null;
  const s=raw.toLowerCase().normalize('NFC').replace(/[^a-z\u0900-\u097f]+/g,' ').trim().replace(/(?: (?:rs|inr|rupees))+$/,'');
  if(s.length<2||/\b(?:tax|gst|cgst|sgst|igst|discount|words|executed|balance|excluding|including)\b/.test(s))return null;
  const query=features(s),hits=new Map();
  for(const gram of query)for(const i of postings.get(gram)||[])hits.set(i,(hits.get(i)||0)+1);
  const scores=new Map();
  for(const [i,count] of hits){
    const {label,grams}=training[i];
    const similarity=count/Math.sqrt(query.size*grams.size);
    scores.set(label,Math.max(scores.get(label)||0,similarity));
  }
  const [best,second]=[...scores].sort((a,b)=>b[1]-a[1]);
  if(!best||best[0]==='ignore'||best[1]<.73||best[1]-(second?.[1]||0)<.11)return null;
  return best[0];
}

// Exact headings win. Never learn a price column from magnitudes or infer a
// rate from a percentage. Reject competing mappings rather than choosing one.
export function inferLayout(cells,known,readings=[]){
  if(cells.length<4||cells.length>50)return null;
  const map={...known},added=[];
  for(const [i,cell] of cells.entries()){
    if(Object.values(known).includes(i))continue;
    const labels=new Set([cell,...readings.map(row=>row?.[i])].map(headerRole).filter(Boolean));
    if(labels.size>1)return null;
    const [role]=labels;
    if(!role)continue;
    if(map[role]!==undefined)return null;
    map[role]=i;
    added.push(role);
  }
  if(!added.length||!['description','quantity','uom','rate','amount'].every(k=>map[k]!==undefined))return null;
  return {map,added};
}
