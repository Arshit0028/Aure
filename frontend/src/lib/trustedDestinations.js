/** Exact destination checks: never send credentials or bearer tokens to an arbitrary returned URL. */
export function googleAuthorizationDestination(raw) {
  let u;try {u=new URL(raw);} catch {throw new Error('Invalid Google sign-in destination. Contact your ERP administrator.');}
  if(u.origin!=='https://accounts.google.com'||u.username||u.password||u.pathname!=='/o/oauth2/v2/auth')throw new Error('Untrusted Google sign-in destination. Contact your ERP administrator.');
  return u.href;
}
export function trustedApiOrigin(raw,{pageOrigin,configured=''}={}) {
  let u;try {u=new URL(raw);} catch {return null;}
  if(u.username||u.password)return null;
  const allowed=new Set(['https://api.nemrtechgroup.com','https://erp-qhwk.onrender.com',...String(configured).split(',').map(s=>s.trim()).filter(Boolean)]);
  if(u.protocol==='https:'&&allowed.has(u.origin))return u.origin;
  // Explicit local loopback development only; never allow arbitrary public HTTP.
  try {const page=new URL(pageOrigin);if(['localhost','127.0.0.1','[::1]'].includes(page.hostname)&&['localhost','127.0.0.1','[::1]'].includes(u.hostname)&&['http:','https:'].includes(u.protocol))return u.origin;}catch{}
  return null;
}
