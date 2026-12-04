<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import AdminPage from '../../components/AdminPage.vue'
import { ApiError, api, unwrap } from '../../lib/api'
import { clearAuth } from '../../lib/auth'
import { reauthenticate } from '../../lib/reauth'

interface ImportPreview {
  uploadId: string
  previewHash: string
  revision: string
  counts: Record<string, number>
  retainedAccounts: number
  expiresAt: string
}
interface AuditItem { id: string; action: string; actorName?: string; createdAt: string }
const router = useRouter()
const file = ref<File>()
const fileInput = ref<HTMLInputElement>()
const logs = ref<AuditItem[]>([])
const cleaning = ref(false)
const importing = ref(false)
const exporting = ref(false)
const maxUploadBytes = 50 * 1024 * 1024

function choose(event: Event) {
  const selected = (event.target as HTMLInputElement).files?.[0]
  if (selected && selected.size > maxUploadBytes) {
    ElMessage.warning('文件超过网页恢复的 50 MiB 上限，请使用部署文档中的离线恢复工具')
    ;(event.target as HTMLInputElement).value = ''
    file.value = undefined
    return
  }
  file.value = selected
}
function saveJson(data: unknown, filename: string) {
  const blob = new Blob([JSON.stringify(data,null,2)],{type:'application/json'})
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}
async function backupPassword(confirm: boolean) {
  const { value } = await ElMessageBox.prompt(
    confirm ? '设置至少 12 位的备份加密口令，并单独保存。口令丢失后无法解密备份。' : '请输入导出这份备份时设置的加密口令。',
    confirm ? '设置备份口令' : '解密备份',
    {inputType:'password',inputValidator:(value:string) => (confirm ? value.length >= 12 : Boolean(value)) || (confirm ? '口令至少 12 位' : '请输入口令'),confirmButtonText:'继续',cancelButtonText:'取消',closeOnClickModal:false}
  )
  if (confirm) {
    await ElMessageBox.prompt('再次输入相同口令，以确认后续能够恢复备份。','确认备份口令',{
      inputType:'password',inputValidator:(confirmation:string) => confirmation === value || '两次口令不一致',confirmButtonText:'加密并导出',cancelButtonText:'取消',closeOnClickModal:false
    })
  }
  return value
}
async function download() {
  try {
    const data = unwrap(await api.get('/admin/export/json'))
    saveJson(data,`Lumirror-statistics-${new Date().toISOString().slice(0,10)}.json`)
    ElMessage.success('已导出发布后的匿名统计；该文件不可用于恢复系统')
  } catch (error) { ElMessage.error(error instanceof Error ? error.message : '导出失败') }
}
async function downloadFull() {
  if (exporting.value) return
  exporting.value = true
  try {
    await ElMessageBox.confirm('完整备份包含账号凭证摘要、任务与评分关联，采用口令加密。请将备份和口令分开保管。','导出加密业务备份',{type:'warning',confirmButtonText:'继续',cancelButtonText:'取消'})
    await reauthenticate('导出完整业务备份')
    const password = await backupPassword(true)
    const data = unwrap(await api.post('/admin/export/full-json',{confirm:'EXPORT_FULL_BACKUP',backupPassword:password},undefined,60_000))
    saveJson(data,`Lumirror-encrypted-backup-${new Date().toISOString().slice(0,10)}.json`)
    ElMessage.success('加密备份已导出，请单独保存备份口令')
    await loadLogs()
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') ElMessage.error(error instanceof Error ? error.message : '导出失败')
  } finally { exporting.value = false }
}
async function upload() {
  if (!file.value) return ElMessage.warning('请选择完整备份 JSON 文件')
  if (importing.value) return
  importing.value = true
  let restoring = false
  try {
    const data: unknown = JSON.parse(await file.value.text())
    await reauthenticate('预检并恢复业务备份')
    const encrypted = Boolean(data && typeof data === 'object' && 'format' in data && data.format === 'lumirror-encrypted-backup-v1')
    const password = encrypted ? await backupPassword(false) : undefined
    const preview = unwrap(await api.post<ImportPreview>('/admin/import/upload',{data,backupPassword:password},undefined,60_000))
    const counts = preview.counts
    await ElMessageBox.confirm(
      `预检通过：成员 ${counts.employees || 0}，活动 ${counts.evaluationCodes || 0}，任务 ${counts.tasks || 0}，评分 ${counts.scores || 0}。恢复前会保存当前数据备份；恢复将替换业务数据，保留 ${preview.retainedAccounts} 个现有后台账号，并使全部旧会话失效。`,
      '确认恢复业务备份',
      {type:'warning',confirmButtonText:'确认覆盖并恢复',cancelButtonText:'取消',closeOnClickModal:false}
    )
    restoring = true
    await api.post('/admin/import/restore',{uploadId:preview.uploadId,confirm:'IMPORT_REPLACE_DATA',previewHash:preview.previewHash,revision:preview.revision},undefined,60_000)
    file.value = undefined
    if (fileInput.value) fileInput.value.value = ''
    clearAuth()
    ElMessage.success('恢复成功，请重新登录')
    await router.replace('/admin/login')
  } catch (error) {
    if (error === 'cancel' || error === 'close') return
    if (restoring && error instanceof ApiError && (error.status === 0 || error.status >= 500)) {
      ElMessage.warning('尚未确认恢复结果，请重新登录并检查数据后再决定是否重试')
      return
    }
    ElMessage.error(error instanceof SyntaxError ? 'JSON 文件格式无效' : error instanceof Error ? error.message : '恢复失败')
  } finally { importing.value = false }
}
async function cleanup() {
  cleaning.value = true
  try {
    const result = unwrap<{removedLogs:number;removedSessions:number}>(await api.post('/admin/maintenance/cleanup'))
    ElMessage.success(`清理完成：移除日志 ${result.removedLogs} 条，过期会话 ${result.removedSessions} 个`)
    await loadLogs()
  } catch (error) { ElMessage.error(error instanceof Error ? error.message : '清理失败') }
  finally { cleaning.value = false }
}
async function loadLogs() {
  try { logs.value = unwrap(await api.get<{items:AuditItem[]}>('/admin/logs?limit=20')).items || [] }
  catch { logs.value = [] }
}
onMounted(loadLogs)
</script>

