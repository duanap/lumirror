<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import { api, unwrap } from '../lib/api'
import { clearAuth } from '../lib/auth'

interface AdminSession { id: string; createdAt: string; expiresAt: string; current: boolean }
const router = useRouter()
const sessions = ref<AdminSession[]>([])
const loading = ref(false)
async function load() {
  loading.value = true
  try { sessions.value = unwrap(await api.get<{items:AdminSession[]}>('/admin/sessions')).items }
  catch (error) { ElMessage.error(error instanceof Error ? error.message : '会话加载失败') }
  finally { loading.value = false }
}
async function revoke(session: AdminSession) {
  try {
    await ElMessageBox.confirm(session.current ? '撤销后将退出当前浏览器。' : '撤销后，该浏览器将无法继续使用此登录会话。','撤销登录会话',{type:'warning',confirmButtonText:'确认撤销'})
    await api.delete(`/admin/sessions/${session.id}`)
    if (session.current) {
      clearAuth()
      await router.replace('/admin/login')
    } else {
      ElMessage.success('登录会话已撤销')
      await load()
    }
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') ElMessage.error(error instanceof Error ? error.message : '撤销失败')
  }
}
async function logoutAll() {
  try {
    await ElMessageBox.confirm('所有浏览器的旧会话都将失效，包括当前浏览器。','退出全部会话',{type:'warning',confirmButtonText:'确认退出'})
    await api.post('/admin/logout-all')
    clearAuth()
    await router.replace('/admin/login')
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') ElMessage.error(error instanceof Error ? error.message : '退出失败')
  }
}
onMounted(load)
</script>

<template>
  <section class="panel sessions">
    <div class="section-head"><h3>登录会话</h3><div><el-button size="small" @click="load">刷新</el-button><el-button size="small" type="danger" plain @click="logoutAll">退出全部会话</el-button></div></div>
    <p>退出登录会立即撤销相应会话。这里只显示当前账号的有效会话。</p>
    <ul v-loading="loading" class="session-list">
      <li v-for="session in sessions" :key="session.id" class="session-row">
        <el-tag :type="session.current?'success':'info'">{{session.current?'当前浏览器':'其他浏览器'}}</el-tag>
        <div class="dates"><span>登录时间：{{session.createdAt}}</span><span>到期时间：{{session.expiresAt}}</span></div>
        <el-button link type="danger" @click="revoke(session)">撤销</el-button>
      </li>
    </ul>
    <el-empty v-if="!loading&&!sessions.length" description="暂无有效会话" :image-size="70"/>
  </section>
</template>

<style scoped>
.sessions{grid-column:1/-1;padding:26px;min-width:0}.section-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}h3{margin:0;color:var(--ink);font-size:17px}p{color:var(--muted);line-height:1.6;font-size:13px}.session-list{display:grid;gap:10px;margin:0;padding:0;list-style:none}.session-row{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:16px;padding:14px;border:1px solid var(--line);border-radius:10px;background:var(--surface)}.dates{display:grid;gap:5px;color:var(--muted);font-size:13px;overflow-wrap:anywhere}@media(max-width:600px){.sessions{padding:20px}.session-row{grid-template-columns:1fr auto;gap:10px}.session-row .el-tag{width:max-content}.dates{grid-column:1/-1;grid-row:2}.session-row .el-button{grid-column:2;grid-row:1}}
</style>
