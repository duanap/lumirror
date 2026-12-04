import { randomBytes } from 'node:crypto'
import { transaction, touch } from './common.mjs'
import { appendAuditRecord } from './audit-repository.mjs'
import { assertDateRange, getActivityPhase } from '../../domain/evaluation/lifecycle.mjs'
import { currentAuditActor } from '../../request-context.mjs'

const json = (value) => JSON.stringify(value ?? null)
const parseJson = (value) => value === null || value === undefined || value === '' ? {} : JSON.parse(value)
const id = () => `period_${randomBytes(8).toString('hex')}`
const error = (message, status = 400, code = 'BAD_REQUEST') => Object.assign(new Error(message), { status, code })

export class SqlitePeriodRepository {
  constructor(storage) {
    if (!storage?.database) throw new Error('SqlitePeriodRepository requires relational storage')
    this.database = storage.database
  }

  findUser(userId) {
    const row = this.database.prepare('SELECT id, username, role, status, department_id, team_id, employee_id, payload_json FROM users WHERE id = ?').get(userId)
    if (!row) return null
    return {
      ...parseJson(row.payload_json), id:row.id, username:row.username, role:row.role, status:row.status,
      departmentId:row.department_id || '', teamId:row.team_id || '', employeeId:row.employee_id || ''
    }
  }

  list() {
    return this.database.prepare('SELECT payload_json FROM review_periods ORDER BY list_order').all().map((row) => parseJson(row.payload_json))
  }

  create(input) {
    const now = new Date().toISOString()
    const period = {
      id:id(), ...this.fields(input), anonymous:true, allowRepeat:false, allowModify:false,
      createdAt:now, updatedAt:now
    }
    return transaction(this.database,() => {
      const listOrder = Number(this.database.prepare('SELECT COALESCE(MAX(list_order) + 1, 0) AS value FROM review_periods').get().value)
      this.database.prepare('INSERT INTO review_periods (id, name, status, start_time, end_time, payload_json, list_order) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(period.id,period.name,period.status,period.startTime,period.endTime,json(period),listOrder)
      appendAuditRecord(this.database,'period.create',{periodId:period.id},currentAuditActor(),now)
      touch(this.database,now)
      return period
    })
  }

  fields(input, previous = {}) {
    const name = String(input.name ?? previous.name ?? '').trim()
    if (!name || name.length > 100) throw error('周期名称需为 1-100 个字符')
    const status = input.status ?? previous.status ?? 'active'
    if (!['active','inactive'].includes(status)) throw error('周期状态无效')
    return {name,status,...assertDateRange(input.startTime ?? previous.startTime,input.endTime ?? previous.endTime)}
  }

  update(periodId, input) {
    return transaction(this.database,() => {
      const row = this.database.prepare('SELECT payload_json FROM review_periods WHERE id = ?').get(periodId)
      if (!row) throw error('周期不存在',404,'NOT_FOUND')
      const previous = parseJson(row.payload_json)
      const next = {...previous,...this.fields(input,previous),id:periodId,updatedAt:new Date().toISOString()}
      const children = this.database.prepare('SELECT id,name,status,start_time,end_time,payload_json FROM evaluation_activities WHERE period_id=?').all(periodId)
      const conflicts = children.filter((child) => Date.parse(child.start_time) < Date.parse(next.startTime) || Date.parse(child.end_time) > Date.parse(next.endTime) || (next.status === 'inactive' && ['active','upcoming','disabled'].includes(getActivityPhase(child))))
      if (conflicts.length) throw Object.assign(error('周期变更与关联活动冲突，请先调整或终止活动',409,'PERIOD_ACTIVITY_CONFLICT'),{details:{activities:conflicts.map((child) => ({id:child.id,name:child.name}))}})
      this.database.prepare('UPDATE review_periods SET name = ?, status = ?, start_time = ?, end_time = ?, payload_json = ? WHERE id = ?')
        .run(next.name,next.status || 'active',next.startTime,next.endTime,json(next),periodId)
      appendAuditRecord(this.database,'period.update',{periodId},currentAuditActor(),next.updatedAt)
      touch(this.database,next.updatedAt)
      return next
    })
  }

  delete(periodId) {
    return transaction(this.database,() => {
      const row = this.database.prepare('SELECT 1 FROM review_periods WHERE id = ?').get(periodId)
      if (!row) throw error('周期不存在',404,'NOT_FOUND')
      if (this.database.prepare('SELECT 1 FROM evaluation_activities WHERE period_id = ? LIMIT 1').get(periodId)) throw error('该周期已被评价活动使用，不能删除',409,'PERIOD_IN_USE')
      this.database.prepare('DELETE FROM review_periods WHERE id = ?').run(periodId)
      appendAuditRecord(this.database,'period.delete',{periodId},currentAuditActor())
      touch(this.database)
      return { deleted:true }
    })
  }
}
