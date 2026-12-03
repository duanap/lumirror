<script setup lang="ts">
import { ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { api, unwrap } from '../lib/api'
import { reauthenticate } from '../lib/reauth'
import type { BackendUser } from '../types'

interface Grant { userId:string; username:string; reason:string; createdAt:string }
const props = defineProps<{ activity: {id:string;name:string} | null }>()
const emit = defineEmits<{close:[]}>()
const users = ref<BackendUser[]>([])
const grants = ref<Grant[]>([])
const userId = ref('')
const reason = ref('')
const loading = ref(false)
const saving = ref(false)
async function load() {
  const id = props.activity?.id
  if (!id) return
  loading.value = true
  try {
    const [grantData,userData] = await Promise.all([
      api.get<{items:Grant[]}>(`/admin/evaluation-codes/${id}/access-grants`),api.get<{items:BackendUser[]}>('/admin/users')
    ])
    if (props.activity?.id !== id) return
    grants.value = unwrap(grantData).items
    users.value = unwrap(userData).items.filter((user) => user.status==='active' && ['leader','team_leader'].includes(user.role))
  } catch (error) { ElMessage.error(error instanceof Error ? error.message : '授权记录加载失败') }
  finally { loading.value = false }
}
async function grant() {
  if (!props.activity || saving.value) return
  if (!userId.value) return ElMessage.warning('请选择授权账号')
  if (reason.value.trim().length<5 || reason.value.trim().length>500) return ElMessage.warning('请输入 5–500 字的授权原因')
  const activityId = props.activity.id
  saving.value = true
  try {
    await reauthenticate('授予此活动的历史查看权限')
    await api.post(`/admin/evaluation-codes/${activityId}/access-grants`,{userId:userId.value,reason:reason.value.trim()})
    reason.value = ''
    userId.value = ''
    ElMessage.success('历史查看权限已授予')
    await load()
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') ElMessage.error(error instanceof Error ? error.message : '授权失败')
  } finally { saving.value = false }
}
async function revoke(grant:Grant) {
  if (!props.activity || saving.value) return
  const activityId = props.activity.id
  try {
    const result = await ElMessageBox.prompt(`撤销“${grant.username}”对此活动的额外历史查看权限。请输入原因（5–500 字）。`,'撤销历史授权',{
      inputValidator:(value:string) => Boolean(value && value.trim().length>=5 && value.trim().length<=500) || '请输入 5–500 字的原因',confirmButtonText:'继续',cancelButtonText:'取消'
    })
    await reauthenticate('撤销历史查看权限')
    await api.post(`/admin/evaluation-codes/${activityId}/revoke-access`,{userId:grant.userId,reason:result.value.trim()})
    ElMessage.success('额外历史查看权限已撤销')
    await load()
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') ElMessage.error(error instanceof Error ? error.message : '撤销失败')
  }
}
watch(() => props.activity?.id,() => { userId.value='';reason.value='';grants.value=[];void load() })
</script>

<template>
  <el-dialog :model-value="Boolean(activity)" title="历史查看授权" width="min(720px,94vw)" :close-on-click-modal="false" @close="emit('close')">
    <p><b>{{activity?.name}}</b></p>
    <el-alert title="活动保留创建时的归属。额外授权仅允许查看该活动及已发布结果，不授予修改活动或管理邀请码的权限。" type="info" :closable="false"/>
    <el-form label-position="top" class="grant-form" @submit.prevent="grant">
      <el-form-item label="授权账号"><el-select v-model="userId" filterable placeholder="选择主管或团队负责人" style="width:100%"><el-option v-for="user in users" :key="user.id" :label="`${user.displayName} (${user.username}) · ${user.roleLabel}`" :value="user.id"/></el-select></el-form-item>
      <el-form-item label="授权原因"><el-input v-model="reason" type="textarea" :rows="2" maxlength="500" show-word-limit placeholder="例如：组织调整后负责复盘该活动"/></el-form-item>
      <el-button type="primary" :loading="saving" native-type="submit">授予历史查看权限</el-button>
    </el-form>
    <h4>已授予的额外权限</h4>
    <div v-loading="loading" class="grant-list">
      <article v-for="item in grants" :key="item.userId" class="grant-item"><div><b>{{item.username}}</b><p>{{item.reason}}</p><small>{{item.createdAt}}</small></div><el-button type="danger" link @click="revoke(item)">撤销</el-button></article>
      <el-empty v-if="!loading&&!grants.length" description="暂无额外授权" :image-size="60"/>
    </div>
  </el-dialog>
</template>

<style scoped>
p{line-height:1.7;overflow-wrap:anywhere}.grant-form{margin-top:20px}.grant-list{display:grid;gap:10px;max-height:240px;overflow:auto}.grant-item{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:14px;border:1px solid var(--line);border-radius:10px;background:var(--surface)}.grant-item div{min-width:0}.grant-item p{margin:5px 0;color:var(--text);font-size:13px}.grant-item small{color:var(--muted)}
</style>
