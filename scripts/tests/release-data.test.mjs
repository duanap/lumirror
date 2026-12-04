import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, readFile, writeFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { RelationalSqliteStorage } from '../../server/repositories/sqlite/storage.mjs'
import { bootstrapDatabase } from '../../server/app/bootstrap.mjs'
import { createApplication } from '../../server/app/create-application.mjs'
import { encryptBackup, decryptBackup, encryptedDatabaseBackup } from '../../server/storage/backup.mjs'
import { runDataDrill, createLegacyFixture } from '../release-data-drill.mjs'
import { spawnSync } from 'node:child_process'
import { openSqliteConnection } from '../../server/storage/connection.mjs'

const password='Release-data-synthetic-password'
const baseActor={userId:'user_admin',username:'admin',role:'admin',authVersion:0,teamId:'',departmentId:''}
async function fixture(callback) {
  const directory=await mkdtemp(path.join(tmpdir(),'lumirror-release-restore-'))
  const storage=new RelationalSqliteStorage(path.join(directory,'lumirror.sqlite'))
  const configuration={APP_ENV:'test',INITIAL_ADMIN_PASSWORD:password,BOOTSTRAP_DEMO_DATA:'true',ADMIN_TOKEN_SECRET:randomBytes(32).toString('hex'),PUBLIC_TOKEN_SECRET:randomBytes(32).toString('hex'),INVITATION_HASH_SECRET:randomBytes(32).toString('hex'),BACKUP_DIR:path.join(directory,'backups'),BACKUP_PASSPHRASE:randomBytes(32).toString('base64url')}
  try {
    await bootstrapDatabase(storage,configuration)
    const env=createApplication(storage,configuration)
    const admin=env.USER_REPOSITORY.findUser(baseActor.userId)
    const actor={...baseActor,...env.SESSION_REPOSITORY.issueAdmin(admin,3600)}
    await env.SESSION_REPOSITORY.reauthenticate(actor,password,env.USER_REPOSITORY)
    await callback({directory,storage,env,actor,configuration})
    assert.deepEqual(storage.database.prepare('PRAGMA foreign_key_check').all(),[])
  } finally {storage.close();await rm(directory,{recursive:true,force:true})}
}
function addScore(storage) {
  const at=new Date().toISOString(),total=80
  const score={id:'restore_score',evaluationCodeId:'eval_demo',taskId:'task_demo_1',targetType:'employee',targetId:'emp_002',total,createdAt:at}
  storage.database.prepare("UPDATE evaluation_tasks SET status='submitted',payload_json=json_set(payload_json,'$.status','submitted','$.submittedAt',?) WHERE id=?").run(at,score.taskId)
  storage.database.prepare('INSERT INTO scores VALUES(?,?,?,?,?,?,?,?,?)').run(score.id,score.evaluationCodeId,score.taskId,score.targetType,score.targetId,total,at,JSON.stringify(score),0)
  for(const [index,id] of ['ability','attitude','collaboration'].entries())storage.database.prepare('INSERT INTO score_values VALUES(?,?,?,?)').run(score.id,id,total,index)
}
async function backupFiles(directory) {return (await readdir(directory).catch(()=>[])).filter((file)=>file.endsWith('.backup.json'))}

test('synthetic Schema 4 upgrade, verified rollback and re-upgrade preserve 1000 scores and clean private temporaries',async(t)=> {
  const report=await runDataDrill()
  assert.equal(report.before.counts.scores,1000)
  assert.equal(report.after.schema,5)
  assert.equal(report.recovered.schema,4)
  assert.equal(report.reupgraded.schema,5)
  assert.ok(Object.values(report.invariants).every((value)=>value===true || value===0))
  t.diagnostic(JSON.stringify({runtime:report.runtime,databaseBytes:report.databaseBytes,encryptedBackupBytes:report.encryptedBackupBytes,steps:report.steps}))
})

test('backup authentication rejects truncated, tampered and malformed envelopes before application data is read',async()=> {
  const envelope=await encryptBackup({synthetic:'only'},password)
  for(const changed of [
    {...envelope,ciphertext:envelope.ciphertext.slice(0,-4)},
    {...envelope,ciphertext:Buffer.from('invalid authenticated ciphertext').toString('base64')},
    {...envelope,tag:Buffer.alloc(16).toString('base64')},
    {...envelope,kind:'sqlite'},
    {...envelope,salt:'!invalid!'},
    {...envelope,iv:Buffer.alloc(11).toString('base64')},
    {...envelope,kdf:'unbounded-custom-kdf'},
    {...envelope,format:'future-backup-format'}
  ]) await assert.rejects(decryptBackup(changed,password),(error)=>error.status===400)
  await assert.rejects(decryptBackup(envelope,password,{maxBytes:1}),(error)=>error.code==='INVALID_BACKUP')
})

