import { ElMessage, ElMessageBox } from 'element-plus'
import { ApiError, api, unwrap } from './api'

function reasonText(reason: unknown) {
  if (reason instanceof Error) return reason.message
  return String(reason || '未知失败原因')
}

export async function showBatchResult<T>(
  results: PromiseSettledResult<unknown>[],
  rows: T[],
  successText: string,
  label: (row: T) => string
) {
  const failures = results
    .map((result, index) => result.status === 'rejected' ? `${label(rows[index])}：${reasonText(result.reason)}` : '')
    .filter(Boolean)
  if (!failures.length) {
    ElMessage.success(successText)
    return
  }
  const successCount = results.length - failures.length
  ElMessage.warning(`已成功 ${successCount} 项，失败 ${failures.length} 项`)
  await ElMessageBox.alert(
    failures.slice(0, 12).join('\n') + (failures.length > 12 ? `\n...另有 ${failures.length - 12} 项失败` : ''),
    '批量操作失败原因',
    { type:'warning', confirmButtonText:'知道了' }
  )
}

type BatchAction = 'status' | 'delete'
type BatchResult = {
  operationId: string
  status: 'completed' | 'interrupted'
  items: Array<{ id: string; success: boolean; status?: 'succeeded' | 'failed' | 'skipped'; message?: string }>
  successCount: number
  failureCount: number
  skippedCount: number
}

export async function runBatchAction<T extends { id: string }>(
  resource: string,
  action: BatchAction,
  rows: T[],
  successText: string,
  label: (row: T) => string,
  extra: Record<string, unknown> = {}
): Promise<BatchResult> {
  const payload = { resource, action, ids:rows.map((row) => row.id), ...extra }
  const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(payload)))
  const storageKey = `lumirror.batch.${Array.from(new Uint8Array(digest),(byte) => byte.toString(16).padStart(2,'0')).join('')}`
  const idempotencyKey = sessionStorage.getItem(storageKey) || crypto.randomUUID()
  sessionStorage.setItem(storageKey,idempotencyKey)
  let data: BatchResult
  try {
    data = unwrap<BatchResult>(await api.post('/admin/batch',{...payload,idempotencyKey}))
    sessionStorage.removeItem(storageKey)
  } catch (error) {
    if (error instanceof ApiError && (error.status === 0 || error.status >= 500)) {
      throw new Error('批量操作状态尚未确认。请保留当前选择并重试，系统会查询同一次操作，避免重复执行。')
    }
    sessionStorage.removeItem(storageKey)
    throw error
  }
  const rowMap = new Map(rows.map((row) => [row.id, row]))
  const failures = data.items
    .filter((item) => !item.success)
    .map((item) => {
      const row = rowMap.get(item.id)
      return `${row ? label(row) : item.id}：${item.status==='skipped'?'未执行；':''}${item.message || '操作失败'}`
    })
  if (!failures.length) {
    ElMessage.success(successText)
    return data
  }
  ElMessage.warning(`已成功 ${data.successCount} 项，失败 ${data.failureCount} 项，未执行 ${data.skippedCount || 0} 项`)
  try {
    await ElMessageBox.confirm(
      failures.slice(0,12).join('\n') + (failures.length > 12 ? `\n...另有 ${failures.length-12} 项未成功` : '') + `\n操作编号：${data.operationId}`,
      '批量操作结果',
      {type:'warning',confirmButtonText:'仅重试未成功项',cancelButtonText:'保留结果'}
    )
    const unsuccessful = new Set(data.items.filter((item) => !item.success).map((item) => item.id))
    return runBatchAction(resource,action,rows.filter((row) => unsuccessful.has(row.id)),successText,label,extra)
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') throw error
  }
  return data
}
