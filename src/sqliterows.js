// In Node 22.15 the SQLite iterator can outlive its prepared statement.
// Pin the statement exactly as long as its iterator, even after a JIT
// optimization discards local variables. Keep large queries streaming.
const statements = new WeakMap();

export function sqliteRows(db, sql, ...values) {
  const statement = db.prepare(sql);
  const rows = statement.iterate(...values);
  statements.set(rows, statement);
  return rows;
}
