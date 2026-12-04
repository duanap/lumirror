import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash,randomBytes } from 'node:crypto'
import http from 'node:http'
import { once } from 'node:events'
import { RelationalSqliteStorage } from '../../server/repositories/sqlite/storage.mjs'
import { bootstrapDatabase } from '../../server/app/bootstrap.mjs'
import { initializeSecurity } from '../../server/security/sessions.mjs'
import { migrateCredentials,CREDENTIAL_VERSION,verificationDigest } from '../../server/security/credentials.mjs'
import { SqliteTaskRepository } from '../../server/repositories/sqlite/task-repository.mjs'
import { SqliteUserRepository } from '../../server/repositories/sqlite/user-repository.mjs'
import { SqliteScoreRepository } from '../../server/repositories/sqlite/score-repository.mjs'
import { SqlitePublicScoreRepository } from '../../server/repositories/sqlite/public-score-repository.mjs'
import { SqliteMaintenanceRepository } from '../../server/repositories/sqlite/maintenance-repository.mjs'
import { signToken,publicSession,resolveAdminActor } from '../../server/security/tokens.mjs'
import { passwordFields } from '../../server/security/passwords.mjs'
import { publicRoutes } from '../../server/http/public-routes.mjs'
import { RateLimiter } from '../../server/security/rate-limit.mjs'
import { transaction } from '../../server/repositories/sqlite/common.mjs'
import { createApplication } from '../../server/app/create-application.mjs'
import { createRequestHandler } from '../../server/http/node-adapter.mjs'

const actor = {userId:'user_admin',username:'admin',role:'admin',authVersion:0}
const initialPassword = 'Security-test-initial-password'
const sha = (value) => createHash('sha256').update(value).digest('hex')
const claim = () => randomBytes(32).toString('base64url')
const configuration = {APP_ENV:'test',ADMIN_TOKEN_SECRET:'admin-synthetic-security-secret-32bytes',PUBLIC_TOKEN_SECRET:'public-synthetic-security-secret-32bytes',INVITATION_HASH_SECRET:'invite-synthetic-security-secret-32bytes',TIMED_INVITE_SECONDS:300}
async function fixture({legacy = false} = {}) {
  const storage = new RelationalSqliteStorage(':memory:')
  await bootstrapDatabase(storage,{INITIAL_ADMIN_PASSWORD:initialPassword,BOOTSTRAP_DEMO_DATA:'true'})
  if (legacy) {
    const row = storage.database.prepare("SELECT payload_json FROM verification_codes WHERE id='verify_demo'").get()
    const verify = {...JSON.parse(row.payload_json),codeHash:sha('eval_demo:123456'),codeFingerprint:sha('employee-review:verify:123456'),evaluatorHash:sha(`evaluator:${sha('eval_demo:123456')}`),code:'123456'}
    storage.database.prepare("UPDATE verification_codes SET code_hash=?,code_fingerprint=?,payload_json=? WHERE id='verify_demo'").run(verify.codeHash,verify.codeFingerprint,JSON.stringify(verify))
    storage.database.prepare("INSERT INTO timed_invites(id,evaluation_id,verification_code_id,link_code,status,expires_at,payload_json,list_order) VALUES('old_invite','eval_demo','verify_demo','12345678','unused',NULL,?,0)").run(JSON.stringify({id:'old_invite',linkCode:'12345678',status:'unused'}))
  }
  const sessions = initializeSecurity(storage,configuration)
  const tasks = new SqliteTaskRepository(storage)
  const users = new SqliteUserRepository(storage)
  const env = {...configuration,EVALUATION_KV:storage,SESSION_REPOSITORY:sessions,TASK_REPOSITORY:tasks,USER_REPOSITORY:users,RATE_LIMITER:new RateLimiter()}
  env.PUBLIC_SCORE_REPOSITORY = new SqlitePublicScoreRepository(storage,new SqliteScoreRepository(storage))
  const linkCode = storage.database.prepare("SELECT link_code FROM evaluation_activities WHERE id='eval_demo'").get().link_code
  return {storage,sessions,tasks,users,env,linkCode}
}
function publicIdentity(storage,verifyCodeId,timedInviteId) {
  const row = storage.database.prepare('SELECT payload_json FROM verification_codes WHERE id=?').get(verifyCodeId)
  return {role:'evaluator',evaluationCodeId:'eval_demo',verifyCodeId,evaluatorHash:JSON.parse(row.payload_json).evaluatorHash,publicVersion:JSON.parse(storage.database.prepare('SELECT extra_json FROM app_state').get().extra_json).publicAuthVersion || 0,...(timedInviteId ? {timedInviteId} : {})}
}
function publicRequest(identity,session,env) {
  const token = signToken({...identity,...session},env.PUBLIC_TOKEN_SECRET,3600)
  return new Request('http://localhost/api/public/remaining',{headers:{authorization:`Bearer ${token}`}})
}

