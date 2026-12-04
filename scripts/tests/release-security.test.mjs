import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomBytes } from 'node:crypto'
import { RelationalSqliteStorage } from '../../server/repositories/sqlite/storage.mjs'
import { bootstrapDatabase } from '../../server/app/bootstrap.mjs'
import { createApplication } from '../../server/app/create-application.mjs'
import { adminRoutes } from '../../server/http/admin-routes.mjs'
import { publicRoutes } from '../../server/http/public-routes.mjs'
import { RateLimiter } from '../../server/security/rate-limit.mjs'
import { runWithAuditActor } from '../../server/request-context.mjs'
import { handleNodeDirectRoute } from '../../server/node-direct-routes.mjs'
import { adminCookie, resolveAdminActor, signToken, verifyToken } from '../../server/security/tokens.mjs'
import { productionConfiguration } from '../../server/config/production.mjs'
import { errorLogRecord } from '../../server/http/errors.mjs'

const password = 'Release-security-fixture-password'
const actor = {userId:'user_admin',username:'admin',role:'admin',authVersion:0,teamId:'',departmentId:''}

async function fixture() {
  const storage = new RelationalSqliteStorage(':memory:')
  const configuration = {
    APP_ENV:'test',INITIAL_ADMIN_PASSWORD:password,BOOTSTRAP_DEMO_DATA:'true',
    ADMIN_TOKEN_SECRET:randomBytes(32).toString('hex'),PUBLIC_TOKEN_SECRET:randomBytes(32).toString('hex'),
    INVITATION_HASH_SECRET:randomBytes(32).toString('hex'),SESSION_COOKIE_SECURE:'false'
  }
  await bootstrapDatabase(storage,configuration)
  const env = createApplication(storage,configuration)
  env.USER_REPOSITORY.updateRow({...env.USER_REPOSITORY.findUser(actor.userId),mustChangePassword:false})
  return {storage,env,close:()=>storage.close()}
}

test('concurrent login attempts reserve the account budget before asynchronous password verification',async () => {
  const pending = []
  let passwordChecks = 0
  const env = {
    ADMIN_TOKEN_SECRET:'synthetic-login-budget-key',RATE_LIMITER:new RateLimiter(),
    USER_REPOSITORY:{login:() => {passwordChecks++;return new Promise((resolve) => pending.push(resolve))}}
  }
  const login = adminRoutes.find((route) => route.path === '/admin/login').handler
  const attempts = Array.from({length:20},() => login({env,input:{username:'same-account',password:'incorrect'},clientAddress:'127.0.0.1'}))
  const completed = Promise.allSettled(attempts)
  const checkedBeforeHashCompleted = passwordChecks
  pending.forEach((resolve) => resolve(null))
  const results = await completed
  assert.equal(checkedBeforeHashCompleted,10,'only ten attempts may enter password verification in the same window')
  assert.equal(results.filter((item) => item.status === 'rejected' && item.reason.code === 'RATE_LIMITED').length,10)
  assert.equal(results.filter((item) => item.status === 'rejected' && item.reason.code === 'INVALID_CREDENTIALS').length,10)
})

test('revoking the original administrator session cancels a user creation already awaiting password hashing',async () => {
  const f = await fixture()
  try {
    const session = {...actor,...f.env.SESSION_REPOSITORY.issueAdmin(f.env.USER_REPOSITORY.findUser(actor.userId),3600)}
    const creation = runWithAuditActor(session,() => f.env.USER_REPOSITORY.create({username:'revoked_creation',password:'New-fixture-user-password',role:'admin',mustChangePassword:false}))
    f.env.SESSION_REPOSITORY.revokeAdmin(session)
    await assert.rejects(creation,(error) => error.code === 'SESSION_EXPIRED')
    assert.equal(f.env.USER_REPOSITORY.rowByUsername('revoked_creation'),undefined)
    assert.equal(f.storage.database.prepare("SELECT COUNT(*) AS value FROM audit_logs WHERE action='user.create'").get().value,0)
  } finally { f.close() }
})

