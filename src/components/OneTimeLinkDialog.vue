<script setup lang="ts">
import { ElMessage } from 'element-plus'
const props = defineProps<{ modelValue: string }>()
const emit = defineEmits<{ 'update:modelValue': [value: string] }>()
async function copy() {
  try {
    await navigator.clipboard.writeText(props.modelValue)
    ElMessage.success('时效链接已复制')
  } catch { ElMessage.warning('无法自动复制，请选中下方链接手动复制') }
}
</script>

<template>
  <el-dialog :model-value="Boolean(modelValue)" title="保存本次时效链接" width="min(640px,94vw)" :close-on-click-modal="false" @close="emit('update:modelValue','')">
    <p>完整链接仅在此处显示一次。关闭后只能撤销或重新签发，请先将链接交给对应评价人。</p>
    <el-input :model-value="modelValue" type="textarea" :rows="3" readonly aria-label="本次时效链接"/>
    <p class="hint">评价人点击“开始限时评价”后才开始倒计时。可在原标签页恢复已领取的会话，刷新页面不会延长有效期。</p>
    <template #footer><el-button @click="emit('update:modelValue','')">已保存，关闭</el-button><el-button type="primary" @click="copy">复制链接</el-button></template>
  </el-dialog>
</template>

<style scoped>
p{color:var(--text);line-height:1.7}.hint{color:var(--muted);font-size:13px}
</style>