test('legacy six-digit credentials are keyed without retaining derivable SHA identifiers; weak timed links revoked',async () => {
  const {storage,tasks,linkCode} = await fixture({legacy:true})
  try {
    const row = storage.database.prepare("SELECT * FROM verification_codes WHERE id='verify_demo'").get()
    const payload = JSON.parse(row.payload_json)
    assert.equal(payload.credentialVersion,CREDENTIAL_VERSION)
    assert.equal(row.code_hash,verificationDigest(storage,'eval_demo','123456'))
    assert.notEqual(row.code_hash,sha('eval_demo:123456'))
    assert.equal(Object.hasOwn(payload,'code'),false)
    assert.notEqual(payload.evaluatorHash,sha(`evaluator:${sha('eval_demo:123456')}`))
    const timed = storage.database.prepare("SELECT * FROM timed_invites WHERE id='old_invite'").get()
    assert.equal(timed.status,'revoked')
    assert.notEqual(timed.link_code,'12345678')
    assert.equal(JSON.stringify(timed).includes('12345678'),false)
    assert.equal(tasks.openVerifyEntry({linkCode,verifyCode:'123456'}),null,'a timed verification can never be entered through a six-digit fallback')
    const changes = storage.database.prepare('SELECT total_changes() AS count').get().count
    assert.deepEqual(migrateCredentials(storage),{upgraded:0,revokedTimed:0})
    assert.equal(storage.database.prepare('SELECT total_changes() AS count').get().count,changes)
    assert.throws(() => initializeSecurity(storage,{...configuration,INVITATION_HASH_SECRET:'wrong-but-long-invitation-key-123456'}),(error) => error.code === 'CREDENTIAL_KEY_MISMATCH')
  } finally { storage.close() }
})

test('timed invitation is high entropy, stored only as digest, exclusively claimed and retry never extends expiry',async () => {
  const {storage,tasks} = await fixture()
  try {
    const created = tasks.generateTimedInvite('eval_demo',actor)
    assert.match(created.linkCode,/^[A-Za-z0-9_-]{43}$/)
    const row = storage.database.prepare('SELECT * FROM timed_invites WHERE id=?').get(created.id)
    assert.equal(row.link_code.length,64)
    assert.equal(JSON.stringify(row).includes(created.linkCode),false)
    const browser = claim(), now = new Date()
    const first = tasks.openTimedInvite({linkCode:created.linkCode,claimSecret:browser,lifetimeSeconds:300,now})
    assert.equal(first.kind,'ready')
    assert.equal(tasks.openTimedInvite({linkCode:created.linkCode,claimSecret:claim(),lifetimeSeconds:300}).kind,'claimed')
    const repeat = tasks.openTimedInvite({linkCode:created.linkCode,claimSecret:browser,lifetimeSeconds:300,now:new Date(now.getTime()+5000)})
    assert.equal(repeat.kind,'ready')
    assert.equal(first.expiresAt,repeat.expiresAt)
    assert.equal(first.sessionSecret,repeat.sessionSecret)
    assert.equal(tasks.openTimedInvite({linkCode:created.linkCode,claimSecret:browser,lifetimeSeconds:300,now:new Date(now.getTime()+300001)}).kind,'expired')
    assert.equal(tasks.openTimedInvite({linkCode:created.linkCode,lifetimeSeconds:300}).kind,'not-found')
    const listed = tasks.listTimedInvites(actor).items.find((item) => item.id === created.id)
    assert.equal(Object.hasOwn(listed,'linkCode'),false)
    assert.equal(Object.hasOwn(listed,'linkDigest'),false)
    assert.equal(Object.hasOwn(listed,'verifyCodeId'),false)
  } finally { storage.close() }
})

