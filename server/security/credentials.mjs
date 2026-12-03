import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { AppError } from '../http/errors.mjs'
import { transaction } from '../repositories/sqlite/common.mjs'

export const CREDENTIAL_VERSION = 'hmac-sha256-v1'
const sha = (value) => createHash('sha256').update(value).digest('hex')
const parse = (value) => JSON.parse(value || '{}')

export function credentialKey(storage) {
  if (!storage.credentialSecret) throw new AppError('Invitation credential key is not configured',500,'CREDENTIAL_CONFIG_INVALID')
  return storage.credentialSecret
}
export function credentialDigest(storage, purpose, value) {
  return createHmac('sha256',credentialKey(storage)).update(`lumirror:${CREDENTIAL_VERSION}:${purpose}\0${value}`).digest('hex')
}
export function verificationDigest(storage, evaluationId, code) {
  // Wrap the historical digest so a Schema 4 backup can be upgraded without recovering codes.
  return credentialDigest(storage,`verification:${evaluationId}`,sha(`${evaluationId}:${code}`))
}
export function verificationCredentials(storage, evaluationId, code) {
  return {
    codeHash:verificationDigest(storage,evaluationId,code),
    codeFingerprint:credentialDigest(storage,'verification-fingerprint',sha(`employee-review:verify:${code}`)),
    evaluatorHash:randomBytes(32).toString('hex'),credentialVersion:CREDENTIAL_VERSION
  }
}
export function matchesDigest(left,right) {
  return typeof left === 'string' && typeof right === 'string' && /^[a-f0-9]{64}$/.test(left) && /^[a-f0-9]{64}$/.test(right) && timingSafeEqual(Buffer.from(left,'hex'),Buffer.from(right,'hex'))
}
export function timedCredential(storage) {
  const linkCode = randomBytes(32).toString('base64url')
  return {linkCode,linkDigest:credentialDigest(storage,'timed-link',linkCode)}
}
export function accessStatus(verify) {
  if (['locked','disabled'].includes(verify?.accessStatus)) return verify.accessStatus
  if (['locked','disabled'].includes(verify?.status)) return verify.status
  return 'enabled'
}
export function progressState(verify,expected,submitted) {
  const progressStatus = expected === 0 ? 'no_tasks' : submitted >= expected ? 'completed' : verify.firstUsedAt ? 'in_progress' : 'unused'
  const access = accessStatus(verify)
  return {...verify,expected,submitted,remaining:Math.max(0,expected-submitted),accessStatus:access,progressStatus,status:access === 'enabled' ? progressStatus : access,completedAt:progressStatus === 'completed' ? verify.completedAt || new Date().toISOString() : null}
}

// Idempotent; called after bootstrap/restore with the same separately backed-up secret.
// No plaintext code, old raw digest, or derivable evaluator identifier survives the upgrade.
export function migrateCredentials(storage) {
  credentialKey(storage)
  const database = storage.database
  return transaction(database,() => {
    const state = database.prepare('SELECT extra_json FROM app_state WHERE singleton=1').get()
    const keyId = credentialDigest(storage,'key-check','invitation-key')
    const currentKeyId = parse(state?.extra_json).credentialKeyId
    if (currentKeyId && currentKeyId !== keyId) throw new AppError('Invitation key does not match this database; restore the matching secret before startup',500,'CREDENTIAL_KEY_MISMATCH')
    if (state && !currentKeyId) database.prepare("UPDATE app_state SET extra_json=json_set(extra_json,'$.credentialKeyId',?) WHERE singleton=1").run(keyId)
    let upgraded = 0, revokedTimed = 0
    const updates = database.prepare('UPDATE verification_codes SET code_hash=?,code_fingerprint=?,status=?,payload_json=? WHERE id=?')
    const taskUpdate = database.prepare("UPDATE evaluation_tasks SET payload_json=json_set(payload_json,'$.evaluatorHash',?) WHERE verification_code_id=?")
    const scoreUpdate = database.prepare("UPDATE scores SET payload_json=json_set(payload_json,'$.anonymousToken',lower(hex(randomblob(32)))) WHERE task_id IN (SELECT id FROM evaluation_tasks WHERE verification_code_id=?)")
    const rows = database.prepare(`SELECT * FROM verification_codes WHERE COALESCE(json_extract(payload_json,'$.credentialVersion'),'') != ?
      OR json_extract(payload_json,'$.accessStatus') IS NULL OR json_extract(payload_json,'$.progressStatus') IS NULL
      OR json_type(payload_json,'$.code') IS NOT NULL`).all(CREDENTIAL_VERSION)
    for (const row of rows) {
      const old = parse(row.payload_json)
      if (old.credentialVersion === CREDENTIAL_VERSION && old.accessStatus && old.progressStatus && !Object.hasOwn(old,'code')) continue
      let verify = {...old,id:row.id,evaluationCodeId:row.evaluation_id,status:row.status,accessStatus:accessStatus({...old,status:row.status})}
      if (old.credentialVersion !== CREDENTIAL_VERSION) {
        verify = {...verify,codeHash:credentialDigest(storage,`verification:${row.evaluation_id}`,row.code_hash),codeFingerprint:credentialDigest(storage,'verification-fingerprint',row.code_fingerprint),evaluatorHash:randomBytes(32).toString('hex'),credentialVersion:CREDENTIAL_VERSION,sessionVersion:Number(old.sessionVersion || 0)+1}
        taskUpdate.run(verify.evaluatorHash,row.id)
        // These are opaque correlation identifiers, never authentication credentials.
        scoreUpdate.run(row.id)
        upgraded++
      } else { verify.codeHash = row.code_hash; verify.codeFingerprint = row.code_fingerprint }
      delete verify.code
      const counts = database.prepare("SELECT COUNT(*) AS expected,SUM(status='submitted') AS submitted FROM evaluation_tasks WHERE verification_code_id=?").get(row.id)
      verify = progressState(verify,Number(counts.expected || 0),Number(counts.submitted || 0))
      updates.run(verify.codeHash,verify.codeFingerprint,verify.status,JSON.stringify(verify),row.id)
    }
    for (const row of database.prepare("SELECT * FROM timed_invites WHERE COALESCE(json_extract(payload_json,'$.credentialVersion'),'') != ?").all(CREDENTIAL_VERSION)) {
      const invite = parse(row.payload_json)
      if (invite.credentialVersion === CREDENTIAL_VERSION) continue
      delete invite.linkCode
      delete invite.claimSecret
      const linkDigest = credentialDigest(storage,'revoked-timed-link',row.link_code)
      const payload = {...invite,linkDigest,credentialVersion:CREDENTIAL_VERSION,status:'revoked',revokedAt:new Date().toISOString(),revocationReason:'legacy-credential-upgrade'}
      database.prepare('UPDATE timed_invites SET link_code=?,status=?,payload_json=? WHERE id=?').run(linkDigest,'revoked',JSON.stringify(payload),row.id)
      revokedTimed++
    }
    if (upgraded || revokedTimed) database.prepare("UPDATE app_state SET extra_json=json_set(extra_json,'$.publicAuthVersion',COALESCE(json_extract(extra_json,'$.publicAuthVersion'),0)+1) WHERE singleton=1").run()
    return {upgraded,revokedTimed}
  })
}
