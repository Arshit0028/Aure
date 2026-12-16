import { AsyncLocalStorage } from 'node:async_hooks';

// Mongoose 9 passes only the documents to insertMany pre middleware.
// The exact session used by the write must also be used by the existing
// parent/warehouse/shop-floor authorization reads. Do not infer it from a
// different concurrent request or drop it when migrating the hook API.
const context = new AsyncLocalStorage();
const installed = Symbol('aureInsertManyContext');
export const insertManySession = () => context.getStore()?.session ?? null;

export function preserveInsertManySession(model) {
  if (!model || model.insertMany?.[installed]) return model;
  const insertMany = model.insertMany;
  function wrapped(docs, options) {
    const session = options && Object.hasOwn(options, 'session')
      ? options.session
      : this.db?.base?.transactionAsyncLocalStorage?.getStore()?.session;
    return context.run({ session: session ?? null }, () => insertMany.call(this, docs, options));
  }
  Object.defineProperty(wrapped, installed, { value: true });
  model.insertMany = wrapped;
  return model;
}
