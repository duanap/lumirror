import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { RelationalSqliteStorage } from '../../server/repositories/sqlite/storage.mjs'
import { bootstrapDatabase } from '../../server/app/bootstrap.mjs'
import { createApplication } from '../../server/app/create-application.mjs'
import { productionConfiguration } from '../../server/config/production.mjs'
import { encryptBackup, decryptBackup, encryptedDatabaseBackup } from '../../server/storage/backup.mjs'
import { validateImportedPublications } from '../../server/domain/import-publications.mjs'
import { runMaintenanceOnce } from '../../server/maintenance/scheduler.mjs'

const actor={userId:'user_admin',username:'admin',role:'admin',authVersion:0,teamId:'',departmentId:''}
const password='Privacy-fixture-only-2026!'
async function fixture({file=false}={}) {
  const directory=await mkdtemp(path.join(tmpdir(),'lumirror-privacy-'))
  const configuration={APP_ENV:'test',INITIAL_ADMIN_PASSWORD:password,BOOTSTRAP_DEMO_DATA:'true',SESSION_COOKIE_SECURE:'false',ADMIN_TOKEN_SECRET:randomBytes(32).toString('hex'),PUBLIC_TOKEN_SECRET:randomBytes(32).toString('hex'),INVITATION_HASH_SECRET:randomBytes(32).toString('hex'),BACKUP_DIR:path.join(directory,'backups'),BACKUP_PASSPHRASE:'Recovery-fixture-passphrase-2026'}
  const storage=new RelationalSqliteStorage(file ? path.join(directory,'lumirror.sqlite') : ':memory:')
  await bootstrapDatabase(storage,configuration)
  const env=createApplication(storage,configuration)
  return {directory,storage,env,configuration,close:async()=>{storage.close();await rm(directory,{recursive:true,force:true})}}
}
function activity(env,{targets=['emp_002','emp_003'],count=3,rounding='one_decimal'}={}) {
  return env.EVALUATION_REPOSITORY.createActivity({name:'Privacy publication fixture',teamId:'team_rd',targetType:'employee',targetMode:'selected',targetEmployeeIds:targets,participantMode:'quantity',participantCount:count,excludeSelf:false,rounding,startTime:new Date(Date.now()-60000).toISOString(),endTime:new Date(Date.now()+86400000).toISOString()},actor)
}
function score(env,created,index,targetId,value=90) {
  const verify=created.verifyCodes[index]
  const opened=env.TASK_REPOSITORY.openVerifyEntry({linkCode:created.activity.linkCode,verifyCode:verify.code})
  assert.equal(opened.kind,'ready')
  const identity={role:'evaluator',evaluationCodeId:created.activity.id,verifyCodeId:verify.id,evaluatorHash:opened.evaluatorHash}
  const session={...identity,...env.SESSION_REPOSITORY.issuePublic(identity,new Date(Date.now()+3600000).toISOString())}
  const task=env.EVALUATION_KV.database.prepare('SELECT id FROM evaluation_tasks WHERE verification_code_id=? AND target_id=?').get(verify.id,targetId)
  return env.PUBLIC_SCORE_REPOSITORY.submit(session,{taskId:task.id,ruleSignature:created.activity.rulesSignature,scores:{ability:value,attitude:value,collaboration:value}})
}
function end(env,id) {env.EVALUATION_REPOSITORY.terminate(id,{reason:'Fixture evaluation completed'},actor)}

