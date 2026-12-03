import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RelationalSqliteStorage } from '../../server/repositories/sqlite/storage.mjs'
import { bootstrapDatabase } from '../../server/app/bootstrap.mjs'
import { SqliteEvaluationRepository } from '../../server/repositories/sqlite/evaluation-repository.mjs'
import { SqlitePeriodRepository } from '../../server/repositories/sqlite/period-repository.mjs'
import { SqliteOrganizationRepository } from '../../server/repositories/sqlite/organization-repository.mjs'
import { SqliteEmployeeRepository } from '../../server/repositories/sqlite/employee-repository.mjs'
import { SqliteBatchRepository } from '../../server/repositories/sqlite/batch-repository.mjs'
import { applyBatchSchema } from '../../server/repositories/sqlite/batch-schema.mjs'
import { prepareImportSnapshot } from '../../server/domain/import-snapshot.mjs'
import { activityStatus } from '../../server/domain/activity.mjs'
import { transaction } from '../../server/repositories/sqlite/common.mjs'
import { verificationDigest, CREDENTIAL_VERSION } from '../../server/security/credentials.mjs'

const actor = {userId:'user_admin',username:'admin',role:'admin',teamId:'',departmentId:'',employeeId:''}
async function fixture(callback) {
  const storage = new RelationalSqliteStorage(':memory:')
  storage.credentialSecret = 'synthetic-data-hardening-credential-key-32bytes'
  try {
    await bootstrapDatabase(storage,{INITIAL_ADMIN_PASSWORD:'test-data-hardening-password',BOOTSTRAP_DEMO_DATA:'true'})
    applyBatchSchema(storage.database)
    await callback(storage)
    assert.equal(storage.database.prepare('PRAGMA foreign_key_check').all().length,0)
  } finally { storage.close() }
}
function addScore(storage) {
  const db = storage.database
  const createdAt = new Date().toISOString()
  const values = {ability:80,attitude:80,collaboration:80}
  const score = {id:'score_test',evaluationCodeId:'eval_demo',taskId:'task_demo_1',targetType:'employee',targetId:'emp_002',total:80,values,createdAt}
  db.prepare("UPDATE evaluation_tasks SET status='submitted',payload_json=json_set(payload_json,'$.status','submitted','$.submittedAt',?) WHERE id=?").run(createdAt,score.taskId)
  db.prepare('INSERT INTO scores VALUES (?,?,?,?,?,?,?,?,?)').run(score.id,score.evaluationCodeId,score.taskId,score.targetType,score.targetId,score.total,createdAt,JSON.stringify(score),0)
  Object.entries(values).forEach(([id,value],index) => db.prepare('INSERT INTO score_values VALUES (?,?,?,?)').run(score.id,id,value,index))
}

test('activity interval is half-open and invalid time never becomes active',() => {
  const start = '2026-01-01T00:00:00.000Z', end = '2026-01-02T00:00:00.000Z'
  assert.equal(activityStatus({status:'active',startTime:start,endTime:end},Date.parse(end)),'ended')
  assert.equal(activityStatus({status:'active',startTime:'invalid',endTime:end}),'invalid')
})

test('scored activities cannot be deleted and termination cannot reopen',async () => fixture(async (storage) => {
  addScore(storage)
  const repo = new SqliteEvaluationRepository(storage)
  assert.throws(() => repo.delete('eval_demo',actor),(error) => error.code === 'EVALUATION_HAS_SCORES')
  repo.terminate('eval_demo',{reason:'停止本次测试活动'},actor)
  assert.throws(() => repo.update('eval_demo',{status:'active'},actor),(error) => error.status === 409)
  assert.equal(storage.database.prepare('SELECT COUNT(*) AS n FROM scores').get().n,1)
}))

