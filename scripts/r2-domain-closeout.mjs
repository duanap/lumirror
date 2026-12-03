import assert from 'node:assert/strict'
import { pbkdf2Sync } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { RelationalSqliteStorage } from './sqlite-storage.mjs'
import { SqliteAuditRepository } from '../server/repositories/sqlite/audit-repository.mjs'
import { SqliteBatchRepository } from '../server/repositories/sqlite/batch-repository.mjs'
import { SqliteEmployeeRepository } from '../server/repositories/sqlite/employee-repository.mjs'
import { SqliteEvaluationRepository } from '../server/repositories/sqlite/evaluation-repository.mjs'
import { SqliteMaintenanceRepository } from '../server/repositories/sqlite/maintenance-repository.mjs'
import { SqliteOrganizationRepository } from '../server/repositories/sqlite/organization-repository.mjs'
import { SqlitePeriodRepository } from '../server/repositories/sqlite/period-repository.mjs'
import { SqliteSettingsRepository } from '../server/repositories/sqlite/settings-repository.mjs'
import { SqliteTaskRepository } from '../server/repositories/sqlite/task-repository.mjs'
import { SqliteUserRepository } from '../server/repositories/sqlite/user-repository.mjs'
import { runWithAuditActor } from '../server/request-context.mjs'
import { createApplication } from '../server/app/create-application.mjs'

const dataDir = await mkdtemp(path.join(tmpdir(),'lumirror-r2-closeout-'))
const databaseFile = path.join(dataDir,'closeout.sqlite')
const storage = new RelationalSqliteStorage(databaseFile)

const actor = {
  userId:'user_admin',
  username:'admin',
  role:'admin',
  teamId:'',
  departmentId:'',
  employeeId:''
}

const leaderActor = {
  userId:'user_leader',
  username:'leader',
  role:'leader',
  teamId:'',
  departmentId:'dep_001',
  employeeId:''
}

const teamLeaderActor = {
  userId:'user_team_leader',
  username:'team_leader',
  role:'team_leader',
  teamId:'team_001',
  departmentId:'dep_001',
  employeeId:''
}

const historicalPassword = 'historical-pbkdf2-password'
const historicalSalt = 'historical-pbkdf2-salt'
const historicalIterations = 120000
const historicalPasswordHash = pbkdf2Sync(historicalPassword,historicalSalt,historicalIterations,32,'sha256').toString('hex')

const initial = {
  version:4,
  createdAt:'2026-09-07T00:00:00.000Z',
  updatedAt:'2026-09-07T00:00:00.000Z',
  users:[
    {
      id:'user_admin',username:'admin',displayName:'管理员',role:'admin',status:'active',
      departmentId:'',teamId:'',employeeId:'',permissions:[],mustChangePassword:false,
      passwordAlgorithm:'pbkdf2-sha256',passwordIterations:210000,passwordHash:'seed',salt:'seed',
      createdAt:'2026-09-07T00:00:00.000Z',updatedAt:'2026-09-07T00:00:00.000Z'
    },
    {
      id:'user_historical_pbkdf2',username:'historical_pbkdf2',displayName:'历史 PBKDF2 账号',role:'admin',status:'active',
      departmentId:'',teamId:'',employeeId:'',permissions:[],mustChangePassword:false,
      passwordAlgorithm:'pbkdf2-sha256',passwordIterations:historicalIterations,passwordHash:historicalPasswordHash,salt:historicalSalt,
      createdAt:'2026-01-01T00:00:00.000Z',updatedAt:'2026-01-01T00:00:00.000Z'
    }
  ],
  departments:[{id:'dep_001',name:'研发部',status:'active',createdAt:'2026-09-07T00:00:00.000Z',updatedAt:'2026-09-07T00:00:00.000Z'}],
  teams:[{id:'team_001',departmentId:'dep_001',name:'平台组',status:'active',sort:1,createdAt:'2026-09-07T00:00:00.000Z',updatedAt:'2026-09-07T00:00:00.000Z'}],
  employees:[
    {id:'emp_001',departmentId:'dep_001',teamId:'team_001',name:'参与者',gender:'unknown',position:'工程师',status:'active',avatar:'',tagIds:[],createdAt:'2026-09-07T00:00:00.000Z',updatedAt:'2026-09-07T00:00:00.000Z'},
    {id:'emp_002',departmentId:'dep_001',teamId:'team_001',name:'目标成员',gender:'unknown',position:'工程师',status:'active',avatar:'',tagIds:[],createdAt:'2026-09-07T00:00:00.000Z',updatedAt:'2026-09-07T00:00:00.000Z'}
  ],
  memberTags:[],periods:[],evaluationCodes:[],verifyCodes:[],tasks:[],scores:[],timedInvites:[],logs:[],
  settings:{systemName:'和光镜鉴',publicSessionMinutes:120,logRetentionDays:90}
}

