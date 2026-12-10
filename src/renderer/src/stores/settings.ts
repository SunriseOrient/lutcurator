import { defineStore } from 'pinia'
import type { AppSettings } from '@shared/types'

const FALLBACK: AppSettings = {
  theme: 'dark',
  thumbDensity: 'medium',
  previewQuality: 'balanced',
  intensity: 1,
  sidebarWidth: 244,
  treePaneRatio: 0.45,
  tagPaneHeight: 190,
  exportDefaults: {
    format: 'jpeg',
    quality: 90,
    nameTemplate: '{原名}_{lut}_{n}',
    overwrite: 'skip',
    keepExif: true,
    keepIcc: false
  }
}

/** 预览图质量 → 纹理解码尺寸。网格用于缩略图，弹窗用于对比大图。 */
const PREVIEW_SIZES: Record<AppSettings['previewQuality'], { grid: number; modal: number }> = {
  fine: { grid: 1024, modal: 3072 },
  balanced: { grid: 512, modal: 2048 },
  eco: { grid: 384, modal: 1280 }
}

export const useSettingsStore = defineStore('settings', {
  state: () => ({
    data: { ...FALLBACK, exportDefaults: { ...FALLBACK.exportDefaults } } as AppSettings,
    ready: false
  }),
  getters: {
    theme: (s) => s.data.theme,
    thumbDensity: (s) => s.data.thumbDensity,
    /** 当前预览质量对应的网格纹理尺寸 */
    gridTextureSize: (s) =>
      (PREVIEW_SIZES[s.data.previewQuality] ?? PREVIEW_SIZES.balanced).grid,
    /** 当前预览质量对应的对比弹窗纹理尺寸 */
    modalTextureSize: (s) =>
      (PREVIEW_SIZES[s.data.previewQuality] ?? PREVIEW_SIZES.balanced).modal
  },
  actions: {
    async load(): Promise<void> {
      const res = await window.lutelier.settings.get()
      // 合并默认值：旧版本持久化的设置缺少新增字段时也能安全读取
      if (res.ok) {
        this.data = {
          ...FALLBACK,
          ...res.data,
          exportDefaults: { ...FALLBACK.exportDefaults, ...res.data.exportDefaults }
        }
      }
      this.applyTheme()
      this.ready = true
    },
    async patch(partial: Partial<AppSettings>): Promise<void> {
      this.data = { ...this.data, ...partial }
      this.applyTheme()
      await window.lutelier.settings.set(partial)
    },
    async patchExport(partial: Partial<AppSettings['exportDefaults']>): Promise<void> {
      await this.patch({ exportDefaults: { ...this.data.exportDefaults, ...partial } })
    },
    applyTheme(): void {
      document.documentElement.dataset.theme = this.data.theme
      // 系统窗口按钮（最小化/最大化/关闭）跟随主题配色
      const dark = this.data.theme === 'dark'
      void window.lutelier.windowCtl.setOverlay(
        dark ? '#1b1b21' : '#ffffff',
        dark ? '#e7e7ee' : '#202026'
      )
    }
  }
})
