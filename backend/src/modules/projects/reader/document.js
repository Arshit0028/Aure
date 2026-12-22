import { fork } from 'node:child_process';
import { tmpdir } from 'node:os';
import { badRequest } from '../../../utils/errors.js';

const errors = {
  password:'Password-protected PDF. Enter the correct document password and try again.',
  corrupt:'Cannot open this PDF. Check for file damage or an incomplete download.',
  read:'PDF page could not be decoded. Check the original or rescan this page.',
  dense:'Page exceeds the safe text limit. Split this page for review.',
  large:'Page image is too large to read safely. Rescan at lower resolution.',
  worker:'The PDF processor timed out or stopped. Resume this file.'
};

// Only one IPC command in flight. No ERP environment, model key, password
// in argv or untrusted parser output in application logs.
export async function openDocument(file, password, signal) {
  const child = fork(new URL('../../../../ocr/tenderPage.mjs',import.meta.url), [file], {
    execArgv:['--max-old-space-size=256'], serialization:'advanced', stdio:['ignore','ignore','ignore','ipc'],
    env:{ PATH:process.env.PATH, HOME:tmpdir(), LANG:'C.UTF-8' }
  });
  const close = () => { signal?.removeEventListener('abort', close); child.kill('SIGKILL'); };
  signal?.addEventListener('abort',close,{once:true});
  function ask(command) {
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => { close(); fail(); }, 45000);
      const fail = () => finish({error:'worker'});
      function finish(reply) {
        clearTimeout(timer);
        child.off('exit',fail).off('error',fail).off('message',finish);
        if (reply.error) reject(badRequest(errors[reply.error] || errors.read));
        else resolve(reply);
      }
      child.once('exit',fail).once('error',fail).once('message',finish);
      if (!child.connected || signal?.aborted) return fail();
      child.send(command, error => { if (error) fail(); });
    });
  }
  try {
    const {total} = await ask({open:true,password});
    if (!Number.isSafeInteger(total) || total<1) throw badRequest(errors.corrupt);
    return {total, read:(number,preview=false) => ask({number,preview}), close};
  } catch (error) { close(); throw error; }
}