test('all result surfaces hide live and ended-unpublished scores; publication suppresses small groups and complementary means',async()=> {
  const f=await fixture()
  try {
    const created=activity(f.env),id=created.activity.id
    for (let i=0;i<3;i++) {score(f.env,created,i,'emp_002',88+i);if(i<2) score(f.env,created,i,'emp_003',94)}
    for (const role of [actor,{role:'team_leader',teamId:'team_rd'},{role:'leader',departmentId:'dep_rd'}]) {
      const result=f.env.SCORE_REPOSITORY.listResults(role,id)
      assert.ok(result.items.every((item)=>item.total===null && item.values===null && item.rank===null))
      assert.equal(result.activity.participantEmployeeIds,undefined)
      assert.equal(f.env.QUERY_REPOSITORY.dashboard(role,id).averageScore,'--')
      assert.equal(f.env.SCORE_REPOSITORY.listTrendOptions(role).employees.length,0)
    }
    assert.equal((await f.env.MAINTENANCE_REPOSITORY.exportSanitized()).items.length,0)
    assert.throws(()=>f.env.PUBLICATION_REPOSITORY.publish(actor,id),(error)=>error.code==='PUBLICATION_NOT_ENDED')
    end(f.env,id)
    assert.equal(f.env.SCORE_REPOSITORY.listResults(actor,id).publicationStatus,'unpublished')
    f.env.PUBLICATION_REPOSITORY.publish(actor,id)
    const result=f.env.SCORE_REPOSITORY.listResults(actor,id)
    assert.equal(result.items.find((item)=>item.id==='emp_002').total,89)
    const suppressed=result.items.find((item)=>item.id==='emp_003')
    assert.equal(suppressed.total,null);assert.equal(suppressed.reviewCount,2);assert.equal(suppressed.suppressionReason,'MINIMUM_SAMPLE')
    assert.equal(f.env.QUERY_REPOSITORY.dashboard(actor,id).averageScore,'--','suppressed targets must not be recoverable from a global average')
    const exported=await f.env.MAINTENANCE_REPOSITORY.exportSanitized()
    assert.equal(exported.items.length,1)
    for(const key of ['taskId','verifyCodeId','participantEmployeeId','passwordHash','evaluatorHash']) assert.ok(!JSON.stringify(exported).includes(key))
  } finally {await f.close()}
})

test('publication is immutable across withdrawal and permission grants cannot change ownership',async()=> {
  const f=await fixture()
  try {
    const created=activity(f.env,{targets:['emp_002']});for(let i=0;i<3;i++)score(f.env,created,i,'emp_002',90+i)
    end(f.env,created.activity.id);f.env.PUBLICATION_REPOSITORY.publish(actor,created.activity.id)
    const initial=f.env.SCORE_REPOSITORY.listResults(actor,created.activity.id)
    f.env.PUBLICATION_REPOSITORY.withdraw(actor,created.activity.id,{reason:'Review visibility temporarily'})
    assert.equal(f.env.SCORE_REPOSITORY.listResults(actor,created.activity.id).items[0].total,null)
    assert.equal(f.env.SCORE_REPOSITORY.listTrendOptions(actor).employees.length,0)
    assert.throws(()=>f.env.EVALUATION_REPOSITORY.update(created.activity.id,{status:'active'},actor))
    assert.throws(()=>f.env.TASK_REPOSITORY.generateVerifyCodes(created.activity.id,actor,{count:1}))
    f.env.PUBLICATION_REPOSITORY.publish(actor,created.activity.id)
    assert.deepEqual(f.env.SCORE_REPOSITORY.listResults(actor,created.activity.id).items,initial.items)
    const user=await f.env.USER_REPOSITORY.create({username:'history_reader',password:'History-reader-only-2026',role:'team_leader',teamId:'team_pm',departmentId:'dep_product',displayName:'History reader',status:'active'})
    const reader={userId:user.id,role:'team_leader',teamId:'team_pm',departmentId:'dep_product'}
    assert.throws(()=>f.env.SCORE_REPOSITORY.listResults(reader,created.activity.id),(error)=>error.status===404)
    f.env.HISTORICAL_ACCESS_REPOSITORY.update(created.activity.id,actor,{userId:user.id,reason:'Explicit history handover'})
    assert.equal(f.env.SCORE_REPOSITORY.listResults(reader,created.activity.id).items[0].total,91)
    assert.throws(()=>f.env.PUBLICATION_REPOSITORY.withdraw(reader,created.activity.id,{reason:'Not permitted by read grant'}),(error)=>error.status===404)
    f.env.HISTORICAL_ACCESS_REPOSITORY.update(created.activity.id,actor,{userId:user.id,reason:'History handover withdrawn'},{revoke:true})
    assert.throws(()=>f.env.SCORE_REPOSITORY.listResults(reader,created.activity.id),(error)=>error.status===404)
  } finally {await f.close()}
})

