import { type Ref, ref } from 'vue'
import { defineStore } from 'pinia'

/** `[xmin, ymin, xmax, ymax]` in degrees. */
export type Bbox = [number, number, number, number]

export const useAppStore = defineStore('app', () => {
  const query: Ref<string> = ref('')
  const queryLoading: Ref<boolean> = ref(false)
  const queryError: Ref<boolean> = ref(false)
  const legend: Ref<(string | number)[]> = ref([])
  const sidebarOpen: Ref<boolean> = ref(
    typeof window !== 'undefined' ? window.innerWidth >= 768 : true,
  )
  const querySubmitted: Ref<boolean> = ref(false)
  const selectedCoordinates: Ref<[number, number] | null> = ref(null)
  const selectedBbox: Ref<Bbox | null> = ref(null)
  const resetView: Ref<boolean> = ref(false)

  function setLegend(value: (string | number)[]) {
    legend.value = value
  }
  function setQuery(value: string) {
    query.value = value
  }
  function setQueryLoading(value: boolean) {
    queryLoading.value = value
  }
  function setQueryError(value: boolean) {
    queryError.value = value
  }
  function toggleSidebar() {
    sidebarOpen.value = !sidebarOpen.value
  }
  function setQuerySubmitted(value: boolean) {
    querySubmitted.value = value
  }
  // A point and a bbox would each move the map, so setting one drops the other.
  function setSelectedCoordinates(value: [number, number] | null) {
    selectedCoordinates.value = value
    if (value) selectedBbox.value = null
  }
  function setSelectedBbox(value: Bbox | null) {
    selectedBbox.value = value
    if (value) selectedCoordinates.value = null
  }
  function triggerResetView() {
    resetView.value = true
  }
  function clearResetView() {
    resetView.value = false
  }
  return {
    legend,
    setLegend,
    query,
    setQuery,
    queryLoading,
    setQueryLoading,
    queryError,
    setQueryError,
    sidebarOpen,
    toggleSidebar,
    querySubmitted,
    setQuerySubmitted,
    selectedCoordinates,
    setSelectedCoordinates,
    selectedBbox,
    setSelectedBbox,
    resetView,
    triggerResetView,
    clearResetView,
  }
})