test('period updates protect child dates and active children',async () => fixture(async (storage) => {
  const repo = new SqlitePeriodRepository(storage)
  assert.throws(() => repo.update('period_demo',{endTime:new Date(Date.now()+60000).toISOString()}),(error) => error.code === 'PERIOD_ACTIVITY_CONFLICT')
  assert.throws(() => repo.update('period_demo',{status:'inactive'}),(error) => error.code === 'PERIOD_ACTIVITY_CONFLICT')
  assert.throws(() => repo.create({name:'invalid',startTime:'bad',endTime:'bad'}),(error) => error.status === 400)
}))

test('organization patches preserve inactive status and historical ownership after a move',async () => fixture(async (storage) => {
  const repo = new SqliteOrganizationRepository(storage)
  repo.update('teams','team_pm',{status:'inactive'},actor)
  assert.equal(repo.update('teams','team_pm',{name:'产品新名称'},actor).status,'inactive')
  assert.ok(repo.list('teams',actor).items.some((item) => item.id === 'team_pm'))
  repo.update('teams','team_rd',{departmentId:'dep_product'},actor)
  assert.equal(storage.database.prepare("SELECT department_id FROM evaluation_activities WHERE id='eval_demo'").get().department_id,'dep_rd')
  assert.equal(storage.database.prepare("SELECT department_id FROM employees WHERE id='emp_001'").get().department_id,'dep_product')
}))

test('team referenced only as an evaluation target cannot be removed',async () => fixture(async (storage) => {
  storage.database.prepare('INSERT INTO evaluation_targets VALUES (?,?,?,?)').run('eval_demo','team','team_pm',10)
  assert.throws(() => new SqliteOrganizationRepository(storage).delete('teams','team_pm',actor),(error) => error.status === 409)
}))

test('import rejects forged totals, extra dimensions, fractional values and period overflow',async () => fixture(async (storage) => {
  addScore(storage)
  const snapshot = await storage.get('employee_review_db_v1',{type:'json'})
  const users = snapshot.users
  assert.equal(prepareImportSnapshot(snapshot,users).scores[0].total,80)
  for (const mutate of [
    (value) => { value.scores[0].total = 99 },
    (value) => { value.scores[0].values.injected = 80 },
    (value) => { value.scores[0].values.ability = 80.5 },
    (value) => { value.scores[0].values.ability = 100 },
    (value) => { value.evaluationCodes[0].endTime = '2099-01-01T00:00:00.000Z' }
  ]) {
    const bad = structuredClone(snapshot); mutate(bad)
    assert.throws(() => prepareImportSnapshot(bad,users),(error) => error.status === 400)
  }
}))

test('nested synchronous transactions roll back inner writes without losing the outer transaction',async () => fixture(async (storage) => {
  const db = storage.database
  transaction(db,() => {
    db.prepare("UPDATE departments SET name='outer' WHERE id='dep_rd'").run()
    assert.throws(() => transaction(db,() => {
      db.prepare("UPDATE departments SET name='inner' WHERE id='dep_rd'").run()
      throw new Error('synthetic failure')
    }),/synthetic failure/)
    assert.equal(db.prepare("SELECT name FROM departments WHERE id='dep_rd'").get().name,'outer')
  })
  assert.equal(db.prepare("SELECT name FROM departments WHERE id='dep_rd'").get().name,'outer')
}))

test('batch commits each result atomically, exposes interruption and is idempotent',async () => fixture(async (storage) => {
  const employees = new SqliteEmployeeRepository(storage)
  let calls = 0
  const original = employees.update.bind(employees)
  employees.update = (id,input,session) => {
    calls++
    if (id === 'emp_003') {
      storage.database.prepare("UPDATE employees SET name='must rollback' WHERE id=?").run(id)
      throw new Error('synthetic storage failure')
    }
    return original(id,input,session)
  }
  const batches = new SqliteBatchRepository({storage,employeeRepository:employees})
  const input = {resource:'employees',action:'status',status:'inactive',ids:['emp_002','emp_003','emp_004'],idempotencyKey:'regression-operation-1'}
  const first = batches.run(actor,input)
  assert.equal(first.status,'interrupted')
  assert.equal(first.successCount,1)
  assert.equal(first.failureCount,1)
  assert.equal(first.skippedCount,1)
  assert.notEqual(storage.database.prepare("SELECT name FROM employees WHERE id='emp_003'").get().name,'must rollback')
  assert.deepEqual(batches.run(actor,input),first)
  assert.equal(calls,2)
  assert.deepEqual(batches.get(actor,first.operationId),first)
  assert.throws(() => batches.run(actor,{...input,ids:['emp_005']}),(error) => error.code === 'IDEMPOTENCY_CONFLICT')
}))

