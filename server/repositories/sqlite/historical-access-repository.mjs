import { AppError, transaction } from './common.mjs'
import { appendAuditRecord } from './audit-repository.mjs'

export class SqliteHistoricalAccessRepository {
  constructor(storage) {this.database=storage.database}
  list(id) {
    if (!this.database.prepare('SELECT 1 FROM evaluation_activities WHERE id=?').get(id)) throw new AppError('评价活动不存在',404,'NOT_FOUND')
    return {items:this.database.prepare('SELECT h.user_id AS userId,u.username,h.created_at AS createdAt,h.reason FROM historical_access_grants h JOIN users u ON u.id=h.user_id WHERE h.evaluation_id=? ORDER BY h.created_at,h.user_id').all(id)}
  }
  update(id,actor,input,{revoke=false}={}) {
    if (actor.role!=='admin') throw new AppError('无权授权历史活动',403,'FORBIDDEN')
    const userId=String(input.userId || ''),reason=String(input.reason || '').trim()
    if (reason.length<5 || reason.length>500) throw new AppError('授权或撤销原因需为 5-500 个字符')
    return transaction(this.database,()=> {
      this.list(id)
      const user=this.database.prepare('SELECT role,status FROM users WHERE id=?').get(userId)
      if (!user || user.status!=='active' || !['leader','team_leader'].includes(user.role)) throw new AppError('请选择启用的主管或团队负责人账号')
      const now=new Date().toISOString()
      if (revoke) this.database.prepare('DELETE FROM historical_access_grants WHERE evaluation_id=? AND user_id=?').run(id,userId)
      else this.database.prepare('INSERT INTO historical_access_grants VALUES (?,?,?,?,?) ON CONFLICT(evaluation_id,user_id) DO UPDATE SET created_at=excluded.created_at,actor_id=excluded.actor_id,reason=excluded.reason').run(id,userId,now,actor.userId,reason)
      appendAuditRecord(this.database,revoke ? 'history.access.revoke' : 'history.access.grant',{evaluationId:id,userId,reason},actor,now)
      return this.list(id)
    })
  }
}