test('duplicate named participants are suppressed and changed rules split historical trends',async()=> {
  const f=await fixture()
  try {
    const one=activity(f.env,{targets:['emp_002']}),two=activity(f.env,{targets:['emp_002'],rounding:'floor'})
    for(const created of [one,two]) {for(let i=0;i<3;i++)score(f.env,created,i,'emp_002',90);end(f.env,created.activity.id);f.env.PUBLICATION_REPOSITORY.publish(actor,created.activity.id)}
    const trend=f.env.SCORE_REPOSITORY.listTrends(actor,{targetType:'employee',targetId:'emp_002'})
    assert.equal(trend.points.length,2);assert.equal(trend.comparable,false);assert.equal(trend.ruleGroups.length,2)
    const duplicate=activity(f.env,{targets:['emp_002']})
    for(let i=0;i<3;i++)score(f.env,duplicate,i,'emp_002',90)
    f.storage.database.prepare("UPDATE verification_codes SET participant_employee_id='emp_001' WHERE evaluation_id=?").run(duplicate.activity.id)
    end(f.env,duplicate.activity.id);f.env.PUBLICATION_REPOSITORY.publish(actor,duplicate.activity.id)
    assert.equal(f.env.SCORE_REPOSITORY.listResults(actor,duplicate.activity.id).items[0].total,null)
  } finally {await f.close()}
})

test('published snapshot imports verify aggregates and project away unknown sensitive fields',async()=> {
  const f=await fixture()
  try {
    const created=activity(f.env,{targets:['emp_002']});for(let i=0;i<3;i++)score(f.env,created,i,'emp_002',90)
    end(f.env,created.activity.id);f.env.PUBLICATION_REPOSITORY.publish(actor,created.activity.id)
    const snapshot=await f.env.MAINTENANCE_REPOSITORY.readSnapshot()
    const invalid=structuredClone(snapshot);invalid.publishedResults[0].total=99
    assert.throws(()=>f.env.MAINTENANCE_REPOSITORY.preflight(invalid),(error)=>error.code==='IMPORT_INVALID_PUBLICATION')
    const dirty=structuredClone(snapshot);dirty.publishedResults[0].taskId='private-task';dirty.publications[0].snapshot.activity.passwordHash='private-hash'
    const clean=validateImportedPublications(dirty)
    assert.equal(clean.publishedResults[0].taskId,undefined);assert.equal(clean.publications[0].snapshot.activity.passwordHash,undefined)
  } finally {await f.close()}
})

test('production configuration rejects placeholders, insecure cookies, demo data and release-local storage',()=> {
  const env={APP_ENV:'production',ADMIN_TOKEN_SECRET:randomBytes(32).toString('hex'),PUBLIC_TOKEN_SECRET:randomBytes(32).toString('hex'),INVITATION_HASH_SECRET:randomBytes(32).toString('hex'),DATA_DIR:'/tmp/lumirror-config-data',BACKUP_DIR:'/tmp/lumirror-config-backups',ALLOWED_ORIGINS:'https://lumirror.example.org'}
  assert.equal(productionConfiguration(env).BOOTSTRAP_DEMO_DATA,'false')
  for(const patch of [{ADMIN_TOKEN_SECRET:'replace-with-a-random-secret-at-least-32-characters'},{PUBLIC_TOKEN_SECRET:env.ADMIN_TOKEN_SECRET},{SESSION_COOKIE_SECURE:'false'},{BOOTSTRAP_DEMO_DATA:'true'},{DATA_DIR:process.cwd()},{ALLOWED_ORIGINS:'http://localhost'},{INVITATION_HASH_SECRET:''}]) assert.throws(()=>productionConfiguration({...env,...patch}))
})

