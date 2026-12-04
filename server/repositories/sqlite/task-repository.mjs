import { randomBytes, randomInt } from 'node:crypto'
import { transaction } from './common.mjs'
import { appendAuditRecord } from './audit-repository.mjs'
import { activityStatus } from '../../domain/activity.mjs'
import { canAcceptScore,canGenerateInvitation } from '../../domain/evaluation/lifecycle.mjs'
import { CREDENTIAL_VERSION, accessStatus, progressState, verificationCredentials, verificationDigest, matchesDigest, timedCredential, credentialDigest } from '../../security/credentials.mjs'

const parseJson = (value, fallback = {}) => value === null || value === undefined || value === '' ? fallback : JSON.parse(value)
const json = (value) => JSON.stringify(value ?? null)
const randomId = (prefix) => `${prefix}_${randomBytes(8).toString('hex')}`
const appError = (message, status = 400, code = 'BAD_REQUEST') => Object.assign(new Error(message), { status, code })

export class SqliteTaskRepository {
  constructor(storage) {
    if (!storage?.database) throw new Error('SqliteTaskRepository requires relational storage')
    this.storage = storage
    this.database = storage.database
  }

  getPublicSessionSeconds(fallbackSeconds = 7200) {
    const row = this.database.prepare('SELECT public_session_minutes FROM settings WHERE singleton = 1').get()
    const minutes = Number(row?.public_session_minutes)
    if (Number.isInteger(minutes) && minutes >= 5 && minutes <= 240) return minutes * 60
    return Number.isFinite(Number(fallbackSeconds)) && Number(fallbackSeconds) > 0 ? Number(fallbackSeconds) : 7200
  }

  findEvaluationTitle(linkCode) {
    const row = this.database.prepare('SELECT name,status,start_time,end_time,payload_json FROM evaluation_activities WHERE link_code=?').get(linkCode)
    return row && canAcceptScore({...parseJson(row.payload_json),...row}) ? {name:row.name} : null
  }

  openVerifyEntry({linkCode,verifyCode}) {
    return transaction(this.database,() => {
      const evaluation = this.database.prepare('SELECT e.*,t.name AS team_name FROM evaluation_activities e JOIN teams t ON t.id=e.team_id WHERE e.link_code=?').get(linkCode)
      if (!evaluation) return null
      const codeHash = verificationDigest(this.storage,evaluation.id,String(verifyCode || '').trim())
      const candidate = this.database.prepare('SELECT * FROM verification_codes WHERE evaluation_id=? AND code_hash=?').get(evaluation.id,codeHash)
      if (!candidate || this.database.prepare('SELECT 1 FROM timed_invites WHERE verification_code_id=?').get(candidate.id)) return null
      const payload = parseJson(candidate.payload_json)
      if (accessStatus({...payload,status:candidate.status}) !== 'enabled') return {kind:'disabled'}
      if (!canAcceptScore({...parseJson(evaluation.payload_json),...evaluation})) return {kind:'ended'}
      this.removeInactivePending(candidate.id)
      const progress = this.findProgress({evaluationId:evaluation.id,verifyId:candidate.id})
      if (!progress?.expected) return {kind:'no-tasks'}
      if (!progress.remaining) return {kind:'completed'}
      const now = new Date().toISOString()
      const updated = progressState({...payload,firstUsedAt:payload.firstUsedAt || now,lastUsedAt:now},progress.expected,progress.submitted)
      this.database.prepare('UPDATE verification_codes SET status=?,payload_json=? WHERE id=?').run(updated.status,json(updated),candidate.id)
      this.database.prepare('UPDATE app_state SET updated_at=? WHERE singleton=1').run(now)
      return {kind:'ready',evaluationId:evaluation.id,evaluationName:evaluation.name,teamName:evaluation.team_name,verifyId:candidate.id,evaluatorHash:payload.evaluatorHash,remaining:progress.remaining}
    })
  }

  assertMutable(context) {
    if (!canGenerateInvitation({...context.payload,...context.row})) throw appError('活动已关闭或停用，不能修改邀请或任务',409,'EVALUATION_READ_ONLY')
  }

  removeInactivePending(verifyId) {
    // Never let the first deactivated target prevent all later targets from being evaluated.
    const removed = this.database.prepare(`DELETE FROM evaluation_tasks WHERE verification_code_id=? AND status='pending' AND (
      (target_type='employee' AND NOT EXISTS(SELECT 1 FROM employees e WHERE e.id=evaluation_tasks.target_id AND e.status='active')) OR
      (target_type='team' AND NOT EXISTS(SELECT 1 FROM teams t WHERE t.id=evaluation_tasks.target_id AND t.status='active'))
    )`).run(verifyId)
    if (removed.changes) this.syncProgress(verifyId)
    return Number(removed.changes || 0)
  }

  syncProgress(verifyId) {
    const row = this.database.prepare('SELECT * FROM verification_codes WHERE id=?').get(verifyId)
    if (!row) return null
    const counts = this.database.prepare("SELECT COUNT(*) AS expected,SUM(status='submitted') AS submitted FROM evaluation_tasks WHERE verification_code_id=?").get(verifyId)
    const verify = progressState({...parseJson(row.payload_json),status:row.status},Number(counts.expected || 0),Number(counts.submitted || 0))
    this.database.prepare('UPDATE verification_codes SET status=?,payload_json=? WHERE id=?').run(verify.status,json(verify),verifyId)
    if (verify.progressStatus === 'completed') this.database.prepare("UPDATE timed_invites SET status='completed',payload_json=json_set(payload_json,'$.status','completed','$.completedAt',?) WHERE verification_code_id=? AND status NOT IN ('revoked','expired')").run(verify.completedAt,verifyId)
    return verify
  }

