import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto'
import { promisify } from 'node:util'
import { backup } from 'node:sqlite'
import { openSqliteConnection } from './connection.mjs'
import { mkdir, mkdtemp, chmod, readFile, writeFile, rm, rename, stat } from 'node:fs/promises'
import path from 'node:path'
import { AppError } from '../http/errors.mjs'

const derive=promisify(scrypt)
const FORMAT='lumirror-encrypted-backup-v1'
const AAD=Buffer.from(FORMAT)
export const MAX_UPLOAD_BYTES=50*1024*1024
export const MAX_WEB_SNAPSHOT_BYTES=36*1024*1024
export const MAX_SQLITE_BACKUP_BYTES=512*1024*1024
function passphrase(value) {
  if (typeof value!=='string' || value.length<12 || Buffer.byteLength(value)>1024) throw new AppError('备份口令必须为 12-1024 个字符',400,'INVALID_BACKUP_PASSWORD')
  return value
}
export async function encryptBackup(input,password,{kind='business-json',maxBytes=MAX_WEB_SNAPSHOT_BYTES}={}) {
  passphrase(password)
  const bytes=Buffer.isBuffer(input) ? input : Buffer.from(JSON.stringify(input))
  if (bytes.length>maxBytes) throw new AppError('备份超过网页恢复上限，请使用离线备份工具',413,'BACKUP_REQUIRES_CLI')
  const salt=randomBytes(16),iv=randomBytes(12),key=await derive(password,salt,32,{N:32768,r:8,p:1,maxmem:64*1024*1024})
  try {
    const cipher=createCipheriv('aes-256-gcm',key,iv)
    cipher.setAAD(Buffer.concat([AAD,Buffer.from(`:${kind}`)]))
    const ciphertext=Buffer.concat([cipher.update(bytes),cipher.final()])
    return {format:FORMAT,kind,kdf:'scrypt-N32768-r8-p1',cipher:'aes-256-gcm',salt:salt.toString('base64'),iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:ciphertext.toString('base64')}
  } finally { key.fill(0) }
}
export async function decryptBackup(envelope,password,{maxBytes=MAX_UPLOAD_BYTES,kind='business-json'}={}) {
  passphrase(password)
  if (!envelope || envelope.format!==FORMAT || envelope.kind!==kind || envelope.kdf!=='scrypt-N32768-r8-p1' || envelope.cipher!=='aes-256-gcm') throw new AppError('备份格式不支持',400,'INVALID_BACKUP')
  const decode=(name,size)=> {
    const value=envelope[name]
    if (typeof value!=='string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length>Math.ceil(maxBytes/3)*4+4) throw new AppError('备份编码无效',400,'INVALID_BACKUP')
    const bytes=Buffer.from(value,'base64')
    if ((size && bytes.length!==size) || bytes.length>maxBytes) throw new AppError('备份大小无效',400,'INVALID_BACKUP')
    return bytes
  }
  const salt=decode('salt',16),iv=decode('iv',12),tag=decode('tag',16),ciphertext=decode('ciphertext')
  const key=await derive(password,salt,32,{N:32768,r:8,p:1,maxmem:64*1024*1024})
  try {
    const decipher=createDecipheriv('aes-256-gcm',key,iv)
    decipher.setAAD(Buffer.concat([AAD,Buffer.from(`:${kind}`)]));decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext),decipher.final()])
  } catch { throw new AppError('备份口令错误或文件已损坏',400,'BACKUP_AUTHENTICATION_FAILED') }
  finally { key.fill(0) }
}
export function verifyDatabaseFile(file) {
  const db=openSqliteConnection(file,{readOnly:true})
  try {
    if (db.prepare('PRAGMA integrity_check').get().integrity_check!=='ok' || db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Backup integrity validation failed')
    return {schemaVersion:Number(db.prepare('PRAGMA user_version').get().user_version),verified:true}
  } finally { db.close() }
}
export async function encryptedDatabaseBackup(database,directory,password,{prefix='lumirror',maxBytes=MAX_SQLITE_BACKUP_BYTES}={}) {
  passphrase(password)
  await mkdir(directory,{recursive:true,mode:0o700});await chmod(directory,0o700)
  const suffix=`${new Date().toISOString().replace(/[:.]/g,'-')}-${randomBytes(6).toString('hex')}`
  const temporaryDirectory=await mkdtemp(path.join(directory,`.${prefix}-`))
  const temporary=path.join(temporaryDirectory,'database.sqlite'),encrypted=path.join(temporaryDirectory,'encrypted.backup.json'),target=path.join(directory,`${prefix}-${suffix}.backup.json`)
  try {
    await backup(database,temporary)
    await chmod(temporary,0o600)
    if ((await stat(temporary)).size>maxBytes) throw new AppError('SQLite 备份超过当前工具支持的大小上限',413,'BACKUP_TOO_LARGE')
    const verification=verifyDatabaseFile(temporary)
    const envelope=await encryptBackup(await readFile(temporary),password,{kind:'sqlite',maxBytes})
    await writeFile(encrypted,JSON.stringify(envelope),{mode:0o600,flag:'wx'})
    await rename(encrypted,target)
    return {file:target,...verification}
  } finally {
    // Validation may create WAL/SHM sidecars. Clean only the private directory
    // atomically allocated by this operation, never a guessed PID/path owner.
    await rm(temporaryDirectory,{recursive:true,force:true})
  }
}