test('timed public POST creates a revocable server session and same-browser lost-response recovery is idempotent',async () => {
  const {storage,tasks,env,sessions} = await fixture()
  try {
    const created = tasks.generateTimedInvite('eval_demo',actor)
    const input = {linkCode:created.linkCode,claimSecret:claim()}
    const handler = publicRoutes.find((route) => route.path === '/public/timed-entry').handler
    assert.equal(publicRoutes.filter((route) => route.path === '/public/timed-entry').every((route) => route.method === 'POST'),true)
    const ctx = {input,env,clientAddress:'127.0.0.1'}
    const first = await (await handler(ctx)).json()
    const retry = await (await handler(ctx)).json()
    assert.equal(first.expiresAt,retry.expiresAt)
    assert.equal(storage.database.prepare('SELECT COUNT(*) AS value FROM evaluation_sessions').get().value,1)
    const request = new Request('http://localhost/api/public/current-task',{headers:{authorization:`Bearer ${first.token}`}})
    const identity = publicSession(request,env)
    assert.ok(identity)
    sessions.revokePublic(identity)
    assert.equal(publicSession(request,env),null)
    new SqliteMaintenanceRepository(storage).cleanup(actor)
    assert.equal(publicSession(request,env),null)
    assert.throws(() => handler(ctx),(error) => error.code === 'SESSION_EXPIRED','cleanup must retain the revocation tombstone until the signed token expires')
  } finally { storage.close() }
})

test('locking is independent of task progress and invalidates sessions even after unlocking',async () => {
  const {storage,tasks,sessions,env,linkCode} = await fixture()
  try {
    const code = tasks.generateVerifyCodes('eval_demo',actor,{count:1}).codes[0]
    assert.equal(tasks.openVerifyEntry({linkCode,verifyCode:code.code}).kind,'ready')
    const identity = publicIdentity(storage,code.id)
    const session = sessions.issuePublic(identity,new Date(Date.now()+600000).toISOString())
    const request = publicRequest(identity,session,env)
    assert.ok(publicSession(request,env))
    tasks.setVerifyAccess(code.id,actor,'locked')
    tasks.generateTasks('eval_demo',actor)
    const task = storage.database.prepare('SELECT id FROM evaluation_tasks WHERE verification_code_id=? LIMIT 1').get(code.id)
    tasks.deleteTask(task.id,actor)
    const row = storage.database.prepare('SELECT status,payload_json FROM verification_codes WHERE id=?').get(code.id)
    assert.equal(row.status,'locked')
    assert.equal(JSON.parse(row.payload_json).accessStatus,'locked')
    assert.equal(publicSession(request,env),null)
    assert.equal(tasks.openVerifyEntry({linkCode,verifyCode:code.code}).kind,'disabled')
    tasks.setVerifyAccess(code.id,actor,'enabled')
    assert.equal(publicSession(request,env),null)
    assert.equal(tasks.openVerifyEntry({linkCode,verifyCode:code.code}).kind,'ready')
  } finally { storage.close() }
})

test('reissuing timed invitation preserves qualification and tasks while revoking the previous browser',async () => {
  const {storage,tasks,sessions,env} = await fixture()
  try {
    const first = tasks.generateTimedInvite('eval_demo',actor)
    const opened = tasks.openTimedInvite({linkCode:first.linkCode,claimSecret:claim(),lifetimeSeconds:300})
    const identity = publicIdentity(storage,opened.verifyId,first.id)
    const session = sessions.issuePublic(identity,opened.expiresAt,opened.sessionSecret)
    const request = publicRequest(identity,session,env)
    const taskIds = storage.database.prepare('SELECT id FROM evaluation_tasks WHERE verification_code_id=? ORDER BY id').all(opened.verifyId)
    const reissued = tasks.reissueTimedInvite(first.id,actor)
    assert.notEqual(reissued.linkCode,first.linkCode)
    assert.equal(publicSession(request,env),null)
    assert.equal(tasks.openTimedInvite({linkCode:first.linkCode,claimSecret:claim(),lifetimeSeconds:300}).kind,'not-found')
    const second = tasks.openTimedInvite({linkCode:reissued.linkCode,claimSecret:claim(),lifetimeSeconds:300})
    assert.equal(second.verifyId,opened.verifyId)
    assert.deepEqual(storage.database.prepare('SELECT id FROM evaluation_tasks WHERE verification_code_id=? ORDER BY id').all(opened.verifyId),taskIds)
    assert.equal(tasks.revokeTimedInvite(reissued.id,actor).revoked,true)
    assert.equal(tasks.openTimedInvite({linkCode:reissued.linkCode,claimSecret:claim(),lifetimeSeconds:300}).kind,'not-found')
  } finally { storage.close() }
})