test('successful login resets failures and a bounded login window expires without retaining attempts',async () => {
  let clock = 1000
  let authenticated = false
  const user = {id:'user',username:'login-budget',role:'admin',authVersion:0}
  const env = {
    ADMIN_TOKEN_SECRET:'synthetic-login-budget-key',RATE_LIMITER:new RateLimiter({now:()=>clock}),
    USER_REPOSITORY:{login:async()=>authenticated ? user : null},
    SESSION_REPOSITORY:{issueAdmin:()=>({sessionId:randomBytes(32).toString('base64url')})}
  }
  const login = () => adminRoutes.find((route) => route.path === '/admin/login').handler({env,input:{username:user.username,password:'fixture'},clientAddress:'127.0.0.1'})
  for (let index=0;index<9;index++) await assert.rejects(login(),(error)=>error.code==='INVALID_CREDENTIALS')
  authenticated = true
  for (let index=0;index<15;index++) assert.equal((await login()).status,200,'successful logins cannot accumulate a failure lockout')
  authenticated = false
  for (let index=0;index<10;index++) await assert.rejects(login(),(error)=>error.code==='INVALID_CREDENTIALS')
  await assert.rejects(login(),(error)=>error.code==='RATE_LIMITED' && error.retryAfter===300)
  clock += 300001
  authenticated = true
  assert.equal((await login()).status,200)
})

test('revoking an administrator session also cancels in-flight password updates and own password changes',async () => {
  const f = await fixture()
  try {
    const target = await f.env.USER_REPOSITORY.create({username:'password_target',password:'Original-target-fixture-password',role:'admin',mustChangePassword:false})
    const previous = f.env.USER_REPOSITORY.findUser(target.id)
    let session = {...actor,...f.env.SESSION_REPOSITORY.issueAdmin(f.env.USER_REPOSITORY.findUser(actor.userId),3600)}
    const update = runWithAuditActor(session,() => f.env.USER_REPOSITORY.update(target.id,{password:'Changed-target-fixture-password'}))
    f.env.SESSION_REPOSITORY.revokeAdmin(session)
    await assert.rejects(update,(error)=>error.code==='SESSION_EXPIRED')
    assert.equal(f.env.USER_REPOSITORY.findUser(target.id).passwordHash,previous.passwordHash)
    session = {...actor,...f.env.SESSION_REPOSITORY.issueAdmin(f.env.USER_REPOSITORY.findUser(actor.userId),3600)}
    const original = f.env.USER_REPOSITORY.findUser(actor.userId)
    const change = runWithAuditActor(session,() => f.env.USER_REPOSITORY.changePassword(actor.userId,password,'Changed-administrator-fixture-password'))
    f.env.SESSION_REPOSITORY.revokeAdmin(session)
    await assert.rejects(change,(error)=>error.code==='SESSION_EXPIRED')
    assert.equal(f.env.USER_REPOSITORY.findUser(actor.userId).passwordHash,original.passwordHash)
  } finally { f.close() }
})

