import mongoose from 'mongoose';
import { createHash } from 'node:crypto';
import { mapLimited } from '../notifications/mapLimited.js';
import { badRequest } from '../../utils/errors.js';

// Only an administrator can provision a verified destination. Never infer one from Gmail.
export function destination(user, env = process.env) {
  if (!user?.isActive || user.deletedAt || !user.email || !user._id ||
      !env.WA_ACCESS_TOKEN || !/^\d+$/.test(env.WA_PHONE_NUMBER_ID || '') ||
      !/^v\d+\.\d+$/.test(env.WA_GRAPH_VERSION || '') ||
      !/^[a-z0-9_]+$/.test(env.WA_CRITICAL_TEMPLATE || '') ||
      !/^[a-z]{2,3}(_[A-Z]{2})?$/.test(env.WA_TEMPLATE_LANGUAGE || '')) return null;
  let bindings;
  try { bindings = JSON.parse(env.WA_VERIFIED_RECIPIENTS || '{}'); } catch { return null; }
  const entry = bindings?.[String(user._id)];
  if (!entry || entry.email !== user.email || typeof entry.mobile !== 'string' ||
      !/^\+[1-9]\d{7,14}$/.test(entry.mobile)) return null;
  const fingerprint = createHash('sha256').update(JSON.stringify(
    [String(user._id), user.email, entry.mobile, env.WA_PHONE_NUMBER_ID, env.WA_CRITICAL_TEMPLATE, env.WA_TEMPLATE_LANGUAGE]
  )).digest('hex');
  return { mobile:entry.mobile, fingerprint };
}

const consent = () => mongoose.connection.db.collection('whatsapp_alert_consent');
export async function preference(user, change, ending) {
  const target = destination(user);
  const _id = new mongoose.Types.ObjectId(String(user._id));
  if (change && target?.mobile.slice(-4) !== ending) throw badRequest('Refresh your profile and check the new number.');
  if (change !== undefined) {
    if (typeof change !== 'boolean' || (change && !target)) throw badRequest('Ask an administrator to verify your WhatsApp number.');
    if (change) await consent().updateOne({_id}, {$set:{fingerprint:target.fingerprint, optedInAt:new Date()}}, {upsert:true});
    else await consent().deleteOne({_id});
  }
  if (!target) return { available:false, enabled:false };
  return { available:true, ending:target.mobile.slice(-4),
    enabled: Boolean(await consent().findOne({_id,fingerprint:target.fingerprint})) };
}

// A static template prompts sign-in. Never send ERP text, attachments, links or identifiers.
export async function sendCritical(user, fingerprint, env, send) {
  const target = destination(user, env);
  if (!target || target.fingerprint !== fingerprint) return false;
  const response = await send(`https://graph.facebook.com/${env.WA_GRAPH_VERSION}/${env.WA_PHONE_NUMBER_ID}/messages`, {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(6000),
    headers:{Authorization:'Bearer ' + env.WA_ACCESS_TOKEN, 'Content-Type':'application/json'},
    body:JSON.stringify({messaging_product:'whatsapp', to:target.mobile.slice(1), type:'template',
      template:{name:env.WA_CRITICAL_TEMPLATE, language:{code:env.WA_TEMPLATE_LANGUAGE}}})
  });
  await response.body?.cancel();
  return response.ok;
}

export async function dispatchCritical(rows) {
  if (!process.env.WA_ACCESS_TOKEN || !process.env.WA_VERIFIED_RECIPIENTS) return;
  const recipients = [...new Set(rows.filter(r => r.severity === 'CRITICAL').map(r => String(r.recipient)))];
  if (!recipients.length) return;
  const users = await mongoose.models.User.find({_id:{$in:recipients},isActive:true,deletedAt:null})
    .select('email isActive').lean();
  let failures = 0;
  await mapLimited(users, 3, async user => {
    const target = destination(user);
    if (!target || !await consent().findOne({_id:user._id,fingerprint:target.fingerprint})) return;
    try {
      if (!await sendCritical(user,target.fingerprint,process.env,fetch)) failures++;
    } catch { failures++; }
  });
  if (failures) throw Error('WhatsApp alert delivery failed');
}
