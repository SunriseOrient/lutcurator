import { defineStore } from 'pinia'
import type { AppSettings } from '@shared/types'

const FALLBACK: AppSettings = {
  theme: 'dark',
  thumbDensity: 'medium',
  intensity: 1,
  sidebarWidth: 244,
  treePaneRatio: 0.45,
  photoLayout: 'grid' as const,
  exportDefaults: {
    format: 'jpeg',
    quality: 90,
    nameTemplate: '{原名}_{lut}_{n}',
    overwrite: 'skip',
    keepExif: true,
    keepIcc: false
  }
}

export const useSettingsStore = defineStore('settings', {
  state: () => ({
    data: { ...FALLBACK, exportDefaults: { ...FALLBACK.exportDefaults } } as AppSettings,
    ready: false
  }),
  getters: {
    theme: (s) => s.data.theme,
    thumbDensity: (s) => s.data.thumbDensity,
    /** 相片浏览模式的布局：统一网格 或 瀑布流 */
    photoLayout: (s) => s.data.photoLayout
  },
  actions: {
    async load(): Promise<void> {
      const res = await window.lutelier.settings.get()
      if (res.ok) this.data = res.data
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