test('administrator expiry, account disable and role changes invalidate signed sessions; one user cannot revoke another session',async () => {
  const f = await fixture()
  try {
    const user = await f.env.USER_REPOSITORY.create({username:'scoped_session',password:'Scoped-session-fixture-password',role:'team_leader',teamId:'team_rd',mustChangePassword:false})
    const issue = () => {
      const current = f.env.USER_REPOSITORY.findUser(user.id)
      const session = {kind:'backend',userId:user.id,authVersion:current.authVersion,...f.env.SESSION_REPOSITORY.issueAdmin(current,3600)}
      const token = signToken(session,f.env.ADMIN_TOKEN_SECRET,3600)
      const request = new Request('http://localhost/api/admin/me',{headers:{authorization:`Bearer ${token}`}})
      return {session,token,request}
    }
    const first = issue()
    assert.equal(resolveAdminActor(first.request,f.env).role,'team_leader')
    const id = f.env.SESSION_REPOSITORY.listAdmin({...first.session}).items[0].id
    assert.throws(()=>f.env.SESSION_REPOSITORY.revokeAdmin({id},actor.userId),(error)=>error.status===404)
    assert.ok(resolveAdminActor(first.request,f.env))
    assert.equal(f.env.SESSION_REPOSITORY.validAdmin(first.session,Date.parse(first.session.expiresAt)),false)
    await f.env.USER_REPOSITORY.update(user.id,{status:'inactive'})
    assert.equal(resolveAdminActor(first.request,f.env),null)
    await f.env.USER_REPOSITORY.update(user.id,{status:'active'})
    assert.equal(resolveAdminActor(first.request,f.env),null,'reactivation must not resurrect an earlier session')
    const second = issue()
    await f.env.USER_REPOSITORY.update(user.id,{role:'leader',departmentId:'dep_rd'})
    assert.equal(resolveAdminActor(second.request,f.env),null)
    const current = issue()
    assert.equal(resolveAdminActor(current.request,f.env).role,'leader')
    f.env.USER_REPOSITORY.revokeSessions(user.id)
    assert.equal(resolveAdminActor(current.request,f.env),null)
    assert.equal(verifyToken(`${first.token.slice(0,-3)}bad`,f.env.ADMIN_TOKEN_SECRET),null)
    assert.match(adminCookie('fixture',3600,true),/HttpOnly; SameSite=Lax; Max-Age=3600; Secure$/)
  } finally { f.close() }
})

test('six-digit entry failures are bounded by activity and client and recover after the failure window',async () => {
  const f = await fixture()
  try {
    let clock = Date.now()
    f.env.RATE_LIMITER = new RateLimiter({now:()=>clock})
    const handler = publicRoutes.find((route)=>route.path==='/public/verify-entry').handler
    const context = {env:f.env,clientAddress:'192.0.2.10',input:{evaluationCode:'unavailable-link',verifyCode:'654321'}}
    for (let index=0;index<30;index++) assert.throws(()=>handler(context),(error)=>error.code==='INVALID_INVITE')
    assert.throws(()=>handler(context),(error)=>error.code==='RATE_LIMITED')
    assert.throws(()=>handler({...context,clientAddress:'192.0.2.11'}),(error)=>error.code==='INVALID_INVITE','another client retains its own budget')
    for (const evaluationCode of ['second-link','third-link','fourth-link']) {
      for (let index=0;index<30;index++) assert.throws(()=>handler({...context,input:{...context.input,evaluationCode}}),(error)=>error.code==='INVALID_INVITE')
    }
    assert.throws(()=>handler({...context,input:{...context.input,evaluationCode:'fifth-link'}}),(error)=>error.code==='RATE_LIMITED','changing activity links must not bypass the client-wide budget')
    clock += 300001
    assert.throws(()=>handler(context),(error)=>error.code==='INVALID_INVITE')
    assert.ok(f.env.RATE_LIMITER.buckets.size<20,'expired per-link entries are reclaimed')
  } finally { f.close() }
})

