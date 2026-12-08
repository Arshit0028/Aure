export function needsCurrentWrite(lifecycle,current){return Boolean(lifecycle && current?.code && lifecycle.current?.code!==current.code)}

export function impossibleIn(query){return Object.entries(query||{}).some(([k,v])=>!k.startsWith('$')&&v&&typeof v==='object'&&Array.isArray(v.$in)&&v.$in.length===0)}

export function bucketIndex(ms,bounds){const i=bounds.findIndex(b=>ms<=b);return i<0?bounds.length:i}

export function percentileUpperBound(counts,bounds,percent,max){const total=counts.reduce((a,b)=>a+b,0);if(!total)return null;const target=Math.ceil(total*percent/100);let n=0;for(let i=0;i<counts.length;i++){n+=counts[i];if(n>=target)return i<bounds.length?Math.min(bounds[i],Math.ceil(max)):Math.ceil(max)}return null}

export function singleFlight(task,onError){let running=false;return async()=>{if(running)return false;running=true;try{await task();return true}catch(err){onError(err);return false}finally{running=false}}}

export function stockHistoryNeedsAll(sort){return sort==='issued'||sort==='recent'}