test('new activities bind credentials, freeze privacy policy and capture organization history',async () => fixture(async (storage) => {
  const repo = new SqliteEvaluationRepository(storage)
  const input = {name:'Credential and policy boundary',teamId:'team_rd',participantMode:'quantity',participantCount:1,targetType:'employee',targetMode:'selected',targetEmployeeIds:['emp_002'],startTime:new Date(Date.now()-1000).toISOString(),endTime:new Date(Date.now()+3600000).toISOString(),minSampleSize:5}
  const created = repo.createActivity(input,actor)
  const row = storage.database.prepare('SELECT * FROM verification_codes WHERE id=?').get(created.verifyCodes[0].id)
  assert.equal(row.code_hash,verificationDigest(storage,created.activity.id,created.verifyCodes[0].code))
  assert.equal(JSON.parse(row.payload_json).credentialVersion,CREDENTIAL_VERSION)
  assert.equal(Object.hasOwn(JSON.parse(row.payload_json),'code'),false)
  assert.equal(created.activity.minSampleSize,5)
  assert.throws(() => repo.update(created.activity.id,{minSampleSize:3},actor),(error) => error.code === 'PRIVACY_POLICY_FROZEN')
  new SqliteOrganizationRepository(storage).update('teams','team_rd',{departmentId:'dep_product'},actor)
  const historical = repo.list(actor).items.find((item) => item.id === created.activity.id)
  assert.equal(historical.departmentId,'dep_rd')
  assert.equal(historical.organizationSnapshot.departmentId,'dep_rd')
  const snapshot = await storage.get('employee_review_db_v1',{type:'json'})
  assert.equal(prepareImportSnapshot(snapshot,snapshot.users).evaluationCodes.find((item) => item.id === created.activity.id).departmentId,'dep_rd')
}))

test('activity creation rejects an oversized task product before writing',async () => fixture(async (storage) => {
  const insert = storage.database.prepare('INSERT INTO teams VALUES (?,?,?,?,?,?,?)')
  for (let index=0;index<100;index++) {
    const item = {id:`team_cap_${index}`,name:`Capacity ${index}`,departmentId:'dep_rd',status:'active'}
    insert.run(item.id,item.departmentId,item.name,item.status,0,JSON.stringify(item),100+index)
  }
  const repo = new SqliteEvaluationRepository(storage)
  const before = storage.database.prepare('SELECT COUNT(*) AS n FROM evaluation_activities').get().n
  assert.throws(() => repo.createActivity({name:'Too large',teamId:'team_rd',participantMode:'quantity',participantCount:200,targetType:'team',targetMode:'all',startTime:new Date(Date.now()-1000).toISOString(),endTime:new Date(Date.now()+3600000).toISOString()},actor),(error) => error.code === 'TASK_LIMIT_EXCEEDED')
  assert.equal(storage.database.prepare('SELECT COUNT(*) AS n FROM evaluation_activities').get().n,before)
}))