  findUser(userId) {
    const row = this.database.prepare('SELECT id, username, role, status, department_id, team_id, employee_id, payload_json FROM users WHERE id = ?').get(userId)
    if (!row) return null
    return {
      ...parseJson(row.payload_json), id:row.id, username:row.username, role:row.role, status:row.status,
      departmentId:row.department_id || '', teamId:row.team_id || '', employeeId:row.employee_id || ''
    }
  }

  evaluationContext(evaluationId, session) {
    const row = this.database.prepare('SELECT id, name, status, team_id, department_id, start_time, end_time, payload_json FROM evaluation_activities WHERE id = ?').get(evaluationId)
    if (!row || session.role === 'member' || (session.role === 'team_leader' && session.teamId !== row.team_id) || (session.role === 'leader' && session.departmentId !== row.department_id)) throw appError('评价活动不存在或无权操作',404,'NOT_FOUND')
    if (session.role !== 'admin' && session.role !== 'team_leader') throw appError('当前账号没有此操作权限',403,'FORBIDDEN')
    const payload = parseJson(row.payload_json)
    const targetRows = this.database.prepare('SELECT target_type,target_id FROM evaluation_targets WHERE evaluation_id = ? ORDER BY list_order').all(evaluationId)
    return {row,payload,targetType:targetRows[0]?.target_type || payload.targetType || 'employee',targetIds:targetRows.map((target) => target.target_id)}
  }

  activeTargets(context) {
    return context.targetType === 'team'
      ? this.database.prepare(`SELECT t.id,t.name FROM teams t JOIN evaluation_targets et ON et.target_id=t.id AND et.target_type='team' WHERE et.evaluation_id=? AND t.status='active' ORDER BY et.list_order`).all(context.row.id)
      : this.database.prepare(`SELECT e.id,e.name,e.team_id FROM employees e JOIN evaluation_targets et ON et.target_id=e.id AND et.target_type='employee' WHERE et.evaluation_id=? AND e.status='active' ORDER BY et.list_order`).all(context.row.id)
  }

