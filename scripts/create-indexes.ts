// Run from the project root with Node 22.18+ after installing backend dependencies.
// Use the backend driver directly. Importing the app would also initialize other indexes.
const { createRequire } = require('node:module');
const fromApi = createRequire(require('node:path').resolve(__dirname, '../backend/package.json'));
const { MongoClient } = fromApi('mongoose').mongo;
const { workspaceIndexes } = fromApi('./src/models/workspaceIndexes.js');

const { registerIndexes } = fromApi('./src/models/registerIndexes.js');
// Keep the workspace migration independent. Preview a register rollout with --registers.
const plan = process.argv.includes('--registers') ? registerIndexes : workspaceIndexes;

type Keys = Record<string, 1 | -1>;
type Index = { name: string, key: Keys, sparse?: boolean, partialFilterExpression?: object,
  hidden?: boolean, collation?: object };

async function run() {
  const uri = process.env.MONGO_URI;
  if (!uri) throw Error('Set MONGO_URI explicitly.');
  const database = decodeURIComponent(uri.match(/^mongodb(?:\+srv)?:\/\/[^/?]+\/([^?]+)/)?.[1] || '') || process.env.DB_NAME;
  if (!database) throw Error('Specify a database in MONGO_URI or DB_NAME.');
  const client = new MongoClient(uri, { maxPoolSize: 2, serverSelectionTimeoutMS: 10000 });
  const apply = process.argv.includes('--apply');
  try {
    await client.connect();
    const db = client.db(database);
    const pending: [string, string, Keys][] = [];
    for (const collection of Object.keys(plan)) {
      const existing: Index[] = await db.collection(collection).listIndexes().toArray();
      for (const [name, key] of plan[collection]) {
        const match = existing.find(i => JSON.stringify(i.key) === JSON.stringify(key));
        if (match && !match.hidden && !match.sparse && !match.partialFilterExpression && !match.collation) {
          console.log('present', collection, match.name);
        } else if (match || existing.some(i => i.name === name)) {
          throw Error('Conflicting index on ' + collection + ' for ' + name);
        } else pending.push([collection, name, key]);
      }
    }
    for (const [collection, name, key] of pending) {
      console.log(apply ? 'creating' : 'would create', collection, name);
      if (apply) await db.collection(collection).createIndex(key, { name });
    }
  } finally {
    await client.close();
  }
}
run().catch((err) => {
  // Driver messages can include connection details.
  console.error('Index migration stopped.', err.code || err.name,
    err.message?.match(/^(Set MONGO_URI|Specify a database|Conflicting index)/) ? err.message : '');
  process.exitCode = 1;
});
