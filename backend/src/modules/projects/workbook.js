import { Worker, isMainThread, workerData, parentPort } from 'node:worker_threads';

// One workbook at a time per process bounds peak SheetJS memory. Only authorized
// sheet cells cross this boundary, never credentials, request objects or DB handles.
let tail = Promise.resolve();
export function encodeWorkbook(sheets, response) {
  const task = tail.then(() => new Promise((resolve, reject) => {
    if (response?.destroyed) return reject(new Error('Download closed'));
    const worker = new Worker(new URL(import.meta.url), {
      workerData: sheets, env: {}, execArgv: [],
    });
    const cancel = () => { void worker.terminate(); };
    response?.once('close', cancel);
    worker.once('message', bytes => resolve(Buffer.from(bytes)));
    worker.once('error', reject);
    worker.once('exit', () => {
      response?.off('close', cancel);
      reject(new Error('Workbook worker exited before returning a file'));
    });
  }));
  tail = task.then(() => {}, () => {});
  return task;
}

if (!isMainThread && workerData) {
  const { default: XLSX } = await import('xlsx');
  const wb = XLSX.utils.book_new();
  for (const [name, rows] of workerData) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
  const bytes = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  parentPort.postMessage(bytes);
}