await storage.put('employee_review_db_v1',initial)

const env = createApplication(storage,{APP_ENV:'test',ADMIN_TOKEN_SECRET:'domain-closeout-admin-secret-32bytes',PUBLIC_TOKEN_SECRET:'domain-closeout-public-secret-32bytes',INVITATION_HASH_SECRET:'domain-closeout-invitation-secret-32bytes',BACKUP_DIR:path.join(dataDir,'recovery'),BACKUP_PASSPHRASE:'domain-closeout-backup-passphrase',SESSION_COOKIE_SECURE:'false'})
const {AUDIT_REPOSITORY:auditRepository,EMPLOYEE_REPOSITORY:employeeRepository,EVALUATION_REPOSITORY:evaluationRepository,ORGANIZATION_REPOSITORY:organizationRepository,PERIOD_REPOSITORY:periodRepository,SETTINGS_REPOSITORY:settingsRepository,TASK_REPOSITORY:taskRepository,USER_REPOSITORY:userRepository,BATCH_REPOSITORY:batchRepository,MAINTENANCE_REPOSITORY:maintenanceRepository} = env

const expectedActions = new Set([
  'user.create','user.update','password.change','user.delete',
  'employee.create','member_tag.create','member_tag.rename','member_tag.delete',
  'settings.update','evaluation.create','evaluation.archive','evaluation.unarchive',
  'batch.operation','maintenance.cleanup','export.full','import.json'
])

function isForbiddenAuditDetailKey(key) {
  const normalized = String(key || '').replace(/[_-]/g,'').toLowerCase()
  if (/(password|authorization|cookie|session|token)/.test(normalized)) return true
  return new Set([
    'invitecode','invitelink','timedinvitelink','rawinvite','rawcode','fullcode',
    'scores','scorevalues','scorecontent','values',
    'evaluator','evaluatorid','evaluatorhash','evaluatoridentity'
  ]).has(normalized)
}

function assertSafeDetail(value, action, pathParts = []) {
  if (Array.isArray(value)) {
    value.forEach((item,index) => assertSafeDetail(item,action,[...pathParts,String(index)]))
    return
  }
  if (!value || typeof value !== 'object') return
  for (const [key,item] of Object.entries(value)) {
    if (key === 'removedSessions') { assert.ok(Number.isInteger(item) && item >= 0); continue }
    assert.ok(!isForbiddenAuditDetailKey(key),`${action} audit detail contains forbidden key: ${[...pathParts,key].join('.')}`)
    assertSafeDetail(item,action,[...pathParts,key])
  }
}

function assertForbidden(operation, label) {
  assert.throws(operation,(error) => error?.status === 403 && error?.code === 'FORBIDDEN',label)
}

