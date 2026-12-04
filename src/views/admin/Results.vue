<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { useRoute } from 'vue-router'
import AdminPage from '../../components/AdminPage.vue'
import TablePagination from '../../components/TablePagination.vue'
import { api, unwrap } from '../../lib/api'
import { can, getStoredUser } from '../../lib/auth'
import { useServerPagination } from '../../lib/pagination'
import type { PublishedResultRow, ResultsResponse } from '../../types'

const data = ref<ResultsResponse>({items:[],activities:[],activity:null,rules:[],targetType:'employee',total:0,limit:20,offset:0})
const route = useRoute()
const selected = ref(String(route.query.evaluationCodeId || ''))
const loading = ref(false)
const publishing = ref(false)
const exporting = ref(false)
let loadVersion = 0
const pagination = useServerPagination()
const { page, pageSize, total } = pagination
const enabledRules = computed(() => data.value.rules.filter((rule) => rule.enabled))
const publicationStatus = computed(() => data.value.publicationStatus || data.value.activity?.publicationStatus || 'unpublished')
const minimumSampleSize = computed(() => data.value.minimumSampleSize || data.value.activity?.minSampleSize || 3)
const canManage = computed(() => can(getStoredUser(),'activities:write'))
const canPublish = computed(() => data.value.canPublish ?? (canManage.value && Boolean(data.value.activity) && ['ended','terminated','archived'].includes(data.value.activity?.status || '') && publicationStatus.value !== 'published'))
const canWithdraw = computed(() => data.value.canWithdraw ?? (canManage.value && publicationStatus.value === 'published'))
const publicationLabel = computed(() => ({unpublished:'尚未发布',published:'已发布固定结果',withdrawn:'结果已撤回'}[publicationStatus.value]))

async function load() {
  const version = ++loadVersion
  loading.value = true
  try {
    const result = unwrap(await api.get<ResultsResponse>(`/admin/results?${pagination.query({evaluationCodeId:selected.value})}`))
    if (version !== loadVersion) return
    data.value = result
    pagination.accept(result)
    if (result.activity?.id) selected.value = result.activity.id
  } catch (error) { if (version === loadVersion) ElMessage.error(error instanceof Error ? error.message : '结果加载失败') }
  finally { if (version === loadVersion) loading.value = false }
}
function changeActivity() { pagination.reset(); void load() }