test('size and filesystem backup failures leave the live database intact and no temporary plaintext sidecars',async()=> fixture(async({directory,storage,env,actor,configuration})=> {
  const before=await env.MAINTENANCE_REPOSITORY.readSnapshot()
  await assert.rejects(encryptedDatabaseBackup(storage.database,configuration.BACKUP_DIR,configuration.BACKUP_PASSPHRASE,{maxBytes:1}),(error)=>error.code==='BACKUP_TOO_LARGE')
  assert.deepEqual(await readdir(configuration.BACKUP_DIR),[])
  const blocked=path.join(directory,'not-a-directory')
  await writeFile(blocked,'synthetic filesystem fault')
  env.MAINTENANCE_REPOSITORY.directory=blocked
  await assert.rejects(env.MAINTENANCE_REPOSITORY.importData(before,actor),(error)=>['EEXIST','ENOTDIR'].includes(error.code))
  assert.deepEqual(await env.MAINTENANCE_REPOSITORY.readSnapshot(),before)
  assert.equal(env.MAINTENANCE_REPOSITORY.restoring,false)
  assert.equal(env.SESSION_REPOSITORY.validAdmin(actor),true)
}))

test('restore transaction failure rolls back deleted rows and sessions while retaining its encrypted recovery backup',async()=> fixture(async({storage,env,actor,configuration})=> {
  addScore(storage)
  const snapshot=await env.MAINTENANCE_REPOSITORY.readSnapshot()
  const before=structuredClone(snapshot)
  const sessions=storage.database.prepare('SELECT * FROM admin_sessions').all()
  storage.database.exec("CREATE TRIGGER synthetic_restore_abort BEFORE INSERT ON scores BEGIN SELECT RAISE(ABORT,'synthetic restore transaction failure'); END")
  const preview=env.MAINTENANCE_REPOSITORY.preflight(snapshot)
  await assert.rejects(env.MAINTENANCE_REPOSITORY.importData(snapshot,actor,preview),/synthetic restore transaction failure/)
  assert.deepEqual(await env.MAINTENANCE_REPOSITORY.readSnapshot(),before)
  assert.deepEqual(storage.database.prepare('SELECT * FROM admin_sessions').all(),sessions)
  assert.equal(env.MAINTENANCE_REPOSITORY.restoring,false)
  assert.equal(storage.afterSnapshotWrite,null)
  assert.equal((await backupFiles(configuration.BACKUP_DIR)).length,1)
  for(const name of await readdir(configuration.BACKUP_DIR))assert.ok(name.endsWith('.backup.json'))
  storage.database.exec('DROP TRIGGER synthetic_restore_abort')
}))

test('restore rejects stale preview before and after asynchronous backup, and rechecks session revocation',async()=> fixture(async({storage,env,actor,configuration})=> {
  const repo=env.MAINTENANCE_REPOSITORY,snapshot=await repo.readSnapshot()
  const before=repo.preflight(snapshot)
  env.SETTINGS_REPOSITORY.update({systemName:'Preserve post-preview write'})
  await assert.rejects(repo.importData(snapshot,actor,before),(error)=>error.code==='IMPORT_PREVIEW_STALE')
  assert.deepEqual(await backupFiles(configuration.BACKUP_DIR),[])
  const expected=repo.preflight(snapshot)
  const pending=repo.importData(snapshot,actor,expected)
  env.SETTINGS_REPOSITORY.update({systemName:'Preserve concurrent backup write'})
  await assert.rejects(pending,(error)=>error.code==='IMPORT_PREVIEW_STALE')
  assert.equal(env.SETTINGS_REPOSITORY.get().systemName,'Preserve concurrent backup write')
  assert.equal(repo.restoring,false)
  const pendingRevocation=repo.importData(snapshot,actor,repo.preflight(snapshot))
  env.SESSION_REPOSITORY.revokeAdmin(actor)
  await assert.rejects(pendingRevocation,(error)=>error.code==='REAUTH_REQUIRED')
  assert.equal(env.SETTINGS_REPOSITORY.get().systemName,'Preserve concurrent backup write')
  assert.equal(repo.restoring,false)
  assert.equal(env.SESSION_REPOSITORY.validAdmin(actor),false)
  assert.ok((await backupFiles(configuration.BACKUP_DIR)).length>=2)
}))

