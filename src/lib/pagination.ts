import { computed, ref } from 'vue'

export interface PageResponse {
  total: number
  limit: number
  offset: number
}

export function useServerPagination() {
  const page = ref(1)
  const pageSize = ref(20)
  const total = ref(0)
  const offset = computed(() => (page.value - 1) * pageSize.value)
  function query(filters: Record<string, string> = {}) {
    const params = new URLSearchParams({ limit:String(pageSize.value), offset:String(offset.value) })
    for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value)
    return params.toString()
  }
  function accept(response: Partial<PageResponse>) {
    total.value = Number(response.total || 0)
  }
  function reset() { page.value = 1 }
  return { page, pageSize, total, offset, query, accept, reset }
}
