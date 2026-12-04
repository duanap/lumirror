import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { startMaintenanceScheduler } from '../../server/maintenance/scheduler.mjs'

function deferred() {
  let resolve, reject
  const promise = new Promise((yes,no) => { resolve=yes; reject=no })
  return {promise,resolve,reject}
}

test('maintenance intervals preserve the active job and stop waits for it without restarting',async () => {
  const started = deferred()
  const work = deferred()
  let calls = 0
  let stopped = false
  // The real scheduler timers are unref'ed. This bounded watchdog also keeps the
  // event loop alive until the first injected job has actually entered.
  const watchdog = setTimeout(() => started.reject(new Error('Maintenance did not start')),1000)
  const stop = startMaintenanceScheduler({MAINTENANCE_ENABLED:true},{
    startDelay:1,
    interval:5,
    run:() => {
      calls++
      started.resolve()
      // Reproduce the old failure mode: an overlapping invocation can finish
      // immediately as "skipped" while the original backup is still pending.
      return calls === 1 ? work.promise : Promise.resolve({skipped:true})
    }
  })
  try {
    await started.promise
    clearTimeout(watchdog)
    await delay(25)
    assert.equal(calls,1,'interval ticks must not invoke another job while the first is pending')

    const stopping = stop().then(() => { stopped=true })
    await delay(15)
    assert.equal(stopped,false,'stop must retain and wait for the original job promise')
    assert.equal(calls,1)

    work.resolve({completed:true})
    await stopping
    assert.equal(stopped,true)
    await delay(20)
    assert.equal(calls,1,'no timer may start another job after stop completes')
  } finally {
    clearTimeout(watchdog)
    work.resolve({completed:true})
    await stop()
  }
})
