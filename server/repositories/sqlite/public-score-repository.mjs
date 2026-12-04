import { createHash } from 'node:crypto'
import { AppError, parseJson, transaction } from './common.mjs'
import { calculateScore } from '../../../shared/scoring.mjs'
import { canAcceptScore } from '../../domain/evaluation/lifecycle.mjs'
import { rulesSignature } from '../../domain/evaluation/rules-signature.mjs'
import { accessStatus } from '../../security/credentials.mjs'
const hash = (value) => createHash('sha256').update(value).digest('hex')

export class SqlitePublicScoreRepository {
  constructor(storage, scoreRepository) {
    if (!storage?.database || !scoreRepository?.submitAtomic) throw new Error('SqlitePublicScoreRepository requires relational storage and score repository')
    this.storage = storage
    this.database = storage.database
    this.scoreRepository = scoreRepository
  }
  submit(session, input) {
    // Context validation, rule reads, scoring and all writes share one short synchronous transaction.
    return transaction(this.database,() => {
      const now = new Date()
      if (!this.storage.sessionRepository?.validPublic(session,now.getTime())) throw new AppError('评价会话已失效',401,'SESSION_EXPIRED')
      const evaluation = this.database.prepare('SELECT * FROM evaluation_activities WHERE id=?').get(session.evaluationCodeId)
      const verifyRow = this.database.prepare('SELECT * FROM verification_codes WHERE id=? AND evaluation_id=?').get(session.verifyCodeId,session.evaluationCodeId)
      if (!evaluation || !verifyRow) throw new AppError('评价活动不存在',404,'NOT_FOUND')
      if (!canAcceptScore({...parseJson(evaluation.payload_json),...evaluation},now.getTime())) throw new AppError('评价活动未开始、已结束或已停用',403,'EVALUATION_INACTIVE')
      if (accessStatus({...parseJson(verifyRow.payload_json),status:verifyRow.status})!=='enabled') throw new AppError('邀请码已停用',403,'VERIFY_DISABLED')
      const verificationKind=this.database.prepare('SELECT id FROM timed_invites WHERE verification_code_id=?').get(verifyRow.id)
      if (Boolean(verificationKind)!==Boolean(session.timedInviteId)) throw new AppError('邀请码类型不匹配',403,'INVITATION_KIND_MISMATCH')
      let timedInvite = null
      if (session.timedInviteId) {
        const row = this.database.prepare('SELECT * FROM timed_invites WHERE id=? AND verification_code_id=? AND evaluation_id=?').get(session.timedInviteId,session.verifyCodeId,session.evaluationCodeId)
        const expiresAt = row?.expires_at || parseJson(row?.payload_json).expiresAt
        if (!row || ['completed','expired','revoked','disabled'].includes(row.status) || !Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= now.getTime()) throw new AppError('评价不存在或已结束',403,'EXPIRED')
        timedInvite = {...parseJson(row.payload_json),id:row.id,status:row.status,expiresAt}
      }
      const taskRow = this.database.prepare('SELECT * FROM evaluation_tasks WHERE id=? AND verification_code_id=? AND evaluation_id=?').get(String(input.taskId || ''),session.verifyCodeId,session.evaluationCodeId)
      if (!taskRow) throw new AppError('评价任务不存在',404,'TASK_NOT_FOUND')
      if (taskRow.status !== 'pending' || this.database.prepare('SELECT 1 FROM scores WHERE task_id=?').get(taskRow.id)) throw new AppError('该评价对象已评价，不能重复提交',409,'TASK_ALREADY_SUBMITTED')
      const rules = this.database.prepare('SELECT * FROM evaluation_rules WHERE evaluation_id=? ORDER BY list_order').all(evaluation.id)
        .map((row) => ({id:row.rule_id,name:row.name,min:Number(row.min_value),max:Number(row.max_value),weight:Number(row.weight),operation:row.operation,enabled:Boolean(row.enabled)}))
      const definition=parseJson(evaluation.payload_json)
      const signature=rulesSignature(rules,definition.rounding || 'one_decimal',definition.scoringVersion)
      if (input.ruleSignature!==signature) throw new AppError('评分规则已变化，请重新加载后填写',409,'SCORE_RULES_CHANGED')
      const enabled = rules.filter((rule) => rule.enabled)
      const scores = input.scores
      if (!scores || typeof scores !== 'object' || Array.isArray(scores)) throw new AppError('评分数据无效',400,'INVALID_SCORES')
      const allowed = new Set(enabled.map((rule) => rule.id))
      if (Object.keys(scores).some((id) => !allowed.has(id))) throw new AppError('评分包含未启用的维度',400,'INVALID_SCORES')
      const values = Object.fromEntries(enabled.map((rule) => [rule.id,scores[rule.id]]))
      const total = calculateScore(values,rules,definition.rounding || 'one_decimal',definition.scoringVersion)
      if (total === null) throw new AppError('请为每个维度填写规定范围内的整数',400,'INVALID_SCORES')
      const target = taskRow.target_type === 'team'
        ? this.database.prepare('SELECT t.name,d.name AS departmentName,t.name AS teamName FROM teams t JOIN departments d ON d.id=t.department_id WHERE t.id=? AND t.status=?').get(taskRow.target_id,'active')
        : this.database.prepare("SELECT e.name,d.name AS departmentName,t.name AS teamName,json_extract(e.payload_json,'$.position') AS position,json_extract(e.payload_json,'$.gender') AS gender FROM employees e JOIN departments d ON d.id=e.department_id JOIN teams t ON t.id=e.team_id WHERE e.id=? AND e.status=?").get(taskRow.target_id,'active')
      if (!target) throw new AppError('评价对象不存在',409,'TARGET_NOT_FOUND')
      const historicalTarget=(parseJson(evaluation.payload_json).targetOrganizationSnapshots || []).find((item)=>item.targetType===taskRow.target_type && item.targetId===taskRow.target_id)
      const targetSnapshot={...target,...(historicalTarget ? {name:historicalTarget.targetName || target.name,departmentId:historicalTarget.departmentId,departmentName:historicalTarget.departmentName,teamId:historicalTarget.teamId,teamName:historicalTarget.teamName,organizationSource:historicalTarget.source} : {})}
      const verify = {...parseJson(verifyRow.payload_json),id:verifyRow.id,evaluationCodeId:evaluation.id,status:verifyRow.status}
      const task = {...parseJson(taskRow.payload_json),id:taskRow.id,status:'submitted',submittedAt:now.toISOString()}
      const score = {id:`score_${hash(`${verifyRow.id}:${taskRow.id}`)}`,evaluationCodeId:evaluation.id,taskId:taskRow.id,targetType:taskRow.target_type,targetId:taskRow.target_id,anonymousToken:hash(`${verify.evaluatorHash}:${taskRow.id}`),values,total,createdAt:now.toISOString(),targetSnapshot,scoringVersion:definition.scoringVersion,rulesSignature:signature,ruleVersion:Number(parseJson(evaluation.payload_json).ruleVersion || 1)}
      const progress = this.scoreRepository.submitAtomic({evaluationId:evaluation.id,verifyId:verifyRow.id,taskId:taskRow.id,score,task,verify,timedInvite},{transactionOpen:true})
      return {remaining:progress.remaining,completed:progress.completed,total,timed:Boolean(timedInvite),expiresAt:timedInvite?.expiresAt || null}
    })
  }
}
