<script setup lang="ts">
import zhCn from 'element-plus/es/locale/lang/zh-cn'
defineProps<{ page: number; pageSize: number; total: number }>()
const emit = defineEmits<{
  'update:page': [value: number]
  'update:pageSize': [value: number]
  change: []
}>()
function changePage(value: number) {
  emit('update:page', value)
  emit('change')
}
function changeSize(value: number) {
  emit('update:pageSize', value)
  emit('update:page', 1)
  emit('change')
}
</script>

<template>
  <div class="table-pagination">
    <el-config-provider :locale="zhCn"><el-pagination :current-page="page" :page-size="pageSize" :total="total" :page-sizes="[20,50,100,200]" layout="total, sizes, prev, pager, next" :pager-count="5" @update:current-page="changePage" @update:page-size="changeSize"/></el-config-provider>
  </div>
</template>

<style scoped>
.table-pagination{display:flex;justify-content:flex-end;margin-top:16px;max-width:100%;overflow:auto;padding-bottom:4px}@media(max-width:600px){.table-pagination{justify-content:flex-start}.table-pagination :deep(.el-pagination){flex-wrap:wrap;row-gap:12px}}
</style>