test('administrator logout revokes exactly one session and sensitive actions require recent password confirmation',async () => {
  const {storage,sessions,users,env} = await fixture()
  try {
    const user = users.findUser('user_admin')
    const first = {...actor,...sessions.issueAdmin(user,3600)}
    const second = {...actor,...sessions.issueAdmin(user,3600)}
    const request = (session) => new Request('http://localhost/api/admin/me',{headers:{authorization:`Bearer ${signToken({kind:'backend',...session},env.ADMIN_TOKEN_SECRET,3600)}`}})
    assert.ok(resolveAdminActor(request(first),env))
    assert.equal(resolveAdminActor(request(actor),env),null,'stateless legacy tokens must be rejected')
    assert.throws(() => sessions.requireReauthentication(first),(error) => error.code === 'REAUTH_REQUIRED')
    await assert.rejects(sessions.reauthenticate(first,'incorrect-password',users),(error) => error.code === 'CURRENT_PASSWORD_INVALID')
    await sessions.reauthenticate(first,initialPassword,users)
    sessions.requireReauthentication(first)
    assert.throws(() => sessions.requireReauthentication(first,Date.now()+300001),(error) => error.code === 'REAUTH_REQUIRED')
    sessions.revokeAdmin(first)
    assert.equal(resolveAdminActor(request(first),env),null)
    assert.ok(resolveAdminActor(request(second),env))
    await users.changePassword('user_admin',initialPassword,'Security-new-valid-password')
    assert.equal(resolveAdminActor(request(second),env),null)
  } finally { storage.close() }
})

test('paged task/code lists have bounded query count and no sensitive correlating timestamps',async () => {
  const {storage,tasks} = await fixture()
  try {
    tasks.generateVerifyCodes('eval_demo',actor,{count:50})
    const prepare = storage.database.prepare.bind(storage.database)
    let queries = 0
    storage.database.prepare = (...args) => { queries++; return prepare(...args) }
    const first = tasks.listVerifyCodes(actor,'eval_demo',{limit:20,offset:0}), firstQueries = queries
    queries = 0
    const all = tasks.listVerifyCodes(actor,'eval_demo',{limit:100,offset:0})
    assert.equal(first.items.length,20)
    assert.equal(all.items.length,51)
    assert.equal(queries,firstQueries)
    assert.equal(first.total,51)
    const page = tasks.listAdminTasks(actor,'eval_demo')
    assert.equal(page.items.length,20)
    for (const item of page.items) for (const field of ['submittedAt','evaluatorHash','verifyCodeId']) assert.equal(Object.hasOwn(item,field),false)
    for (const item of all.items) for (const field of ['firstUsedAt','completedAt','codeHash','evaluatorHash']) assert.equal(Object.hasOwn(item,field),false)
    assert.throws(() => tasks.listVerifyCodes(actor,'missing'),(error) => error.code === 'NOT_FOUND')
    assert.throws(() => tasks.listAdminTasks({role:'leader',departmentId:'other'},'eval_demo'),(error) => error.code === 'NOT_FOUND')
    assert.throws(() => tasks.generateVerifyCodes('eval_demo',actor,{count:1.5}),(error) => error.status === 400)
    assert.throws(() => tasks.generateVerifyCodes('eval_demo',actor,{participantEmployeeIds:Array.from({length:101},(_,index)=>`member_${index}`)}),(error) => error.status === 400)
  } finally { storage.close() }
})

