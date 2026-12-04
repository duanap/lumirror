import { randomBytes } from 'node:crypto'
import { SqliteScoreRepository } from './score-repository.mjs'
import { appendAuditRecord } from './audit-repository.mjs'
import { transaction, touch } from './common.mjs'
import { getActivityPhase, hasPublication, canArchive, assertDateRange, assertWithinPeriod } from '../../domain/evaluation/lifecycle.mjs'
import { prepareScoreRules } from '../../domain/score-rules.mjs'
import { rulesSignature } from '../../domain/evaluation/rules-signature.mjs'
import { ROUNDING_MODES, CURRENT_SCORING_VERSION } from '../../../shared/scoring.mjs'
import { verificationCredentials, credentialDigest } from '../../security/credentials.mjs'
import { createHash } from 'node:crypto'

const json = (value) => JSON.stringify(value ?? null)
const parseJson = (value) => value === null || value === undefined || value === '' ? {} : JSON.parse(value)
const appError = (message, status = 400, code = 'BAD_REQUEST') => Object.assign(new Error(message), { status, code })
const now = () => new Date().toISOString()
const randomId = (prefix) => `${prefix}_${randomBytes(8).toString('hex')}`
const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const DEFAULT_RULES = [
  {id:'ability',name:'工作能力',min:60,max:99,weight:100,operation:'add',enabled:true},
  {id:'attitude',name:'工作态度',min:60,max:99,weight:100,operation:'add',enabled:true},
  {id:'collaboration',name:'协作能力',min:60,max:99,weight:100,operation:'add',enabled:true}
]

export class SqliteEvaluationRepository {
  constructor(storage) {
    if (!storage?.database) throw new Error('SqliteEvaluationRepository requires relational storage')
    this.storage = storage
    this.database = storage.database
    this.scoreRepository = new SqliteScoreRepository(storage)
  }

  findUser(userId) {
    return this.scoreRepository.findUser(userId)
  }

  canAccess(row, session) {
    if (!row || session.role === 'member') return false
    if (session.role === 'admin') return true
    if (session.role === 'team_leader') return row.team_id === session.teamId
    if (session.role === 'leader') return row.department_id === session.departmentId
    return false
  }

  canWrite(row, session) {
    return session.role === 'admin' || (session.role === 'team_leader' && row?.team_id === session.teamId)
  }

