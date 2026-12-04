import { randomUUID } from 'node:crypto'
import { readdir, stat, rm } from 'node:fs/promises'
import path from 'node:path'
import { encryptedDatabaseBackup } from '../storage/backup.mjs'

export async function runMaintenanceOnce(env,{now=Date.now()}={}) {
  const repository=env.MAINTENANCE_REPOSITORY,database=env.EVALUATION_KV.database
  if (repository.restoring || repository.scheduling) return {skipped:true}
  repository.scheduling=true
  const due=(kind,interval)=> {
    const last=database.prepare('SELECT started_at FROM maintenance_runs WHERE kind=? ORDER BY started_at DESC LIMIT 1').get(kind)
    return !last || Date.parse(last.started_at)+interval<=now
  }
  async function run(kind,callback) {
    const id=randomUUID(),started=new Date().toISOString()
    database.prepare("INSERT INTO maintenance_runs VALUES (?,?,?,NULL,'running','{}')").run(id,kind,started)
    try {
      const summary=await callback()
      database.prepare("UPDATE maintenance_runs SET finished_at=?,status='completed',summary_json=? WHERE id=?").run(new Date().toISOString(),JSON.stringify(summary),id)
    } catch (error) {
      // Do not persist raw errors: paths, credentials or score content could be embedded.
      database.prepare("UPDATE maintenance_runs SET finished_at=?,status='failed',summary_json=? WHERE id=?").run(new Date().toISOString(),JSON.stringify({code:error.code || 'MAINTENANCE_FAILED'}),id)
    }
  }
  try {
    if (due('cleanup',3600000)) await run('cleanup',async()=> {await repository.expireUploads();return repository.cleanup({role:'system'})})
    if (env.BACKUP_PASSPHRASE?.length>=12 && due('backup',86400000)) await run('backup',async()=> {
      const backup=await encryptedDatabaseBackup(database,repository.directory,env.BACKUP_PASSPHRASE,{prefix:'lumirror-daily'})
      const cutoff=now-Number(env.BACKUP_RETENTION_DAYS || 30)*86400000
      let removed=0
      for (const name of await readdir(repository.directory)) if (/^lumirror-daily-.*\.backup\.json$/.test(name)) {
        const file=path.join(repository.directory,name)
        if ((await stat(file)).mtimeMs<cutoff) {await rm(file);removed++}
      }
      return {file:path.basename(backup.file),verified:backup.verified,removed}
    })
    if (due('integrity',7*86400000)) await run('integrity',()=> {
      const valid=database.prepare('PRAGMA integrity_check').get().integrity_check==='ok' && database.prepare('PRAGMA foreign_key_check').all().length===0
      if (!valid) throw new Error('Database integrity check failed')
      return {verified:true}
    })
    database.prepare("DELETE FROM maintenance_runs WHERE started_at<? AND status!='running'").run(new Date(now-90*86400000).toISOString())
    return {completed:true}
  } finally {repository.scheduling=false}
}

export function startMaintenanceScheduler(env,{run=runMaintenanceOnce,startDelay=10000,interval=60000}={}) {
  if (env.MAINTENANCE_ENABLED===false) return ()=>{}
  // A maintenance job has its own overlap guard; ordinary requests are never queued.
  let inFlight=null
  const tick=()=>{if(inFlight)return;inFlight=run(env).catch(()=>{}).finally(()=>{inFlight=null})}
  const first=setTimeout(tick,startDelay),timer=setInterval(tick,interval)
  first.unref();timer.unref()
  return async()=>{clearTimeout(first);clearInterval(timer);await inFlight}
}
