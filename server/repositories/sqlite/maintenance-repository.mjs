import { objectBody } from '../../http/validation.mjs'
import { createHash, randomUUID, randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile, rm, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { appendAuditRecord, createAuditRecord } from './audit-repository.mjs'
import { AppError, parseJson, transaction, touch } from './common.mjs'
import { prepareImportSnapshot } from '../../domain/import-snapshot.mjs'
import { validateImportedPublications } from '../../domain/import-publications.mjs'
import { migrateCredentials } from '../../security/credentials.mjs'
import { encryptBackup, decryptBackup, encryptedDatabaseBackup, MAX_UPLOAD_BYTES } from '../../storage/backup.mjs'

const DATABASE_KEY = 'employee_review_db_v1'
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export class SqliteMaintenanceRepository {
  constructor(storage,{configuration={},publicationRepository}={}) {
    if (!storage?.database) throw new Error('SqliteMaintenanceRepository requires relational storage')
    this.storage=storage;this.database=storage.database;this.configuration=configuration;this.publicationRepository=publicationRepository
    this.instanceId=randomUUID();this.uploads=new Map();this.pendingUploads=new Map();this.restoring=false
    this.directory=configuration.BACKUP_DIR || path.join(tmpdir(),`lumirror-maintenance-${this.instanceId}`)
  }
  findUser(id) {
    const row=this.database.prepare('SELECT * FROM users WHERE id=?').get(id)
    return row ? {...parseJson(row.payload_json),id:row.id,username:row.username,role:row.role,status:row.status,departmentId:row.department_id || '',teamId:row.team_id || '',employeeId:row.employee_id || ''} : null
  }
  currentUsers() { return this.database.prepare('SELECT id FROM users ORDER BY list_order').all().map((row)=>this.findUser(row.id)) }
  revision() {
    const changes=Number(this.database.prepare('SELECT total_changes() AS value').get().value || 0)
    const external=Number(this.database.prepare('PRAGMA data_version').get().data_version || 0)
    return `${this.instanceId}:${changes}:${external}`
  }
  assertCurrentAdmin(actor,{reauth=false}={}) {
    const user=this.findUser(actor.userId)
    if (!user || user.status!=='active' || user.role!=='admin' || Number(user.authVersion || 0)!==Number(actor.authVersion || 0)) throw new AppError('管理员权限已变化',401,'SESSION_EXPIRED')
    if (reauth) this.storage.sessionRepository.requireReauthentication(actor)
  }
  async readSnapshot() { return this.storage.get(DATABASE_KEY,{type:'json'}) }
  async exportSanitized() { return this.publicationRepository.exportStatistics() }
  async exportFull(actor) {
    transaction(this.database,()=> {
      const now=new Date().toISOString()
      appendAuditRecord(this.database,'export.full',{scoreCount:Number(this.database.prepare('SELECT COUNT(*) AS value FROM scores').get().value || 0)},actor,now)
      touch(this.database,now)
    })
    return this.readSnapshot()
  }
  async exportEncrypted(actor,password) {
    this.assertCurrentAdmin(actor,{reauth:true})
    const snapshot=await this.exportFull(actor)
    const envelope=await encryptBackup(snapshot,password)
    this.assertCurrentAdmin(actor,{reauth:true})
    return envelope
  }
  prepare(input) {
    const snapshot=validateImportedPublications(prepareImportSnapshot(input,this.currentUsers()))
    const current=parseJson(this.database.prepare('SELECT extra_json FROM app_state WHERE singleton=1').get()?.extra_json)
    if (snapshot.credentialKeyId && current.credentialKeyId && snapshot.credentialKeyId!==current.credentialKeyId) throw new AppError('备份的邀请码密钥不匹配，请使用原密钥恢复或先执行离线凭证重签流程',400,'CREDENTIAL_KEY_MISMATCH')
    return snapshot
  }
  preflight(input) {
    const snapshot=this.prepare(input)
    return {valid:true,previewHash:digest(input),revision:this.revision(),counts:Object.fromEntries(['departments','teams','employees','periods','evaluationCodes','verifyCodes','tasks','scores'].map((key)=>[key,snapshot[key].length])),retainedAccounts:snapshot.users.length,requiresConfirmation:'IMPORT_REPLACE_DATA'}
  }
  async upload(actor,input) {
    this.assertCurrentAdmin(actor,{reauth:true})
    await this.expireUploads()
    if (this.uploads.size+[...this.pendingUploads.values()].reduce((sum,count)=>sum+count,0)>=5 || [...this.uploads.values()].filter((item)=>item.userId===actor.userId).length+(this.pendingUploads.get(actor.userId) || 0)>=2) throw new AppError('请先恢复或等待已有上传过期',429,'TOO_MANY_UPLOADS')
    this.pendingUploads.set(actor.userId,(this.pendingUploads.get(actor.userId) || 0)+1)
    try {
    let data=input.data
    if (data?.format==='lumirror-encrypted-backup-v1') {
      const bytes=await decryptBackup(data,input.backupPassword)
      try { data=JSON.parse(bytes.toString('utf8')) } catch { throw new AppError('备份 JSON 无效',400,'INVALID_JSON') }
    }
    this.assertCurrentAdmin(actor,{reauth:true})
    objectBody(data,{maxObjects:2000000})
    const preview=this.preflight(data)
    const uploadId=randomBytes(32).toString('base64url'),expiresAt=new Date(Date.now()+600000).toISOString()
    const file=path.join(this.directory,'uploads',`${uploadId}.json`)
    await mkdir(path.dirname(file),{recursive:true,mode:0o700})
    // Temporary business data is encrypted at rest as well as permission-restricted.
    const staged=await encryptBackup(data,this.storage.credentialSecret,{maxBytes:MAX_UPLOAD_BYTES})
    await writeFile(file,JSON.stringify(staged),{mode:0o600,flag:'wx'})
    this.uploads.set(uploadId,{file,userId:actor.userId,expiresAt,...preview})
    return {...preview,uploadId,expiresAt}
    } finally { const pending=this.pendingUploads.get(actor.userId)-1; if(pending) this.pendingUploads.set(actor.userId,pending);else this.pendingUploads.delete(actor.userId) }
  }
  async restoreUpload(actor,input) {
    this.assertCurrentAdmin(actor,{reauth:true})
    const upload=this.uploads.get(input.uploadId)
    if (!upload || upload.userId!==actor.userId || Date.parse(upload.expiresAt)<=Date.now()) throw new AppError('上传不存在或已过期，请重新上传',404,'UPLOAD_EXPIRED')
    if (input.previewHash!==upload.previewHash || input.revision!==upload.revision) throw new AppError('预检凭据不匹配',409,'IMPORT_PREVIEW_STALE')
    const data=JSON.parse((await decryptBackup(JSON.parse(await readFile(upload.file,'utf8')),this.storage.credentialSecret)).toString('utf8'))
    this.assertCurrentAdmin(actor,{reauth:true})
    const result=await this.importData(data,actor,input)
    this.uploads.delete(input.uploadId);await rm(upload.file,{force:true})
    return result
  }
  async importData(input,actor,expected={}) {
    if (this.restoring) throw new AppError('正在执行恢复，请稍后重试',503,'MAINTENANCE_ACTIVE')
    if (expected.revision && expected.revision!==this.revision()) throw new AppError('预检后数据已变化，请重新预检',409,'IMPORT_PREVIEW_STALE')
    if (expected.previewHash && expected.previewHash!==digest(input)) throw new AppError('导入文件与预检不一致',409,'IMPORT_PREVIEW_STALE')
    const snapshot=this.prepare(input)
    const backupPassword=this.configuration.BACKUP_PASSPHRASE
    if (!backupPassword || backupPassword.length<12) throw new AppError('恢复前必须配置独立备份口令 BACKUP_PASSPHRASE',503,'RECOVERY_BACKUP_UNCONFIGURED')
    this.restoring=true
    try {
      const revision=this.revision()
      const recovery=await encryptedDatabaseBackup(this.database,this.directory,backupPassword,{prefix:'before-restore'})
      this.assertCurrentAdmin(actor,{reauth:Boolean(actor.sessionId)})
      if (revision!==this.revision()) throw new AppError('备份期间数据已变化，请重新预检',409,'IMPORT_PREVIEW_STALE')
      const now=new Date().toISOString(),extra=this.database.prepare('SELECT extra_json FROM app_state WHERE singleton=1').get()
      snapshot.publicAuthVersion=Math.max(Number(snapshot.publicAuthVersion || 0),Number(parseJson(extra?.extra_json).publicAuthVersion || 0))+1
      snapshot.timedInvites=snapshot.timedInvites.map((invite)=>['completed','expired','revoked'].includes(invite.status) ? invite : {...invite,status:'revoked',revokedAt:now,revocationReason:'restore-requires-reissue'})
      snapshot.importedAt=now;snapshot.updatedAt=now
      snapshot.users=snapshot.users.map((user)=>({...user,authVersion:Number(user.authVersion || 0)+1,updatedAt:now}))
      snapshot.logs.push(createAuditRecord('import.json',{employees:snapshot.employees.length,evaluationCodes:snapshot.evaluationCodes.length,recoveryBackup:path.basename(recovery.file)},actor,now))
      // Validate and upgrade credentials inside the same synchronous replacement transaction.
      this.storage.afterSnapshotWrite=()=>migrateCredentials(this.storage)
      try { await this.storage.put(DATABASE_KEY,snapshot) }
      finally { this.storage.afterSnapshotWrite=null }
      return {imported:true,reauthenticationRequired:true,recoveryBackup:path.basename(recovery.file)}
    } finally { this.restoring=false }
  }
  cleanup(actor={}) {
    return transaction(this.database,()=> {
      const now=new Date().toISOString(),retention=this.database.prepare('SELECT log_retention_days FROM settings WHERE singleton=1').get()
      const cutoff=new Date(Date.now()-Math.max(7,Number(retention?.log_retention_days || 90))*86400000).toISOString()
      const expired=this.database.prepare("UPDATE timed_invites SET status='expired',payload_json=json_set(payload_json,'$.status','expired') WHERE status NOT IN ('completed','expired','revoked') AND expires_at IS NOT NULL AND expires_at<=?").run(now)
      const result={expiredTimedInvites:Number(expired.changes || 0),removedLogs:Number(this.database.prepare('DELETE FROM audit_logs WHERE created_at<?').run(cutoff).changes || 0),removedSessions:0,removedTasks:0}
      for (const table of ['admin_sessions','evaluation_sessions']) result.removedSessions+=Number(this.database.prepare(`DELETE FROM ${table} WHERE expires_at<?`).run(now).changes || 0)
      appendAuditRecord(this.database,'maintenance.cleanup',result,actor,now);touch(this.database,now)
      return result
    })
  }
  async expireUploads() {
    for (const [id,item] of this.uploads) if (Date.parse(item.expiresAt)<=Date.now()) {this.uploads.delete(id);await rm(item.file,{force:true})}
    const incoming=path.join(this.directory,'incoming')
    for (const name of await readdir(incoming).catch(()=>[])) if (/^[0-9a-f-]{36}\.json$/.test(name)) {
      const file=path.join(incoming,name)
      if ((await stat(file)).mtimeMs<Date.now()-600000) await rm(file,{force:true})
    }
    const directory=path.join(this.directory,'uploads')
    for (const name of await readdir(directory).catch(()=>[])) if (/^[A-Za-z0-9_-]{43}\.json$/.test(name)) {
      const file=path.join(directory,name),info=await stat(file)
      if (info.mtimeMs<Date.now()-600000) await rm(file,{force:true})
    }
  }
  status() {
    return {restoring:this.restoring,backupConfigured:Boolean(this.configuration.BACKUP_PASSPHRASE?.length>=12),jobs:this.database.prepare('SELECT id,kind,started_at AS startedAt,finished_at AS finishedAt,status,summary_json FROM maintenance_runs ORDER BY started_at DESC LIMIT 20').all().map(({summary_json,...row})=>({...row,summary:parseJson(summary_json)}))}
  }
}
