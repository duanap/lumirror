import { randomBytes } from 'node:crypto'
import { transaction, touch } from './common.mjs'
import { appendAuditRecord } from './audit-repository.mjs'

const json = (value) => JSON.stringify(value ?? null)
const parseJson = (value) => value === null || value === undefined || value === '' ? {} : JSON.parse(value)
const randomId = (prefix) => `${prefix}_${randomBytes(8).toString('hex')}`
const appError = (message, status = 400, code = 'BAD_REQUEST') => Object.assign(new Error(message), { status, code })

export class SqliteOrganizationRepository {
  constructor(storage) {
    if (!storage?.database) throw new Error('SqliteOrganizationRepository requires relational storage')
    this.database = storage.database
  }

  findUser(userId) {
    const row = this.database.prepare('SELECT id,username,role,status,department_id,team_id,employee_id,payload_json FROM users WHERE id=?').get(userId)
    if (!row) return null
    return {...parseJson(row.payload_json),id:row.id,username:row.username,role:row.role,status:row.status,departmentId:row.department_id || '',teamId:row.team_id || '',employeeId:row.employee_id || ''}
  }

  visibleTeamIds(session) {
    if (session.role === 'admin') return new Set(this.database.prepare('SELECT id FROM teams').all().map((row) => row.id))
    if (session.role === 'team_leader') return new Set([session.teamId])
    if (session.role === 'leader') return new Set(this.database.prepare("SELECT id FROM teams WHERE department_id=? AND status != 'inactive'").all(session.departmentId).map((row) => row.id))
    return new Set()
  }

  list(kind, session) {
    const teamIds = this.visibleTeamIds(session)
    const departments = this.database.prepare('SELECT id,name,status,payload_json FROM departments ORDER BY list_order').all().map((row) => ({...parseJson(row.payload_json),id:row.id,name:row.name,status:row.status}))
    const teams = this.database.prepare('SELECT t.id,t.name,t.department_id,t.status,t.payload_json,d.name AS department_name FROM teams t JOIN departments d ON d.id=t.department_id ORDER BY t.list_order').all().filter((row) => teamIds.has(row.id)).map((row) => ({...parseJson(row.payload_json),id:row.id,name:row.name,departmentId:row.department_id,status:row.status,departmentName:row.department_name}))
    const departmentIds = new Set(teams.map((team) => team.departmentId))
    const visibleDepartments = session.role === 'admin' ? departments : departments.filter((department) => departmentIds.has(department.id))
    return {items:kind === 'teams' ? teams : visibleDepartments,departments:visibleDepartments,canWrite:session.role === 'admin'}
  }

  create(kind, input, session) {
    if (session.role !== 'admin') throw appError('只有管理员可以新增组织',403,'FORBIDDEN')
    const now = new Date().toISOString()
    const item = {id:randomId(kind === 'teams' ? 'team' : 'dep'),...this.fields(kind,input),createdAt:now,updatedAt:now}
    const table = kind === 'teams' ? 'teams' : 'departments'
    return transaction(this.database,() => {
      const order = Number(this.database.prepare(`SELECT COALESCE(MAX(list_order)+1,0) AS value FROM ${table}`).get().value)
      if (kind === 'teams') this.database.prepare('INSERT INTO teams (id,department_id,name,status,sort_value,payload_json,list_order) VALUES (?,?,?,?,?,?,?)').run(item.id,item.departmentId,item.name,item.status,item.sort || null,json(item),order)
      else this.database.prepare('INSERT INTO departments (id,name,status,sort_value,payload_json,list_order) VALUES (?,?,?,?,?,?)').run(item.id,item.name,item.status,item.sort || null,json(item),order)
      appendAuditRecord(this.database,'organization.create',{kind,organizationId:item.id},session,now)
      touch(this.database,now)
      return item
    })
  }

  fields(kind, input, previous = {}) {
    const name = String(input.name ?? previous.name ?? '').trim()
    const status = input.status ?? previous.status ?? 'active'
    const leader = String(input.leader ?? previous.leader ?? '').trim()
    const sort = input.sort ?? previous.sort ?? 0
    if (!name || name.length > 100 || leader.length > 80) throw appError('组织名称需为 1-100 个字符，负责人不超过 80 个字符')
    if (!['active','inactive'].includes(status)) throw appError('组织状态无效')
    if (!Number.isInteger(Number(sort)) || Number(sort) < 0 || Number(sort) > 1000000) throw appError('排序值需为 0-1000000 的整数')
    const result = {name,status,leader,sort:Number(sort)}
    if (kind === 'teams') {
      const departmentId = input.departmentId ?? previous.departmentId
      if (!this.database.prepare('SELECT 1 FROM departments WHERE id=?').get(departmentId || '')) throw appError('所属部门不存在')
      result.departmentId = departmentId
    }
    return result
  }

