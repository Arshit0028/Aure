/** Print-only helpers. Never modify stored document values. */
export function cleanPrintText(value){return String(value??'').replace(/[\u2610-\u2612\u2705\u2713\u2714\uFFFD\uFE0F]/gu,'').replace(/[\u{1F300}-\u{1FAFF}]/gu,'').replace(/^[\s\u2022]+/u,'').trim();}
export function keepTail(y, rowHeight, tailHeight, bottom, freshCapacity){return y+rowHeight+tailHeight>bottom&&rowHeight+tailHeight<=freshCapacity;}
export function commercialHeight(rowHeights,headerHeight,tailHeight){return headerHeight+rowHeights.reduce((a,b)=>a+b,0)+tailHeight;}