test('deactivating first target does not block all later targets; shared transaction supports batch nesting',async () => {
  const {storage,tasks} = await fixture()
  try {
    storage.database.prepare("UPDATE employees SET status='inactive' WHERE id='emp_002'").run()
    const next = tasks.findCurrentTask({evaluationId:'eval_demo',verifyId:'verify_demo'})
    assert.equal(next.task.targetId,'emp_003')
    assert.equal(next.remaining,3)
    transaction(storage.database,() => tasks.deleteTask(next.task.id,actor))
    assert.equal(tasks.findProgress({evaluationId:'eval_demo',verifyId:'verify_demo'}).remaining,2)
    assert.deepEqual(storage.database.prepare('PRAGMA foreign_key_check').all(),[])
  } finally { storage.close() }
})

test('published activity cannot reopen public entry or generate new invitations',async () => {
  const {storage,tasks,linkCode} = await fixture()
  try {
    const code = tasks.generateVerifyCodes('eval_demo',actor,{count:1}).codes[0]
    const timed = tasks.generateTimedInvite('eval_demo',actor)
    storage.database.prepare("UPDATE evaluation_activities SET payload_json=json_set(payload_json,'$.publicationState','published') WHERE id='eval_demo'").run()
    assert.equal(tasks.findEvaluationTitle(linkCode),null)
    assert.equal(tasks.openVerifyEntry({linkCode,verifyCode:code.code}).kind,'ended')
    assert.equal(tasks.openTimedInvite({linkCode:timed.linkCode,claimSecret:claim(),lifetimeSeconds:300}).kind,'ended')
    assert.throws(() => tasks.generateVerifyCodes('eval_demo',actor,{count:1}),(error) => error.code === 'EVALUATION_READ_ONLY')
  } finally { storage.close() }
})

test('new passwords require twelve characters while legacy authentication remains compatible',async () => {
  await assert.rejects(passwordFields('short123'),(error) => error.code === 'INVALID_PASSWORD')
  const legacyFields = await passwordFields('oldpass8',false,0)
  const {storage,users} = await fixture()
  try {
    const user = {...users.findUser('user_admin'),...legacyFields}
    users.updateRow(user)
    assert.equal((await users.login('admin','oldpass8')).id,'user_admin')
    await assert.rejects(users.changePassword('user_admin','oldpass8','newpass9'),(error) => error.code === 'INVALID_PASSWORD')
  } finally { storage.close() }
})

test('current-task supplies versioned rules and reissued timed session can submit exactly once',async () => {
  const {storage,tasks,sessions,env} = await fixture()
  try {
    const first = tasks.generateTimedInvite('eval_demo',actor)
    const next = tasks.reissueTimedInvite(first.id,actor)
    const opened = tasks.openTimedInvite({linkCode:next.linkCode,claimSecret:claim(),lifetimeSeconds:300})
    const identity = publicIdentity(storage,opened.verifyId,next.id)
    const session = sessions.issuePublic(identity,opened.expiresAt,opened.sessionSecret)
    const request = publicRequest(identity,session,env)
    const currentRoute = publicRoutes.find((route) => route.path === '/public/current-task')
    storage.database.prepare("UPDATE employees SET payload_json=json_set(payload_json,'$.internalSecret','must-not-leak-publicly')").run()
    storage.database.prepare("UPDATE evaluation_tasks SET payload_json=json_set(payload_json,'$.internalSecret','must-not-leak-publicly')").run()
    const current = (await (await currentRoute.handler({env,request})).json()).data
    assert.equal(JSON.stringify(current).includes('must-not-leak-publicly'),false)
    assert.match(current.ruleSignature,/^[a-f0-9]{64}$/)
    const input = {taskId:current.id,ruleSignature:current.ruleSignature,scores:{ability:90,attitude:91,collaboration:92}}
    const submit = publicRoutes.find((route) => route.path === '/public/submit-score').handler
    const outcome = (await (await submit({env,request,input})).json()).data
    assert.equal(outcome.total,91)
    assert.equal(outcome.remaining,current.remaining-1)
    assert.throws(() => submit({env,request,input}),(error) => error.code === 'TASK_ALREADY_SUBMITTED')
    assert.equal(storage.database.prepare('SELECT COUNT(*) AS value FROM scores').get().value,1)
    assert.deepEqual(storage.database.prepare('PRAGMA foreign_key_check').all(),[])
  } finally { storage.close() }
})

