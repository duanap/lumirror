<script setup lang="ts">
defineProps<{message:string;loading?:boolean}>()
defineEmits<{retry:[]}>()
</script>

<template>
  <el-alert v-if="message" :title="message" type="error" :closable="false" show-icon class="load-error">
    <template #default><el-button size="small" :loading="loading" @click="$emit('retry')">重新加载</el-button></template>
  </el-alert>
</template>

<style scoped>
.load-error{margin:16px 0}.load-error .el-button{margin-top:8px}
</style>
