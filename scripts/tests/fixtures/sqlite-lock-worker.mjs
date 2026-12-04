import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'

const database = new DatabaseSync(workerData.databaseFile)
database.exec('PRAGMA busy_timeout=5000')
database.exec(`PRAGMA journal_mode=${workerData.journalMode || 'WAL'}`)
database.exec(workerData.shared ? 'BEGIN' : workerData.journalMode === 'DELETE' ? 'BEGIN EXCLUSIVE' : 'BEGIN IMMEDIATE')
if (workerData.shared) database.prepare('SELECT name FROM sqlite_master').all()
if (workerData.write) database.exec(workerData.write)
let released = false
function release() {
  if (released) return
  released = true
  database.exec(workerData.commit ? 'COMMIT' : 'ROLLBACK')
  database.close()
  parentPort.postMessage({released:true})
  parentPort.close()
}
parentPort.on('message', (message) => { if (message === 'release') release() })
parentPort.postMessage({locked:true})
if (workerData.releaseAfterMs) setTimeout(release, workerData.releaseAfterMs)
