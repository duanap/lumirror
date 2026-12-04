// Reproducible synthetic HTTP workload. Never opens an existing application database.
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { performance, monitorEventLoopDelay } from 'node:perf_hooks'
import { RelationalSqliteStorage } from '../server/repositories/sqlite/storage.mjs'
import { bootstrapDatabase } from '../server/app/bootstrap.mjs'
import { createApplication } from '../server/app/create-application.mjs'
import { createRequestHandler } from '../server/http/node-adapter.mjs'
import { verificationCredentials } from '../server/security/credentials.mjs'
import { rulesSignature } from '../server/domain/evaluation/rules-signature.mjs'
import { transaction } from '../server/repositories/sqlite/common.mjs'
import { CURRENT_SCORING_VERSION } from '../shared/scoring.mjs'

const sizes = {
  small: { departments: 5, teams: 10, employees: 100, activities: 10, scores: 1000, targets: 5 },
  medium: { departments: 20, teams: 60, employees: 500, activities: 50, scores: 20000, targets: 5 },
  large: { departments: 50, teams: 150, employees: 2000, activities: 200, scores: 100000, targets: 10 }
}
const argv = process.argv.slice(2)
const argument = (key, fallback) => argv.includes(key) ? argv[argv.indexOf(key) + 1] : fallback
const samples = Number(argument('--samples', '40'))
assert(Number.isInteger(samples) && samples >= 20 && samples <= 47, '--samples must be 20–47 (including warmups, at most 100 new credentials)')
const warmups = 3
const password = 'Synthetic-performance-fixture-2026!'
const json = JSON.stringify
const rules = ['ability', 'attitude', 'collaboration'].map((id) => ({ id, name: id, min: 0, max: 99, weight: 100, operation: 'add', enabled: true }))
const signature = rulesSignature(rules, 'one_decimal', CURRENT_SCORING_VERSION)
const thresholds = { activities: 300, employees: 300, invitations: 300, dashboard: 800, results: 1000, trends: 1500, submit: 500 }
const round = (n) => Math.round(n * 100) / 100
const mib = (n) => round(n / 1024 / 1024)