  createVerifyRecords(evaluationId, session, { participantEmployeeIds = [], count = 0, timed = false } = {}) {
    if (!Array.isArray(participantEmployeeIds) || participantEmployeeIds.length > 100 || (!participantEmployeeIds.length && (!Number.isInteger(count) || count < 1 || count > 100))) throw appError('每次只能生成 1 至 100 个邀请码')
    const context = this.evaluationContext(evaluationId,session)
    this.assertMutable(context)
    const targets = this.activeTargets(context)
    if (!targets.length) throw appError('评价对象不能为空')
    const employees = participantEmployeeIds.length
      ? this.database.prepare(`SELECT id,name,team_id FROM employees WHERE id IN (${participantEmployeeIds.map(() => '?').join(',')}) AND status='active' AND team_id=?`).all(...participantEmployeeIds,context.row.team_id)
      : []
    if (participantEmployeeIds.length && employees.length !== new Set(participantEmployeeIds).size) throw appError('所选成员不存在或无效')
    const participants = participantEmployeeIds.length ? employees : Array.from({length:count},() => null)
    if (!participants.length || participants.length > 100) throw appError('每次只能生成 1 至 100 个邀请码')
    const existingTaskCount = Number(this.database.prepare('SELECT COUNT(*) AS value FROM evaluation_tasks WHERE evaluation_id=?').get(evaluationId).value)
    if (existingTaskCount+participants.length*targets.length > 20000) throw appError('单个活动最多 20000 个任务，请缩小评价范围',400,'TASK_LIMIT_EXCEEDED')
    const evaluation = {...context.payload,id:context.row.id,targetType:context.targetType,excludeSelf:Boolean(context.payload.excludeSelf)}
    const existingParticipants = new Set(this.database.prepare('SELECT participant_employee_id FROM verification_codes WHERE evaluation_id = ? AND participant_employee_id IS NOT NULL').all(evaluationId).map((row) => row.participant_employee_id))
    if (participantEmployeeIds.some((id) => existingParticipants.has(id))) throw appError('所选成员在该活动中已绑定邀请码')
    const created = []
    const usedFingerprints = new Set(this.database.prepare('SELECT code_fingerprint FROM verification_codes').all().map((row) => row.code_fingerprint))
    for (const participant of participants) {
      const taskTargets = targets.filter((target) => !(evaluation.targetType === 'employee' && evaluation.excludeSelf && participant?.id && target.id === participant.id))
      if (participant && !taskTargets.length) throw appError(`${participant.name}没有可评价对象，请调整评价范围或关闭“排除自评”`)
      let code, credentials
      for (let attempt = 0; attempt < 10000; attempt++) {
        code = String(randomInt(1000000)).padStart(6,'0')
        credentials = verificationCredentials(this.storage,evaluationId,code)
        if (!usedFingerprints.has(credentials.codeFingerprint)) break
        if (attempt === 9999) throw appError('邀请码空间不足，请清理过期的无评分邀请',409,'CODE_SPACE_EXHAUSTED')
      }
      usedFingerprints.add(credentials.codeFingerprint)
      const {codeHash,codeFingerprint:fingerprint,evaluatorHash,credentialVersion} = credentials
      const verifyId = randomId('verify')
      const createdAt = new Date().toISOString()
      const verify = {id:verifyId,evaluationCodeId:evaluationId,credentialVersion,accessStatus:'enabled',progressStatus:'unused',sessionVersion:0,codeHash,codeFingerprint:fingerprint,codeMask:`****${code.slice(-2)}`,suffix:code.slice(-2),evaluatorHash,participantEmployeeId:participant?.id || '',expected:taskTargets.length,submitted:0,remaining:taskTargets.length,status:'unused',firstUsedAt:null,lastUsedAt:null,completedAt:null,createdAt}
      const tasks = taskTargets.map((target) => ({id:randomId('task'),evaluationCodeId:evaluationId,verifyCodeId:verifyId,evaluatorHash,...(evaluation.targetType === 'team' ? {targetType:'team',targetId:target.id,targetTeamId:target.id} : {targetType:'employee',targetId:target.id,targetEmployeeId:target.id}),status:'pending',submittedAt:null}))
      created.push({verify,tasks,code,employeeId:participant?.id || '',employeeName:participant?.name || ''})
    }
    return transaction(this.database,() => {
      const verifyOrder = Number(this.database.prepare('SELECT COALESCE(MAX(list_order) + 1, 0) AS value FROM verification_codes').get().value)
      const taskOrder = Number(this.database.prepare('SELECT COALESCE(MAX(list_order) + 1, 0) AS value FROM evaluation_tasks').get().value)
      let participantOrder = Number(this.database.prepare('SELECT COALESCE(MAX(list_order) + 1, 0) AS value FROM evaluation_participants WHERE evaluation_id=?').get(evaluationId).value)
      const verifyInsert = this.database.prepare('INSERT INTO verification_codes (id,evaluation_id,participant_employee_id,code_hash,code_fingerprint,status,payload_json,list_order) VALUES (?,?,?,?,?,?,?,?)')
      const taskInsert = this.database.prepare('INSERT INTO evaluation_tasks (id,evaluation_id,verification_code_id,target_type,target_id,status,payload_json,list_order) VALUES (?,?,?,?,?,?,?,?)')
      const participantInsert = this.database.prepare('INSERT OR IGNORE INTO evaluation_participants (evaluation_id,employee_id,list_order) VALUES (?,?,?)')
      const inviteInsert = timed ? this.database.prepare('INSERT INTO timed_invites (id,evaluation_id,verification_code_id,link_code,status,expires_at,payload_json,list_order) VALUES (?,?,?,?,?,?,?,?)') : null
      let verifyIndex = 0
      let taskIndex = 0
      for (const item of created) {
        verifyInsert.run(item.verify.id,evaluationId,item.verify.participantEmployeeId || null,item.verify.codeHash,item.verify.codeFingerprint,item.verify.status,json(item.verify),verifyOrder + verifyIndex++)
        if (item.employeeId) {
          const inserted = participantInsert.run(evaluationId,item.employeeId,participantOrder)
          if (Number(inserted.changes || 0) > 0) participantOrder++
        }
        for (const task of item.tasks) taskInsert.run(task.id,evaluationId,item.verify.id,task.targetType,task.targetId,task.status,json(task),taskOrder + taskIndex++)
        if (timed) {
          const {linkCode,linkDigest} = timedCredential(this.storage)
          const invite = {id:randomId('timed'),linkDigest,credentialVersion:CREDENTIAL_VERSION,evaluationCodeId:evaluationId,verifyCodeId:item.verify.id,status:'unused',createdAt:new Date().toISOString(),firstOpenedAt:null,expiresAt:null,completedAt:null}
          const inviteOrder = Number(this.database.prepare('SELECT COALESCE(MAX(list_order)+1,0) AS value FROM timed_invites').get().value)
          inviteInsert.run(invite.id,evaluationId,item.verify.id,linkDigest,'unused',null,json(invite),inviteOrder)
          item.invite = {...invite,linkCode}
        }
      }
      this.database.prepare('UPDATE app_state SET updated_at = ? WHERE singleton = 1').run(new Date().toISOString())
      appendAuditRecord(this.database,timed ? 'timed-invite.create' : 'verify-code.generate',{evaluationId,count:created.length,taskCount:taskIndex},session)
      return {created,targets:targets.length}
    })
  }

  generateVerifyCodes(evaluationId, session, input) {
    const participantEmployeeIds = Array.isArray(input.participantEmployeeIds) ? [...new Set(input.participantEmployeeIds.map(String).filter(Boolean))] : []
    const count = participantEmployeeIds.length ? 0 : Number(input.count ?? 1)
    if (!participantEmployeeIds.length && (!Number.isInteger(count) || count < 1 || count > 100)) throw appError('生成数量必须是 1 至 100 的整数')
    const generated = this.createVerifyRecords(evaluationId,session,{participantEmployeeIds,count})
    return {codes:generated.created.map((item) => ({id:item.verify.id,code:item.code,employeeId:item.employeeId,employeeName:item.employeeName})),taskCount:generated.created.reduce((sum,item) => sum + item.tasks.length,0),targetCount:generated.targets}
  }

  generateTimedInvite(evaluationId, session) {
    const generated = this.createVerifyRecords(evaluationId,session,{count:1,timed:true})
    const item = generated.created[0]
    return {id:item.invite.id,linkCode:item.invite.linkCode,evaluationCodeId:evaluationId,activityName:this.database.prepare('SELECT name FROM evaluation_activities WHERE id=?').get(evaluationId).name,taskCount:item.tasks.length,targetCount:generated.targets}
  }