test('a replay after process interruption reports pending items without rerunning mutations',async () => fixture(async (storage) => {
  const repo = new SqliteBatchRepository({storage})
  const at = new Date().toISOString()
  storage.database.prepare('INSERT INTO batch_operations VALUES (?,?,?,?,?,?,?,?,?)').run('batch_crashed',actor.userId,'crash-operation-key','hash','employees','status','running',at,at)
  storage.database.prepare('INSERT INTO batch_operation_items VALUES (?,?,?,?,?)').run('batch_crashed',0,'emp_002','succeeded',JSON.stringify({id:'emp_002',status:'succeeded',success:true}))
  storage.database.prepare('INSERT INTO batch_operation_items VALUES (?,?,?,?,?)').run('batch_crashed',1,'emp_003','pending',JSON.stringify({id:'emp_003',status:'pending',success:false}))
  const recovered = repo.get(actor,'batch_crashed')
  assert.equal(recovered.status,'interrupted')
  assert.equal(recovered.successCount,1)
  assert.equal(recovered.skippedCount,1)
  assert.equal(storage.database.prepare("SELECT status FROM employees WHERE id='emp_003'").get().status,'active')
  assert.throws(() => repo.get({...actor,userId:'other',role:'team_leader'},'batch_crashed'),(error) => error.status === 404)
}))

test('import rejects malformed or unrelated organization snapshots before replacement',async () => fixture(async (storage) => {
  const created = new SqliteEvaluationRepository(storage).createActivity({name:'Snapshot validation',teamId:'team_rd',participantMode:'quantity',participantCount:1,targetType:'employee',targetMode:'selected',targetEmployeeIds:['emp_002'],startTime:new Date(Date.now()-1000).toISOString(),endTime:new Date(Date.now()+3600000).toISOString()},actor)
  const original = await storage.get('employee_review_db_v1',{type:'json'})
  assert.doesNotThrow(() => prepareImportSnapshot(original,original.users))
  for (const mutate of [
    (item) => { item.targetOrganizationSnapshots = {} },
    (item) => { item.targetOrganizationSnapshots = 'not-an-array' },
    (item) => { item.targetOrganizationSnapshots = null },
    (item) => { item.targetOrganizationSnapshots = [null] },
    (item) => { item.targetOrganizationSnapshots.push({...item.targetOrganizationSnapshots[0]}) },
    (item) => { item.targetOrganizationSnapshots[0].targetId = 'emp_005' },
    (item) => { item.targetOrganizationSnapshots[0].teamId = 'unknown_team' },
    (item) => { item.targetOrganizationSnapshots[0].targetName = {} },
    (item) => { item.targetOrganizationSnapshots[0].departmentName = 'x'.repeat(101) },
    (item) => { item.organizationSnapshot.teamName = {} },
    (item) => { item.organizationSnapshot = [] }
  ]) {
    const bad = structuredClone(original)
    mutate(bad.evaluationCodes.find((item) => item.id === created.activity.id))
    assert.throws(() => prepareImportSnapshot(bad,original.users),(error) => error.status === 400)
  }
}))

test('historical target snapshots keep referenced organizations available for roundtrip restore',async () => fixture(async (storage) => {
  const employees = new SqliteEmployeeRepository(storage)
  const organizations = new SqliteOrganizationRepository(storage)
  const target = employees.create({name:'Moving target',teamId:'team_pm'},actor)
  const created = new SqliteEvaluationRepository(storage).createActivity({name:'Historical target references',teamId:'team_rd',participantMode:'quantity',participantCount:1,targetType:'employee',employeeTargetScope:'custom',targetMode:'selected',targetEmployeeIds:[target.id],startTime:new Date(Date.now()-1000).toISOString(),endTime:new Date(Date.now()+3600000).toISOString()},actor)
  employees.update(target.id,{teamId:'team_rd'},actor)
  assert.throws(() => organizations.delete('teams','team_pm',actor),(error) => error.code === 'ORGANIZATION_IN_USE')
  organizations.update('teams','team_pm',{departmentId:'dep_rd'},actor)
  assert.throws(() => organizations.delete('departments','dep_product',actor),(error) => error.code === 'ORGANIZATION_IN_USE')
  const snapshot = await storage.get('employee_review_db_v1',{type:'json'})
  const restored = prepareImportSnapshot(snapshot,snapshot.users)
  assert.equal(restored.evaluationCodes.find((item) => item.id === created.activity.id).targetOrganizationSnapshots[0].departmentId,'dep_product')
}))
