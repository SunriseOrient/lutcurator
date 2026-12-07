import { defineStore } from 'pinia'
import type { LutMeta, PhotoMeta } from '@shared/types'
import { useLibraryStore } from './library'
import { useSettingsStore } from './settings'

export type BrowseMode = 'lut' | 'photo'

let persistTimer: ReturnType<typeof setTimeout> | null = null
function queueIntensityPersist(value: number): void {
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = setTimeout(() => {
    const settings = useSettingsStore()
    void settings.patch({ intensity: value })
  }, 500)
}

export const usePreviewStore = defineStore('preview', {
  state: () => ({
    mode: 'lut' as BrowseMode,

    /**
     * 全局生效 LUT —— 只能由左栏 LUT 列表点击修改。
     * 控制：相片浏览模式的网格内容、标题栏导出的 LUT。
     */
    effectiveLutId: null as number | null,

    /** 对比弹窗中正在查看的 LUT —— 与 effectiveLutId 完全独立，弹窗导出用它 */
    viewingLutId: null as number | null,

    /** 弹窗是否打开 */
    modalOpen: false,

    /** LUT 浏览模式的底图照片 */
    basePhotoId: null as number | null,

    /** LUT 强度 0..1 */
    intensity: 1,

    /** 标签筛选（或关系） */
    activeTagIds: [] as number[],

    /** LUT 名称搜索词（由左栏放大镜输入框回车确认后写入） */
    lutQuery: '',

    /** 对比弹窗是否最大化（铺满主窗体，隐藏右侧信息栏） */
    compareMaximized: false,

    /** 相片浏览模式的多选集合 */
    selectedPhotoIds: [] as number[],

    /** 弹窗内分割线位置 0..1 */
    split: 0.5,

    /**
     * 旁通：预览时不应用任何 LUT，只看原图。
     * 仅影响预览，不影响导出——导出始终应用当前生效 LUT。
     */
    bypassLut: false,

    /** 网格投影缓存版本号：任何影响渲染的状态变化都 +1 */
    renderEpoch: 0,

    /** 键盘导航焦点在网格中的序号 */
    focusIndex: 0
  }),

  getters: {
    effectiveLut(state): LutMeta | undefined {
      const lib = useLibraryStore()
      return lib.luts.find((l) => l.id === state.effectiveLutId)
    },
    viewingLut(state): LutMeta | undefined {
      const lib = useLibraryStore()
      return lib.luts.find((l) => l.id === state.viewingLutId)
    },
    basePhoto(state): PhotoMeta | undefined {
      if (state.basePhotoId == null) return undefined
      const lib = useLibraryStore()
      return lib.photos.find((p) => p.id === state.basePhotoId)
    },

    /** 网格渲染时按 O(1) 查询选中状态，避免每条都 Array.includes */
    selectedPhotoSet(state): Set<number> {
      return new Set(state.selectedPhotoIds)
    },

    /** 经过标签与名称搜索筛选后的 LUT —— 左栏列表与 LUT 浏览网格共用同一份结果 */
    filteredLuts(state): LutMeta[] {
      const lib = useLibraryStore()
      const query = state.lutQuery.trim().toLowerCase()
      return lib.luts.filter((l) => {
        if (
          state.activeTagIds.length > 0 &&
          !l.tagIds.some((t) => state.activeTagIds.includes(t))
        ) {
          return false
        }
        if (!query) return true
        return (
          l.name.toLowerCase().includes(query) || l.fileName.toLowerCase().includes(query)
        )
      })
    }
  },

  actions: {
    async init(): Promise<void> {
      const settings = useSettingsStore()
      this.intensity = settings.data.intensity ?? 1
      const lib = useLibraryStore()
      const first = lib.luts.find((l) => l.status === 'valid')
      if (first) this.effectiveLutId = first.id
      const firstPhoto = lib.photos[0]
      if (firstPhoto) this.basePhotoId = firstPhoto.id
    },

    /** 左栏点击：改变全局生效 LUT */
    async setEffectiveLut(lutId: number): Promise<void> {
      this.effectiveLutId = lutId
      this.bump()
      await window.lutelier.lut.touch(lutId)
      const settings = useSettingsStore()
      await settings.patch({ intensity: this.intensity })
    },

    /** 点击网格单元：只开弹窗，绝不修改 effectiveLutId */
    openCompare(lutId: number): void {
      this.viewingLutId = lutId
      this.compareMaximized = false
      this.modalOpen = true
    },

    closeCompare(): void {
      this.modalOpen = false
      this.viewingLutId = null
      this.compareMaximized = false
    },

    setCompareMaximized(v: boolean): void {
      this.compareMaximized = v
    },

    setBasePhoto(photoId: number): void {
      this.basePhotoId = photoId
      this.bump()
    },

    setIntensity(v: number): void {
      this.intensity = Math.min(1, Math.max(0, v))
      this.bump()
      // 拖拽滑杆时不逐帧写盘，防抖后再持久化
      queueIntensityPersist(this.intensity)
    },

    setSplit(v: number): void {
      this.split = Math.min(1, Math.max(0, v))
    },

    toggleTag(tagId: number): void {
      const i = this.activeTagIds.indexOf(tagId)
      if (i >= 0) this.activeTagIds.splice(i, 1)
      else this.activeTagIds.push(tagId)
      this.bump()
    },

    clearTags(): void {
      this.activeTagIds = []
      this.bump()
    },

    /** 放大镜搜索：回车确认后过滤 LUT 列表与 LUT 浏览网格；传空串即还原 */
    setLutQuery(query: string): void {
      this.lutQuery = query.trim()
      this.bump()
    },

    setMode(mode: BrowseMode): void {
      this.mode = mode
      this.bump()
    },

    togglePhotoSelection(photoId: number, mode: 'single' | 'toggle' | 'range'): void {
      if (mode === 'single') {
        this.selectedPhotoIds = [photoId]
        return
      }
      if (mode === 'toggle') {
        const i = this.selectedPhotoIds.indexOf(photoId)
        if (i >= 0) this.selectedPhotoIds.splice(i, 1)
        else this.selectedPhotoIds.push(photoId)
        return
      }
      const lib = useLibraryStore()
      const order = lib.photos.map((p) => p.id)
      const anchor = this.selectedPhotoIds[this.selectedPhotoIds.length - 1] ?? photoId
      const a = order.indexOf(anchor)
      const b = order.indexOf(photoId)
      if (a < 0 || b < 0) {
        this.selectedPhotoIds = [photoId]
        return
      }
      const [lo, hi] = a <= b ? [a, b] : [b, a]
      this.selectedPhotoIds = order.slice(lo, hi + 1)
    },

    selectAllPhotos(): void {
      const lib = useLibraryStore()
      this.selectedPhotoIds = lib.photos.map((p) => p.id)
    },

    clearPhotoSelection(): void {
      this.selectedPhotoIds = []
    },

    /** 当前弹窗对象在网格中的位置（LUT 浏览 = LUT 序号；相片浏览 = 照片序号） */
    viewingIndex(): number {
      if (this.mode === 'lut') {
        return this.filteredLuts.findIndex((l) => l.id === this.viewingLutId)
      }
      const lib = useLibraryStore()
      return lib.photos.findIndex((p) => p.id === this.basePhotoId)
    },

    viewingTotal(): number {
      if (this.mode === 'lut') return this.filteredLuts.length
      return useLibraryStore().photos.length
    },

    canStep(delta: number): boolean {
      const i = this.viewingIndex()
      const next = i + delta
      return i >= 0 && next >= 0 && next < this.viewingTotal()
    },

    /** 弹窗内切换上一个 / 下一个：LUT 浏览换 LUT，相片浏览换照片 */
    stepViewing(delta: number): void {
      if (!this.canStep(delta)) return
      const next = this.viewingIndex() + delta
      if (this.mode === 'lut') {
        const lut = this.filteredLuts[next]
        if (lut) this.viewingLutId = lut.id
        return
      }
      const lib = useLibraryStore()
      const photo = lib.photos[next]
      if (photo) {
        this.basePhotoId = photo.id
        this.selectedPhotoIds = [photo.id]
        this.bump()
      }
    },

    toggleBypass(): void {
      this.bypassLut = !this.bypassLut
      this.bump()
    },

    setFocus(index: number, total: number): void {
      if (total <= 0) {
        this.focusIndex = 0
        return
      }
      this.focusIndex = Math.min(total - 1, Math.max(0, index))
    },

    /** 当前网格的条目数（LUT 浏览 = 筛选后的 LUT；相片浏览 = 当前目录照片） */
    gridLength(): number {
      if (this.mode === 'lut') return this.filteredLuts.length
      return useLibraryStore().photos.length
    },

    bump(): void {
      this.renderEpoch++
    }
  }
})