test('staged web restoration preserves current accounts, revokes all sessions and active timed invitations, and consumes its ticket',async()=> fixture(async({storage,env,actor,configuration})=> {
  const timed=env.TASK_REPOSITORY.generateTimedInvite('eval_demo',actor)
  const verify=JSON.parse(storage.database.prepare("SELECT payload_json FROM verification_codes WHERE id='verify_demo'").get().payload_json)
  const identity={role:'evaluator',evaluationCodeId:'eval_demo',verifyCodeId:'verify_demo',evaluatorHash:verify.evaluatorHash}
  const publicSession={...identity,...env.SESSION_REPOSITORY.issuePublic(identity,new Date(Date.now()+60000).toISOString())}
  const repo=env.MAINTENANCE_REPOSITORY,snapshot=await repo.readSnapshot()
  const current=env.USER_REPOSITORY.findUser(actor.userId)
  snapshot.users=[{...snapshot.users[0],username:'must-not-replace-admin',passwordHash:'untrusted-backup-credentials',role:'member',status:'inactive'}]
  const envelope=await encryptBackup(snapshot,password)
  const preview=await repo.upload(actor,{data:envelope,backupPassword:password})
  const staged=repo.uploads.get(preview.uploadId)
  assert.ok(!(await readFile(staged.file,'utf8')).includes('must-not-replace-admin'))
  await assert.rejects(repo.restoreUpload(actor,{...preview,previewHash:'wrong'}),(error)=>error.code==='IMPORT_PREVIEW_STALE')
  const result=await repo.restoreUpload(actor,preview)
  assert.equal(result.imported,true);assert.equal(result.reauthenticationRequired,true)
  const retained=env.USER_REPOSITORY.findUser(actor.userId)
  assert.equal(retained.username,current.username);assert.equal(retained.passwordHash,current.passwordHash);assert.equal(retained.role,'admin');assert.equal(retained.status,'active')
  assert.equal(retained.authVersion,current.authVersion+1)
  assert.equal(env.SESSION_REPOSITORY.validAdmin(actor),false);assert.equal(env.SESSION_REPOSITORY.validPublic(publicSession),false)
  assert.equal(storage.database.prepare('SELECT status FROM timed_invites WHERE id=?').get(timed.id).status,'revoked')
  assert.equal(repo.uploads.size,0);assert.equal(repo.pendingUploads.size,0);assert.equal(repo.restoring,false)
  assert.deepEqual(await readdir(path.join(configuration.BACKUP_DIR,'uploads')),[])
  assert.equal((await backupFiles(configuration.BACKUP_DIR)).length,1)
}))

test('offline restore refuses to overwrite a current database created by a newer application',async()=> {
  const directory=await mkdtemp(path.join(tmpdir(),'lumirror-future-current-'))
  const file=path.join(directory,'lumirror.sqlite'),backupDir=path.join(directory,'backups')
  const storage=new RelationalSqliteStorage(file)
  let backup
  try {
    await bootstrapDatabase(storage,{INITIAL_ADMIN_PASSWORD:password,BOOTSTRAP_DEMO_DATA:'true'})
    backup=await encryptedDatabaseBackup(storage.database,backupDir,password)
  } finally {storage.close()}
  const original=await readFile(file)
  const env={...process.env,DATA_DIR:directory,BACKUP_DIR:backupDir,BACKUP_PASSPHRASE:password,CONFIRM_MAINTENANCE:'STOPPED_WRITES'}
  try {
    for(const newerVersion of ['PRAGMA user_version=99','UPDATE app_state SET schema_version=99','UPDATE app_state SET domain_version=99']) {
      await writeFile(file,original)
      const future=openSqliteConnection(file)
      try {future.exec(newerVersion)} finally {future.close()}
      const before=await readFile(file)
      const result=spawnSync(process.execPath,['scripts/database-maintenance.mjs','restore',backup.file],{env,encoding:'utf8'})
      assert.notEqual(result.status,0,'older restoration tools must reject a newer destination schema')
      assert.match(result.stderr,/newer application/)
      assert.deepEqual(await readFile(file),before)
      assert.deepEqual((await readdir(directory)).filter((name)=>name.startsWith('.restore-')),[])
      assert.equal((await backupFiles(backupDir)).length,1,'refusal must precede replacement and backup writes')
    }
  } finally {await rm(directory,{recursive:true,force:true})}
})