  generateTasks(evaluationId, session) {
    const context = this.evaluationContext(evaluationId,session)
    this.assertMutable(context)
    const targets = this.activeTargets(context)
    const verifies = this.database.prepare('SELECT id,status,participant_employee_id,payload_json FROM verification_codes WHERE evaluation_id = ? ORDER BY list_order').all(evaluationId)
    if (verifies.length*targets.length > 20000) throw appError('单个活动最多 20000 个任务',400,'TASK_LIMIT_EXCEEDED')
    let created = 0
    let removed = 0
    return transaction(this.database,() => {
      let nextOrder = Number(this.database.prepare('SELECT COALESCE(MAX(list_order) + 1, 0) AS value FROM evaluation_tasks').get().value)
      for (const verify of verifies) {
        const verifyPayload = parseJson(verify.payload_json)
        const desired = targets.filter((target) => !(context.targetType === 'employee' && context.payload.excludeSelf && verify.participant_employee_id && target.id === verify.participant_employee_id))
        const existing = this.database.prepare('SELECT id,target_type,target_id,status FROM evaluation_tasks WHERE verification_code_id = ?').all(verify.id)
        const desiredKeys = new Set(desired.map((target) => `${context.targetType}:${target.id}`))
        for (const task of existing) {
          if (!desiredKeys.has(`${task.target_type}:${task.target_id}`) && task.status !== 'submitted') {
            this.database.prepare('DELETE FROM evaluation_tasks WHERE id = ?').run(task.id)
            removed++
          }
        }
        const current = new Set(this.database.prepare('SELECT target_type,target_id FROM evaluation_tasks WHERE verification_code_id = ?').all(verify.id).map((task) => `${task.target_type}:${task.target_id}`))
        const insert = this.database.prepare('INSERT INTO evaluation_tasks (id,evaluation_id,verification_code_id,target_type,target_id,status,payload_json,list_order) VALUES (?,?,?,?,?,?,?,?)')
        for (const target of desired) {
          const key = `${context.targetType}:${target.id}`
          if (current.has(key)) continue
          const task = {id:randomId('task'),evaluationCodeId:evaluationId,verifyCodeId:verify.id,evaluatorHash:verifyPayload.evaluatorHash,...(context.targetType === 'team' ? {targetType:'team',targetId:target.id,targetTeamId:target.id} : {targetType:'employee',targetId:target.id,targetEmployeeId:target.id}),status:'pending',submittedAt:null}
          insert.run(task.id,evaluationId,verify.id,task.targetType,task.targetId,'pending',json(task),nextOrder++)
          created++
        }
        this.syncProgress(verify.id)
      }
      this.database.prepare('UPDATE app_state SET updated_at = ? WHERE singleton = 1').run(new Date().toISOString())
      appendAuditRecord(this.database,'tasks.synchronize',{evaluationId,created,removed},session)
      return {created,removed}
    })
  }

  deleteVerifyCode(verifyId, session) {
    const row = this.database.prepare('SELECT v.id,v.evaluation_id,v.payload_json,e.status,e.team_id,e.department_id FROM verification_codes v JOIN evaluation_activities e ON e.id=v.evaluation_id WHERE v.id=?').get(verifyId)
    if (!row) throw appError('邀请码不存在或无权删除',404,'NOT_FOUND')
    if (session.role !== 'admin' && !(session.role === 'team_leader' && session.teamId === row.team_id)) throw appError('邀请码不存在或无权删除',404,'NOT_FOUND')
    if (row.status === 'archived') throw appError('已归档活动为只读状态',409,'EVALUATION_ARCHIVED')
    if (this.database.prepare("SELECT 1 FROM evaluation_tasks WHERE verification_code_id=? AND status='submitted' LIMIT 1").get(verifyId)) throw appError('该邀请码已有提交记录，不能删除',409)
    return transaction(this.database,() => {
      this.database.prepare('DELETE FROM verification_codes WHERE id=?').run(verifyId)
      appendAuditRecord(this.database,'verify-code.delete',{evaluationId:row.evaluation_id,verifyId},session)
      this.database.prepare('UPDATE app_state SET updated_at=? WHERE singleton=1').run(new Date().toISOString())
      return {deleted:true}
    })
  }

  deleteTask(taskId, session) {
    const row = this.database.prepare('SELECT t.id,t.status,t.verification_code_id,e.id AS evaluation_id,e.status AS evaluation_status,e.team_id,e.department_id FROM evaluation_tasks t JOIN evaluation_activities e ON e.id=t.evaluation_id WHERE t.id=?').get(taskId)
    if (!row || (session.role !== 'admin' && !(session.role === 'team_leader' && session.teamId === row.team_id))) throw appError('任务不存在或无权删除',404,'NOT_FOUND')
    this.assertMutable(this.evaluationContext(row.evaluation_id,session))
    if (row.status === 'submitted' || this.database.prepare('SELECT 1 FROM scores WHERE task_id=?').get(taskId)) throw appError('已提交任务不能删除',409)
    return transaction(this.database,() => {
      this.database.prepare('DELETE FROM evaluation_tasks WHERE id=?').run(taskId)
      appendAuditRecord(this.database,'task.delete',{evaluationId:row.evaluation_id,taskId},session)
      this.syncProgress(row.verification_code_id)
      this.database.prepare('UPDATE app_state SET updated_at=? WHERE singleton=1').run(new Date().toISOString())
      return {deleted:true}
    })
  }

