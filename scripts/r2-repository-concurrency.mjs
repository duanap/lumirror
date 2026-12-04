import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { RelationalSqliteStorage } from './sqlite-storage.mjs'
import { runRepositoryWorkers } from './tests/fixtures/worker-group.mjs'

const iterationArgument = process.argv.indexOf('--iterations')
const iterations = iterationArgument < 0 ? 1 : Number(process.argv[iterationArgument+1])
assert.ok(Number.isInteger(iterations) && iterations >= 1 && iterations <= 10000,'--iterations must be an integer from 1 to 10000')
const started = performance.now()

async function runIteration() {
  const dataDir = await mkdtemp(path.join(tmpdir(),'lumirror-repository-concurrency-'))
  const databaseFile = path.join(dataDir,'lumirror.sqlite')
  const now = new Date().toISOString()
  const storage = new RelationalSqliteStorage(databaseFile)
  const employees = [1,2,3].map((index) => ({id:`emp_${index}`,name:`目标成员 ${index}`,gender:'unknown',departmentId:'dep_1',teamId:'team_1',position:'工程师',status:'active',tagIds:[]}))
  try {
    await storage.put('employee_review_db_v1', {
      version:5,createdAt:now,updatedAt:now,
      users:[],departments:[{id:'dep_1',name:'研发部',status:'active'}],teams:[{id:'team_1',name:'研发团队',departmentId:'dep_1',status:'active'}],employees,memberTags:[],
      periods:[{id:'period_1',name:'测试周期',startTime:'2026-01-01T00:00:00.000Z',endTime:'2030-01-01T00:00:00.000Z',status:'active'}],
      evaluationCodes:[{id:'eval_1',code:'PJ0001',linkCode:'00000001',name:'并发测试',periodId:'period_1',teamId:'team_1',departmentId:'dep_1',status:'active',startTime:'2026-01-01T00:00:00.000Z',endTime:'2030-01-01T00:00:00.000Z',rules:[{id:'ability',name:'能力',min:60,max:99,weight:100,operation:'add',enabled:true}],rounding:'one_decimal',participantMode:'selected',participantEmployeeIds:['emp_1'],targetType:'employee',targetMode:'selected',targetEmployeeIds:employees.map((employee) => employee.id),targetTeamIds:[],excludeSelf:false}],
      verifyCodes:[{id:'verify_1',evaluationCodeId:'eval_1',codeHash:'hash',codeFingerprint:'fingerprint',codeMask:'****01',suffix:'01',evaluatorHash:'evaluator',participantEmployeeId:'emp_1',expected:3,submitted:0,remaining:3,status:'in_progress',firstUsedAt:now,lastUsedAt:now,completedAt:null}],
      tasks:employees.map((employee,index) => ({id:`task_${index+1}`,evaluationCodeId:'eval_1',verifyCodeId:'verify_1',evaluatorHash:'evaluator',targetType:'employee',targetId:employee.id,targetEmployeeId:employee.id,status:'pending',submittedAt:null})),
      scores:[],timedInvites:[],logs:[],settings:{systemName:'和光镜鉴',publicSessionMinutes:120,logRetentionDays:90}
    })
  } finally {storage.close()}
  const operation = (index) => ({input:JSON.stringify({
    evaluationId:'eval_1',verifyId:'verify_1',taskId:`task_${index}`,
    score:{id:`score_race_${index}`,evaluationCodeId:'eval_1',taskId:`task_${index}`,targetType:'employee',targetId:`emp_${index}`,anonymousToken:'anonymous',values:{ability:90},total:90,createdAt:now},
    task:{id:`task_${index}`,evaluationCodeId:'eval_1',verifyCodeId:'verify_1',targetType:'employee',targetId:`emp_${index}`,status:'submitted',submittedAt:now},
    verify:{id:'verify_1',evaluationCodeId:'eval_1',evaluatorHash:'evaluator',status:'in_progress',firstUsedAt:now,completedAt:null}
  })})
  try {
    const duplicate = await runRepositoryWorkers(databaseFile,[operation(1),operation(1)])
    assert.equal(duplicate.filter((result) => result.ok).length,1)
    assert.equal(duplicate.filter((result) => result.status === 409 && result.code === 'TASK_ALREADY_SUBMITTED').length,1)
    const different = await runRepositoryWorkers(databaseFile,[operation(2),operation(3),{operation:'observe'}])
    assert.ok(different.every((result) => result.ok))
    for (const sample of different[2].samples) {
      assert.equal(sample.scores,sample.tasks)
      assert.equal(sample.scores,sample.audits)
    }
    const checked = new RelationalSqliteStorage(databaseFile)
    try {
      const database = checked.database
      assert.equal(database.prepare('SELECT COUNT(*) AS value FROM scores').get().value,3)
      assert.equal(database.prepare("SELECT COUNT(*) AS value FROM evaluation_tasks WHERE status='submitted'").get().value,3)
      assert.equal(database.prepare("SELECT COUNT(*) AS value FROM audit_logs WHERE action='score.submit'").get().value,3)
      assert.equal(database.prepare('SELECT COUNT(DISTINCT task_id) AS value FROM scores').get().value,3)
      assert.equal(database.prepare("SELECT status FROM verification_codes WHERE id='verify_1'").get().status,'completed')
      assert.equal(database.prepare('PRAGMA foreign_key_check').all().length,0)
      assert.equal(database.prepare('PRAGMA quick_check').get().quick_check,'ok')
      assert.equal(database.prepare('PRAGMA busy_timeout').get().timeout,5000)
    } finally {checked.close()}
  } finally {await rm(dataDir,{recursive:true,force:true})}
}

for (let index=0;index<iterations;index++) await runIteration()
console.log(JSON.stringify({gate:'repository-concurrency',node:process.version,iterations,passed:iterations,failed:0,durationMs:Math.round(performance.now()-started),scenarios:['simultaneous-open','same-task-exactly-once','different-task-writes','concurrent-snapshot-reads','foreign-key-and-quick-check','worker-exit-before-cleanup']}))
