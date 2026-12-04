import { parentPort, workerData } from 'node:worker_threads'
import { RelationalSqliteStorage } from './sqlite-storage.mjs'
import { SqliteScoreRepository } from '../server/repositories/sqlite/score-repository.mjs'

parentPort.postMessage({ready:true})
if (workerData.barrier) {
  const signal = new Int32Array(workerData.barrier)
  if (Atomics.wait(signal,0,0,10000) === 'timed-out') throw new Error('Repository worker start barrier timed out')
}
let storage, result
try {
  storage = new RelationalSqliteStorage(workerData.databaseFile)
  if (workerData.operation === 'open') result = {ok:true,schemaVersion:storage.getSchemaVersion()}
  else if (workerData.operation === 'observe') {
    const samples=[]
    for (let index=0;index<20;index++) {
      storage.database.exec('BEGIN')
      try {
        samples.push({scores:storage.database.prepare('SELECT COUNT(*) AS n FROM scores').get().n,tasks:storage.database.prepare("SELECT COUNT(*) AS n FROM evaluation_tasks WHERE status='submitted'").get().n,audits:storage.database.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action='score.submit'").get().n})
      } finally {storage.database.exec('ROLLBACK')}
    }
    result={ok:true,samples}
  } else {
    const repository = new SqliteScoreRepository(storage)
    repository.submitAtomic(JSON.parse(workerData.input))
    result={ok:true}
  }
} catch (error) {
  // Only a real business conflict is an expected race outcome. Startup, SQL and
  // teardown errors must fail the parent test instead of masquerading as one.
  if (error?.status !== 409) throw error
  result={ok:false,status:error.status,code:error.code}
} finally {
  storage?.close()
}
parentPort.postMessage({result})