  visibleEvaluations(session) {
    if (!['admin','team_leader','leader'].includes(session.role)) throw appError('无权访问',403,'FORBIDDEN')
    const scope = session.role === 'admin' ? '' : session.role === 'team_leader' ? ' AND e.team_id = ?' : ' AND e.department_id = ?'
    const scopeValue = session.role === 'team_leader' ? session.teamId : session.departmentId
    return this.database.prepare(`SELECT e.id,e.name,e.status,e.start_time,e.end_time,e.team_id,t.name AS team_name
      FROM evaluation_activities e JOIN teams t ON t.id=e.team_id WHERE 1=1${scope} ORDER BY e.list_order,e.id`).all(...(scope ? [scopeValue] : []))
  }

  listContext(session,evaluationId,options = {}) {
    const evaluations = this.visibleEvaluations(session)
    if (evaluationId && !evaluations.some((row) => row.id === evaluationId)) throw appError('评价活动不存在',404,'NOT_FOUND')
    const ids = evaluationId ? [evaluationId] : evaluations.map((row) => row.id)
    const limit = Math.min(200,Math.max(1,Number.isInteger(Number(options.limit)) ? Number(options.limit) : 20))
    const offset = Math.max(0,Number.isInteger(Number(options.offset)) ? Number(options.offset) : 0)
    return {ids,placeholders:ids.map(() => '?').join(','),limit,offset,activities:evaluations.map((row) => ({id:row.id,name:row.name,status:activityStatus(row),teamId:row.team_id,teamName:row.team_name || ''})),canWrite:['admin','team_leader'].includes(session.role)}
  }

  listAdminTasks(session,evaluationId = '',options = {}) {
    const context = this.listContext(session,evaluationId,options)
    const {ids,placeholders,limit,offset,activities,canWrite} = context
    if (!ids.length) return {items:[],total:0,limit,offset,activities,canWrite}
    const total = Number(this.database.prepare(`SELECT COUNT(*) AS value FROM evaluation_tasks WHERE evaluation_id IN (${placeholders})`).get(...ids).value)
    const rows = this.database.prepare(`SELECT t.id,t.evaluation_id,t.target_type,t.target_id,t.status,
      v.payload_json AS verify_payload,e.name AS activity_name,tm.name AS team_name,
      emp.name AS employee_name,json_extract(emp.payload_json,'$.position') AS employee_position,
      teamp.name AS target_team_name,participant.name AS participant_name
      FROM evaluation_tasks t JOIN verification_codes v ON v.id=t.verification_code_id
      JOIN evaluation_activities e ON e.id=t.evaluation_id LEFT JOIN teams tm ON tm.id=e.team_id
      LEFT JOIN employees emp ON t.target_type='employee' AND emp.id=t.target_id
      LEFT JOIN teams teamp ON t.target_type='team' AND teamp.id=t.target_id
      LEFT JOIN employees participant ON participant.id=v.participant_employee_id
      WHERE t.evaluation_id IN (${placeholders}) ORDER BY t.list_order,t.id LIMIT ? OFFSET ?`).all(...ids,limit,offset)
    const items = rows.map((row) => ({id:row.id,evaluationCodeId:row.evaluation_id,targetType:row.target_type,targetId:row.target_id,status:row.status,
      activityName:row.activity_name,verifyCode:parseJson(row.verify_payload).codeMask || '******',participantName:row.participant_name || '未绑定成员',
      targetName:row.target_type === 'team' ? row.target_team_name : row.employee_name,teamName:row.team_name || '',scopeName:row.team_name || '',position:row.employee_position || ''}))
    return {items,total,limit,offset,activities,canWrite}
  }

  listVerifyCodes(session,evaluationId = '',options = {}) {
    const {ids,placeholders,limit,offset,activities,canWrite} = this.listContext(session,evaluationId,options)
    if (!ids.length) return {items:[],total:0,limit,offset,activities,canWrite}
    const total = Number(this.database.prepare(`SELECT COUNT(*) AS value FROM verification_codes WHERE evaluation_id IN (${placeholders})`).get(...ids).value)
    const rows = this.database.prepare(`WITH progress AS (SELECT verification_code_id,COUNT(*) AS expected,SUM(status='submitted') AS submitted FROM evaluation_tasks WHERE evaluation_id IN (${placeholders}) GROUP BY verification_code_id)
      SELECT v.id,v.evaluation_id,v.status,v.payload_json,e.name AS activity_name,t.name AS team_name,
      participant.name AS participant_name,COALESCE(p.expected,0) AS expected,COALESCE(p.submitted,0) AS submitted
      FROM verification_codes v JOIN evaluation_activities e ON e.id=v.evaluation_id LEFT JOIN teams t ON t.id=e.team_id
      LEFT JOIN employees participant ON participant.id=v.participant_employee_id LEFT JOIN progress p ON p.verification_code_id=v.id
      WHERE v.evaluation_id IN (${placeholders}) ORDER BY v.list_order,v.id LIMIT ? OFFSET ?`).all(...ids,...ids,limit,offset)
    const labels = {completed:'已完成',in_progress:'进行中',unused:'未使用',no_tasks:'无任务',locked:'已锁定',disabled:'已停用'}
    const items = rows.map((row) => {
      const verify = progressState({...parseJson(row.payload_json),status:row.status},Number(row.expected),Number(row.submitted))
      return {id:row.id,evaluationCodeId:row.evaluation_id,code:verify.codeMask || '******',activityName:row.activity_name,teamName:row.team_name || '',participantName:row.participant_name || '未绑定成员',expected:verify.expected,submitted:verify.submitted,remaining:verify.remaining,status:verify.status,accessStatus:verify.accessStatus,progressStatus:verify.progressStatus,statusLabel:labels[verify.status] || verify.status}
    })
    return {items,total,limit,offset,activities,canWrite}
  }