test('encrypted backups authenticate contents, enforce sizes and restore a consistent WAL database',async()=> {
  const f=await fixture({file:true})
  try {
    const envelope=await encryptBackup({marker:'private'},password)
    assert.ok(!JSON.stringify(envelope).includes('private'))
    assert.deepEqual(JSON.parse((await decryptBackup(envelope,password)).toString()),{marker:'private'})
    await assert.rejects(decryptBackup(envelope,'incorrect-passphrase-2026'),(error)=>error.code==='BACKUP_AUTHENTICATION_FAILED')
    const changed={...envelope,tag:Buffer.alloc(16).toString('base64')}
    await assert.rejects(decryptBackup(changed,password))
    await assert.rejects(encryptBackup({content:'x'.repeat(100)},password,{maxBytes:50}),(error)=>error.code==='BACKUP_REQUIRES_CLI')
    await assert.rejects(encryptedDatabaseBackup(f.storage.database,f.configuration.BACKUP_DIR,password,{maxBytes:1}),(error)=>error.code==='BACKUP_TOO_LARGE')
    const backup=await encryptedDatabaseBackup(f.storage.database,f.configuration.BACKUP_DIR,password)
    assert.equal(backup.verified,true)
    const bytes=await decryptBackup(JSON.parse(await readFile(backup.file,'utf8')),password,{kind:'sqlite'})
    const file=path.join(f.directory,'verified.sqlite');await writeFile(file,bytes)
    const restored=new DatabaseSync(file,{readOnly:true})
    try {assert.equal(restored.prepare('SELECT COUNT(*) AS count FROM employees').get().count,5);assert.equal(restored.prepare('PRAGMA integrity_check').get().integrity_check,'ok')}finally{restored.close()}
  } finally {await f.close()}
})

test('Schema 4 migration is idempotent, preserves data and marks historical uncertainty',async()=> {
  const f=await fixture({file:true}),file=f.storage.databaseFile
  f.storage.close()
  try {
    const old=new DatabaseSync(file)
    old.exec('PRAGMA foreign_keys=OFF')
    for(const table of ['published_results','evaluation_publications','historical_access_grants','evaluation_sessions','admin_sessions','batch_operation_items','batch_operations','maintenance_runs']) old.exec(`DROP TABLE ${table}`)
    old.exec("UPDATE evaluation_activities SET payload_json=json_remove(payload_json,'$.privacySchemaVersion','$.organizationSnapshot','$.targetOrganizationSnapshots'); UPDATE app_state SET schema_version=4,domain_version=4; PRAGMA user_version=4;")
    old.close()
    const migrated=new RelationalSqliteStorage(file)
    assert.equal(migrated.getSchemaVersion(),5)
    assert.equal(migrated.database.prepare('SELECT COUNT(*) AS count FROM evaluation_tasks').get().count,4)
    const activity=JSON.parse(migrated.database.prepare("SELECT payload_json FROM evaluation_activities WHERE id='eval_demo'").get().payload_json)
    assert.equal(activity.organizationSnapshot.historicalAccuracy,'unknown-before-migration')
    assert.equal(activity.targetOrganizationSnapshots.length,5)
    const snapshot=await migrated.get('employee_review_db_v1',{type:'json'});migrated.close()
    const second=new RelationalSqliteStorage(file)
    assert.deepEqual(await second.get('employee_review_db_v1',{type:'json'}),snapshot)
    assert.deepEqual(second.database.prepare('PRAGMA foreign_key_check').all(),[]);second.close()
  } finally {await rm(f.directory,{recursive:true,force:true})}
})

test('offline restore revokes replayable sessions and short lived links; future schema never replaces current data',async()=> {
  const f=await fixture({file:true}),file=f.storage.databaseFile
  const admin=f.env.SESSION_REPOSITORY.issueAdmin(f.env.USER_REPOSITORY.findUser('user_admin'),3600)
  const timed=f.env.TASK_REPOSITORY.generateTimedInvite('eval_demo',actor)
  const backup=await encryptedDatabaseBackup(f.storage.database,f.configuration.BACKUP_DIR,password)
  f.storage.close()
  const environment={...process.env,DATA_DIR:f.directory,BACKUP_DIR:f.configuration.BACKUP_DIR,BACKUP_PASSPHRASE:password,CONFIRM_MAINTENANCE:'STOPPED_WRITES'}
  try {
    const result=spawnSync(process.execPath,['scripts/database-maintenance.mjs','restore',backup.file],{env:environment,encoding:'utf8'})
    assert.equal(result.status,0,result.stderr)
    const db=new DatabaseSync(file)
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM admin_sessions').get().count,0)
    assert.equal(db.prepare('SELECT status FROM timed_invites WHERE id=?').get(timed.id).status,'revoked')
    assert.ok(JSON.parse(db.prepare("SELECT payload_json FROM users WHERE id='user_admin'").get().payload_json).authVersion>0)
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');db.close()
    const before=await readFile(file),future=path.join(f.directory,'future.sqlite')
    await writeFile(future,before)
    const newer=new DatabaseSync(future);newer.exec('PRAGMA user_version=99; UPDATE app_state SET schema_version=99,domain_version=99;');newer.close()
    const futureEnvelope=await encryptBackup(await readFile(future),password,{kind:'sqlite'})
    const futureBackup=path.join(f.directory,'future.backup.json');await writeFile(futureBackup,JSON.stringify(futureEnvelope))
    const rejected=spawnSync(process.execPath,['scripts/database-maintenance.mjs','restore',futureBackup],{env:environment,encoding:'utf8'})
    assert.notEqual(rejected.status,0);assert.match(rejected.stderr,/newer application/)
    assert.deepEqual(await readFile(file),before)
    assert.ok(admin.sessionId)
  } finally {await rm(f.directory,{recursive:true,force:true})}
})