function seed(storage, size) {
  const db = storage.database
  const now = new Date().toISOString()
  const start = new Date(Date.now() - 86400000).toISOString()
  const end = new Date(Date.now() + 86400000).toISOString()
  const pastEnd = new Date(Date.now() - 60000).toISOString()
  const scoredAt = new Date(Date.now() - 3600000).toISOString()
  const reviewers = size.scores / size.activities / size.targets
  assert(Number.isInteger(reviewers) && reviewers + samples * 2 + warmups * 2 <= 200)
  const employees = Array.from({ length: size.employees }, (_, i) => {
    const team = i % size.teams
    return { id: `employee_${i}`, name: `Synthetic employee ${i}`, departmentId: `department_${team % size.departments}`, teamId: `team_${team}`, status: 'active', gender: 'unknown', position: 'Synthetic', tagIds: [] }
  })
  const teamEmployees = new Map()
  for (const employee of employees) {
    if (!teamEmployees.has(employee.teamId)) teamEmployees.set(employee.teamId, [])
    teamEmployees.get(employee.teamId).push(employee)
  }
  transaction(db, () => {
    const department = db.prepare('INSERT INTO departments VALUES (?,?,?,?,?,?)')
    const team = db.prepare('INSERT INTO teams VALUES (?,?,?,?,?,?,?)')
    const employee = db.prepare('INSERT INTO employees VALUES (?,?,?,?,?,?,?)')
    for (let i = 0; i < size.departments; i++) department.run(`department_${i}`, `Synthetic department ${i}`, 'active', i, json({ id: `department_${i}`, name: `Synthetic department ${i}`, status: 'active' }), i)
    for (let i = 0; i < size.teams; i++) team.run(`team_${i}`, `department_${i % size.departments}`, `Synthetic team ${i}`, 'active', i, json({ id: `team_${i}`, departmentId: `department_${i % size.departments}`, name: `Synthetic team ${i}`, status: 'active' }), i)
    for (const [i, item] of employees.entries()) employee.run(item.id, item.departmentId, item.teamId, item.name, item.status, json(item), i)
    db.prepare('INSERT INTO review_periods VALUES (?,?,?,?,?,?,?)').run('period_performance', 'Synthetic period', 'active', start, end, json({ id: 'period_performance', name: 'Synthetic period', status: 'active', startTime: start, endTime: end }), 0)
    const activityInsert = db.prepare('INSERT INTO evaluation_activities VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    const ruleInsert = db.prepare('INSERT INTO evaluation_rules VALUES (?,?,?,?,?,?,?,?,?,?)')
    const targetInsert = db.prepare('INSERT INTO evaluation_targets VALUES (?,?,?,?)')
    const verifyInsert = db.prepare('INSERT INTO verification_codes VALUES (?,?,?,?,?,?,?,?)')
    const taskInsert = db.prepare('INSERT INTO evaluation_tasks VALUES (?,?,?,?,?,?,?,?)')
    const scoreInsert = db.prepare('INSERT INTO scores VALUES (?,?,?,?,?,?,?,?,?)')
    const valueInsert = db.prepare('INSERT INTO score_values VALUES (?,?,?,?)')
    let scoreOrder = 0, verifyOrder = 0
    for (let i = 0; i < size.activities; i++) {
      const teamId = `team_${i % size.teams}`, departmentId = `department_${i % size.teams % size.departments}`
      // One common target exercises a long historical series, while the other
      // targets retain varied organizations. Custom cross-team targets are valid.
      const targets = [employees[0], ...teamEmployees.get(teamId).filter((item) => item.id !== employees[0].id)].slice(0, size.targets)
      assert.equal(targets.length, size.targets)
      const id = `evaluation_${i}`, active = i === size.activities - 1
      const activity = { id, name: `Synthetic evaluation ${i}`, code: `PERF${i}`, linkCode: `synthetic_link_${i}`, teamId, departmentId, periodId: 'period_performance', status: 'active', startTime: start, endTime: active ? end : pastEnd, rounding: 'one_decimal', scoringVersion: CURRENT_SCORING_VERSION, ruleVersion: 1, rulesSignature: signature, minSampleSize: 3, privacySchemaVersion: 5, publicationState: 'unpublished', participantMode: 'quantity', targetType: 'employee', employeeTargetScope: 'custom', targetEmployeeIds: targets.map((item) => item.id), excludeSelf: false, createdAt: start, updatedAt: now,
        organizationSnapshot: { departmentId, departmentName: `Synthetic department ${i % size.teams % size.departments}`, teamId, teamName: `Synthetic team ${i % size.teams}` },
        targetOrganizationSnapshots: targets.map((item) => ({ targetType: 'employee', targetId: item.id, targetName: item.name, departmentId: item.departmentId, departmentName: `Synthetic department ${item.departmentId.slice('department_'.length)}`, teamId: item.teamId, teamName: `Synthetic team ${item.teamId.slice('team_'.length)}`, source: 'creation' })) }
      activityInsert.run(id, activity.code, activity.linkCode, activity.name, activity.periodId, departmentId, teamId, activity.status, start, activity.endTime, json(activity), i)
      rules.forEach((rule, n) => ruleInsert.run(id, rule.id, rule.name, rule.min, rule.max, rule.weight, rule.operation, 1, json(rule), n))
      targets.forEach((target, n) => targetInsert.run(id, 'employee', target.id, n))
      for (let r = 0; r < reviewers; r++) {
        const verifyId = `verification_${i}_${r}`
        const credential = verificationCredentials(storage, id, String(100000 + i * 200 + r))
        const verify = { ...credential, id: verifyId, evaluationCodeId: id, accessStatus: 'enabled', progressStatus: 'completed', status: 'completed', expected: targets.length, submitted: targets.length, remaining: 0, sessionVersion: 0, createdAt: start, firstUsedAt: scoredAt, completedAt: scoredAt }
        verifyInsert.run(verifyId, id, null, credential.codeHash, credential.codeFingerprint, 'completed', json(verify), verifyOrder++)
        for (const target of targets) {
          const taskId = `task_${i}_${r}_${target.id}`, scoreId = `score_${scoreOrder}`
          const task = { id: taskId, evaluationCodeId: id, verifyCodeId: verifyId, evaluatorHash: credential.evaluatorHash, targetType: 'employee', targetId: target.id, targetEmployeeId: target.id, status: 'submitted', submittedAt: scoredAt }
          const value = 70 + r % 20
          const score = { id: scoreId, evaluationCodeId: id, taskId, targetType: 'employee', targetId: target.id, targetEmployeeId: target.id, total: value, createdAt: scoredAt, scoringVersion: CURRENT_SCORING_VERSION, rulesSignature: signature, ruleVersion: 1,
            targetSnapshot: { ...target, departmentName: `Synthetic department ${target.departmentId.slice('department_'.length)}`, teamName: `Synthetic team ${target.teamId.slice('team_'.length)}` } }
          taskInsert.run(taskId, id, verifyId, 'employee', target.id, 'submitted', json(task), scoreOrder)
          scoreInsert.run(scoreId, id, taskId, 'employee', target.id, value, scoredAt, json(score), scoreOrder++)
          rules.forEach((rule, n) => valueInsert.run(scoreId, rule.id, value, n))
        }
      }
    }
    assert.equal(scoreOrder, size.scores)
  })
}

function distribution(values) {
  const ordered = [...values].sort((a, b) => a - b)
  const percentile = (p) => round(ordered[Math.ceil(ordered.length * p) - 1])
  return { count: values.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95), maxMs: round(ordered.at(-1)) }
}