  listTimedInvites(session,evaluationId = '',options = {}) {
    const {ids,placeholders,limit,offset,activities,canWrite} = this.listContext(session,evaluationId,options)
    if (!ids.length) return {items:[],total:0,limit,offset,activities,canWrite}
    const total = Number(this.database.prepare(`SELECT COUNT(*) AS value FROM timed_invites WHERE evaluation_id IN (${placeholders})`).get(...ids).value)
    const rows = this.database.prepare(`WITH progress AS (SELECT verification_code_id,COUNT(*) AS expected,SUM(status='submitted') AS submitted FROM evaluation_tasks WHERE evaluation_id IN (${placeholders}) GROUP BY verification_code_id)
      SELECT i.id,i.evaluation_id,i.status,i.expires_at,i.payload_json,e.name AS activity_name,t.name AS team_name,
        COALESCE(p.expected,0) AS expected,COALESCE(p.submitted,0) AS submitted
      FROM timed_invites i JOIN evaluation_activities e ON e.id=i.evaluation_id LEFT JOIN teams t ON t.id=e.team_id
      LEFT JOIN progress p ON p.verification_code_id=i.verification_code_id
      WHERE i.evaluation_id IN (${placeholders}) ORDER BY i.list_order DESC,i.id LIMIT ? OFFSET ?`).all(...ids,...ids,limit,offset)
    const labels = {completed:'已完成',expired:'已过期',in_progress:'评价中',unused:'未开始',revoked:'已撤销'}
    const items = rows.map((row) => {
      const invite = parseJson(row.payload_json),expected = Number(row.expected),submitted = Number(row.submitted)
      const status = row.status === 'revoked' ? 'revoked' : expected > 0 && submitted === expected ? 'completed' : row.status === 'expired' || row.expires_at && Date.parse(row.expires_at) <= Date.now() ? 'expired' : invite.firstOpenedAt ? 'in_progress' : 'unused'
      return {id:row.id,evaluationCodeId:row.evaluation_id,status,statusLabel:labels[status],expiresAt:row.expires_at,createdAt:invite.createdAt,totalTasks:expected,completedTasks:submitted,remainingTasks:Math.max(0,expected-submitted),allCompleted:expected > 0 && expected === submitted,activityName:row.activity_name,teamName:row.team_name || ''}
    })
    return {items,total,limit,offset,activities,canWrite}
  }

  setVerifyAccess(verifyId,session,nextAccess) {
    if (!['enabled','locked','disabled'].includes(nextAccess)) throw appError('邀请状态无效')
    return transaction(this.database,() => {
      const row = this.database.prepare('SELECT * FROM verification_codes WHERE id=?').get(verifyId)
      if (!row) throw appError('邀请码不存在',404,'NOT_FOUND')
      this.evaluationContext(row.evaluation_id,session)
      const payload = {...parseJson(row.payload_json),status:nextAccess === 'enabled' ? 'unused' : nextAccess,accessStatus:nextAccess,sessionVersion:Number(parseJson(row.payload_json).sessionVersion || 0)+1}
      this.database.prepare('UPDATE verification_codes SET status=?,payload_json=? WHERE id=?').run(payload.status,json(payload),verifyId)
      this.database.prepare('UPDATE evaluation_sessions SET revoked_at=? WHERE verification_code_id=? AND revoked_at IS NULL').run(new Date().toISOString(),verifyId)
      const verify = this.syncProgress(verifyId)
      appendAuditRecord(this.database,'verify-code.access',{verifyId,accessStatus:nextAccess},session)
      return {updated:true,accessStatus:verify.accessStatus,progressStatus:verify.progressStatus,status:verify.status}
    })
  }

  revokeTimedInvite(inviteId,session) {
    return transaction(this.database,() => {
      const row = this.database.prepare('SELECT * FROM timed_invites WHERE id=?').get(inviteId)
      if (!row) throw appError('时效邀请不存在',404,'NOT_FOUND')
      this.evaluationContext(row.evaluation_id,session)
      const at = new Date().toISOString()
      this.database.prepare("UPDATE timed_invites SET status='revoked',payload_json=json_set(payload_json,'$.status','revoked','$.revokedAt',?) WHERE id=?").run(at,inviteId)
      this.database.prepare('UPDATE evaluation_sessions SET revoked_at=? WHERE timed_invite_id=? AND revoked_at IS NULL').run(at,inviteId)
      appendAuditRecord(this.database,'timed-invite.revoke',{inviteId,evaluationId:row.evaluation_id},session)
      return {revoked:true}
    })
  }