test('timed invitations honor configured minimum and maximum lifetimes and never outlive the activity',async () => {
  const f = await fixture()
  try {
    const now = new Date()
    const endTime = new Date(now.getTime()+3600000).toISOString()
    f.storage.database.prepare("UPDATE evaluation_activities SET end_time=? WHERE id='eval_demo'").run(endTime)
    for (const seconds of [30,3600]) {
      const invite = f.env.TASK_REPOSITORY.generateTimedInvite('eval_demo',actor)
      const claimSecret = randomBytes(32).toString('base64url')
      const first = f.env.TASK_REPOSITORY.openTimedInvite({linkCode:invite.linkCode,claimSecret,lifetimeSeconds:seconds,now})
      assert.equal(Date.parse(first.expiresAt)-now.getTime(),seconds*1000)
      const retry = f.env.TASK_REPOSITORY.openTimedInvite({linkCode:invite.linkCode,claimSecret,lifetimeSeconds:3600,now:new Date(now.getTime()+1000)})
      assert.equal(retry.expiresAt,first.expiresAt)
      assert.equal(retry.sessionSecret,first.sessionSecret)
      assert.equal(f.env.TASK_REPOSITORY.openTimedInvite({linkCode:invite.linkCode,claimSecret,lifetimeSeconds:seconds,now:new Date(Date.parse(first.expiresAt))}).kind,seconds===3600 ? 'ended' : 'expired')
    }
    const invite = f.env.TASK_REPOSITORY.generateTimedInvite('eval_demo',actor)
    const claimSecret = randomBytes(32).toString('base64url')
    const nearEnd = new Date(Date.parse(endTime)-10000)
    const opened = f.env.TASK_REPOSITORY.openTimedInvite({linkCode:invite.linkCode,claimSecret,lifetimeSeconds:300,now:nearEnd})
    assert.equal(opened.expiresAt,endTime)
    const base = {APP_ENV:'production',ADMIN_TOKEN_SECRET:randomBytes(32).toString('hex'),PUBLIC_TOKEN_SECRET:randomBytes(32).toString('hex'),INVITATION_HASH_SECRET:randomBytes(32).toString('hex'),DATA_DIR:'/tmp/lumirror-security-data',BACKUP_DIR:'/tmp/lumirror-security-backups',ALLOWED_ORIGINS:'https://lumirror.example.org'}
    for (const seconds of [30,3600]) assert.equal(productionConfiguration({...base,TIMED_INVITE_SECONDS:String(seconds)}).TIMED_INVITE_SECONDS,seconds)
    for (const seconds of [29,3601,1.5]) assert.throws(()=>productionConfiguration({...base,TIMED_INVITE_SECONDS:String(seconds)}),/TIMED_INVITE_SECONDS/)
  } finally { f.close() }
})

