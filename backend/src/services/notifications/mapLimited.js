// Prevent one large audience from issuing a database query for everyone at once.
export async function mapLimited(rows, limit, task) {
  const out = new Array(rows.length);
  let next = 0;
  async function worker() {
    while (next < rows.length) {
      const i = next++;
      out[i] = await task(rows[i]);
    }
  }
  await Promise.all(Array.from({length: Math.min(limit, rows.length)}, worker));
  return out;
}
