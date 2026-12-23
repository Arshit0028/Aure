// Decimal inputs are strings. Avoid parseFloat and rounding 1.005 up or down.
export function hundredths(value){
  const text=String(value);
  if(!/^\d+(?:\.\d{0,2})?$/.test(text))return NaN;
  const [units,fraction='']=text.split('.');
  return Number(units+fraction.padEnd(2,'0'));
}

export function offer(lines,rates,net){
  const [oh,margin,gst]=['overhead','margin','gst'].map(k=>hundredths(rates[k]));
  if(![oh,margin,gst].every(v=>v>=0&&v<=10000)||margin>=10000)return null;
  let cost=0n;
  for(const line of lines){
    const c=line.cells.find(v=>v.make===line.selected);
    if(!c || c.price.paise==null || !Number.isInteger(line.qty)||line.qty<1||line.qty>100000||
        !Number.isInteger(c.bps)||c.bps<0||c.bps>10000)return null;
    cost+=globalThis.BigInt(net(c))*globalThis.BigInt(line.qty);
  }
  const extra=(cost*globalThis.BigInt(oh)+5000n)/10000n;
  const divisor=globalThis.BigInt(10000-margin);
  const sale=((cost+extra)*10000n+divisor/2n)/divisor;
  const tax=(sale*globalThis.BigInt(gst)+5000n)/10000n;
  if(sale+tax>globalThis.BigInt(Number.MAX_SAFE_INTEGER))return null;
  return {cost:Number(cost),sale:Number(sale),tax:Number(tax),total:Number(sale+tax)};
}

export const asLine=l=>({...l,selected:l.selected||l.cells[0].make,cells:l.cells.map(c=>({
  ...c,id:c._id,manual:!c._id&&c.source?.note?{make:c.make,display:c.display,category:c.category,price:c.price,note:c.source.note}:undefined
}))});

export function toRequest(lines){
  return lines.map(({panel,feeder,qty,selected,cells})=>({panel,feeder,qty,selected,
    cells:cells.map(({id,revision,bps,override,manual})=>{
      if(!Number.isInteger(bps)||bps<0||bps>10000)throw Error('Enter discounts from 0 to 100 with up to two decimal places.');
      return {id,revision,bps,override,manual};
    })
  }));
}
