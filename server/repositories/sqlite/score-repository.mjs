import { averageFromTenths } from '../../domain/aggregate-score.mjs'
import { AppError, json, parseJson, transaction, touch } from './common.mjs'
import { appendAuditRecord } from './audit-repository.mjs'
import { activityStatus } from '../../domain/activity.mjs'
import { minimumSample, resultActivity, suppressResult, resultRow } from '../../domain/privacy-policy.mjs'
import { progressState } from '../../security/credentials.mjs'
const round = (value) => Math.round(Number(value)*10)/10
const conflict = (message, code = 'TASK_ALREADY_SUBMITTED') => new AppError(message,409,code)

function scope(session, alias = 'e') {
  if (session.role === 'admin') return {sql:'',params:[]}
  if (session.role === 'team_leader') return {sql:` AND (${alias}.team_id=? OR EXISTS(SELECT 1 FROM historical_access_grants h WHERE h.evaluation_id=${alias}.id AND h.user_id=?))`,params:[session.teamId,session.userId || '']}
  if (session.role === 'leader') return {sql:` AND (${alias}.department_id=? OR EXISTS(SELECT 1 FROM historical_access_grants h WHERE h.evaluation_id=${alias}.id AND h.user_id=?))`,params:[session.departmentId,session.userId || '']}
  throw new AppError('当前账号没有此操作权限',403,'FORBIDDEN')
}
function grouped(rows, key, map = (row) => row) {
  const result = new Map()
  for (const row of rows) { if (!result.has(row[key])) result.set(row[key],[]); result.get(row[key]).push(map(row)) }
  return result
}