test('Schema 4 migration abort rolls back new schema and all rows; removing the fault allows a safe retry',async()=> {
  const directory=await mkdtemp(path.join(tmpdir(),'lumirror-migration-abort-'))
  const file=path.join(directory,'lumirror.sqlite'),backupDir=path.join(directory,'backups')
  const env={...process.env,DATA_DIR:directory,BACKUP_DIR:backupDir,BACKUP_PASSPHRASE:password,INVITATION_HASH_SECRET:randomBytes(32).toString('hex'),CONFIRM_MAINTENANCE:'STOPPED_WRITES'}
  const tables=['app_state','settings','departments','teams','employees','review_periods','evaluation_activities','evaluation_rules','evaluation_targets','verification_codes','evaluation_tasks','scores','score_values','timed_invites','users']
  const readRows=(db)=>Object.fromEntries(tables.map((table)=>[table,db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]))
  const schema5=['published_results','evaluation_publications','historical_access_grants','evaluation_sessions','admin_sessions','batch_operation_items','batch_operations','maintenance_runs']
  try {
    await createLegacyFixture(file)
    const db=openSqliteConnection(file)
    let before
    try {
      db.exec("CREATE TRIGGER synthetic_migration_abort BEFORE UPDATE OF schema_version ON app_state WHEN NEW.schema_version=5 BEGIN SELECT RAISE(ABORT,'synthetic migration failure'); END")
      before=readRows(db)
    } finally {db.close()}
    const failed=spawnSync(process.execPath,['scripts/database-maintenance.mjs','migrate'],{env,encoding:'utf8'})
    assert.notEqual(failed.status,0)
    assert.match(failed.stderr,/synthetic migration failure/)
    const interrupted=openSqliteConnection(file)
    try {
      assert.equal(interrupted.prepare('PRAGMA user_version').get().user_version,4)
      assert.deepEqual(readRows(interrupted),before,'rollback must include activity payloads changed before the version marker')
      for(const table of schema5)assert.equal(interrupted.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table),undefined,table)
      assert.deepEqual(interrupted.prepare('PRAGMA foreign_key_check').all(),[])
      interrupted.exec('DROP TRIGGER synthetic_migration_abort')
    } finally {interrupted.close()}
    const backups=await readdir(backupDir)
    assert.equal(backups.length,1)
    assert.ok(backups.every((name)=>name.endsWith('.backup.json')))
    const verified=spawnSync(process.execPath,['scripts/database-maintenance.mjs','verify',path.join(backupDir,backups[0])],{env,encoding:'utf8'})
    assert.equal(verified.status,0,verified.stderr)
    assert.equal(JSON.parse(verified.stdout).schemaVersion,4)
    const retried=spawnSync(process.execPath,['scripts/database-maintenance.mjs','migrate'],{env,encoding:'utf8'})
    assert.equal(retried.status,0,retried.stderr)
    const migrated=openSqliteConnection(file,{readOnly:true})
    try {
      assert.equal(migrated.prepare('PRAGMA user_version').get().user_version,5)
      for(const table of schema5)assert.ok(migrated.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table),table)
      assert.deepEqual(migrated.prepare('SELECT * FROM score_values ORDER BY rowid').all(),before.score_values)
      assert.equal(migrated.prepare('SELECT COUNT(*) AS n FROM scores').get().n,1000)
    } finally {migrated.close()}
    assert.ok((await readdir(backupDir)).every((name)=>name.endsWith('.backup.json')))
  } finally {await rm(directory,{recursive:true,force:true})}
})

test('failed verification does not delete a pre-existing PID-named recovery file owned by another operation',async()=> {
  const directory=await mkdtemp(path.join(tmpdir(),'lumirror-restore-ownership-'))
  const env={...process.env,DATA_DIR:directory,BACKUP_DIR:path.join(directory,'backups'),BACKUP_PASSPHRASE:password}
  try {
    const child=`import {writeFileSync} from 'node:fs'; import path from 'node:path';\nconst old=path.join(process.env.DATA_DIR,\`.restore-\${process.pid}.sqlite\`); for(const suffix of ['', '-wal', '-shm'])writeFileSync(old+suffix,'previous operation recovery artifact');\nprocess.argv=[process.execPath,'scripts/database-maintenance.mjs','verify',path.join(process.env.DATA_DIR,'missing.json')];\nawait import('./scripts/database-maintenance.mjs');`
    const failed=spawnSync(process.execPath,['--input-type=module','--eval',child],{env,encoding:'utf8'})
    assert.notEqual(failed.status,0)
    assert.match(failed.stderr,/ENOENT/)
    const remaining=await readdir(directory)
    assert.equal(remaining.length,3)
    for(const name of remaining) {
      assert.match(name,/^\.restore-\d+\.sqlite(?:-wal|-shm)?$/)
      assert.equal(await readFile(path.join(directory,name),'utf8'),'previous operation recovery artifact')
    }
  } finally {await rm(directory,{recursive:true,force:true})}
})