async function publish() {
  if (!selected.value || publishing.value) return
  try {
    await ElMessageBox.confirm(
      publicationStatus.value === 'withdrawn'
        ? '重新显示先前已经固定的发布结果。不会重新计算或加入新的评分。'
        : `结果发布后将固定保存。每个对象至少需要 ${minimumSampleSize.value} 个独立评价资格，不足样本量的分数和排名会隐藏；活动与评分范围将被冻结。`,
      publicationStatus.value === 'withdrawn' ? '恢复已发布结果' : '发布评价结果',
      {type:'warning',confirmButtonText:'确认发布',cancelButtonText:'取消'}
    )
    publishing.value = true
    await api.post(`/admin/evaluation-codes/${selected.value}/publish`)
    ElMessage.success('评价结果已发布')
    await load()
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') ElMessage.error(error instanceof Error ? error.message : '发布失败')
  } finally { publishing.value = false }
}
async function withdraw() {
  try {
    const {value:reason} = await ElMessageBox.prompt('撤回后，结果、看板和统计导出将隐藏这份结果。固定快照会保留，再次发布时恢复同一份结果。请输入撤回原因（5–500 字）。','撤回结果',{type:'warning',inputValidator:(value:string) => Boolean(value && value.trim().length>=5 && value.trim().length<=500) || '请输入 5–500 字的原因',confirmButtonText:'确认撤回'})
    await api.post(`/admin/evaluation-codes/${selected.value}/withdraw`,{reason})
    ElMessage.success('结果已撤回')
    await load()
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') ElMessage.error(error instanceof Error ? error.message : '撤回失败')
  }
}
function score(value: unknown, row: PublishedResultRow) {
  if (publicationStatus.value !== 'published') return '未发布'
  return row.suppressed ? '样本不足' : value == null ? '—' : String(value)
}
function escapeHtml(value: unknown) {
  return String(value ?? '').replace(/[&<>"']/g,(char) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char] || char))
}
async function exportExcel() {
  if (publicationStatus.value !== 'published' || !selected.value || exporting.value) return
  exporting.value = true
  try {
    const allRows: PublishedResultRow[] = []
    let expectedPublication = ''
    let offset = 0
    while (true) {
      const result = unwrap(await api.get<ResultsResponse>(`/admin/results?${new URLSearchParams({evaluationCodeId:selected.value,limit:'200',offset:String(offset)})}`))
      if ((result.publicationStatus || result.activity?.publicationStatus) !== 'published') throw new Error('结果已撤回，请刷新后重试')
      const identity = result.publicationId || result.activity?.publishedAt || selected.value
      if (expectedPublication && expectedPublication !== identity) throw new Error('发布版本已变化，请刷新后重试')
      expectedPublication = identity
      allRows.push(...result.items)
      offset += result.items.length
      if (!result.items.length || offset >= result.total) break
    }
    const identityHeaders = data.value.targetType === 'team' ? ['排名','团队名称','所属部门','团队人数','评价人数'] : ['排名','员工姓名','性别','团队','岗位','评价人数']
    const headers = [...identityHeaders,...enabledRules.value.map((rule) => `${rule.name}${rule.operation === 'subtract' ? '（减少）' : ''}平均分`),'综合平均分']
    const body = allRows.map((row) => [
      ...(data.value.targetType === 'team'
        ? [score(row.rank,row),row.name,row.departmentName,row.memberCount,row.reviewCount ?? '—']
        : [score(row.rank,row),row.name,row.genderLabel,row.teamName,row.position,row.reviewCount ?? '—']),
      ...enabledRules.value.map((rule) => score(row.values?.[rule.id],row)),score(row.total,row)
    ])
    const table = `<table border="1"><thead><tr>${headers.map((value) => `<th>${escapeHtml(value)}</th>`).join('')}</tr></thead><tbody>${body.map((row) => `<tr>${row.map((value) => `<td>${escapeHtml(value)}</td>`).join('')}</tr>`).join('')}</tbody></table>`
    const blob = new Blob(['\ufeff',`<!doctype html><html><head><meta charset="UTF-8"></head><body>${table}</body></html>`],{type:'application/vnd.ms-excel;charset=utf-8'})
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = `${data.value.activity?.name || 'Lumirror'}-已发布结果.xls`
    link.click()
    URL.revokeObjectURL(link.href)
  } catch (error) { ElMessage.error(error instanceof Error ? error.message : '导出失败') }
  finally { exporting.value = false }
}
onMounted(load)
</script>

<template>
  <AdminPage title="评分结果" description="活动结束后手动发布固定结果；达到最小样本量的对象才显示分数和排名。">
    <template #actions><el-button :loading="exporting" :disabled="publicationStatus!=='published'||!total" @click="exportExcel">导出已发布结果</el-button></template>
    <div class="filters">
      <el-select v-model="selected" :disabled="exporting||publishing" placeholder="选择评价活动" style="width:360px" @change="changeActivity"><el-option v-for="item in data.activities" :key="item.id" :label="`${item.name} · ${item.targetType==='team'?'团队评价':'成员评价'}`" :value="item.id"/></el-select>
      <el-button @click="load">刷新</el-button>
      <el-button v-if="canPublish" type="primary" :loading="publishing" @click="publish">{{publicationStatus==='withdrawn'?'恢复发布':'发布结果'}}</el-button>
      <el-button v-if="canWithdraw" type="warning" plain @click="withdraw">撤回结果</el-button>
    </div>
    <el-alert :title="publicationLabel" :type="publicationStatus==='published'?'success':'info'" :closable="false" show-icon class="publication-notice">
      <template #default><span v-if="publicationStatus==='published'">每个对象至少 {{minimumSampleSize}} 个独立评价资格；样本不足的分数和排名已隐藏。匿名邀请码数量不能证明对应不同自然人。</span><span v-else>当前仅显示活动与参与进度。评分、排名与趋势将在活动结束并发布后展示。</span></template>
    </el-alert>
    <div class="panel table-wrap">
      <el-table v-loading="loading" :data="data.items" empty-text="暂无可展示的结果">
        <el-table-column label="排名" width="100"><template #default="{row}">{{score(row.rank,row)}}</template></el-table-column>
        <el-table-column prop="name" :label="data.targetType==='team'?'团队名称':'员工姓名'" min-width="120"/>
        <template v-if="data.targetType==='team'"><el-table-column prop="departmentName" label="所属部门"/><el-table-column prop="memberCount" label="团队人数" width="90"/></template>
        <template v-else><el-table-column prop="genderLabel" label="性别" width="75"/><el-table-column prop="teamName" label="团队"/><el-table-column prop="position" label="岗位"/></template>
        <el-table-column label="评价人数" width="100"><template #default="{row}">{{row.reviewCount??'—'}}</template></el-table-column>
        <el-table-column v-for="rule in enabledRules" :key="rule.id" :label="`${rule.name}${rule.operation==='subtract'?'（减）':''}`" min-width="110"><template #default="{row}">{{score(row.values?.[rule.id],row)}}</template></el-table-column>
        <el-table-column label="综合平均分" width="120"><template #default="{row}"><b class="total" :class="{suppressed:row.suppressed}">{{score(row.total,row)}}</b></template></el-table-column>
      </el-table>
    </div>
    <TablePagination v-model:page="page" v-model:page-size="pageSize" :total="total" @change="load"/>
  </AdminPage>
</template>

<style scoped>
.filters{display:flex;gap:10px;flex-wrap:wrap;margin:22px 0 16px}.publication-notice{margin-bottom:16px}.total{color:var(--brand);font-size:17px}.total.suppressed{color:var(--muted);font-size:13px}@media(max-width:600px){.filters{align-items:stretch;flex-direction:column}.filters .el-select{width:100%!important}.filters .el-button{margin-left:0}}
</style>
