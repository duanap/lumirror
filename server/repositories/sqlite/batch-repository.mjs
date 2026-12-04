import { createHash, randomUUID } from 'node:crypto'
import { appendAuditRecord } from './audit-repository.mjs'
import { AppError, transaction, json, parseJson } from './common.mjs'
import { normalizeError } from '../../http/errors.mjs'

const normalize = (value) => String(value || '').trim()
export class SqliteBatchRepository {
  constructor({storage,employeeRepository,userRepository,organizationRepository,periodRepository,evaluationRepository,taskRepository}) {
    this.database = storage.database
    Object.assign(this,{employeeRepository,userRepository,organizationRepository,periodRepository,evaluationRepository,taskRepository})
  }
  findUser(id) { return this.userRepository.findUser(id) }
  setUserStatus(id,status,session) { return this.userRepository.setStatus(id,status,session) }
  view(operation) {
    const items = this.database.prepare('SELECT payload_json FROM batch_operation_items WHERE operation_id=? ORDER BY item_order').all(operation.id).map((row) => parseJson(row.payload_json))
    return {operationId:operation.id,status:operation.status,items,successCount:items.filter((item) => item.status === 'succeeded').length,failureCount:items.filter((item) => item.status === 'failed').length,skippedCount:items.filter((item) => item.status === 'skipped').length}
  }
  interrupt(operation, session) {
    // A synchronous run cannot overlap another request in this process. A durable
    // running row observed later therefore belongs to an interrupted process.
    transaction(this.database,() => {
      const pending = this.database.prepare("SELECT item_order,item_id FROM batch_operation_items WHERE operation_id=? AND status='pending'").all(operation.id)
      for (const item of pending) this.writeItem(operation.id,item.item_order,{id:item.item_id,status:'skipped',success:false,code:'BATCH_INTERRUPTED',message:'上次执行中断，请核对后单独重试未执行项'})
      this.finish(operation.id,'interrupted',session)
    })
    return this.database.prepare('SELECT * FROM batch_operations WHERE id=?').get(operation.id)
  }
  get(session, operationId) {
    let operation = this.database.prepare('SELECT * FROM batch_operations WHERE id=?').get(operationId)
    if (!operation || (session.role !== 'admin' && operation.actor_id !== session.userId)) throw new AppError('批量操作不存在或无权查看',404,'NOT_FOUND')
    if (operation.status === 'running') operation = this.interrupt(operation,session)
    return this.view(operation)
  }
  writeItem(operationId, order, item) {
    this.database.prepare('UPDATE batch_operation_items SET status=?,payload_json=? WHERE operation_id=? AND item_order=?').run(item.status,json(item),operationId,order)
  }
  finish(operationId, status, session) {
    const now = new Date().toISOString()
    this.database.prepare('UPDATE batch_operations SET status=?,updated_at=? WHERE id=?').run(status,now,operationId)
    const operation = this.database.prepare('SELECT * FROM batch_operations WHERE id=?').get(operationId)
    const {successCount,failureCount,skippedCount} = this.view(operation)
    appendAuditRecord(this.database,'batch.operation',{operationId,resource:operation.resource,action:operation.action,status,successCount,failureCount,skippedCount},session,now)
  }
  run(session,input) {
    const resource = normalize(input.resource), action = normalize(input.action), status = normalize(input.status)
    const ids = [...new Set((Array.isArray(input.ids) ? input.ids : []).map(normalize).filter(Boolean))]
    if (!ids.length || ids.length > 200 || ids.some((id) => !/^[A-Za-z0-9_-]{1,128}$/.test(id))) throw new AppError('单次批量操作需选择 1-200 条有效记录')
    if (action === 'status' && !(resource === 'evaluation-codes' ? ['active','disabled','archived'] : ['active','inactive']).includes(status)) throw new AppError('批量状态无效')
    const admin = (callback) => {
      if (session.role !== 'admin') throw new AppError('当前账号没有此操作权限',403,'FORBIDDEN')
      return callback()
    }
    const runners = {
      employees:{status:(id) => this.employeeRepository.update(id,{status},session),delete:(id) => this.employeeRepository.delete(id,session)},
      users:{status:(id) => this.setUserStatus(id,status,session),delete:(id) => admin(() => this.userRepository.delete(id,session.userId,{audit:false}))},
      departments:{status:(id) => this.organizationRepository.update('departments',id,{status},session),delete:(id) => this.organizationRepository.delete('departments',id,session)},
      teams:{status:(id) => this.organizationRepository.update('teams',id,{status},session),delete:(id) => this.organizationRepository.delete('teams',id,session)},
      periods:{status:(id) => admin(() => this.periodRepository.update(id,{status})),delete:(id) => admin(() => this.periodRepository.delete(id))},
      'evaluation-codes':{status:(id) => this.evaluationRepository.update(id,{status},session),delete:(id) => this.evaluationRepository.delete(id,session)},
      'verify-codes':{delete:(id) => this.taskRepository.deleteVerifyCode(id,session)},
      tasks:{delete:(id) => this.taskRepository.deleteTask(id,session)}
    }
    if (!Object.hasOwn(runners,resource) || !Object.hasOwn(runners[resource],action)) throw new AppError('不支持的批量操作')
    const idempotencyKey = input.idempotencyKey === undefined ? randomUUID() : normalize(input.idempotencyKey)
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(idempotencyKey)) throw new AppError('幂等请求标识无效')
    const requestHash = createHash('sha256').update(JSON.stringify({resource,action,status,ids})).digest('hex')
    const previous = this.database.prepare('SELECT * FROM batch_operations WHERE actor_id=? AND idempotency_key=?').get(session.userId,idempotencyKey)
    if (previous) {
      if (previous.request_hash !== requestHash) throw new AppError('相同幂等标识不能用于不同批量请求',409,'IDEMPOTENCY_CONFLICT')
      return this.get(session,previous.id)
    }
    const operationId = `batch_${randomUUID().replaceAll('-','')}`
    transaction(this.database,() => {
      const now = new Date().toISOString()
      this.database.prepare('INSERT INTO batch_operations VALUES (?,?,?,?,?,?,?,?,?)').run(operationId,session.userId,idempotencyKey,requestHash,resource,action,'running',now,now)
      const insert = this.database.prepare('INSERT INTO batch_operation_items VALUES (?,?,?,?,?)')
      ids.forEach((id,index) => insert.run(operationId,index,id,'pending',json({id,status:'pending',success:false})))
    })
    let interrupted = false
    for (const [index,id] of ids.entries()) {
      try {
        transaction(this.database,() => {
          const result = runners[resource][action](id)
          if (result && typeof result.then === 'function') throw new TypeError('Batch mutations must be synchronous')
          this.writeItem(operationId,index,{id,status:'succeeded',success:true})
          appendAuditRecord(this.database,'batch.item',{operationId,resource,action,itemId:id,outcome:'succeeded'},session)
        })
      } catch (error) {
        const normalized = normalizeError(error)
        interrupted = normalized.status >= 500
        transaction(this.database,() => {
          this.writeItem(operationId,index,{id,status:'failed',success:false,message:normalized.message,code:normalized.code})
          appendAuditRecord(this.database,'batch.item',{operationId,resource,action,itemId:id,outcome:'failed',code:normalized.code},session)
          if (interrupted) for (let skipped = index+1; skipped < ids.length; skipped++) this.writeItem(operationId,skipped,{id:ids[skipped],status:'skipped',success:false,message:'前序系统错误，尚未执行',code:'BATCH_INTERRUPTED'})
        })
        if (interrupted) break
      }
    }
    transaction(this.database,() => this.finish(operationId,interrupted ? 'interrupted' : 'completed',session))
    return this.get(session,operationId)
  }
}
