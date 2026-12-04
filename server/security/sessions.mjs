import { createHash, randomBytes } from 'node:crypto'
import { AppError } from '../http/errors.mjs'
import { credentialIdentity, verifyPassword } from './passwords.mjs'
import { migrateCredentials } from './credentials.mjs'
import { transaction } from '../repositories/sqlite/common.mjs'

const digest = (value) => createHash('sha256').update(value).digest('hex')
const iso = (value) => new Date(value).toISOString()
const parse = (value) => JSON.parse(value || '{}')

export function migrateSecuritySchema(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS admin_sessions (
      id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      auth_version INTEGER NOT NULL,created_at TEXT NOT NULL,expires_at TEXT NOT NULL,
      revoked_at TEXT,reauthenticated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_admin_sessions_user ON admin_sessions(user_id,expires_at);
    CREATE TABLE IF NOT EXISTS evaluation_sessions (
      id TEXT PRIMARY KEY,verification_code_id TEXT NOT NULL REFERENCES verification_codes(id) ON DELETE CASCADE,
      evaluation_id TEXT NOT NULL REFERENCES evaluation_activities(id) ON DELETE CASCADE,
      timed_invite_id TEXT REFERENCES timed_invites(id) ON DELETE CASCADE,
      verification_version INTEGER NOT NULL,created_at TEXT NOT NULL,expires_at TEXT NOT NULL,revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_evaluation_sessions_verify ON evaluation_sessions(verification_code_id,expires_at);
  `)
}

export function initializeSecurity(storage, configuration) {
  storage.credentialSecret = configuration.INVITATION_HASH_SECRET || (configuration.APP_ENV !== 'production' ? configuration.PUBLIC_TOKEN_SECRET : '')
  if (!storage.credentialSecret) throw new AppError('INVITATION_HASH_SECRET is required',500,'CREDENTIAL_CONFIG_INVALID')
  // Relational storage applies Schema 5 before the application graph is built.
  // Session DDL belongs to that migration, not every application initialization.
  migrateCredentials(storage)
  storage.sessionRepository = new SqliteSessionRepository(storage)
  return storage.sessionRepository
}

export class SqliteSessionRepository {
  constructor(storage) { this.storage = storage; this.database = storage.database }
  issueAdmin(user, seconds, nowMs = Date.now()) {
    const sessionId = randomBytes(32).toString('base64url')
    this.database.prepare('INSERT INTO admin_sessions(id,user_id,auth_version,created_at,expires_at) VALUES(?,?,?,?,?)').run(digest(sessionId),user.id,Number(user.authVersion || 0),iso(nowMs),iso(nowMs+seconds*1000))
    return {sessionId,expiresAt:iso(nowMs+seconds*1000)}
  }
  validAdmin(payload, nowMs = Date.now()) {
    if (typeof payload?.sessionId !== 'string') return false
    const row = this.database.prepare('SELECT * FROM admin_sessions WHERE id=?').get(digest(payload.sessionId))
    return Boolean(row && row.user_id === payload.userId && row.auth_version === Number(payload.authVersion || 0) && !row.revoked_at && Date.parse(row.expires_at) > nowMs)
  }
  revokeAdmin(session, actorId = session.userId) {
    const id = session.sessionId ? digest(session.sessionId) : session.id
    const result = this.database.prepare('UPDATE admin_sessions SET revoked_at=? WHERE id=? AND user_id=?').run(iso(Date.now()),id,actorId)
    if (!result.changes) throw new AppError('会话不存在',404,'NOT_FOUND')
    return {revoked:true}
  }
  listAdmin(actor) {
    const currentSessionId = digest(actor.sessionId)
    return {currentSessionId,items:this.database.prepare('SELECT id,created_at,expires_at FROM admin_sessions WHERE user_id=? AND auth_version=? AND revoked_at IS NULL AND expires_at>? ORDER BY created_at DESC').all(actor.userId,Number(actor.authVersion || 0),iso(Date.now())).map((row) => ({id:row.id,createdAt:row.created_at,expiresAt:row.expires_at,current:row.id === currentSessionId}))}
  }
  async reauthenticate(actor,password,userRepository) {
    const previous = userRepository.findUser(actor.userId)
    if (!previous || !await verifyPassword(password,previous)) throw new AppError('当前密码错误',403,'CURRENT_PASSWORD_INVALID')
    return transaction(this.database,() => {
      const current = userRepository.findUser(actor.userId)
      if (!current || current.status !== 'active' || credentialIdentity(previous) !== credentialIdentity(current) || Number(current.authVersion || 0) !== Number(actor.authVersion || 0) || !this.validAdmin(actor)) throw new AppError('后台登录已失效',401,'SESSION_EXPIRED')
      const nowMs = Date.now()
      this.database.prepare('UPDATE admin_sessions SET reauthenticated_at=? WHERE id=?').run(iso(nowMs),digest(actor.sessionId))
      return {verified:true,expiresAt:iso(nowMs+300000)}
    })
  }
  requireReauthentication(actor,nowMs = Date.now()) {
    const row = actor.sessionId ? this.database.prepare('SELECT reauthenticated_at FROM admin_sessions WHERE id=?').get(digest(actor.sessionId)) : null
    if (!this.validAdmin(actor,nowMs) || !row?.reauthenticated_at || Date.parse(row.reauthenticated_at)+300000 <= nowMs) throw new AppError('此操作需要重新验证当前密码',403,'REAUTH_REQUIRED')
  }
  issuePublic(payload,expiresAt,sessionId = randomBytes(32).toString('base64url'),nowMs = Date.now()) {
    const verify = this.database.prepare('SELECT payload_json FROM verification_codes WHERE id=? AND evaluation_id=?').get(payload.verifyCodeId,payload.evaluationCodeId)
    if (!verify) throw new AppError('评价不存在',404,'NOT_FOUND')
    const version = Number(parse(verify.payload_json).sessionVersion || 0)
    const existing = this.database.prepare('SELECT * FROM evaluation_sessions WHERE id=?').get(digest(sessionId))
    if (existing) {
      if (existing.revoked_at || Date.parse(existing.expires_at) <= nowMs || existing.verification_version !== version || existing.verification_code_id !== payload.verifyCodeId || existing.timed_invite_id !== (payload.timedInviteId || null)) throw new AppError('评价会话已撤销',401,'SESSION_EXPIRED')
      return {sessionId,verificationVersion:version,expiresAt:existing.expires_at}
    }
    this.database.prepare('INSERT INTO evaluation_sessions(id,verification_code_id,evaluation_id,timed_invite_id,verification_version,created_at,expires_at) VALUES(?,?,?,?,?,?,?)').run(digest(sessionId),payload.verifyCodeId,payload.evaluationCodeId,payload.timedInviteId || null,version,iso(nowMs),expiresAt)
    return {sessionId,verificationVersion:version,expiresAt}
  }
  validPublic(payload,nowMs = Date.now()) {
    if (typeof payload?.sessionId !== 'string') return false
    const row = this.database.prepare('SELECT s.*,v.payload_json FROM evaluation_sessions s JOIN verification_codes v ON v.id=s.verification_code_id WHERE s.id=?').get(digest(payload.sessionId))
    return Boolean(row && !row.revoked_at && row.verification_code_id === payload.verifyCodeId && row.evaluation_id === payload.evaluationCodeId && row.timed_invite_id === (payload.timedInviteId || null) && Date.parse(row.expires_at) > nowMs && row.verification_version === Number(parse(row.payload_json).sessionVersion || 0) && Number(payload.verificationVersion || 0) === row.verification_version)
  }
  revokePublic(payload) {
    if (payload?.sessionId) this.database.prepare('UPDATE evaluation_sessions SET revoked_at=? WHERE id=?').run(iso(Date.now()),digest(payload.sessionId))
    return {loggedOut:true}
  }
}
