import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createApplication } from '../server/app/create-application.mjs'
import { handleNodeDirectRoute } from '../server/node-direct-routes.mjs'
import { signToken, publicAuthVersion } from '../server/security/tokens.mjs'
import { RelationalSqliteStorage } from './sqlite-storage.mjs'

const dataDir = await mkdtemp(path.join(tmpdir(), 'lumirror-current-task-'))
const databaseFile = path.join(dataDir, 'lumirror.sqlite')
const secret = 'current-task-test-secret'
const now = new Date()
const startTime = new Date(now.getTime() - 60_000).toISOString()
const endTime = new Date(now.getTime() + 3_600_000).toISOString()

const storage = new RelationalSqliteStorage(databaseFile)
await storage.put('employee_review_db_v1', {
  version:4, createdAt:now.toISOString(), updatedAt:now.toISOString(),
  users:[{id:'user_admin',username:'admin',displayName:'管理员',role:'admin',status:'active',mustChangePassword:false,departmentId:'',teamId:'',employeeId:'',salt:'salt',passwordHash:'hash'}],
  departments:[{id:'dep_1',name:'研发部',status:'active',sort:1}],
  teams:[{id:'team_1',name:'研发团队',departmentId:'dep_1',status:'active',sort:1}],
  employees:[{id:'emp_1',name:'测试成员',gender:'unknown',departmentId:'dep_1',teamId:'team_1',position:'工程师',status:'active',tagIds:[]}],
  memberTags:[],
  periods:[{id:'period_1',name:'测试周期',startTime,endTime,status:'active'}],
  evaluationCodes:[{
    id:'eval_1',code:'PJ0001',linkCode:'00000001',name:'当前任务测试',periodId:'period_1',teamId:'team_1',departmentId:'dep_1',
    status:'active',startTime,endTime,targetType:'employee',targetEmployeeIds:['emp_1'],targetTeamIds:[],
    participantEmployeeIds:['emp_1'],excludeSelf:false,rounding:'one_decimal',rules:[{id:'ability',name:'能力',min:60,max:99,weight:100,operation:'add',enabled:true}]
  }],
  verifyCodes:[{id:'verify_1',evaluationCodeId:'eval_1',codeHash:'hash',codeFingerprint:'fingerprint',participantEmployeeId:'emp_1',status:'in_progress',expected:1,submitted:0,remaining:1,firstUsedAt:now.toISOString()}],
  tasks:[{id:'task_1',evaluationCodeId:'eval_1',verifyCodeId:'verify_1',evaluatorHash:'evaluator',targetType:'employee',targetId:'emp_1',targetEmployeeId:'emp_1',status:'pending',submittedAt:null}],
  scores:[],timedInvites:[],logs:[],settings:{systemName:'和光镜鉴',publicSessionMinutes:120,logRetentionDays:90}
})

const env = createApplication(storage,{APP_ENV:'test',ADMIN_TOKEN_SECRET:`${secret}-admin`,PUBLIC_TOKEN_SECRET:`${secret}-public`,INVITATION_HASH_SECRET:`${secret}-credentials`,SESSION_COOKIE_SECURE:'false'})
const verify = JSON.parse(storage.database.prepare("SELECT payload_json FROM verification_codes WHERE id='verify_1'").get().payload_json)
const identity = {role:'evaluator',publicVersion:publicAuthVersion(env),evaluationCodeId:'eval_1',verifyCodeId:'verify_1',evaluatorHash:verify.evaluatorHash}
const publicToken = signToken({...identity,...env.SESSION_REPOSITORY.issuePublic(identity,new Date(Date.now()+3600000).toISOString())},env.PUBLIC_TOKEN_SECRET,3600)
const user = env.USER_REPOSITORY.findUser('user_admin')
const adminToken = signToken({kind:'backend',userId:user.id,authVersion:0,...env.SESSION_REPOSITORY.issueAdmin(user,3600)},env.ADMIN_TOKEN_SECRET,3600)
const request = (route,token) => handleNodeDirectRoute({request:new Request(`http://localhost/api${route}`,{headers:{authorization:`Bearer ${token}`}}),env,clientAddress:'127.0.0.1'})
let snapshotRead = false
storage.get = async () => {
  snapshotRead = true
  throw new Error('current-task must not read the whole snapshot')
}

try {
  const response = await request('/public/current-task',publicToken)
  const payload = await response.json()
  assert.equal(response.status,200)
  assert.equal(payload.data.id,'task_1')
  assert.equal(payload.data.target.id,'emp_1')
  assert.equal(payload.data.targetType,'employee')
  assert.equal(payload.data.rules[0].id,'ability')
  assert.equal(payload.data.remaining,1)
  assert.equal(snapshotRead,false)
  assert.equal(storage.snapshotReadCount,0)
  const adminResponse = await request('/admin/results?evaluationCodeId=eval_1',adminToken)
  assert.equal(adminResponse.status,200)
  const adminResults = await adminResponse.json()
  assert.equal(adminResults.data.items[0].id,'emp_1')
  assert.equal(adminResults.data.rules[0].id,'ability')
  assert.equal(adminResults.data.items[0].total,null)
  assert.equal(adminResults.data.publicationStatus,'unpublished')
  assert.equal(Object.hasOwn(adminResults.data.activity,'participantEmployeeIds'),false)
  const trendOptions = await request('/admin/trends/options',adminToken)
  assert.equal(trendOptions.status,200)
  assert.deepEqual((await trendOptions.json()).data.employees,[])
  await assert.rejects(request('/admin/trends?targetType=employee&targetId=emp_1',adminToken),(error) => error.status === 404)
  assert.equal(snapshotRead,false)
  console.log('R2 SQL read smoke passed: current task, results and trends avoid whole snapshot reads')
} finally {
  storage.close()
  await rm(dataDir,{recursive:true,force:true})
}
