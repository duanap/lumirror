import { Worker } from 'node:worker_threads'

// Release every worker from one barrier before it opens SQLite. Resolve only
// after exit, so no database is inspected or deleted while a worker is closing.
export async function runRepositoryWorkers(databaseFile, operations) {
  const barrier = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  const signal = new Int32Array(barrier)
  let ready = 0
  const release = () => {Atomics.store(signal,0,1);Atomics.notify(signal,0)}
  const results = await Promise.allSettled(operations.map((operation) => new Promise((resolve,reject) => {
    const worker = new Worker(new URL('../../r2-repository-worker.mjs',import.meta.url),{workerData:{databaseFile,barrier,...operation}})
    let result, failure
    const timeout = setTimeout(() => {
      failure = new Error('Repository worker exceeded its 15 second deadline')
      release()
      void worker.terminate()
    },15000)
    worker.on('message',(message) => {
      if (message.ready && ++ready === operations.length) release()
      if (message.result) result = message.result
    })
    worker.once('error',(error) => {failure=error;release()})
    worker.once('exit',(code) => {
      clearTimeout(timeout)
      if (failure) reject(failure)
      else if (code !== 0 || !result) reject(new Error(`Repository worker exited ${code} without a result`))
      else resolve(result)
    })
  })))
  const failed = results.filter((result) => result.status === 'rejected')
  if (failed.length) throw new AggregateError(failed.map((result) => result.reason),'Repository worker failed',{cause:failed[0].reason})
  return results.map((result) => result.value)
}
