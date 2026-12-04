import { randomBytes } from 'node:crypto'
export { AppError } from '../../http/errors.mjs'
export const json = (value) => JSON.stringify(value ?? null)
export const parseJson = (value, fallback = {}) => value === null || value === undefined || value === '' ? fallback : JSON.parse(value)
export const randomId = (prefix) => `${prefix}_${randomBytes(12).toString('hex')}`
const transactionDepth = new WeakMap()

export function transaction(database, operation) {
  const depth = transactionDepth.get(database) || 0
  // Batch items reuse repository mutations. Savepoints keep a failed item and its
  // durable outcome independent while the outer transaction remains synchronous.
  const nested = depth > 0 || database.isTransaction === true
  const savepoint = `lumirror_transaction_${depth}`
  database.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE')
  transactionDepth.set(database,depth+1)
  try {
    const result = operation()
    if (result && typeof result.then === 'function') throw new TypeError('SQLite transactions must not contain asynchronous work')
    database.exec(nested ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT')
    return result
  } catch (error) {
    try {
      if (nested) { database.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`); database.exec(`RELEASE SAVEPOINT ${savepoint}`) }
      else database.exec('ROLLBACK')
    } catch { /* preserve the original failure */ }
    throw error
  } finally {
    if (depth) transactionDepth.set(database,depth)
    else transactionDepth.delete(database)
  }
}

export function touch(database, updatedAt = new Date().toISOString()) {
  database.prepare('UPDATE app_state SET updated_at=? WHERE singleton=1').run(updatedAt)
}
