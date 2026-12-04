import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, mkdir, rm, readFile, writeFile, stat, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { performance } from 'node:perf_hooks'
import { RelationalSqliteStorage } from '../server/repositories/sqlite/storage.mjs'
import { openSqliteConnection } from '../server/storage/connection.mjs'
import { bootstrapDatabase } from '../server/app/bootstrap.mjs'

const run=promisify(execFile)
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..')
const digest=(value)=>createHash('sha256').update(typeof value==='string' ? value : JSON.stringify(value)).digest('hex')
const json=JSON.stringify
const commonTables=['departments','teams','employees','review_periods','evaluation_activities','evaluation_rules','evaluation_targets','evaluation_participants','verification_codes','evaluation_tasks','scores','score_values','timed_invites','users']

// Generate the established Schema 4 relational shape and legacy credentials.
// No production file or configuration is accepted by this drill.
export async function createLegacyFixture(file,{activities=10,qualifications=25}={}) {
  const storage=new RelationalSqliteStorage(file)
  try {
    await bootstrapDatabase(storage,{INITIAL_ADMIN_PASSWORD:randomBytes(24).toString('base64url'),BOOTSTRAP_DEMO_DATA:'true'})
    const db=storage.database
    const base=JSON.parse(db.prepare("SELECT payload_json FROM evaluation_activities WHERE id='eval_demo'").get().payload_json)
    const rules=db.prepare("SELECT * FROM evaluation_rules WHERE evaluation_id='eval_demo' ORDER BY list_order").all()
    const targets=db.prepare("SELECT * FROM employees WHERE id!='emp_001' ORDER BY id").all()
    db.exec('BEGIN IMMEDIATE')
    for(let activityIndex=0;activityIndex<activities;activityIndex++) {
      const id=`legacy_eval_${activityIndex}`
      const evaluation={...base,id,code:`LEGACY${activityIndex}`,linkCode:String(10000000+activityIndex),name:`Synthetic historical evaluation ${activityIndex}`,participantMode:'quantity'}
      db.prepare('INSERT INTO evaluation_activities VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(id,evaluation.code,evaluation.linkCode,evaluation.name,evaluation.periodId,evaluation.departmentId,evaluation.teamId,evaluation.status,evaluation.startTime,evaluation.endTime,json(evaluation),activityIndex+1)
      for(const [order,item] of rules.entries())db.prepare('INSERT INTO evaluation_rules VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,item.rule_id,item.name,item.min_value,item.max_value,item.weight,item.operation,item.enabled,item.payload_json,order)
      for(const [order,target] of targets.entries())db.prepare('INSERT INTO evaluation_targets VALUES(?,?,?,?)').run(id,'employee',target.id,order)
      for(let qualification=0;qualification<qualifications;qualification++) {
        const verifyId=`legacy_verify_${activityIndex}_${qualification}`,code=String(100000+activityIndex*qualifications+qualification)
        const codeHash=digest(`${id}:${code}`),codeFingerprint=digest(`employee-review:verify:${code}`),evaluatorHash=digest(`evaluator:${codeHash}`)
        const verify={id:verifyId,evaluationCodeId:id,codeHash,codeFingerprint,evaluatorHash,participantEmployeeId:'',status:'completed',expected:4,submitted:4,remaining:0,firstUsedAt:base.createdAt,completedAt:base.createdAt,createdAt:base.createdAt,codeMask:`****${code.slice(-2)}`}
        db.prepare('INSERT INTO verification_codes VALUES(?,?,?,?,?,?,?,?)').run(verifyId,id,null,codeHash,codeFingerprint,verify.status,json(verify),activityIndex*qualifications+qualification+1)
        for(const [targetIndex,target] of targets.entries()) {
          const index=(activityIndex*qualifications+qualification)*4+targetIndex,taskId=`legacy_task_${index}`
          const task={id:taskId,evaluationCodeId:id,verifyCodeId:verifyId,evaluatorHash,targetType:'employee',targetId:target.id,targetEmployeeId:target.id,status:'submitted',submittedAt:base.createdAt}
          const value=60+index%40,values=Object.fromEntries(rules.map((item)=>[item.rule_id,value]))
          const score={id:`legacy_score_${index}`,evaluationCodeId:id,taskId,targetType:'employee',targetId:target.id,total:value,createdAt:base.createdAt,anonymousToken:digest(`${evaluatorHash}:${taskId}`),targetSnapshot:{name:JSON.parse(target.payload_json).name,teamName:'研发团队',departmentName:'技术研发部'}}
          db.prepare('INSERT INTO evaluation_tasks VALUES(?,?,?,?,?,?,?,?)').run(taskId,id,verifyId,'employee',target.id,'submitted',json(task),index+4)
          db.prepare('INSERT INTO scores VALUES(?,?,?,?,?,?,?,?,?)').run(score.id,id,taskId,'employee',target.id,value,score.createdAt,json(score),index)
          for(const [order,[ruleId,number]] of Object.entries(values).entries())db.prepare('INSERT INTO score_values VALUES(?,?,?,?)').run(score.id,ruleId,number,order)
        }
      }
    }
    db.prepare("UPDATE verification_codes SET status='locked',payload_json=json_set(payload_json,'$.status','locked') WHERE id='verify_demo'").run()
    const invite={id:'legacy_timed',evaluationCodeId:'eval_demo',verifyCodeId:'verify_demo',linkCode:'98765432',status:'unused',expiresAt:null,createdAt:base.createdAt}
    db.prepare('INSERT INTO timed_invites VALUES(?,?,?,?,?,?,?,?)').run(invite.id,invite.evaluationCodeId,invite.verifyCodeId,invite.linkCode,invite.status,null,json(invite),0)
    db.exec('COMMIT; PRAGMA foreign_keys=OFF')
    for(const table of ['published_results','evaluation_publications','historical_access_grants','evaluation_sessions','admin_sessions','batch_operation_items','batch_operations','maintenance_runs'])db.exec(`DROP TABLE ${table}`)
    db.exec('UPDATE app_state SET schema_version=4,domain_version=4; PRAGMA user_version=4; PRAGMA foreign_keys=ON')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
  } finally {storage.close()}
}
function inspect(file) {
  const db=openSqliteConnection(file,{readOnly:true})
  try {
    const counts=Object.fromEntries(commonTables.map((table)=>[table,db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count]))
    const stable={
      organizations: ['departments','teams','employees','review_periods'].map((table)=>db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()),
      activities:db.prepare('SELECT id,code,link_code,name,period_id,department_id,team_id,status,start_time,end_time FROM evaluation_activities ORDER BY id').all(),
      rules:db.prepare('SELECT * FROM evaluation_rules ORDER BY evaluation_id,list_order').all(),
      targets:db.prepare('SELECT * FROM evaluation_targets ORDER BY evaluation_id,list_order').all(),
      tasks:db.prepare('SELECT id,evaluation_id,verification_code_id,target_type,target_id,status FROM evaluation_tasks ORDER BY id').all(),
      scores:db.prepare('SELECT id,evaluation_id,task_id,target_type,target_id,total,created_at FROM scores ORDER BY id').all(),
      values:db.prepare('SELECT * FROM score_values ORDER BY score_id,list_order').all(),
      settings:db.prepare('SELECT * FROM settings').all()
    }
    const verification=db.prepare('PRAGMA integrity_check').get().integrity_check
    const foreignKeyViolations=db.prepare('PRAGMA foreign_key_check').all().length
    assert.equal(verification,'ok');assert.equal(foreignKeyViolations,0)
    return {schema:db.prepare('PRAGMA user_version').get().user_version,counts,businessDigest:digest(stable),scoreDigest:digest([stable.scores,stable.values]),verification,foreignKeyViolations}
  } finally {db.close()}
}
export async function runDataDrill({profile='small'}={}) {
  const profiles={small:{activities:10,qualifications:25},medium:{activities:50,qualifications:100}}
  if (!Object.hasOwn(profiles,profile)) throw new Error('Synthetic recovery profile must be small or medium')
  const dimensions=profiles[profile]
  const directory=await mkdtemp(path.join(tmpdir(),'lumirror-release-data-'))
  const file=path.join(directory,'lumirror.sqlite'),backupDir=path.join(directory,'backups')
  await mkdir(backupDir)
  const env={...process.env,DATA_DIR:directory,BACKUP_DIR:backupDir,BACKUP_PASSPHRASE:randomBytes(32).toString('base64url'),INVITATION_HASH_SECRET:randomBytes(32).toString('base64url'),CONFIRM_MAINTENANCE:'STOPPED_WRITES'}
  const steps=[]
  async function command(name,arg) {
    const started=performance.now()
    const result=await run(process.execPath,[path.join(root,'scripts/database-maintenance.mjs'),name,...(arg?[arg]:[])],{cwd:root,env,maxBuffer:1024*1024})
    const output=JSON.parse(result.stdout.trim())
    steps.push({command:name,durationMs:Math.round((performance.now()-started)*10)/10,verified:output.verified,schema:output.schemaVersion})
    return output
  }
  try {
    await createLegacyFixture(file,dimensions)
    const before=inspect(file),databaseBytes=(await stat(file)).size
    const migrated=await command('migrate')
    const after=inspect(file)
    assert.equal(after.schema,5);assert.deepEqual(after.counts,before.counts)
    assert.equal(after.businessDigest,before.businessDigest);assert.equal(after.scoreDigest,before.scoreDigest)
    const db=openSqliteConnection(file,{readOnly:true})
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM verification_codes WHERE json_extract(payload_json,'$.credentialVersion')='hmac-sha256-v1'").get().n,1+dimensions.activities*dimensions.qualifications)
      assert.equal(db.prepare("SELECT status FROM timed_invites WHERE id='legacy_timed'").get().status,'revoked')
      assert.equal(db.prepare("SELECT status FROM verification_codes WHERE id='verify_demo'").get().status,'locked')
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM evaluation_activities WHERE json_extract(payload_json,'$.publicationState')='unpublished' AND json_extract(payload_json,'$.organizationSnapshot.historicalAccuracy')='unknown-before-migration'").get().n,1+dimensions.activities)
    } finally {db.close()}
    await command('verify',migrated.recoveryBackup)
    const idempotentBefore=await readFile(file)
    await command('migrate')
    assert.deepEqual(await readFile(file),idempotentBefore,'repeated migration must leave the checkpointed database bytes unchanged')
    const faulty=openSqliteConnection(file)
    try {faulty.prepare("UPDATE settings SET system_name='synthetic fault marker'").run()} finally {faulty.close()}
    assert.notEqual(inspect(file).businessDigest,before.businessDigest)
    await command('restore',migrated.recoveryBackup)
    const recovered=inspect(file)
    assert.equal(recovered.schema,4);assert.equal(recovered.businessDigest,before.businessDigest);assert.equal(recovered.scoreDigest,before.scoreDigest)
    await command('migrate')
    const reupgraded=inspect(file)
    assert.equal(reupgraded.schema,5);assert.equal(reupgraded.businessDigest,before.businessDigest);assert.equal(reupgraded.scoreDigest,before.scoreDigest)
    const backups=await readdir(backupDir)
    for(const name of backups)assert.ok(name.endsWith('.backup.json'),`no plaintext or partial backup files remain: ${name}`)
    const backupBytes=(await stat(migrated.recoveryBackup)).size
    return {profile,fixture:`synthetic-schema4-${dimensions.activities}-extra-activities-${dimensions.activities*dimensions.qualifications*4}-scores`,runtime:process.version,sqlite:process.versions.sqlite,platform:process.platform,architecture:process.arch,databaseBytes,encryptedBackupBytes:backupBytes,before,after,recovered,reupgraded,steps,backupCount:backups.length,invariants:{businessPreserved:true,scoresPreserved:true,repeatMigrationByteIdentical:true,legacyTimedRevoked:true,lockedInvitationPreserved:true,historicalUncertaintyMarked:true,plaintextArtifacts:0}}
  } finally {await rm(directory,{recursive:true,force:true})}
}
if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const selectedProfile=process.argv.indexOf('--profile')
  if(selectedProfile>=0 && !process.argv[selectedProfile+1])throw new Error('--profile requires small or medium')
  const report=await runDataDrill({profile:selectedProfile>=0 ? process.argv[selectedProfile+1] : 'small'})
  const output=process.argv.indexOf('--output')
  if(output>=0) {
    if(!process.argv[output+1])throw new Error('--output requires a report filename')
    await writeFile(process.argv[output+1],`${JSON.stringify(report,null,2)}\n`)
  }
  console.log(JSON.stringify(report,null,2))
}