export class SqliteScoreRepository {
  constructor(storage) { if (!storage?.database) throw new Error('SqliteScoreRepository requires relational storage'); this.database = storage.database }
  create(input) { return this.submitAtomic(input) }
  findUser(id) {
    const row = this.database.prepare('SELECT * FROM users WHERE id=?').get(id)
    return row ? {...parseJson(row.payload_json),id:row.id,username:row.username,role:row.role,status:row.status,departmentId:row.department_id || '',teamId:row.team_id || '',employeeId:row.employee_id || ''} : null
  }
  visibleEvaluationRows(session) {
    const access = scope(session)
    return this.database.prepare(`SELECT e.*,t.name AS team_name,d.name AS department_name,p.name AS period_name FROM evaluation_activities e JOIN teams t ON t.id=e.team_id JOIN departments d ON d.id=e.department_id LEFT JOIN review_periods p ON p.id=e.period_id WHERE 1=1${access.sql} ORDER BY e.list_order`).all(...access.params)
  }
  evaluationViews(rows) {
    if (!rows.length) return []
    const ids = rows.map((row) => row.id)
    const where = `evaluation_id IN (${ids.map(() => '?').join(',')})`
    const targets = grouped(this.database.prepare(`SELECT evaluation_id,target_type,target_id FROM evaluation_targets WHERE ${where} ORDER BY list_order`).all(...ids),'evaluation_id')
    const rules = grouped(this.database.prepare(`SELECT evaluation_id,payload_json FROM evaluation_rules WHERE ${where} ORDER BY list_order`).all(...ids),'evaluation_id',(row) => parseJson(row.payload_json))
    const participants = grouped(this.database.prepare(`SELECT evaluation_id,employee_id FROM evaluation_participants WHERE ${where} ORDER BY list_order`).all(...ids),'evaluation_id',(row) => row.employee_id)
    const verifies = new Map(this.database.prepare(`SELECT evaluation_id,COUNT(*) AS expected,SUM(CASE WHEN status='completed' OR json_extract(payload_json,'$.progressStatus')='completed' THEN 1 ELSE 0 END) AS completed FROM verification_codes WHERE ${where} GROUP BY evaluation_id`).all(...ids).map((row) => [row.evaluation_id,row]))
    const tasks = new Map(this.database.prepare(`SELECT evaluation_id,COUNT(*) AS value FROM evaluation_tasks WHERE ${where} GROUP BY evaluation_id`).all(...ids).map((row) => [row.evaluation_id,Number(row.value)]))
    const scoreCounts=new Map(this.database.prepare(`SELECT evaluation_id,COUNT(*) AS value FROM scores WHERE ${where} GROUP BY evaluation_id`).all(...ids).map((row)=>[row.evaluation_id,Number(row.value)]))
    return rows.map((row) => {
      const payload = parseJson(row.payload_json)
      const targetRows = targets.get(row.id) || []
      const targetType = targetRows[0]?.target_type || payload.targetType || 'employee'
      const participantCount = Number(verifies.get(row.id)?.expected || 0)
      const completedParticipants = Number(verifies.get(row.id)?.completed || 0)
      return {
        ...payload,id:row.id,code:row.code,linkCode:row.link_code,name:row.name,periodId:row.period_id,departmentId:row.department_id,teamId:row.team_id,
        status:row.status,lifecycleStatus:row.status,startTime:row.start_time,endTime:row.end_time,periodName:row.period_name || '',teamName:payload.organizationSnapshot?.teamName || row.team_name || '',departmentName:payload.organizationSnapshot?.departmentName || row.department_name || '',
        publicationStatus:payload.publicationState || 'unpublished',minSampleSize:minimumSample(payload),
        rules:rules.get(row.id) || [],participantEmployeeIds:participants.get(row.id) || [],targetEmployeeIds:targetRows.filter((target) => target.target_type === 'employee').map((target) => target.target_id),targetTeamIds:targetRows.filter((target) => target.target_type === 'team').map((target) => target.target_id),
        participantCount,completedParticipants,pendingParticipants:Math.max(0,participantCount-completedParticipants),completionRate:participantCount ? Math.round(completedParticipants/participantCount*100) : 0,
        scoreCount:scoreCounts.get(row.id) || 0,canDelete:!(scoreCounts.get(row.id) || 0) && row.status!=='archived' && !payload.publishedAt,taskCount:tasks.get(row.id) || 0,targetType,targetTypeLabel:targetType === 'team' ? '团队' : '成员',targetCount:targetRows.length
      }
    })
  }
  evaluationView(row) { return this.evaluationViews([row])[0] }
  listActivities(session,{limit=20,offset=0,status='all'}={}) {
    const access=scope(session),now=new Date().toISOString()
    const phase="CASE WHEN e.status IN ('archived','terminated') THEN e.status WHEN e.end_time<=? THEN 'ended' WHEN e.status='disabled' THEN 'disabled' WHEN e.start_time>? THEN 'upcoming' ELSE 'active' END"
    const counts=Object.fromEntries(this.database.prepare(`SELECT ${phase} AS phase,COUNT(*) AS value FROM evaluation_activities e WHERE 1=1${access.sql} GROUP BY phase`).all(now,now,...access.params).map((row)=>[row.phase,Number(row.value)]))
    const filter=status==='all' ? '' : ` AND (${phase})=?`
    if (!['all','active','upcoming','ended','archived','terminated','disabled'].includes(status)) throw new AppError('活动状态无效')
    const args=[...access.params,...(status==='all' ? [] : [now,now,status])]
    const rows=this.database.prepare(`SELECT e.*,t.name AS team_name,d.name AS department_name,p.name AS period_name FROM evaluation_activities e JOIN teams t ON t.id=e.team_id JOIN departments d ON d.id=e.department_id LEFT JOIN review_periods p ON p.id=e.period_id WHERE 1=1${access.sql}${filter} ORDER BY e.list_order DESC,e.id LIMIT ? OFFSET ?`).all(...args,limit,offset)
    const total=status==='all' ? Object.values(counts).reduce((sum,value)=>sum+value,0) : counts[status] || 0
    return {items:this.evaluationViews(rows).map((item)=>({...item,status:activityStatus(item),canManage:session.role==='admin' || (session.role==='team_leader' && item.teamId===session.teamId)})),total,limit,offset,counts:{...counts,all:Object.values(counts).reduce((sum,value)=>sum+value,0)},canWrite:['admin','team_leader'].includes(session.role)}
  }
  targetRows(evaluationId,type='',{limit,offset=0}={}) {
    return this.database.prepare(`WITH all_targets AS (
      SELECT target_type,target_id,list_order FROM evaluation_targets WHERE evaluation_id=?
      UNION ALL SELECT target_type,target_id,2147483647 AS list_order FROM scores WHERE evaluation_id=?
    ), selected AS (SELECT target_type,target_id,MIN(list_order) AS list_order FROM all_targets GROUP BY target_type,target_id)
    SELECT et.*,e.payload_json AS employee_payload,e.status AS employee_status,e.department_id AS employee_department_id,e.team_id AS employee_team_id,
      d.name AS employee_department_name,t.name AS employee_team_name,t2.payload_json AS team_payload,t2.status AS team_status,t2.department_id AS team_department_id,d2.name AS team_department_name,
      (SELECT COUNT(*) FROM employees em WHERE em.team_id=t2.id AND em.status='active') AS member_count,
      (SELECT s.payload_json FROM scores s WHERE s.evaluation_id=? AND s.target_type=et.target_type AND s.target_id=et.target_id ORDER BY s.list_order LIMIT 1) AS historical_score_payload
    FROM selected et LEFT JOIN employees e ON et.target_type='employee' AND e.id=et.target_id LEFT JOIN departments d ON d.id=e.department_id LEFT JOIN teams t ON t.id=e.team_id
    LEFT JOIN teams t2 ON et.target_type='team' AND t2.id=et.target_id LEFT JOIN departments d2 ON d2.id=t2.department_id
    WHERE (?='' OR et.target_type=?) ORDER BY et.list_order,et.target_id${limit===undefined ? '' : ' LIMIT ? OFFSET ?'}`).all(evaluationId,evaluationId,evaluationId,type,type,...(limit===undefined ? [] : [limit,offset]))
      .filter((row) => row.target_type === 'team' ? row.team_payload !== null : row.employee_payload !== null)
  }
  resultTargets(activity,pagination={}) {
    return this.targetRows(activity.id,activity.targetType,pagination).map((row)=> {
      const isTeam=row.target_type==='team',current=parseJson(isTeam ? row.team_payload : row.employee_payload)
      const baseline=(activity.targetOrganizationSnapshots || []).find((item)=>item.targetType===row.target_type && item.targetId===row.target_id)
      const snapshot=parseJson(row.historical_score_payload).targetSnapshot || (baseline ? {...baseline,name:baseline.targetName} : {}),gender=snapshot.gender || current.gender
      return {id:row.target_id,targetType:row.target_type,name:snapshot.name || current.name,status:isTeam ? row.team_status : row.employee_status,
        genderLabel:isTeam ? '' : gender==='female' ? '女' : gender==='male' ? '男' : '未知',
        departmentName:snapshot.departmentName ?? (isTeam ? row.team_department_name : row.employee_department_name) ?? '',
        teamName:snapshot.teamName ?? (isTeam ? current.name : row.employee_team_name) ?? '',position:isTeam ? '' : snapshot.position ?? current.position ?? '',
        memberCount:isTeam ? Number(row.member_count || 0) : undefined}
    })
  }
  listResults(session,evaluationId='',{limit=20,offset=0}={}) {
    const evaluations=this.visibleEvaluationRows(session)
    const selected=evaluationId ? evaluations.find((row)=>row.id===evaluationId) : evaluations.at(-1)
    if (evaluationId && !selected) throw new AppError('评价活动不存在',404,'NOT_FOUND')
    if (!selected) return {items:[],rules:[],activities:[],total:0,limit,offset,publicationStatus:'unpublished'}
    const activity=this.evaluationView(selected)
    const publication=this.database.prepare('SELECT * FROM evaluation_publications WHERE evaluation_id=?').get(selected.id)
    const state=publication?.state || 'unpublished'
    const snapshot=publication ? parseJson(publication.snapshot_json) : null
    let items,total
    if (state==='published') {
      total=Number(this.database.prepare('SELECT COUNT(*) AS value FROM published_results WHERE evaluation_id=?').get(selected.id).value)
      items=this.database.prepare('SELECT payload_json FROM published_results WHERE evaluation_id=? ORDER BY total DESC,target_id LIMIT ? OFFSET ?').all(selected.id,limit,offset).map((row)=>resultRow(parseJson(row.payload_json),snapshot.rules))
    } else {
      total=Number(this.database.prepare('SELECT COUNT(*) AS value FROM (SELECT target_type,target_id FROM evaluation_targets WHERE evaluation_id=? UNION SELECT target_type,target_id FROM scores WHERE evaluation_id=?) WHERE target_type=?').get(selected.id,selected.id,activity.targetType).value)
      items=this.resultTargets(activity,{limit,offset}).map((item)=>suppressResult({...item,reviewCount:null},state==='withdrawn' ? 'PUBLICATION_WITHDRAWN' : 'RESULTS_UNPUBLISHED'))
    }
    return {items,total,limit,offset,rules:snapshot?.rules || activity.rules,targetType:activity.targetType,
      activity:{...resultActivity(snapshot?.activity || activity),status:activity.status,publicationStatus:state},publicationStatus:state,
      canPublish:(session.role==='admin' || session.role==='team_leader' && activity.teamId===session.teamId) && ['ended','terminated','archived'].includes(activityStatus(activity)) && state!=='published',
      canWithdraw:(session.role==='admin' || session.role==='team_leader' && activity.teamId===session.teamId) && state==='published',minimumSampleSize:snapshot?.minimumSampleSize || minimumSample(activity),
      activities:evaluations.map((row)=>({id:row.id,name:row.name,code:row.code,targetType:parseJson(row.payload_json).targetType || 'employee',teamId:row.team_id,teamName:row.team_name || '',publicationStatus:parseJson(row.payload_json).publicationState || 'unpublished'}))}
  }
  publishedAverages(session) {
    const access=scope(session)
    // A group containing even one suppressed target cannot expose a complementary total.
    return new Map(this.database.prepare(`SELECT r.evaluation_id,SUM(CAST(ROUND(r.total*10) AS INTEGER)) AS sum,COUNT(r.total) AS count,COUNT(*)=COUNT(r.total) AS complete FROM published_results r JOIN evaluation_publications p ON p.evaluation_id=r.evaluation_id JOIN evaluation_activities e ON e.id=r.evaluation_id WHERE p.state='published'${access.sql} GROUP BY r.evaluation_id`).all(...access.params).filter((row)=>row.complete).map((row)=>[row.evaluation_id,averageFromTenths(row.sum,row.count)]))
  }
  listTrendOptions(session) {
    const access=scope(session)
    const rows=this.database.prepare(`SELECT r.target_type,r.target_id,r.payload_json FROM published_results r JOIN evaluation_publications p ON p.evaluation_id=r.evaluation_id JOIN evaluation_activities e ON e.id=r.evaluation_id WHERE p.state='published' AND r.total IS NOT NULL${access.sql} ORDER BY p.published_at,r.target_id`).all(...access.params)
    const unique=new Map()
    for (const row of rows) { const item=parseJson(row.payload_json); unique.set(`${row.target_type}:${row.target_id}`,{id:row.target_id,name:item.name,status:item.status,departmentName:item.departmentName,teamName:item.teamName,targetType:row.target_type}) }
    const items=[...unique.values()]
    return {employees:items.filter((item)=>item.targetType==='employee'),teams:items.filter((item)=>item.targetType==='team')}
  }
  listTrends(session,{targetType,targetId,startTime='',endTime=''}) {
    const options=this.listTrendOptions(session),target=(targetType==='team' ? options.teams : options.employees).find((item)=>item.id===targetId)
    if (!target) return null
    const access=scope(session)
    const rows=this.database.prepare(`SELECT r.payload_json,p.snapshot_json,e.status AS lifecycle_status FROM published_results r JOIN evaluation_publications p ON p.evaluation_id=r.evaluation_id JOIN evaluation_activities e ON e.id=r.evaluation_id WHERE r.target_type=? AND r.target_id=? AND p.state='published' AND r.total IS NOT NULL${access.sql} ORDER BY e.end_time,e.id`).all(targetType,targetId,...access.params)
    const start=startTime ? Date.parse(startTime) : -Infinity,end=endTime ? Date.parse(endTime) : Infinity
    const points=rows.map((row)=> {
      const item=parseJson(row.payload_json),snapshot=parseJson(row.snapshot_json),activity=snapshot.activity
      return {activityId:activity.id,activityName:activity.name,periodId:activity.periodId,periodName:activity.periodName || '',evaluationTime:activity.endTime,reviewCount:item.reviewCount,total:item.total,status:row.lifecycle_status,startTime:activity.startTime,endTime:activity.endTime,archived:row.lifecycle_status==='archived',rulesSignature:snapshot.signature,ruleSignature:snapshot.signature}
    }).filter((point)=>Date.parse(point.evaluationTime)>=start && Date.parse(point.evaluationTime)<=end)
    const signatures=[...new Set(points.map((point)=>point.rulesSignature))]
    return {targetType,target,points,comparable:signatures.length<=1,ruleGroups:signatures.map((signature)=>({signature,activityIds:points.filter((point)=>point.rulesSignature===signature).map((point)=>point.activityId)}))}
  }
  submitAtomic({evaluationId,verifyId,taskId,score,task,verify,timedInvite}, {transactionOpen = false} = {}) {
    const write = () => {
      const row = this.database.prepare('SELECT status,evaluation_id,verification_code_id,payload_json FROM evaluation_tasks WHERE id=?').get(taskId)
      if (!row || row.evaluation_id !== evaluationId || row.verification_code_id !== verifyId) throw conflict('评价任务不存在','TASK_NOT_FOUND')
      if (row.status !== 'pending' || this.database.prepare('SELECT 1 FROM scores WHERE task_id=?').get(taskId)) throw conflict('该评价对象已评价，不能重复提交')
      const now = new Date().toISOString()
      const {values,...payload} = score
      const order = Number(this.database.prepare('SELECT COALESCE(MAX(list_order)+1,0) AS value FROM scores').get().value)
      this.database.prepare('INSERT INTO scores (id,evaluation_id,task_id,target_type,target_id,total,created_at,payload_json,list_order) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(score.id,evaluationId,taskId,score.targetType,score.targetId,Number(score.total),score.createdAt,json(payload),order)
      const insertValue = this.database.prepare('INSERT INTO score_values VALUES (?,?,?,?)')
      Object.entries(values || {}).forEach(([id,value],index) => insertValue.run(score.id,id,Number(value),index))
      const changed = this.database.prepare("UPDATE evaluation_tasks SET status='submitted',payload_json=? WHERE id=? AND status='pending'").run(json({...parseJson(row.payload_json),...task,status:'submitted'}),taskId)
      if (Number(changed.changes) !== 1) throw conflict('评价任务已更新')
      const verifyRow = this.database.prepare('SELECT payload_json FROM verification_codes WHERE id=? AND evaluation_id=?').get(verifyId,evaluationId)
      if (!verifyRow) throw conflict('邀请码不存在','VERIFY_CODE_NOT_FOUND')
      const progress = this.database.prepare("SELECT COUNT(*) AS expected,SUM(CASE WHEN status='submitted' THEN 1 ELSE 0 END) AS submitted FROM evaluation_tasks WHERE verification_code_id=?").get(verifyId)
      const expected = Number(progress.expected || 0), submitted = Number(progress.submitted || 0), remaining = Math.max(0,expected-submitted)
      const nextVerify = progressState({...parseJson(verifyRow.payload_json),...verify},expected,submitted)
      this.database.prepare('UPDATE verification_codes SET status=?,payload_json=? WHERE id=?').run(nextVerify.status,json(nextVerify),verifyId)
      if (timedInvite) {
        const inviteRow = this.database.prepare('SELECT payload_json FROM timed_invites WHERE id=? AND verification_code_id=?').get(timedInvite.id,verifyId)
        if (inviteRow) {
          const nextInvite = {...parseJson(inviteRow.payload_json),...timedInvite}
          if (remaining === 0) { nextInvite.status = 'completed'; nextInvite.completedAt ||= now }
          this.database.prepare('UPDATE timed_invites SET status=?,expires_at=?,payload_json=? WHERE id=?').run(nextInvite.status,nextInvite.expiresAt || null,json(nextInvite),timedInvite.id)
        }
      }
      // Audit business activity without a stable score-id -> task-id link.
      appendAuditRecord(this.database,'score.submit',{evaluationId,targetType:score.targetType,targetId:score.targetId},{},now)
      touch(this.database,now)
      return {expected,submitted,remaining,completed:remaining === 0}
    }
    return transactionOpen ? write() : transaction(this.database,write)
  }
}
