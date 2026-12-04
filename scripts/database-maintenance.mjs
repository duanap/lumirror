import { openSqliteConnection } from '../server/storage/connection.mjs'
import { existsSync } from 'node:fs'
import { readFile, writeFile, rename, rm, stat, mkdtemp } from 'node:fs/promises'
import path from 'node:path'
import { encryptedDatabaseBackup, decryptBackup, verifyDatabaseFile, MAX_SQLITE_BACKUP_BYTES } from '../server/storage/backup.mjs'
import { RelationalSqliteStorage, assertSupportedSchema } from '../server/repositories/sqlite/storage.mjs'
import { SCHEMA_VERSION } from '../server/storage/migrations/005-privacy.mjs'
import { initializeSecurity } from '../server/security/sessions.mjs'

const [command,argument]=process.argv.slice(2)
if (!['backup','migrate','verify','restore'].includes(command)) throw new Error('Usage: node scripts/database-maintenance.mjs backup|migrate|verify|restore [backup-file]')
if (!path.isAbsolute(process.env.DATA_DIR || '') || !path.isAbsolute(process.env.BACKUP_DIR || '')) throw new Error('Set absolute DATA_DIR and BACKUP_DIR outside the release directory')
const databaseFile=path.join(process.env.DATA_DIR,'lumirror.sqlite'),password=process.env.BACKUP_PASSPHRASE
process.umask(0o077)
if (command==='backup') {
  const db=openSqliteConnection(databaseFile,{readOnly:true})
  try {console.log(JSON.stringify(await encryptedDatabaseBackup(db,process.env.BACKUP_DIR,password)))} finally {db.close()}
} else if (command==='migrate') {
  if (process.env.CONFIRM_MAINTENANCE!=='STOPPED_WRITES') throw new Error('Stop production writes and set CONFIRM_MAINTENANCE=STOPPED_WRITES before migration')
  assertSupportedSchema(databaseFile)
  if (!process.env.INVITATION_HASH_SECRET || Buffer.byteLength(process.env.INVITATION_HASH_SECRET)<32) throw new Error('Set and separately back up INVITATION_HASH_SECRET before migration')
  const db=openSqliteConnection(databaseFile,{readOnly:true})
  let backup
  try {backup=await encryptedDatabaseBackup(db,process.env.BACKUP_DIR,password,{prefix:'before-schema5'})} finally {db.close()}
  const storage=new RelationalSqliteStorage(databaseFile)
  try {
    initializeSecurity(storage,{APP_ENV:'production',INVITATION_HASH_SECRET:process.env.INVITATION_HASH_SECRET})
    console.log(JSON.stringify({migrated:true,schema:storage.getSchemaVersion(),recoveryBackup:backup.file,...verifyDatabaseFile(databaseFile)}))
  } finally {storage.close()}
} else {
  if (!argument) throw new Error('Supply an encrypted SQLite backup file')
  if (command==='restore' && process.env.CONFIRM_MAINTENANCE!=='STOPPED_WRITES') throw new Error('Stop the application and set CONFIRM_MAINTENANCE=STOPPED_WRITES before replacing the database')
  // A supported backup must never be allowed to overwrite a future-schema
  // destination. Probe it read-only before creating recovery files or replacing data.
  if (command==='restore') assertSupportedSchema(databaseFile)
  let temporaryDirectory
  try {
    const source=await stat(argument)
    if (!source.isFile() || source.size>Math.ceil(MAX_SQLITE_BACKUP_BYTES/3)*4+4096) throw new Error('Backup file exceeds the supported encrypted SQLite backup limit')
    const bytes=await decryptBackup(JSON.parse(await readFile(argument,'utf8')),password,{kind:'sqlite',maxBytes:MAX_SQLITE_BACKUP_BYTES})
    temporaryDirectory=await mkdtemp(path.join(process.env.DATA_DIR,'.restore-'))
    const temporary=path.join(temporaryDirectory,'database.sqlite')
    await writeFile(temporary,bytes,{mode:0o600,flag:'wx'})
    const result=verifyDatabaseFile(temporary)
    if (command==='restore') {
      const restored=openSqliteConnection(temporary)
      try {
        const state=restored.prepare('SELECT schema_version,domain_version FROM app_state WHERE singleton=1').get()
        if (Math.max(result.schemaVersion,Number(state?.schema_version || 0),Number(state?.domain_version || 0))>SCHEMA_VERSION) throw new Error('Backup is from a newer application; no replacement was performed')
        restored.exec('BEGIN IMMEDIATE')
        for (const table of ['admin_sessions','evaluation_sessions']) if (restored.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) restored.exec(`DELETE FROM ${table}`)
        if (restored.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='timed_invites'").get()) restored.prepare("UPDATE timed_invites SET status='revoked',payload_json=json_set(payload_json,'$.status','revoked','$.revocationReason','restore-requires-reissue') WHERE status NOT IN ('completed','expired','revoked')").run()
        restored.prepare("UPDATE users SET payload_json=json_set(payload_json,'$.authVersion',COALESCE(json_extract(payload_json,'$.authVersion'),0)+1)").run()
        restored.prepare("UPDATE app_state SET extra_json=json_set(extra_json,'$.publicAuthVersion',COALESCE(json_extract(extra_json,'$.publicAuthVersion'),0)+1)").run()
        restored.exec('COMMIT; PRAGMA wal_checkpoint(TRUNCATE)')
      } finally {restored.close()}
      if (existsSync(databaseFile)) {
        const current=openSqliteConnection(databaseFile)
        try {
          const checkpoint=current.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
          if (checkpoint.busy) throw new Error('Database is still in use; stop all writers before restore')
          await encryptedDatabaseBackup(current,process.env.BACKUP_DIR,password,{prefix:'before-offline-restore'})
        } finally {current.close()}
      }
      // The explicit stopped-writes confirmation is required: no live connection may
      // still refer to the old inode or WAL. Retain the encrypted recovery backup.
      await rm(`${databaseFile}-wal`,{force:true});await rm(`${databaseFile}-shm`,{force:true})
      await rename(temporary,databaseFile)
    }
    console.log(JSON.stringify({...result,restored:command==='restore'}))
  } finally {
    if (temporaryDirectory) await rm(temporaryDirectory,{recursive:true,force:true})
  }
}