  reissueTimedInvite(inviteId,session) {
    return transaction(this.database,() => {
      const row = this.database.prepare('SELECT * FROM timed_invites WHERE id=?').get(inviteId)
      if (!row) throw appError('时效邀请不存在',404,'NOT_FOUND')
      const context = this.evaluationContext(row.evaluation_id,session)
      this.assertMutable(context)
      const progress = this.findProgress({evaluationId:row.evaluation_id,verifyId:row.verification_code_id})
      if (!progress?.remaining) throw appError('已完成的邀请不能重新发放',409,'COMPLETED')
      const at = new Date().toISOString()
      this.database.prepare("UPDATE timed_invites SET status='revoked',payload_json=json_set(payload_json,'$.status','revoked','$.revokedAt',?) WHERE verification_code_id=? AND status!='revoked'").run(at,row.verification_code_id)
      this.database.prepare('UPDATE evaluation_sessions SET revoked_at=? WHERE verification_code_id=? AND revoked_at IS NULL').run(at,row.verification_code_id)
      const {linkCode,linkDigest} = timedCredential(this.storage)
      const invite = {id:randomId('timed'),linkDigest,evaluationCodeId:row.evaluation_id,verifyCodeId:row.verification_code_id,credentialVersion:CREDENTIAL_VERSION,status:'unused',createdAt:at,firstOpenedAt:null,expiresAt:null,completedAt:null}
      const order = Number(this.database.prepare('SELECT COALESCE(MAX(list_order)+1,0) AS value FROM timed_invites').get().value)
      this.database.prepare('INSERT INTO timed_invites(id,evaluation_id,verification_code_id,link_code,status,expires_at,payload_json,list_order) VALUES(?,?,?,?,?,?,?,?)').run(invite.id,row.evaluation_id,row.verification_code_id,linkDigest,'unused',null,json(invite),order)
      appendAuditRecord(this.database,'timed-invite.reissue',{previousInviteId:inviteId,inviteId:invite.id,evaluationId:row.evaluation_id},session)
      return {id:invite.id,linkCode,evaluationCodeId:row.evaluation_id,activityName:context.row.name,taskCount:progress.remaining,targetCount:context.targetIds.length}
    })
  }

  findProgress({evaluationId,verifyId,timedInviteId = ''}) {
    const verifyRow = this.database.prepare('SELECT id,status,payload_json FROM verification_codes WHERE id=? AND evaluation_id=?').get(verifyId,evaluationId)
    if (!verifyRow) return null
    const counts = this.database.prepare("SELECT COUNT(*) AS expected,SUM(status='submitted') AS submitted FROM evaluation_tasks WHERE verification_code_id=?").get(verifyId)
    const verify = progressState({...parseJson(verifyRow.payload_json),status:verifyRow.status},Number(counts.expected || 0),Number(counts.submitted || 0))
    const result = {expected:verify.expected,submitted:verify.submitted,remaining:verify.remaining,status:verify.status,accessStatus:verify.accessStatus,progressStatus:verify.progressStatus,timedInvite:null}
    if (timedInviteId) {
      const row = this.database.prepare('SELECT id,status,expires_at FROM timed_invites WHERE id=? AND evaluation_id=? AND verification_code_id=?').get(timedInviteId,evaluationId,verifyId)
      if (row) result.timedInvite = {id:row.id,status:row.status,expiresAt:row.expires_at}
    }
    return result
  }

