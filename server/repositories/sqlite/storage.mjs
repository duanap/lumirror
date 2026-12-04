import { existsSync } from 'node:fs'
import { RelationalSqliteStorage as BaseStorage } from '../../storage/sqlite.mjs'
import { openSqliteConnection, inspectSchema, assertSchemaVersion } from '../../storage/connection.mjs'

export { SCHEMA_VERSION } from '../../storage/migrations/005-privacy.mjs'
import { SCHEMA_VERSION } from '../../storage/migrations/005-privacy.mjs'

// Inspect an existing file read-only before WAL setup, migrations, chmod or other writes.
export function assertSupportedSchema(databaseFile, options = {}) {
  if (databaseFile === ':memory:' || !existsSync(databaseFile)) return
  const database = openSqliteConnection(databaseFile,{...options,readOnly:true})
  try {
    assertSchemaVersion(inspectSchema(database),SCHEMA_VERSION)
  } finally { database.close() }
}

const QUERY_INDEXES = {
  idx_scores_target_evaluation:'scores(target_type,target_id,evaluation_id)',
  idx_scores_order:'scores(list_order)',idx_logs_order:'audit_logs(list_order)',
  idx_users_normalized_username:'users(lower(username))',
  idx_tasks_evaluation_order:'evaluation_tasks(evaluation_id,list_order)'
}

export class RelationalSqliteStorage extends BaseStorage {
  constructor(databaseFile, options = {}) {
    super(databaseFile,options)
    try {
      const existing = new Set(this.database.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((row) => row.name))
      const missing = Object.entries(QUERY_INDEXES).filter(([name]) => !existing.has(name))
      if (missing.length) this.database.exec(missing.map(([name,target]) => `CREATE INDEX IF NOT EXISTS ${name} ON ${target};`).join('\n'))
    } catch (error) {this.database.close();throw error}
  }

  readiness() {
    const state = this.database.prepare('SELECT schema_version FROM app_state WHERE singleton=1').get()
    const user = this.database.prepare("SELECT 1 FROM users WHERE role='admin' AND status='active' LIMIT 1").get()
    return Boolean(state && Number(state.schema_version) === SCHEMA_VERSION && user)
  }
}