  list(session) {
    const rows = this.scoreRepository.visibleEvaluationRows(session)
    return {
      items:rows.map((row) => {
        const view = this.scoreRepository.evaluationView(row)
        return {...view,status:this.activityStatus(view)}
      }).sort((a,b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))),
      canWrite:session.role === 'admin' || session.role === 'team_leader'
    }
  }

  activityStatus(evaluation) {
    return getActivityPhase(evaluation)
  }

  update(evaluationId, input, session) {
    transaction(this.database,() => {
      const row = this.database.prepare('SELECT * FROM evaluation_activities WHERE id = ?').get(evaluationId)
      if (!this.canAccess(row,session) || !this.canWrite(row,session)) throw appError('评价活动不存在或无权编辑',404,'NOT_FOUND')
      const previous = {...parseJson(row.payload_json),status:row.status,startTime:row.start_time,endTime:row.end_time}
      const requestedStatus = input.status
      const statusOnly = Object.keys(input).every((key) => key === 'status')
      if (requestedStatus !== undefined && !['active','disabled','archived'].includes(requestedStatus)) throw appError('活动状态无效；终止活动需使用终止操作')
      if (requestedStatus === 'archived' && !statusOnly) throw appError('归档活动时不能同时修改其他字段')
      if (hasPublication(previous) && !(requestedStatus === 'archived' && statusOnly)) throw appError('已发布的历史结果已冻结，只能归档或撤回展示',409,'EVALUATION_PUBLISHED')
      if ((row.status === 'terminated' || previous.terminatedAt) && !(requestedStatus === 'archived' && statusOnly)) throw appError('已终止活动不能重新开放',409,'EVALUATION_TERMINATED')
      if (row.status === 'archived' && !(requestedStatus === 'active' && statusOnly)) throw appError('已归档活动为只读状态',409,'EVALUATION_ARCHIVED')
      if (requestedStatus === 'archived' && !canArchive(previous)) throw appError('只有已经结束或终止的评价活动可以归档',409,'EVALUATION_NOT_ENDED')
      if (['ended','terminated','archived'].includes(getActivityPhase(previous)) && (input.startTime !== undefined || input.endTime !== undefined)) throw appError('已经结束的活动不能调整时间或重新开放',409,'EVALUATION_CLOSED')
      if (input.minSampleSize !== undefined && input.minSampleSize !== (previous.minSampleSize ?? 3)) throw appError('活动的匿名样本阈值已固定',409,'PRIVACY_POLICY_FROZEN')
      const period = this.database.prepare('SELECT status,start_time,end_time FROM review_periods WHERE id=?').get(row.period_id)
      if (!period) throw appError('评价周期不存在',409,'PERIOD_NOT_FOUND')
      const range = assertWithinPeriod(input.startTime ?? row.start_time,input.endTime ?? row.end_time,period)
      if (period.status === 'inactive' && requestedStatus === 'active' && Date.parse(range.endTime) > Date.now()) throw appError('所属周期已停用，不能启用活动',409,'PERIOD_INACTIVE')
      const name = String(input.name ?? row.name).trim()
      if (!name || name.length > 100) throw appError('评价活动名称需为 1-100 个字符')
      const next = {...previous,name,status:requestedStatus ?? row.status,...range,updatedAt:now()}
      this.database.prepare('UPDATE evaluation_activities SET name = ?, status = ?, start_time = ?, end_time = ?, payload_json = ? WHERE id = ?')
        .run(next.name,next.status,next.startTime,next.endTime,json(next),evaluationId)
      const action = next.status === 'archived' ? 'evaluation.archive' : row.status === 'archived' ? 'evaluation.unarchive' : 'evaluation.update'
      this.appendAudit(action,{evaluationId},session,next.updatedAt)
      touch(this.database,next.updatedAt)
    })
    const updated = this.database.prepare('SELECT e.id, e.code, e.link_code, e.name, e.period_id, e.department_id, e.team_id, e.status, e.start_time, e.end_time, e.payload_json, e.list_order, t.name AS team_name, d.name AS department_name, p.name AS period_name FROM evaluation_activities e JOIN teams t ON t.id = e.team_id JOIN departments d ON d.id = e.department_id LEFT JOIN review_periods p ON p.id = e.period_id WHERE e.id = ?').get(evaluationId)
    const view = this.scoreRepository.evaluationView(updated)
    return {...view,status:this.activityStatus(view),lifecycleStatus:view.status}
  }

  delete(evaluationId, session) {
    return transaction(this.database,() => {
      const row = this.database.prepare('SELECT * FROM evaluation_activities WHERE id = ?').get(evaluationId)
      if (!this.canAccess(row,session) || !this.canWrite(row,session)) throw appError('评价活动不存在或无权删除',404,'NOT_FOUND')
      if (this.database.prepare('SELECT 1 FROM scores WHERE evaluation_id=? LIMIT 1').get(evaluationId)) throw appError('已有评分的活动不能删除，请终止或归档',409,'EVALUATION_HAS_SCORES')
      if (row.status === 'archived') throw appError('已归档活动为只读状态，不能删除',409,'EVALUATION_ARCHIVED')
      if (hasPublication(parseJson(row.payload_json))) throw appError('已发布活动不能删除',409,'EVALUATION_PUBLISHED')
      this.database.prepare('DELETE FROM evaluation_activities WHERE id = ?').run(evaluationId)
      this.appendAudit('evaluation.delete',{evaluationId},session,now())
      touch(this.database)
      return {deleted:true}
    })
  }

  terminate(evaluationId, input, session) {
    return transaction(this.database,() => {
      const row = this.database.prepare('SELECT * FROM evaluation_activities WHERE id=?').get(evaluationId)
      if (!this.canAccess(row,session) || !this.canWrite(row,session)) throw appError('评价活动不存在或无权终止',404,'NOT_FOUND')
      const previous = parseJson(row.payload_json)
      if (hasPublication(previous) || ['terminated','archived'].includes(row.status)) throw appError('活动已关闭或发布',409,'EVALUATION_CLOSED')
      const reason = String(input.reason || '').trim()
      if (reason.length < 5 || reason.length > 500) throw appError('请填写 5-500 字的终止原因')
      const terminatedAt = now()
      const next = {...previous,status:'terminated',terminatedAt,terminationReason:reason,updatedAt:terminatedAt}
      this.database.prepare("UPDATE evaluation_activities SET status='terminated',payload_json=? WHERE id=?").run(json(next),evaluationId)
      this.appendAudit('evaluation.terminate',{evaluationId,reason},session,terminatedAt)
      touch(this.database,terminatedAt)
      return {id:evaluationId,status:'terminated',lifecycleStatus:'terminated',terminatedAt}
    })
  }

  createActivity(input, session) {
    if (session.role !== 'admin' && session.role !== 'team_leader') throw appError('当前账号没有此操作权限',403,'FORBIDDEN')
    const team = this.database.prepare('SELECT id, name, department_id, status FROM teams WHERE id = ?').get(input.teamId)
    if (!team || team.status === 'inactive' || (session.role === 'team_leader' && session.teamId !== team.id)) throw appError('请选择有权限管理的有效团队')
    const name = String(input.name || '').trim()
    const {startTime,endTime} = assertDateRange(input.startTime,input.endTime)
    if (!name || name.length > 100) throw appError('评价活动名称需为 1-100 个字符')
    const minSampleSize = input.minSampleSize ?? 3
    if (!Number.isInteger(minSampleSize) || minSampleSize < 3 || minSampleSize > 100) throw appError('匿名样本阈值需为 3-100 的整数')

    const visibleTeams = this.database.prepare(`
      SELECT id, department_id, name FROM teams WHERE status = 'active' AND (? = 'admin' OR (? = 'team_leader' AND id = ?) OR (? = 'leader' AND department_id = ?))
    `).all(session.role,session.role,session.teamId || '',session.role,session.departmentId || '')
    const visibleTeamIds = new Set(visibleTeams.map((row) => row.id))
    const visibleEmployees = this.database.prepare(`
      SELECT id, name, team_id, department_id, status FROM employees WHERE status = 'active'
    `).all().filter((row) => visibleTeamIds.has(row.team_id))
    const visibleEmployeeIds = new Set(visibleEmployees.map((row) => row.id))
    const teamEmployees = visibleEmployees.filter((row) => row.team_id === team.id)
    const teamEmployeeIds = new Set(teamEmployees.map((row) => row.id))
    const targetType = input.targetType === 'team' ? 'team' : 'employee'
    const targetMode = input.targetMode === 'selected' ? 'selected' : 'all'
    const requestedScope = ['team','department','custom'].includes(input.employeeTargetScope) ? input.employeeTargetScope : null
    const employeeTargetScope = requestedScope || (targetMode === 'selected' ? 'custom' : 'team')
    const targetTeamId = String(input.targetTeamId || team.id)
    const targetDepartmentId = String(input.targetDepartmentId || team.department_id)
    let targetEmployeeIds = []
    if (targetType === 'employee' && employeeTargetScope === 'team') {
      if (!visibleTeamIds.has(targetTeamId)) throw appError('请选择有权限访问的有效目标团队')
      targetEmployeeIds = visibleEmployees.filter((employee) => employee.team_id === targetTeamId).map((employee) => employee.id)
    } else if (targetType === 'employee' && employeeTargetScope === 'department') {
      const departmentTeams = new Set(visibleTeams.filter((item) => item.department_id === targetDepartmentId).map((item) => item.id))
      if (!departmentTeams.size) throw appError('请选择有权限访问的有效目标部门')
      targetEmployeeIds = visibleEmployees.filter((employee) => departmentTeams.has(employee.team_id)).map((employee) => employee.id)
    } else if (targetType === 'employee') {
      targetEmployeeIds = [...new Set((Array.isArray(input.targetEmployeeIds) ? input.targetEmployeeIds : []).map(String).filter((id) => visibleEmployeeIds.has(id)))]
      if (!requestedScope) targetEmployeeIds = targetEmployeeIds.filter((id) => teamEmployeeIds.has(id))
    }
    const targetTeamIds = targetType === 'team'
      ? (targetMode === 'selected' ? [...new Set((Array.isArray(input.targetTeamIds) ? input.targetTeamIds : []).map(String).filter((id) => visibleTeamIds.has(id)))] : [...visibleTeamIds])
      : []
    if (!(targetType === 'team' ? targetTeamIds : targetEmployeeIds).length) throw appError('至少选择 1 个评价对象')

    const participantMode = input.participantMode === 'selected' ? 'selected' : 'quantity'
    const participantEmployeeIds = participantMode === 'selected'
      ? [...new Set((Array.isArray(input.participantEmployeeIds) ? input.participantEmployeeIds : []).map(String).filter((id) => teamEmployeeIds.has(id)))]
      : []
    const participantCount = participantMode === 'selected' ? participantEmployeeIds.length : Number(input.participantCount)
    if (!Number.isInteger(participantCount) || participantCount < 1 || participantCount > 200) throw appError('邀请码数量必须是 1-200 的整数')

    const periodMode = input.periodMode === 'existing' ? 'existing' : 'new'
    let period = periodMode === 'existing' ? this.database.prepare('SELECT payload_json FROM review_periods WHERE id = ? AND status != ?').get(input.periodId,'inactive') : null
    if (periodMode === 'existing' && !period) throw appError('请选择有效的评价周期')
    period = period ? parseJson(period.payload_json) : null
    if (period && new Date(period.endTime).getTime() <= Date.now()) throw appError('所选评价周期已结束，请选择其他周期')
    if (period) assertWithinPeriod(startTime,endTime,period)
    const createdAt = now()
    if (!period) period = {id:randomId('period'),name:String(input.periodName || '').trim() || `${name}周期`,startTime,endTime,status:'active',anonymous:true,allowRepeat:false,allowModify:false,createdAt,updatedAt:createdAt}

    const rules = prepareScoreRules(input.rules === undefined ? DEFAULT_RULES : input.rules)
    const rounding = input.rounding ?? 'one_decimal'
    if (!ROUNDING_MODES.includes(rounding)) throw appError('评分取整方式无效')

    const evaluationId = randomId('eval')
    const evaluationCode = this.uniqueEvaluationCode()
    const linkCode = this.uniqueLinkCode()
    const evaluation = {
      id:evaluationId,code:evaluationCode,linkCode,name,periodId:period.id,teamId:team.id,departmentId:team.department_id,status:'active',
      startTime,endTime,rules,rounding,scoringVersion:CURRENT_SCORING_VERSION,rulesSignature:rulesSignature(rules,rounding,CURRENT_SCORING_VERSION),ruleVersion:1,minSampleSize,publicationState:'unpublished',participantMode,participantEmployeeIds,targetType,
      targetMode:targetType === 'team' ? targetMode : employeeTargetScope === 'custom' ? 'selected' : 'all',employeeTargetScope,targetTeamId,targetDepartmentId,
      targetEmployeeIds,targetTeamIds,excludeSelf:targetType === 'employee' && input.excludeSelf !== false,createdAt,updatedAt:createdAt
    }
    const targetIds = targetType === 'team' ? targetTeamIds : targetEmployeeIds
    const participants = participantMode === 'selected' ? participantEmployeeIds.map((id) => teamEmployees.find((item) => item.id === id)).filter(Boolean) : Array.from({length:participantCount},() => null)
    const taskCount = participants.reduce((count,participant) => count+targetIds.length-(participant && targetType === 'employee' && evaluation.excludeSelf && targetIds.includes(participant.id) ? 1 : 0),0)
    if (taskCount > 20000) throw appError('单次活动最多创建 20,000 条评价任务，请缩小参与者或评价对象范围',413,'TASK_LIMIT_EXCEEDED')
    const departments = new Map(this.database.prepare('SELECT id,name FROM departments').all().map((item) => [item.id,item.name]))
    const teams = new Map(visibleTeams.map((item) => [item.id,item]))
    evaluation.organizationSnapshot = {teamId:team.id,teamName:team.name,departmentId:team.department_id,departmentName:departments.get(team.department_id) || '',capturedAt:createdAt,source:'creation'}
    evaluation.targetOrganizationSnapshots = targetIds.map((id) => {
      const target = targetType === 'team' ? teams.get(id) : visibleEmployees.find((item) => item.id === id)
      const targetTeam = targetType === 'team' ? target : teams.get(target.team_id)
      return {targetType,targetId:id,targetName:target.name,teamId:targetTeam.id,teamName:targetTeam.name,departmentId:target.department_id,departmentName:departments.get(target.department_id) || '',capturedAt:createdAt,source:'creation'}
    })
    for (const participant of participants) {
      if (participant && targetType === 'employee' && evaluation.excludeSelf && targetIds.every((targetId) => targetId === participant.id)) throw appError(`${participant.name}没有可评价对象，请调整评价范围或关闭“排除自评”`)
    }
    const verifyRecords = []
    const taskRecords = []
    const returnedCodes = []
    const usedFingerprints = new Set(this.database.prepare('SELECT code_fingerprint FROM verification_codes').all().map((row) => row.code_fingerprint))
    for (const participant of participants) {
      const code = this.uniqueVerifyCode(usedFingerprints)
      const credentials = verificationCredentials(this.storage,evaluationId,code)
      const {codeHash,codeFingerprint:fingerprint,evaluatorHash} = credentials
      usedFingerprints.add(fingerprint)
      const verifyId = randomId('verify')
      const participantId = participant?.id || ''
      const taskTargets = targetIds.filter((targetId) => !(targetType === 'employee' && evaluation.excludeSelf && participantId && targetId === participantId))
      const verify = {id:verifyId,evaluationCodeId:evaluationId,...credentials,codeMask:`****${code.slice(-2)}`,suffix:code.slice(-2),participantEmployeeId:participantId,expected:taskTargets.length,submitted:0,remaining:taskTargets.length,status:'unused',accessStatus:'enabled',progressStatus:'unused',sessionVersion:0,firstUsedAt:null,lastUsedAt:null,completedAt:null,createdAt}
      verifyRecords.push(verify)
      for (const targetId of taskTargets) taskRecords.push({id:randomId('task'),evaluationCodeId:evaluationId,verifyCodeId:verifyId,evaluatorHash,...(targetType === 'team' ? {targetType:'team',targetId,targetTeamId:targetId} : {targetType:'employee',targetId,targetEmployeeId:targetId}),status:'pending',submittedAt:null})
      returnedCodes.push({id:verifyId,code,employeeId:participantId,employeeName:participant?.name || ''})
    }

    transaction(this.database,() => {
      if (periodMode !== 'existing') {
        const periodOrder = Number(this.database.prepare('SELECT COALESCE(MAX(list_order) + 1, 0) AS value FROM review_periods').get().value)
        this.database.prepare('INSERT INTO review_periods (id,name,status,start_time,end_time,payload_json,list_order) VALUES (?,?,?,?,?,?,?)').run(period.id,period.name,period.status,period.startTime,period.endTime,json(period),periodOrder)
      }
      const evalPayload = {...evaluation}
      delete evalPayload.rules; delete evalPayload.participantEmployeeIds; delete evalPayload.targetEmployeeIds; delete evalPayload.targetTeamIds
      const evalOrder = Number(this.database.prepare('SELECT COALESCE(MAX(list_order) + 1, 0) AS value FROM evaluation_activities').get().value)
      this.database.prepare('INSERT INTO evaluation_activities (id,code,link_code,name,period_id,department_id,team_id,status,start_time,end_time,payload_json,list_order) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(evaluation.id,evaluation.code,evaluation.linkCode,evaluation.name,evaluation.periodId,evaluation.departmentId,evaluation.teamId,evaluation.status,evaluation.startTime,evaluation.endTime,json(evalPayload),evalOrder)
      const ruleInsert = this.database.prepare('INSERT INTO evaluation_rules (evaluation_id,rule_id,name,min_value,max_value,weight,operation,enabled,payload_json,list_order) VALUES (?,?,?,?,?,?,?,?,?,?)')
      rules.forEach((rule,index) => ruleInsert.run(evaluation.id,rule.id,rule.name,rule.min,rule.max,rule.weight,rule.operation,rule.enabled ? 1 : 0,json(rule),index))
      const participantInsert = this.database.prepare('INSERT INTO evaluation_participants (evaluation_id,employee_id,list_order) VALUES (?,?,?)')
      participantEmployeeIds.forEach((employeeId,index) => participantInsert.run(evaluation.id,employeeId,index))
      const targetInsert = this.database.prepare('INSERT INTO evaluation_targets (evaluation_id,target_type,target_id,list_order) VALUES (?,?,?,?)')
      targetIds.forEach((targetId,index) => targetInsert.run(evaluation.id,targetType,targetId,index))
      const verifyInsert = this.database.prepare('INSERT INTO verification_codes (id,evaluation_id,participant_employee_id,code_hash,code_fingerprint,status,payload_json,list_order) VALUES (?,?,?,?,?,?,?,?)')
      verifyRecords.forEach((verify,index) => verifyInsert.run(verify.id,evaluation.id,verify.participantEmployeeId || null,verify.codeHash,verify.codeFingerprint,verify.status,json(verify),index))
      const taskOrderStart = Number(this.database.prepare('SELECT COALESCE(MAX(list_order) + 1, 0) AS value FROM evaluation_tasks').get().value)
      const taskInsert = this.database.prepare('INSERT INTO evaluation_tasks (id,evaluation_id,verification_code_id,target_type,target_id,status,payload_json,list_order) VALUES (?,?,?,?,?,?,?,?)')
      taskRecords.forEach((task,index) => taskInsert.run(task.id,evaluation.id,task.verifyCodeId,task.targetType,task.targetId,task.status,json(task),taskOrderStart + index))
      this.appendAudit('evaluation.create',{evaluationId:evaluation.id,name:evaluation.name},session,createdAt)
      touch(this.database,createdAt)
    })
    const row = this.database.prepare('SELECT e.id,e.code,e.link_code,e.name,e.period_id,e.department_id,e.team_id,e.status,e.start_time,e.end_time,e.payload_json,e.list_order,t.name AS team_name,d.name AS department_name,p.name AS period_name FROM evaluation_activities e JOIN teams t ON t.id=e.team_id JOIN departments d ON d.id=e.department_id LEFT JOIN review_periods p ON p.id=e.period_id WHERE e.id=?').get(evaluation.id)
    const activity = this.scoreRepository.evaluationView(row)
    return {activity:{...activity,status:this.activityStatus(activity),lifecycleStatus:activity.status},period,verifyCodes:returnedCodes,participantCount:verifyRecords.length,taskCount:taskRecords.length,targetCount:targetIds.length}
  }

  uniqueEvaluationCode() {
    for (let index = 0; index < 10000; index += 1) {
      const code = `PJ${String(Math.floor(randomBytes(4).readUInt32BE(0) / 0x100000000 * 10000)).padStart(4,'0')}`
      if (!this.database.prepare('SELECT 1 FROM evaluation_activities WHERE code = ?').get(code)) return code
    }
    throw appError('无法生成唯一评价码',500,'CODE_GENERATION_FAILED')
  }

  uniqueLinkCode() {
    for (let index = 0; index < 10000; index += 1) {
      const code = String(Number(BigInt(`0x${randomBytes(6).toString('hex')}`) % 100000000n)).padStart(8,'0')
      if (!this.database.prepare('SELECT 1 FROM evaluation_activities WHERE link_code = ?').get(code) && !this.database.prepare('SELECT 1 FROM timed_invites WHERE link_code = ?').get(code)) return code
    }
    throw appError('无法生成唯一邀请链接',500,'CODE_GENERATION_FAILED')
  }

  uniqueVerifyCode(usedFingerprints) {
    for (let index = 0; index < 10000; index += 1) {
      const code = String(Math.floor(randomBytes(4).readUInt32BE(0) / 0x100000000 * 1000000)).padStart(6,'0')
      const fingerprint = credentialDigest(this.storage,'verification-fingerprint',sha256(`employee-review:verify:${code}`))
      if (!usedFingerprints.has(fingerprint)) return code
    }
    throw appError('无法生成唯一邀请码',500,'CODE_GENERATION_FAILED')
  }

  appendAudit(action, detail, actor, createdAt) {
    appendAuditRecord(this.database,action,detail,actor,createdAt)
  }
}