  openTimedInvite({linkCode,claimSecret,lifetimeSeconds,now = new Date()}) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(String(linkCode || '')) || !/^[A-Za-z0-9_-]{43,128}$/.test(String(claimSecret || ''))) return {kind:'not-found'}
    return transaction(this.database,() => {
      const row = this.database.prepare(`SELECT i.id,i.evaluation_id,i.verification_code_id,i.status AS invite_status,i.expires_at,i.payload_json AS invite_payload,
        e.status AS evaluation_status,e.start_time,e.end_time,e.team_id,e.name,e.payload_json AS evaluation_payload,
        v.status AS verify_status,v.payload_json AS verify_payload,t.name AS team_name
        FROM timed_invites i JOIN evaluation_activities e ON e.id=i.evaluation_id JOIN verification_codes v ON v.id=i.verification_code_id
        LEFT JOIN teams t ON t.id=e.team_id WHERE i.link_code=?`).get(credentialDigest(this.storage,'timed-link',linkCode))
      if (!row || ['completed','expired','revoked'].includes(row.invite_status)) return {kind:'not-found'}
      const verify = {...parseJson(row.verify_payload),status:row.verify_status}
      if (accessStatus(verify) !== 'enabled') return {kind:'disabled'}
      const evaluation = {id:row.evaluation_id,name:row.name,status:row.evaluation_status,startTime:row.start_time,endTime:row.end_time,teamId:row.team_id,teamName:row.team_name || ''}
      if (!canAcceptScore({...parseJson(row.evaluation_payload),...evaluation},now.getTime())) return {kind:'ended'}
      const invite = parseJson(row.invite_payload)
      const claimHash = credentialDigest(this.storage,`timed-claim:${row.id}`,claimSecret)
      if (invite.claimHash && !matchesDigest(invite.claimHash,claimHash)) return {kind:'claimed'}
      this.removeInactivePending(row.verification_code_id)
      const progress = this.findProgress({evaluationId:row.evaluation_id,verifyId:row.verification_code_id})
      if (!progress?.remaining) return {kind:'completed'}
      const seconds = Number(lifetimeSeconds)
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) throw appError('时效会话配置无效',500,'SESSION_CONFIG_INVALID')
      const expiresAt = invite.expiresAt || row.expires_at || new Date(Math.min(now.getTime()+seconds*1000,Date.parse(row.end_time))).toISOString()
      if (Date.parse(expiresAt) <= now.getTime()) {
        this.database.prepare("UPDATE timed_invites SET status='expired',payload_json=json_set(payload_json,'$.status','expired') WHERE id=?").run(row.id)
        return {kind:'expired'}
      }
      const at = now.toISOString()
      const updated = {...invite,claimHash,firstOpenedAt:invite.firstOpenedAt || at,expiresAt,status:'active'}
      this.database.prepare('UPDATE timed_invites SET status=?,expires_at=?,payload_json=? WHERE id=?').run('active',expiresAt,json(updated),row.id)
      const nextVerify = progressState({...verify,firstUsedAt:verify.firstUsedAt || at,lastUsedAt:at},progress.expected,progress.submitted)
      this.database.prepare('UPDATE verification_codes SET status=?,payload_json=? WHERE id=?').run(nextVerify.status,json(nextVerify),row.verification_code_id)
      this.database.prepare('UPDATE app_state SET updated_at=? WHERE singleton=1').run(at)
      return {kind:'ready',evaluation,verifyId:row.verification_code_id,evaluatorHash:verify.evaluatorHash,inviteId:row.id,expiresAt,remaining:progress.remaining,expiresIn:Math.max(1,Math.floor((Date.parse(expiresAt)-now.getTime())/1000)),sessionSecret:credentialDigest(this.storage,`timed-session:${row.id}`,claimSecret)}
    })
  }

  findCurrentTask({ evaluationId, verifyId, timedInviteId = '' }) {
    const evaluationRow = this.database.prepare(`
      SELECT id, team_id, status, start_time, end_time, payload_json
      FROM evaluation_activities WHERE id = ?
    `).get(evaluationId)
    const verifyRow = this.database.prepare(`
      SELECT id, status, payload_json FROM verification_codes
      WHERE id = ? AND evaluation_id = ?
    `).get(verifyId, evaluationId)
    if (!evaluationRow || !verifyRow) return null

    transaction(this.database,() => this.removeInactivePending(verifyId))
    const progress = this.findProgress({evaluationId,verifyId,timedInviteId})
    if (!progress) return null
    const { expected, submitted, remaining } = progress

    const timedInvite = progress.timedInvite

    const taskRow = this.database.prepare(`
      SELECT id, evaluation_id, verification_code_id, target_type, target_id, status, payload_json
      FROM evaluation_tasks
      WHERE evaluation_id = ? AND verification_code_id = ? AND status = 'pending'
      ORDER BY list_order LIMIT 1
    `).get(evaluationId, verifyId)
    const evaluation = {
      ...parseJson(evaluationRow.payload_json), id:evaluationRow.id, teamId:evaluationRow.team_id,
      status:evaluationRow.status, startTime:evaluationRow.start_time, endTime:evaluationRow.end_time
    }
    const rules = this.database.prepare(`
      SELECT payload_json FROM evaluation_rules WHERE evaluation_id = ? ORDER BY list_order
    `).all(evaluationId).map((row) => parseJson(row.payload_json))
    const team = this.database.prepare('SELECT id, name, department_id, payload_json FROM teams WHERE id = ?').get(evaluationRow.team_id)
    evaluation.name ||= parseJson(evaluationRow.payload_json).name || ''
    const evaluationView = {
      id:evaluation.id, name:evaluation.name, teamName:team?.name || '',
      status:evaluation.status, startTime:evaluation.startTime, endTime:evaluation.endTime, rounding:evaluation.rounding,scoringVersion:evaluation.scoringVersion,ruleVersion:Number(evaluation.ruleVersion || 1)
    }
    if (!taskRow) return { evaluation:evaluationView, rules, timedInvite, remaining, expected, submitted, task:null }

    const task = {
      ...parseJson(taskRow.payload_json), id:taskRow.id, evaluationCodeId:taskRow.evaluation_id,
      verifyCodeId:taskRow.verification_code_id, targetType:taskRow.target_type, targetId:taskRow.target_id,
      status:taskRow.status
    }
    if (taskRow.target_type === 'team') {
      const targetRow = this.database.prepare(`
        SELECT t.id, t.name, t.department_id, t.payload_json, d.name AS department_name
        FROM teams t JOIN departments d ON d.id = t.department_id WHERE t.id = ? AND t.status = 'active'
      `).get(taskRow.target_id)
      if (!targetRow) return { evaluation:evaluationView, rules, timedInvite, remaining, expected, submitted, task:null }
      const memberCount = this.database.prepare("SELECT COUNT(*) AS value FROM employees WHERE team_id = ? AND status = 'active'").get(targetRow.id).value
      task.target = {
        name:targetRow.name,id:targetRow.id,targetType:'team',targetId:targetRow.id,
        targetTeamId:targetRow.id, teamName:targetRow.name, departmentName:targetRow.department_name,
        memberCount:Number(memberCount || 0)
      }
    } else {
      const targetRow = this.database.prepare(`
        SELECT e.id, e.department_id, e.team_id, e.status, e.payload_json,
          d.name AS department_name, t.name AS team_name
        FROM employees e JOIN departments d ON d.id = e.department_id JOIN teams t ON t.id = e.team_id
        WHERE e.id = ? AND e.status = 'active'
      `).get(taskRow.target_id)
      if (!targetRow) return { evaluation:evaluationView, rules, timedInvite, remaining, expected, submitted, task:null }
      const tagIds = this.database.prepare('SELECT tag_id FROM employee_tags WHERE employee_id = ? ORDER BY list_order').all(targetRow.id).map((row) => row.tag_id)
      const tags = tagIds.length
        ? this.database.prepare(`SELECT payload_json FROM member_tags WHERE id IN (${tagIds.map(() => '?').join(',')})`).all(...tagIds).map((row) => { const tag = parseJson(row.payload_json); return {id:tag.id,name:tag.name,color:tag.color} })
        : []
      task.target = {
        name:parseJson(targetRow.payload_json).name || '',position:parseJson(targetRow.payload_json).position || '',gender:parseJson(targetRow.payload_json).gender || 'unknown',id:targetRow.id,departmentId:targetRow.department_id,teamId:targetRow.team_id,
        status:targetRow.status, targetType:'employee', targetId:targetRow.id, targetEmployeeId:targetRow.id,
        departmentName:targetRow.department_name, teamName:targetRow.team_name, tagIds, tags
      }
    }
    return { evaluation:evaluationView, rules, timedInvite, remaining, expected, submitted, task }
  }
}