async function benchmark(name) {
  const size = sizes[name]
  assert(size, 'unknown dataset')
  const directory = await mkdtemp(path.join(os.tmpdir(), 'lumirror-performance-'))
  const file = path.join(directory, 'synthetic.sqlite')
  let storage, server
  const lag = monitorEventLoopDelay({ resolution: 10 })
  const started = performance.now()
  try {
    await mkdir(path.join(directory, 'backups'))
    storage = new RelationalSqliteStorage(file)
    const configuration = { APP_ENV: 'development', INITIAL_ADMIN_PASSWORD: password, BOOTSTRAP_DEMO_DATA: 'false', ADMIN_TOKEN_SECRET: 'synthetic-admin-'.padEnd(64, 'a'), PUBLIC_TOKEN_SECRET: 'synthetic-public-'.padEnd(64, 'p'), INVITATION_HASH_SECRET: 'synthetic-invitation-'.padEnd(64, 'i'), SESSION_COOKIE_SECURE: 'false', DATA_DIR: directory, BACKUP_DIR: path.join(directory, 'backups'), ADMIN_SESSION_SECONDS: 3600, PUBLIC_SESSION_SECONDS: 7200, TIMED_INVITE_SECONDS: 300, TRUST_PROXY: 'false' }
    await bootstrapDatabase(storage, configuration)
    storage.database.prepare("UPDATE users SET payload_json=json_set(payload_json,'$.mustChangePassword',json('false')) WHERE id='user_admin'").run()
    const env = createApplication(storage, configuration)
    seed(storage, size)
    const actor = { role: 'admin', userId: 'user_admin' }
    for (let i = 0; i < size.activities - 1; i++) env.PUBLICATION_REPOSITORY.publish(actor, `evaluation_${i}`)
    const actualTrendPoints = env.SCORE_REPOSITORY.listTrends(actor, { targetType: 'employee', targetId: 'employee_0' }).points.length
    assert.equal(actualTrendPoints, size.activities - 1)
    if (argv.includes('--validate-fixture')) env.MAINTENANCE_REPOSITORY.prepare(await env.MAINTENANCE_REPOSITORY.readSnapshot())
    const baselineScores = Number(storage.database.prepare('SELECT COUNT(*) AS n FROM scores').get().n)
    assert.equal(baselineScores, size.scores)
    assert.deepEqual(storage.database.prepare('PRAGMA foreign_key_check').all(), [])
    const seedMs = round(performance.now() - started)
    const rssAfterSeedMiB = mib(process.memoryUsage().rss)
    let unexpectedErrors = 0, snapshotMutations = 0
    const snapshotReads = storage.snapshotReadCount
    const originalPut = storage.put.bind(storage)
    storage.put = (...args) => { snapshotMutations++; return originalPut(...args) }
    server = http.createServer(createRequestHandler(env, { logger: { log() {}, error() { unexpectedErrors++ } } }))
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${server.address().port}`
    async function request(route, { method = 'GET', headers = {}, data, expected = 200 } = {}) {
      const response = await fetch(`${origin}/api${route}`, { method, headers: { ...headers, ...(data ? { 'content-type': 'application/json' } : {}) }, body: data ? json(data) : undefined })
      const body = await response.json()
      assert.equal(response.status, expected, `${route}: ${body.code || body.error || 'unexpected HTTP status'}`)
      return { body, response }
    }
    const login = await request('/admin/login', { method: 'POST', data: { username: 'admin', password } })
    const headers = { Cookie: login.response.headers.get('set-cookie').split(';')[0], 'X-Lumirror-Request': 'fetch' }
    const activityId = `evaluation_${size.activities - 1}`
    const generated = await request('/admin/verify-codes/generate', { method: 'POST', headers, data: { evaluationCodeId: activityId, count: samples * 2 + warmups * 2 } })
    const generatedData = generated.body.data
    const codes = generatedData.items || generatedData.codes || generatedData.verifyCodes
    assert(Array.isArray(codes), 'generation response must contain credentials')
    assert.equal(codes.length, samples * 2 + warmups * 2)
    const submissions = []
    for (const code of codes) {
      const entry = await request('/public/verify-entry', { method: 'POST', data: { evaluationCode: `synthetic_link_${size.activities - 1}`, verifyCode: code.code } })
      const publicHeaders = { Authorization: `Bearer ${entry.body.token}` }
      const current = (await request('/public/current-task', { headers: publicHeaders })).body.data
      submissions.push({ headers: publicHeaders, data: { taskId: current.id, ruleSignature: current.ruleSignature, scores: { ability: 82, attitude: 83, collaboration: 84 } } })
    }
    const routes = { activities: '/admin/evaluation-codes?limit=20', employees: '/admin/employees?limit=20', invitations: `/admin/verify-codes?evaluationCodeId=${activityId}&limit=20`, dashboard: `/admin/dashboard?evaluationCodeId=${activityId}`, results: '/admin/results?evaluationCodeId=evaluation_0&limit=20', trends: '/admin/trends?targetType=employee&targetId=employee_0' }
    const results = {}
    let nextSubmission = 0
    lag.enable()
    for (const [operation, route] of [...Object.entries(routes), ['submit', '/public/submit-score']]) {
      const call = async () => {
        const begin = performance.now()
        await request(route, operation === 'submit' ? { method: 'POST', ...submissions[nextSubmission++] } : { headers })
        return performance.now() - begin
      }
      for (let i = 0; i < warmups; i++) await call()
      const serial = []
      for (let i = 0; i < samples; i++) serial.push(await call())
      for (let i = 0; i < warmups; i++) await call()
      const concurrent = []
      for (let i = 0; i < samples; i += 5) concurrent.push(...await Promise.all(Array.from({ length: Math.min(5, samples - i) }, call)))
      results[operation] = { serial: distribution(serial), concurrency5: distribution(concurrent), targetP95Ms: thresholds[operation], withinTarget: Math.max(distribution(serial).p95Ms, distribution(concurrent).p95Ms) <= thresholds[operation] }
    }
    lag.disable()
    const duplicate = submissions[0]
    await request('/public/submit-score', { method: 'POST', ...duplicate, expected: 409 })
    const count = Number(storage.database.prepare('SELECT COUNT(*) AS n FROM scores').get().n)
    assert.equal(count, baselineScores + nextSubmission)
    assert.equal(storage.database.prepare('SELECT COUNT(*) AS n FROM (SELECT task_id FROM scores GROUP BY task_id HAVING COUNT(*)>1)').get().n, 0)
    assert.deepEqual(storage.database.prepare('PRAGMA foreign_key_check').all(), [])
    assert.equal(storage.database.prepare('PRAGMA quick_check').get().quick_check, 'ok')
    assert.equal(snapshotMutations, 0)
    assert.equal(storage.snapshotReadCount - snapshotReads, 0)
    assert.equal(unexpectedErrors, 0)
    const queries = {
      scoreOrder: 'SELECT COALESCE(MAX(list_order)+1,0) AS value FROM scores',
      taskProgress: "SELECT COUNT(*) FROM evaluation_tasks WHERE verification_code_id='verification_0_0'",
      publication: "SELECT payload_json FROM published_results WHERE evaluation_id='evaluation_0' ORDER BY total DESC,target_id LIMIT 20",
      scoreAggregate: "SELECT target_type,target_id,COUNT(*) FROM scores WHERE evaluation_id='evaluation_0' GROUP BY target_type,target_id"
    }
    const queryPlans = Object.fromEntries(Object.entries(queries).map(([key, sql]) => [key, storage.database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => row.detail)]))
    const databaseMiB = mib((await stat(file)).size + (await stat(`${file}-wal`).catch(() => ({ size: 0 }))).size)
    return { size: name, initial: size, scoringVersion: CURRENT_SCORING_VERSION, actualTrendPoints, fixtureImportValidated: argv.includes('--validate-fixture'), samplesPerMode: samples, warmupsPerMode: warmups, seedMs, elapsedMs: round(performance.now() - started), results, dataChecks: { initialScores: baselineScores, successfulSubmissions: nextSubmission, finalScores: count, duplicateScores: 0, unexpectedErrors, snapshotReads: 0, snapshotMutations, foreignKeyErrors: 0, quickCheck: 'ok' }, resources: { databaseAndWalMiB: databaseMiB, rssAfterSeedMiB, rssAfterRequestsMiB: mib(process.memoryUsage().rss), peakRssMiB: round(process.resourceUsage().maxRSS / 1024), eventLoopDelayP95Ms: round(lag.percentile(95) / 1e6), eventLoopDelayMaxMs: round(lag.max / 1e6) }, queryPlans }
  } finally {
    lag.disable()
    if (server) await new Promise((resolve) => { server.close(resolve); server.closeAllConnections() })
    storage?.close()
    await rm(directory, { recursive: true, force: true })
  }
}

if (argv.includes('--child')) {
  process.stdout.write(json(await benchmark(argument('--child'))))
} else {
  const selected = argument('--sizes', 'small,medium,large').split(',')
  assert(selected.every((name) => sizes[name]), 'unknown --sizes')
  const report = { generatedAt: new Date().toISOString(), node: process.version, sqlite: process.versions.sqlite, platform: `${os.platform()} ${os.release()} ${os.arch()}`, cpu: os.cpus()[0]?.model, logicalCpuCount: os.cpus().length, availableParallelism: os.availableParallelism(), totalMemoryMiB: mib(os.totalmem()), method: 'Separate disposable child process per size; real loopback HTTP, WAL/FULL; serial and 5 concurrent requests; 3 warmups excluded per mode; synthetic uniform 3-dimension data. Not a production capacity estimate.', datasets: [] }
  for (const name of selected) {
    const result = spawnSync(process.execPath, [import.meta.filename, '--child', name, '--samples', String(samples), ...(argv.includes('--validate-fixture') ? ['--validate-fixture'] : [])], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 300000 })
    assert.equal(result.status, 0, result.stderr || result.error?.message || `${name} failed`)
    report.datasets.push(JSON.parse(result.stdout))
  }
  const output = argument('--output')
  if (output) await writeFile(path.resolve(output), `${JSON.stringify(report, null, 2)}\n`)
  console.log(JSON.stringify(report, null, 2))
  if (argv.includes('--enforce-targets')) assert(report.datasets.every((dataset) => Object.values(dataset.results).every((entry) => entry.withinTarget)), 'P95 exceeds the recorded environment-specific target; inspect the report')
}