test('published result APIs enforce role and organization scope, immutable projection, no-cache responses and history revocation',async () => {
  const f = await fixture()
  try {
    const created = f.env.EVALUATION_REPOSITORY.createActivity({name:'Release privacy matrix',teamId:'team_rd',targetType:'employee',targetMode:'selected',targetEmployeeIds:['emp_002'],participantMode:'quantity',participantCount:3,excludeSelf:false,startTime:new Date(Date.now()-60000).toISOString(),endTime:new Date(Date.now()+3600000).toISOString()},actor)
    const id = created.activity.id
    for (const verify of created.verifyCodes) {
      const opened = f.env.TASK_REPOSITORY.openVerifyEntry({linkCode:created.activity.linkCode,verifyCode:verify.code})
      const identity = {role:'evaluator',evaluationCodeId:id,verifyCodeId:verify.id,evaluatorHash:opened.evaluatorHash}
      const session = {...identity,...f.env.SESSION_REPOSITORY.issuePublic(identity,new Date(Date.now()+3600000).toISOString())}
      const task = f.storage.database.prepare('SELECT id FROM evaluation_tasks WHERE verification_code_id=?').get(verify.id)
      f.env.PUBLIC_SCORE_REPOSITORY.submit(session,{taskId:task.id,ruleSignature:created.activity.rulesSignature,scores:{ability:87,attitude:87,collaboration:87}})
    }
    f.env.EVALUATION_REPOSITORY.terminate(id,{reason:'Release privacy fixture closed'},actor)
    f.env.PUBLICATION_REPOSITORY.publish(actor,id)
    f.storage.database.prepare("UPDATE published_results SET payload_json=json_set(payload_json,'$.evaluatorHash','hidden-evaluator-marker','$.taskId','hidden-task-marker') WHERE evaluation_id=?").run(id)
    const unrelated = await f.env.USER_REPOSITORY.create({username:'other_scope',password:'Other-scope-fixture-password',role:'team_leader',teamId:'team_pm',mustChangePassword:false})
    const member = await f.env.USER_REPOSITORY.create({username:'member_scope',password:'Member-scope-fixture-password',role:'member',employeeId:'emp_001',mustChangePassword:false})
    const request = async (user,path) => {
      const identity = {kind:'backend',userId:user.id,authVersion:user.authVersion,...f.env.SESSION_REPOSITORY.issueAdmin(user,3600)}
      const token = signToken(identity,f.env.ADMIN_TOKEN_SECRET,3600)
      return handleNodeDirectRoute({env:f.env,request:new Request(`http://localhost/api${path}`,{headers:{authorization:`Bearer ${token}`}}),clientAddress:'127.0.0.1'})
    }
    const otherUser = f.env.USER_REPOSITORY.findUser(unrelated.id)
    const resultsPath = `/admin/results?evaluationCodeId=${id}`
    await assert.rejects(request(otherUser,resultsPath),(error)=>error.status===404)
    await assert.rejects(request(f.env.USER_REPOSITORY.findUser(member.id),resultsPath),(error)=>error.status===403)
    for (const path of [`/admin/dashboard?evaluationCodeId=${id}`,`/admin/trends?targetType=employee&targetId=emp_002`,'/admin/export/json']) {
      await assert.rejects(request(otherUser,path),(error)=>[403,404].includes(error.status))
    }
    f.env.HISTORICAL_ACCESS_REPOSITORY.update(id,actor,{userId:unrelated.id,reason:'Explicit fixture read access'})
    const response = await request(otherUser,resultsPath)
    assert.match(response.headers.get('cache-control'),/no-store/)
    const projection = (await response.json()).data
    assert.equal(projection.items[0].total,87)
    assert.equal(projection.canWithdraw,false)
    const forbidden = ['evaluatorHash','taskId','verifyCodeId','anonymousToken','passwordHash','participantEmployeeIds','hidden-evaluator-marker','hidden-task-marker']
    for (const value of forbidden) assert.equal(JSON.stringify(projection).includes(value),false,value)
    const exported = await f.env.MAINTENANCE_REPOSITORY.exportSanitized()
    for (const value of forbidden) assert.equal(JSON.stringify(exported).includes(value),false,value)
    const reader = {...otherUser,userId:otherUser.id}
    assert.throws(()=>f.env.PUBLICATION_REPOSITORY.withdraw(reader,id,{reason:'Historical grant cannot manage'}),(error)=>error.status===404)
    f.env.HISTORICAL_ACCESS_REPOSITORY.update(id,actor,{userId:unrelated.id,reason:'Fixture read access revoked'},{revoke:true})
    await assert.rejects(request(otherUser,resultsPath),(error)=>error.status===404)
    const snapshot = f.storage.database.prepare('SELECT snapshot_json FROM evaluation_publications WHERE evaluation_id=?').get(id).snapshot_json
    f.env.PUBLICATION_REPOSITORY.withdraw(actor,id,{reason:'Fixture temporarily withdrawn'})
    assert.equal(f.env.SCORE_REPOSITORY.listResults(actor,id).items[0].total,null)
    assert.deepEqual((await f.env.MAINTENANCE_REPOSITORY.exportSanitized()).items,[])
    f.env.PUBLICATION_REPOSITORY.publish(actor,id)
    assert.equal(f.storage.database.prepare('SELECT snapshot_json FROM evaluation_publications WHERE evaluation_id=?').get(id).snapshot_json,snapshot)
  } finally { f.close() }
})

test('server error logs do not include exception message credentials or arbitrary error names',()=> {
  const error = new Error('secret-password and complete-timed-link must stay out of logs')
  error.name = 'secret-token:must-not-leak'
  error.code = 'SELECT secret-password'
  const logged = errorLogRecord(error,'synthetic-request-id')
  const serialized = JSON.stringify(logged)
  for (const value of ['secret-password','complete-timed-link','secret-token']) assert.equal(serialized.includes(value),false)
  assert.equal(logged.errorType,'Error')
  assert.equal(logged.errorCode,'INTERNAL_ERROR')
})
