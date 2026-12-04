import { DatabaseSync } from 'node:sqlite'

export const SQLITE_BUSY_TIMEOUT_MS = 5000

// This PRAGMA configures the connection, not the database file. In particular it
// must precede even read-only version probes, which can meet a recovery lock.
export function openSqliteConnection(file, {readOnly = false,busyTimeout = SQLITE_BUSY_TIMEOUT_MS} = {}) {
  if (!Number.isInteger(busyTimeout) || busyTimeout < 0 || busyTimeout > 60000) throw new RangeError('SQLite busy timeout must be an integer from 0 to 60000 ms')
  const database = new DatabaseSync(file,{readOnly})
  try {
    database.exec(`PRAGMA busy_timeout=${busyTimeout}`)
    return database
  } catch (error) {
    database.close()
    throw error
  }
}

function schemaVersion(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Database schema metadata is invalid: ${field} must be a non-negative integer`)
  return value
}

export function inspectSchema(database) {
  const version = schemaVersion(database.prepare('PRAGMA user_version').get().user_version,'user_version')
  const tables = new Set(database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name))
  const state = tables.has('app_state') ? database.prepare('SELECT schema_version,domain_version FROM app_state WHERE singleton=1').get() : null
  return {version,schemaVersion:state ? schemaVersion(state.schema_version,'schema_version') : 0,domainVersion:state ? schemaVersion(state.domain_version,'domain_version') : 0,hasStateTable:tables.has('app_state'),hasState:Boolean(state),legacyKv:tables.has('kv_store')}
}

export function assertSchemaVersion(schema, maximum) {
  if (Math.max(schema.version,schema.schemaVersion,schema.domainVersion) > maximum) {
    throw new Error(`Database was created by a newer application; this application supports schema ${maximum}. No migration was attempted.`)
  }
}

const startupWait = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))

// Concurrent first opens can both try to change DELETE -> WAL. SQLite may
// return BUSY immediately for this lock upgrade instead of invoking its busy
// handler. Retry only this idempotent startup setting, never business writes.
export function enableWal(database) {
  const timeout = Number(database.prepare('PRAGMA busy_timeout').get().timeout)
  const deadline = performance.now()+timeout
  // Use one total deadline instead of allowing each retry another full timeout.
  database.exec('PRAGMA busy_timeout=0')
  try {
    for (;;) {
      try {
        if (database.prepare('PRAGMA journal_mode').get().journal_mode === 'wal') return
        if (database.prepare('PRAGMA journal_mode=WAL').get().journal_mode !== 'wal') throw new Error('SQLite could not enable WAL journal mode')
        return
      } catch (error) {
        const remaining = deadline-performance.now()
        if (![5,261,773].includes(error.errcode) || database.isTransaction || remaining <= 0) throw error
        Atomics.wait(startupWait,0,0,Math.min(10,remaining))
      }
    }
  } finally {database.exec(`PRAGMA busy_timeout=${timeout}`)}
}
