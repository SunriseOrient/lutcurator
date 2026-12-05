import type { LutelierApi } from './index'

declare global {
  interface Window {
    lutelier: LutelierApi
  }
}

export {}