  update(kind, id, input, session) {
    if (session.role !== 'admin') throw appError('只有管理员可以编辑组织',403,'FORBIDDEN')
    const table = kind === 'teams' ? 'teams' : 'departments'
    return transaction(this.database,() => {
      const row = this.database.prepare(`SELECT payload_json,name,status${kind === 'teams' ? ',department_id' : ''} FROM ${table} WHERE id=?`).get(id)
      if (!row) throw appError('记录不存在',404,'NOT_FOUND')
      const previous = {...parseJson(row.payload_json),name:row.name,status:row.status,...(kind === 'teams' ? {departmentId:row.department_id} : {})}
      const next = {...previous,...this.fields(kind,input,previous),id,updatedAt:new Date().toISOString()}
      if (kind === 'teams') {
        const departmentId = next.departmentId
        if (departmentId !== row.department_id) {
          const historical = this.database.prepare('SELECT e.id,e.department_id,e.payload_json,d.name AS department_name FROM evaluation_activities e JOIN departments d ON d.id=e.department_id WHERE e.team_id=?').all(id)
          for (const activity of historical) {
            const payload = parseJson(activity.payload_json)
            if (payload.organizationSnapshot) continue
            const organizationSnapshot = {teamId:id,teamName:row.name,departmentId:activity.department_id,departmentName:activity.department_name,capturedAt:next.updatedAt,source:'move-baseline',historicalAccuracy:'unknown-before-capture'}
            this.database.prepare('UPDATE evaluation_activities SET payload_json=? WHERE id=?').run(json({...payload,organizationSnapshot}),activity.id)
          }
        }
        this.database.prepare('UPDATE teams SET department_id=?,name=?,status=?,sort_value=?,payload_json=? WHERE id=?').run(departmentId,next.name,next.status,next.sort || null,json({...next,departmentId}),id)
        if (departmentId !== row.department_id) {
          this.database.prepare('UPDATE employees SET department_id=?,payload_json=json_set(payload_json,\'$.departmentId\',?) WHERE team_id=?').run(departmentId,departmentId,id)
          // Historical activity ownership deliberately remains at its creation scope.
          this.database.prepare("UPDATE users SET department_id=?,payload_json=json_set(payload_json,'$.departmentId',?,'$.authVersion',COALESCE(json_extract(payload_json,'$.authVersion'),0)+1) WHERE team_id=?").run(departmentId,departmentId,id)
          appendAuditRecord(this.database,'organization.move',{teamId:id,previousDepartmentId:row.department_id,departmentId},session,next.updatedAt)
        }
      } else this.database.prepare('UPDATE departments SET name=?,status=?,sort_value=?,payload_json=? WHERE id=?').run(next.name,next.status,next.sort || null,json(next),id)
      appendAuditRecord(this.database,'organization.update',{kind,organizationId:id},session,next.updatedAt)
      touch(this.database,next.updatedAt)
      return next
    })
  }

  delete(kind, id, session) {
    if (session.role !== 'admin') throw appError('只有管理员可以删除组织',403,'FORBIDDEN')
    const table = kind === 'teams' ? 'teams' : 'departments'
    return transaction(this.database,() => {
      if (!this.database.prepare(`SELECT 1 FROM ${table} WHERE id=?`).get(id)) throw appError('记录不存在',404,'NOT_FOUND')
      const historicalField = kind === 'teams' ? 'teamId' : 'departmentId'
      const historicalTarget = this.database.prepare(`SELECT 1 FROM evaluation_activities e,
        json_each(CASE WHEN json_type(e.payload_json,'$.targetOrganizationSnapshots')='array' THEN json_extract(e.payload_json,'$.targetOrganizationSnapshots') ELSE '[]' END) AS snapshot
        WHERE json_extract(CASE WHEN snapshot.type='object' THEN snapshot.value ELSE '{}' END,'$.${historicalField}')=? LIMIT 1`).get(id)
      const historicalScore = this.database.prepare(`SELECT 1 FROM scores WHERE json_extract(payload_json,'$.targetSnapshot.${historicalField}')=? LIMIT 1`).get(id)
      if (historicalTarget || historicalScore) throw appError('该组织仍被历史评价对象快照使用，请保留或停用',409,'ORGANIZATION_IN_USE')
      if (kind === 'departments') {
        if (this.database.prepare('SELECT 1 FROM teams WHERE department_id=? LIMIT 1').get(id) || this.database.prepare('SELECT 1 FROM employees WHERE department_id=? LIMIT 1').get(id) || this.database.prepare('SELECT 1 FROM users WHERE department_id=? LIMIT 1').get(id) || this.database.prepare('SELECT 1 FROM evaluation_activities WHERE department_id=? LIMIT 1').get(id)) throw appError('该部门仍被团队、成员、历史活动或账号使用，不能删除',409,'ORGANIZATION_IN_USE')
      } else if (this.database.prepare('SELECT 1 FROM employees WHERE team_id=? LIMIT 1').get(id) || this.database.prepare('SELECT 1 FROM evaluation_activities WHERE team_id=? LIMIT 1').get(id) || this.database.prepare('SELECT 1 FROM users WHERE team_id=? LIMIT 1').get(id) || this.database.prepare("SELECT 1 FROM evaluation_targets WHERE target_type='team' AND target_id=? LIMIT 1").get(id) || this.database.prepare("SELECT 1 FROM evaluation_tasks WHERE target_type='team' AND target_id=? LIMIT 1").get(id) || this.database.prepare("SELECT 1 FROM scores WHERE target_type='team' AND target_id=? LIMIT 1").get(id)) throw appError('该团队仍被成员、活动、评价对象、任务、评分或账号使用，不能删除',409,'ORGANIZATION_IN_USE')
      this.database.prepare(`DELETE FROM ${table} WHERE id=?`).run(id)
      appendAuditRecord(this.database,'organization.delete',{kind,organizationId:id},session)
      touch(this.database)
      return {deleted:true}
    })
  }
}
