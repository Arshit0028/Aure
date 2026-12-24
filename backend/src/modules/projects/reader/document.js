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

export async function openDocuments(entries, password, signal) {
  if (!entries?.length) throw badRequest(errors.corrupt);
  if (entries.length === 1) {
    const single = await openDocument(entries[0].path, password, signal);
    const meta = [{ index: 1, name: entries[0].name, pages: single.total, startPage: 1, endPage: single.total }];
    return {
      total: single.total,
      documents: meta,
      locate: page => ({ docIndex: 1, docName: entries[0].name, localPage: page, totalInDoc: single.total }),
      read: async (page, preview = false) => {
        const res = await single.read(page, preview);
        return { ...res, docIndex: 1, docName: entries[0].name, localPage: page };
      },
      close: single.close
    };
  }
  const documents = [];
  let total = 0, activeIndex = null, activeDoc = null, closed = false;
  const closeActive = () => { activeDoc?.close(); activeDoc = null; activeIndex = null; };
  try {
    for (const [i, entry] of entries.entries()) {
      signal?.throwIfAborted();
      const doc = await openDocument(entry.path, password, signal);
      const pages = doc.total;
      const startPage = total + 1;
      const endPage = total + pages;
      documents.push({ index: i + 1, name: entry.name, path: entry.path, pages, startPage, endPage });
      total = endPage;
      if (i === 0) { activeIndex = 1; activeDoc = doc; }
      else doc.close();
    }
  } catch (error) {
    closeActive();
    throw error;
  }
  const locate = page => {
    const entry = documents.find(d => page >= d.startPage && page <= d.endPage);
    if (!entry) throw badRequest('Invalid review page.');
    return { docIndex: entry.index, docName: entry.name, localPage: page - entry.startPage + 1, totalInDoc: entry.pages, path: entry.path };
  };
  return {
    total,
    documents: documents.map(({ path, ...rest }) => rest),
    locate,
    async read(page, preview = false) {
      if (closed) throw badRequest(errors.worker);
      const loc = locate(page);
      if (activeIndex !== loc.docIndex || !activeDoc) {
        closeActive();
        activeDoc = await openDocument(loc.path, password, signal);
        activeIndex = loc.docIndex;
      }
      const res = await activeDoc.read(loc.localPage, preview);
      if (res.lines) {
        res.lines = res.lines.map(l => ({ ...l, page, docIndex: loc.docIndex, docName: loc.docName, localPage: loc.localPage }));
      }
      return { ...res, docIndex: loc.docIndex, docName: loc.docName, localPage: loc.localPage };
    },
    close() {
      closed = true;
      closeActive();
    }
  };
}