try {
  const historicalLogin = await userRepository.login('historical_pbkdf2',historicalPassword)
  assert.equal(historicalLogin?.id,'user_historical_pbkdf2','historical PBKDF2 iterations must remain login-compatible')
  assert.equal(historicalLogin?.passwordIterations,historicalIterations,'historical PBKDF2 iterations must not be rewritten on login')

  assertForbidden(() => employeeRepository.create({
    name:'越权新增',gender:'unknown',departmentId:'dep_001',teamId:'team_001',position:'测试',status:'active',avatar:'',tagIds:[]
  },leaderActor),'leader must not create employees')
  assertForbidden(() => employeeRepository.update('emp_002',{status:'inactive'},leaderActor),'leader must not update employees')
  assertForbidden(() => employeeRepository.delete('emp_002',leaderActor),'leader must not delete employees')

  await runWithAuditActor(actor,async () => {
    const user = await userRepository.create({
      username:'closeout_user',displayName:'Closeout User',password:'closeout-user-password',
      role:'team_leader',teamId:'team_001',departmentId:'dep_001',status:'active',mustChangePassword:false
    })
    await userRepository.update(user.id,{displayName:'Closeout User Updated',role:'team_leader',teamId:'team_001',departmentId:'dep_001',status:'active'})
    await userRepository.changePassword(user.id,'closeout-user-password','closeout-user-password-2')
    userRepository.delete(user.id,actor.userId)

    const inactiveUser = await userRepository.create({
      username:'inactive_user',displayName:'Inactive User',password:'inactive-user-password',
      role:'team_leader',teamId:'team_001',departmentId:'dep_001',status:'inactive',mustChangePassword:false
    })
    await assert.rejects(
      userRepository.changePassword(inactiveUser.id,'inactive-user-password','inactive-user-password-2'),
      (error) => error?.status === 401,
      'inactive account must not change password with a stale session'
    )
    userRepository.delete(inactiveUser.id,actor.userId)

    const tag = employeeRepository.createTag({name:'Closeout 标签'},actor)
    employeeRepository.updateTag(tag.id,{name:'Closeout 标签更新'},actor)
    employeeRepository.create({
      name:'Closeout 成员',gender:'unknown',departmentId:'dep_001',teamId:'team_001',
      position:'测试',status:'active',avatar:'',tagIds:[]
    },actor)
    employeeRepository.deleteTag(tag.id,actor)

    settingsRepository.update({systemName:'和光镜鉴 Closeout',publicSessionMinutes:90,logRetentionDays:120})

    const now = Date.now()
    const created = evaluationRepository.createActivity({
      name:'Closeout 评价',teamId:'team_001',participantMode:'selected',participantEmployeeIds:['emp_001'],
      targetType:'employee',targetMode:'selected',targetEmployeeIds:['emp_002'],excludeSelf:true,
      startTime:new Date(now - 120_000).toISOString(),endTime:new Date(now + 3_600_000).toISOString()
    },actor)
    const evaluationId = created.activity.id
    evaluationRepository.update(evaluationId,{endTime:new Date(now - 1_000).toISOString()},actor)
    evaluationRepository.update(evaluationId,{status:'archived'},actor)
    assert.ok(created.verifyCodes[0]?.id,'closeout evaluation must include a verification code')
    assert.throws(
      () => taskRepository.deleteVerifyCode(created.verifyCodes[0].id,actor),
      (error) => error?.status === 409 && error?.code === 'EVALUATION_ARCHIVED',
      'archived evaluation verify deletion must preserve read-only contract'
    )
    evaluationRepository.update(evaluationId,{status:'active'},actor)

    const otherDepartment = organizationRepository.create('departments',{name:'隔离测试部门',status:'active'},actor)
    const otherTeam = organizationRepository.create('teams',{name:'隔离测试团队',departmentId:otherDepartment.id,status:'active'},actor)
    const otherCreated = evaluationRepository.createActivity({
      name:'跨团队评分规则隔离测试',teamId:otherTeam.id,participantMode:'quantity',participantCount:1,
      targetType:'team',targetMode:'selected',targetTeamIds:[otherTeam.id],
      startTime:new Date(now - 120_000).toISOString(),endTime:new Date(now + 3_600_000).toISOString()
    },actor)
    assert.throws(() => settingsRepository.scoreRules(otherCreated.activity.id,teamLeaderActor),(error) => error.status === 404,'explicit out-of-scope activity must fail rather than fall back')
    const scopedRules = settingsRepository.scoreRules(evaluationId,teamLeaderActor)
    assert.equal(scopedRules.evaluation.id,evaluationId)
    assert.ok(scopedRules.activities.every((item) => item.id !== otherCreated.activity.id),'team leader activities must remain team scoped')
    assert.ok(Array.isArray(scopedRules.periods),'score-rule GET must preserve period options')
    assert.throws(
      () => settingsRepository.updateScoreRules(otherCreated.activity.id,{rules:created.activity.rules},teamLeaderActor),
      (error) => error?.status === 404 && error?.code === 'NOT_FOUND',
      'team leader must not update another team score rules'
    )
    const rulesBeforeInvalidUpdate = settingsRepository.scoreRules(evaluationId,teamLeaderActor).rules
    assert.throws(
      () => settingsRepository.updateScoreRules(evaluationId,{rules:[{id:'invalid_weight',name:'无效权重',min:0,max:99,weight:50,operation:'add',enabled:true}]},teamLeaderActor),
      (error) => error?.status === 400,
      'invalid score-rule net weight must be rejected'
    )
    assert.deepEqual(settingsRepository.scoreRules(evaluationId,teamLeaderActor).rules,rulesBeforeInvalidUpdate,'invalid score-rule write must not mutate rules')

    const batch = batchRepository.run(actor,{resource:'employees',action:'status',status:'inactive',ids:['emp_002']})
    assert.equal(batch.successCount,1)
    assert.equal(batch.failureCount,0)

    const cleanup = maintenanceRepository.cleanup(actor)
    assert.ok(Number.isInteger(cleanup.expiredTimedInvites))
    const full = await maintenanceRepository.exportFull(actor)
    assert.equal(full.version,5)
    const preview = maintenanceRepository.preflight(full)
    const imported = await maintenanceRepository.importData(full,actor,preview)
    assert.equal(imported.imported,true)
    assert.equal(imported.reauthenticationRequired,true)
    assert.ok(imported.recoveryBackup)
  })

  const rows = storage.database.prepare('SELECT action,actor_id,role,detail_json,payload_json FROM audit_logs ORDER BY list_order').all()
  const actions = new Set(rows.map((row) => row.action))
  for (const action of expectedActions) assert.ok(actions.has(action),`missing closeout audit action: ${action}`)

  for (const row of rows.filter((item) => expectedActions.has(item.action))) {
    assert.equal(row.actor_id,actor.userId,`${row.action} must record verified actor id`)
    assert.equal(row.role,actor.role,`${row.action} must record verified actor role`)
    assertSafeDetail(JSON.parse(row.detail_json || '{}'),row.action)
    const payload = JSON.parse(row.payload_json || '{}')
    assert.equal(payload.actorId,actor.userId,`${row.action} payload actor mismatch`)
    assert.ok(!Object.hasOwn(payload,'password'),`${row.action} payload must not contain password`)
    assert.ok(!Object.hasOwn(payload,'token'),`${row.action} payload must not contain token`)
  }

  assert.equal(storage.database.prepare('SELECT schema_version FROM app_state WHERE singleton=1').get().schema_version,5)
  assert.equal(storage.database.prepare('PRAGMA foreign_key_check').all().length,0)
  assert.equal(storage.database.prepare('PRAGMA quick_check').get().quick_check,'ok')

  const auditList = auditRepository.list(actor,{limit:200})
  assert.ok(auditList.items.length >= expectedActions.size)
  console.log('R2 domain closeout gate passed: audit coverage, RBAC, score-rule scope, historical password compatibility, archived read-only contract, maintenance boundary, schema 5 and integrity checks')
} finally {
  storage.close()
  await rm(dataDir,{recursive:true,force:true})
}
