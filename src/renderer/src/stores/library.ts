import { defineStore } from 'pinia'
import type {
  DirNode,
  LutMeta,
  LutSort,
  PhotoMeta,
  PhotoSort,
  RootInfo,
  Tag
} from '@shared/types'

interface TreeDirNode {
  path: string
  name: string
  photoCount: number
  hasChildren: boolean
  expanded: boolean
  loaded: boolean
  children: TreeDirNode[]
  photos: Array<{ id: number; name: string; path: string }>
  /** 该目录的实际照片总数（photos 可能只装载了前 N 张） */
  photoTotal: number
}

export const useLibraryStore = defineStore('library', {
  state: () => ({
    roots: [] as RootInfo[],
    luts: [] as LutMeta[],
    tags: [] as Tag[],
    photoRoots: [] as RootInfo[],
    tree: [] as TreeDirNode[],
    /** 当前选中的目录（照片浏览的网格范围） */
    currentDir: '' as string,
    /** 当前目录下的照片（相片浏览模式网格） */
    photos: [] as PhotoMeta[],
    photoSort: 'takenAt' as PhotoSort,
    lutSort: 'name' as LutSort
  }),

  getters: {
    lutRoots: (s) => s.roots.filter((r) => r.kind === 'lut'),
    photoRootsList: (s) => s.roots.filter((r) => r.kind === 'photo'),
    photoCount: (s) =>
      s.roots.filter((r) => r.kind === 'photo').length,
    tagById: (s) => (id: number) => s.tags.find((t) => t.id === id)
  },

  actions: {
    async init(): Promise<void> {
      await this.reloadRoots()
      await Promise.all([this.reloadTags(), this.reloadLuts()])
      const firstPhotoRoot = this.roots.find((r) => r.kind === 'photo')
      if (firstPhotoRoot) await this.openFirstNonEmptyDir(firstPhotoRoot.path)
    },

    /**
     * 打开第一个含照片的目录。
     * 根目录本身可能只包含子目录（如 test/image/2026-06-02），
     * 直接打开根目录会得到空网格，因此向下寻找第一层有照片的目录。
     */
    async openFirstNonEmptyDir(startPath: string, depth = 0): Promise<void> {
      if (depth > 6) {
        await this.openDir(startPath)
        return
      }
      const res = await window.lutelier.dir.children(startPath)
      if (!res.ok) {
        await this.openDir(startPath)
        return
      }
      if (res.data.photos.length > 0) {
        await this.openDir(startPath)
        return
      }
      const firstChild = res.data.dirs[0]
      if (!firstChild) {
        await this.openDir(startPath)
        return
      }
      await this.openFirstNonEmptyDir(firstChild.path, depth + 1)
    },

    async reloadRoots(): Promise<void> {
      const res = await window.lutelier.dir.list()
      if (res.ok) this.roots = res.data
    },

    async reloadTags(): Promise<void> {
      const res = await window.lutelier.tag.list()
      if (res.ok) this.tags = res.data
    },

    async reloadLuts(): Promise<void> {
      const res = await window.lutelier.lut.list({ sort: this.lutSort })
      if (res.ok) this.luts = res.data
    },

    async addRoot(paths: string[], kind: 'photo' | 'lut'): Promise<RootInfo[]> {
      const res = await window.lutelier.dir.add(paths, kind)
      if (!res.ok) throw new Error(res.message)
      await this.reloadRoots()
      if (kind === 'lut') await this.reloadLuts()
      else if (res.data[0]) await this.openDir(res.data[0].path)
      return res.data
    },

    async removeRoot(rootId: number): Promise<void> {
      await window.lutelier.dir.remove(rootId)
      await this.reloadRoots()
      await this.reloadLuts()
      this.tree = this.tree.filter((n) => !this.roots.some((r) => r.id === rootId && r.path === n.path))
    },

    async scanAll(): Promise<number[]> {
      return this.scanRoots(this.roots.map((r) => r.id))
    },

    /** 扫描指定根目录；索引完成事件由 App 统一监听并刷新列表 */
    async scanRoots(rootIds: number[]): Promise<number[]> {
      if (rootIds.length === 0) return []
      const res = await window.lutelier.dir.scan(rootIds)
      if (!res.ok) throw new Error(res.message)
      return [res.data.taskId]
    },

    /** 打开目录：刷新该目录下的照片列表 */
    /** 打开目录：网格展示该目录及其所有子目录下的照片 */
    async openDir(dirPath: string): Promise<void> {
      this.currentDir = dirPath
      const res = await window.lutelier.photo.list({
        dirPath,
        recursive: true,
        sort: this.photoSort,
        // 网格只需要展示字段，避免逐行 EXIF JSON 解析与传输
        lite: true
      })
      if (res.ok) this.photos = res.data
    },

    async refreshPhotos(): Promise<void> {
      if (!this.currentDir) return
      const res = await window.lutelier.photo.list({
        dirPath: this.currentDir,
        // 与 openDir 保持一致：当前目录及其所有子目录都属于网格范围
        recursive: true,
        sort: this.photoSort,
        // 网格只需要展示字段，避免逐行 EXIF JSON 解析与传输
        lite: true
      })
      if (res.ok) this.photos = res.data
    },

    async setPhotoSort(sort: PhotoSort): Promise<void> {
      this.photoSort = sort
      await this.refreshPhotos()
    },

    async setLutSort(sort: LutSort): Promise<void> {
      this.lutSort = sort
      await this.reloadLuts()
    },

    /** 拖拽自定义排序：把当前列表顺序写回数据库 */
    async reorderLuts(orderedIds: number[]): Promise<void> {
      await window.lutelier.lut.reorder(orderedIds)
      this.lutSort = 'custom'
      await this.reloadLuts()
    },

    /* ---- 目录树懒加载 ---- */

    async loadRootDir(root: RootInfo): Promise<TreeDirNode> {
      return {
        path: root.path,
        name: baseName(root.path),
        photoCount: 0,
        hasChildren: true,
        expanded: false,
        loaded: false,
        children: [],
        photos: [],
        photoTotal: 0
      }
    },

    async ensureLoaded(node: TreeDirNode): Promise<void> {
      if (node.loaded) return
      const res = await window.lutelier.dir.children(node.path)
      if (!res.ok) return
      node.children = res.data.dirs.map((d: DirNode) => ({
        path: d.path,
        name: d.name,
        photoCount: d.photoCount,
        hasChildren: d.hasChildren,
        expanded: false,
        loaded: false,
        children: [],
        photos: [],
        photoTotal: 0
      }))
      node.photos = res.data.photos
      node.photoTotal = res.data.photoTotal
      node.loaded = true
    },

    async toggleDir(node: TreeDirNode): Promise<void> {
      if (!node.expanded) {
        await this.ensureLoaded(node)
        node.expanded = true
      } else {
        node.expanded = false
      }
    },

    async buildPhotoTree(): Promise<void> {
      const roots = this.roots.filter((r) => r.kind === 'photo')
      this.tree = await Promise.all(roots.map((r) => this.loadRootDir(r)))
      await this.revealCurrent()
    },

    /** 展开目录树到 currentDir，让当前目录在左栏可见 */
    async revealCurrent(): Promise<void> {
      if (!this.currentDir) return
      for (const root of this.tree) {
        if (this.currentDir.startsWith(root.path)) {
          await this.revealIn(root)
        }
      }
    },

    async revealIn(node: TreeDirNode): Promise<void> {
      if (!this.currentDir.startsWith(node.path)) return
      await this.ensureLoaded(node)
      node.expanded = true
      const next = node.children.find((c) => this.currentDir.startsWith(c.path))
      if (next) await this.revealIn(next)
    },

    /* ---- 标签 ---- */

    /**
     * 新建标签。名称冲突时自动追加序号，保证每次都真正新建一条，
     * 避免「新建 → 失焦为空 → 删除」误删同名旧标签。
     */
    async createTag(name: string): Promise<Tag | null> {
      const base = name.trim() || '新标签'
      const res = await window.lutelier.tag.create(base)
      if (!res.ok) return null
      await this.reloadTags()
      return res.data
    },

    async renameTag(id: number, name: string): Promise<void> {
      await window.lutelier.tag.upsert(name, id)
      await this.reloadTags()
      await this.reloadLuts()
    },

    async removeTag(id: number): Promise<void> {
      await window.lutelier.tag.remove(id)
      await this.reloadTags()
      await this.reloadLuts()
    },

    async setLutTags(lutId: number, tagIds: number[]): Promise<void> {
      await window.lutelier.lut.setTags(lutId, tagIds)
      await this.reloadLuts()
    },

    /* ---- 评分 ---- */

    async setLutRating(lutId: number, rating: number): Promise<void> {
      const lut = this.luts.find((l) => l.id === lutId)
      const prev = lut?.rating
      if (lut) lut.rating = rating
      try {
        const res = await window.lutelier.lut.setRating(lutId, rating)
        if (!res.ok) throw new Error(res.message)
      } catch {
        if (lut && prev != null) lut.rating = prev
        return
      }
      // 按评分排序时本地顺序已失效，重新拉取
      if (this.lutSort === 'rating') await this.reloadLuts()
    },

    async setPhotoRating(ids: number[], rating: number): Promise<void> {
      if (ids.length === 0) return
      // 复制为普通数组再跨进程：Pinia 的响应式代理无法被稳定克隆
      const photoIds = Array.from(ids)
      const target = new Set(photoIds)
      const prev = new Map<number, number>()
      for (const p of this.photos) {
        if (target.has(p.id)) {
          prev.set(p.id, p.rating)
          p.rating = rating
        }
      }
      try {
        const res = await window.lutelier.photo.setRating(photoIds, rating)
        if (!res.ok) throw new Error(res.message)
      } catch {
        for (const p of this.photos) {
          const old = prev.get(p.id)
          if (old != null) p.rating = old
        }
        return
      }
      if (this.photoSort === 'rating') await this.refreshPhotos()
    }
  }
})

function baseName(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? p
}
