export function applyBatchSchema(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS batch_operations (
      id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
      request_hash TEXT NOT NULL, resource TEXT NOT NULL, action TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('running','completed','interrupted')),
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(actor_id,idempotency_key)
    );
    CREATE TABLE IF NOT EXISTS batch_operation_items (
      operation_id TEXT NOT NULL REFERENCES batch_operations(id) ON DELETE CASCADE,
      item_order INTEGER NOT NULL, item_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','succeeded','failed','skipped')),
      payload_json TEXT NOT NULL,
      PRIMARY KEY(operation_id,item_order)
    );
    CREATE INDEX IF NOT EXISTS idx_batch_operations_actor ON batch_operations(actor_id,created_at);
  `)
}