test('HTTP cookies, role checks, CSRF, timed claim and redacted logging enforce the same security contract',async () => {
  const {storage,users} = await fixture()
  users.updateRow({...users.findUser('user_admin'),mustChangePassword:false})
  await users.create({username:'readonlyleader',password:'Readonly-leader-password',role:'leader',departmentId:'dep_rd',mustChangePassword:false})
  const env = createApplication(storage,{...configuration,SESSION_COOKIE_SECURE:'false'})
  const logs = []
  const handler = createRequestHandler(env,{logger:{log:(entry) => logs.push(entry),error:(entry) => logs.push(entry)}})
  const server = http.createServer((req,res) => { void handler(req,res) })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const base = `http://127.0.0.1:${server.address().port}/api`
  const call = async (path,{method='GET',cookie='',body,csrf=true} = {}) => {
    const response = await fetch(`${base}${path}`,{method,headers:{...(body ? {'content-type':'application/json'} : {}),...(cookie ? {cookie} : {}),...(csrf ? {'x-lumirror-request':'fetch'} : {})},...(body ? {body:JSON.stringify(body)} : {})})
    return {status:response.status,data:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0] || ''}
  }
  try {
    const login = () => call('/admin/login',{method:'POST',body:{username:'admin',password:initialPassword}})
    const first = await login(),second = await login()
    assert.equal(first.status,200)
    assert.notEqual(first.cookie,second.cookie)
    assert.equal((await call('/admin/reauth',{method:'POST',cookie:first.cookie,csrf:false,body:{password:initialPassword}})).data.code,'CSRF_REQUIRED')
    assert.equal((await call('/admin/export/full-json',{method:'POST',cookie:first.cookie,body:{confirm:'EXPORT_FULL_BACKUP',backupPassword:'Backup-secret-password'}})).data.code,'REAUTH_REQUIRED')
    assert.equal((await call('/admin/reauth',{method:'POST',cookie:first.cookie,body:{password:initialPassword}})).status,200)
    const invited = await call('/admin/timed-invites/generate',{method:'POST',cookie:first.cookie,body:{evaluationCodeId:'eval_demo'}})
    assert.equal(invited.status,200)
    const {id,linkCode} = invited.data.data
    assert.equal((await call('/public/timed-entry')).status,405)
    assert.equal(storage.database.prepare('SELECT status FROM timed_invites WHERE id=?').get(id).status,'unused')
    const leader = await call('/admin/login',{method:'POST',body:{username:'readonlyleader',password:'Readonly-leader-password'}})
    assert.equal((await call('/admin/timed-invites/generate',{method:'POST',cookie:leader.cookie,body:{evaluationCodeId:'eval_demo'}})).status,403)
    const listed = await call('/admin/timed-invites',{cookie:leader.cookie})
    assert.equal(listed.status,200)
    assert.equal(JSON.stringify(listed.data).includes(linkCode),false)
    assert.equal(Object.hasOwn(listed.data.data.items[0],'linkCode'),false)
    const body = {linkCode,claimSecret:claim()}
    const opened = await call('/public/timed-entry',{method:'POST',body})
    assert.equal(opened.status,200)
    assert.equal((await call('/public/timed-entry',{method:'POST',body:{linkCode,claimSecret:claim()}})).data.code,'INVITE_CLAIMED')
    const repeated = await call('/public/timed-entry',{method:'POST',body})
    assert.equal(repeated.status,200)
    assert.equal(repeated.data.expiresAt,opened.data.expiresAt)
    assert.equal((await call(`/admin/timed-invites/${id}/revoke`,{method:'POST',cookie:first.cookie})).status,200)
    assert.equal((await call('/public/timed-entry',{method:'POST',body})).status,404)
    assert.equal((await call('/admin/logout',{method:'POST',cookie:first.cookie})).status,200)
    assert.equal((await call('/admin/me',{cookie:first.cookie})).status,401)
    assert.equal((await call('/admin/me',{cookie:second.cookie})).status,200)
    const text = logs.join('\n')
    for (const secret of [linkCode,body.claimSecret,opened.data.token,initialPassword,first.cookie]) assert.equal(text.includes(secret),false)
  } finally {
    await new Promise((resolve) => { server.close(resolve);server.closeAllConnections() })
    storage.close()
  }
})
