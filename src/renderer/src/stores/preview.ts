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

    /** LUT 评分筛选：精确匹配的星级集合（0 = 未评分；空数组 = 不筛选） */
    lutRatingFilter: [] as number[],

    /** 照片评分筛选：与 LUT 评分互相独立 */
    photoRatingFilter: [] as number[],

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

    /** 经过标签、名称搜索与评分筛选后的 LUT —— 左栏列表与 LUT 浏览网格共用 */
    filteredLuts(state): LutMeta[] {
      const lib = useLibraryStore()
      const query = state.lutQuery.trim().toLowerCase()
      const ratings = state.lutRatingFilter
      return lib.luts.filter((l) => {
        if (
          state.activeTagIds.length > 0 &&
          !l.tagIds.some((t) => state.activeTagIds.includes(t))
        ) {
          return false
        }
        if (ratings.length > 0 && !ratings.includes(l.rating)) return false
        if (!query) return true
        return (
          l.name.toLowerCase().includes(query) || l.fileName.toLowerCase().includes(query)
        )
      })
    },

    /** 经过评分筛选后的照片 —— 照片浏览的网格、导航、选择与导出共用 */
    filteredPhotos(state): PhotoMeta[] {
      const lib = useLibraryStore()
      const ratings = state.photoRatingFilter
      if (ratings.length === 0) return lib.photos
      return lib.photos.filter((p) => ratings.includes(p.rating))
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

    /**
     * 目录切换后校准底图。
     * 底图 id 可能指向上一个目录的照片——它已不在 library.photos 里，
     * 于是布局按兜底比例排格子、实际画的却是那张旧照片（缩略图出现黑边），
     * 对比弹窗也找不到底图而空白。落回当前目录的第一张即可。
     */
    syncBasePhoto(): void {
      const lib = useLibraryStore()
      const photos = lib.photos
      if (photos.length === 0) {
        this.basePhotoId = null
        return
      }
      if (this.basePhotoId == null || !photos.some((p) => p.id === this.basePhotoId)) {
        this.basePhotoId = photos[0].id
      }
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
      this.clampFocus()
      this.bump()
    },

    /* ---- 评分筛选（两个模式各自独立） ---- */

    toggleLutRatingFilter(rating: number): void {
      this.lutRatingFilter = toggleValue(this.lutRatingFilter, rating)
      this.clampFocus()
      this.bump()
    },

    clearLutRatingFilter(): void {
      this.lutRatingFilter = []
      this.clampFocus()
      this.bump()
    },

    togglePhotoRatingFilter(rating: number): void {
      this.photoRatingFilter = toggleValue(this.photoRatingFilter, rating)
      // 被筛掉的照片不应继续留在选中集合里
      const visible = new Set(this.filteredPhotos.map((p) => p.id))
      this.selectedPhotoIds = this.selectedPhotoIds.filter((id) => visible.has(id))
      this.clampFocus()
      this.bump()
    },

    clearPhotoRatingFilter(): void {
      this.photoRatingFilter = []
      this.clampFocus()
      this.bump()
    },

    clampFocus(): void {
      const total = this.gridLength()
      if (total <= 0) this.focusIndex = 0
      else if (this.focusIndex >= total) this.focusIndex = total - 1
    },

    /** 评分变化后可能让照片不再匹配当前筛选：从选中集合中移除不可见的项 */
    prunePhotoSelection(): void {
      const visible = new Set(this.filteredPhotos.map((p) => p.id))
      const next = this.selectedPhotoIds.filter((id) => visible.has(id))
      if (next.length !== this.selectedPhotoIds.length) this.selectedPhotoIds = next
      this.clampFocus()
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
      const order = this.filteredPhotos.map((p) => p.id)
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
      this.selectedPhotoIds = this.filteredPhotos.map((p) => p.id)
    },

    clearPhotoSelection(): void {
      this.selectedPhotoIds = []
    },

    /** 当前弹窗对象在网格中的位置（LUT 浏览 = LUT 序号；相片浏览 = 照片序号） */
    viewingIndex(): number {
      if (this.mode === 'lut') {
        return this.filteredLuts.findIndex((l) => l.id === this.viewingLutId)
      }
      return this.filteredPhotos.findIndex((p) => p.id === this.basePhotoId)
    },

    viewingTotal(): number {
      if (this.mode === 'lut') return this.filteredLuts.length
      return this.filteredPhotos.length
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
      const photo = this.filteredPhotos[next]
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
      return this.filteredPhotos.length
    },

    bump(): void {
      this.renderEpoch++
    }
  }
})

function toggleValue(list: number[], value: number): number[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value]
}