<template>
  <AdminPage title="导入与导出" description="匿名统计可分享；完整业务备份加密保存。服务器灾备还需单独备份数据库与部署配置。">
    <div class="io-grid">
      <section class="panel io-card">
        <h3>导出匿名统计报告</h3>
        <p>仅导出已发布、满足最小样本量的固定聚合结果，不包含任务、邀请码、评价人关联或审计日志。该文件不能用于恢复系统。</p>
        <el-button type="primary" @click="download">导出匿名统计 JSON</el-button>
        <el-button type="danger" plain :loading="exporting" @click="downloadFull">导出加密业务备份</el-button>
      </section>
      <section class="panel io-card">
        <h3>恢复完整业务备份</h3>
        <p>支持加密备份与兼容的历史 JSON。先上传预检，再确认恢复；网页上限 50 MiB，更大的备份请使用离线恢复工具。恢复后需重新登录。</p>
        <input ref="fileInput" type="file" accept="application/json,.json" aria-label="选择业务备份文件" :disabled="importing" @change="choose"/>
        <el-button type="warning" :loading="importing" @click="upload">上传预检并恢复</el-button>
      </section>
      <section class="panel io-card">
        <h3>维护清理</h3>
        <p>清理过期日志和会话，刷新时效邀请状态。已提交评分不会自动删除。</p>
        <el-button type="primary" plain :loading="cleaning" @click="cleanup">执行维护清理</el-button>
      </section>
      <section class="panel io-card logs">
        <div class="card-head"><h3>最近操作日志</h3><el-button size="small" @click="loadLogs">刷新</el-button></div>
        <el-empty v-if="!logs.length" description="暂无日志" :image-size="80"/>
        <div v-else class="log-list"><div v-for="item in logs" :key="item.id" class="log-item"><b>{{item.action}}</b><span>{{item.actorName || '系统'}} · {{item.createdAt}}</span></div></div>
      </section>
    </div>
  </AdminPage>
</template>

<style scoped>
.io-card{min-width:0}
.io-grid{display:grid;grid-template-columns:1fr 1fr;gap:20px;margin-top:24px}.io-card{padding:28px}.io-card h3{margin:0 0 10px}.io-card p{min-height:70px;color:var(--muted);line-height:1.7}.io-card input{display:block;max-width:100%;margin:18px 0}.io-card .el-button+.el-button{margin-left:10px}.card-head{display:flex;align-items:center;justify-content:space-between}.log-list{display:grid;gap:8px;max-height:250px;overflow:auto}.log-item{display:grid;gap:4px;padding:10px;border:1px solid var(--line);border-radius:8px;background:var(--surface)}.log-item b{color:var(--ink);font-size:13px}.log-item span{color:var(--muted);font-size:12px}@media(max-width:700px){.io-grid{grid-template-columns:1fr}.io-card .el-button+.el-button{margin:10px 0 0}}
</style>