test('maintenance records completion and does not repeat completed hourly jobs',async()=> {
  const f=await fixture()
  try {
    await runMaintenanceOnce(f.env)
    const status=f.env.MAINTENANCE_REPOSITORY.status()
    assert.equal(status.jobs.length,3);assert.ok(status.jobs.every((item)=>item.status==='completed'))
    await runMaintenanceOnce(f.env)
    assert.equal(f.env.MAINTENANCE_REPOSITORY.status().jobs.length,3)
    assert.equal(f.storage.database.prepare('SELECT COUNT(*) AS count FROM evaluation_tasks').get().count,4)
  } finally {await f.close()}
})

test('decimal aggregate publication and import use exactly the same integer arithmetic',async()=> {
  const f=await fixture()
  try {
    const rules=[{id:'a',name:'A',min:0,max:99,weight:10,operation:'add',enabled:true},{id:'b',name:'B',min:0,max:99,weight:90,operation:'add',enabled:true}]
    const created=f.env.EVALUATION_REPOSITORY.createActivity({name:'Decimal aggregate fixture',teamId:'team_rd',participantMode:'quantity',participantCount:8,targetMode:'selected',targetEmployeeIds:['emp_002'],rules,rounding:'one_decimal',startTime:new Date(Date.now()-60000).toISOString(),endTime:new Date(Date.now()+86400000).toISOString()},actor)
    const values=[[26,90],[48,95],[49,95],[43,80],[20,85],[41,99],[21,80],[23,85]]
    for(let i=0;i<values.length;i++) {
      const verify=created.verifyCodes[i]
      const opened=f.env.TASK_REPOSITORY.openVerifyEntry({linkCode:created.activity.linkCode,verifyCode:verify.code})
      const identity={role:'evaluator',evaluationCodeId:created.activity.id,verifyCodeId:verify.id,evaluatorHash:opened.evaluatorHash}
      const session={...identity,...f.env.SESSION_REPOSITORY.issuePublic(identity,new Date(Date.now()+3600000).toISOString())}
      const task=f.storage.database.prepare('SELECT id FROM evaluation_tasks WHERE verification_code_id=?').get(verify.id)
      f.env.PUBLIC_SCORE_REPOSITORY.submit(session,{taskId:task.id,ruleSignature:created.activity.rulesSignature,scores:{a:values[i][0],b:values[i][1]}})
    }
    end(f.env,created.activity.id);f.env.PUBLICATION_REPOSITORY.publish(actor,created.activity.id)
    assert.equal(f.env.SCORE_REPOSITORY.listResults(actor,created.activity.id).items[0].total,83.2)
    const snapshot=await f.env.MAINTENANCE_REPOSITORY.readSnapshot()
    assert.equal(f.env.MAINTENANCE_REPOSITORY.preflight(snapshot).valid,true)
    snapshot.publishedResults[0].total=83.1
    assert.throws(()=>f.env.MAINTENANCE_REPOSITORY.preflight(snapshot),(error)=>error.code==='IMPORT_INVALID_PUBLICATION')
  } finally {await f.close()}
})
