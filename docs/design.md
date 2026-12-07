# LUTelier 详细设计

| 项目 | 内容 |
|---|---|
| 对应需求 | `docs/requirements.md` v1.0 |
| 文档版本 | v1.0（初稿） |
| 状态 | 待评审 |
| 界面线框 | `docs/mockups/layout-two-column.html` |

---

## 1. 架构总览

### 1.1 分层

```
┌──────────────────────────────────────────────────────────────┐
│ Renderer  (Vue 3 + TypeScript + Pinia)                        │
│  ├─ 视图层：主界面 / 对比弹窗 / 导出对话框 / 空状态引导         │
│  ├─ 状态层：Pinia store（目录树 / LUT / 照片 / 生效 LUT / 任务）│
│  └─ 渲染层：WebGL2 画布（网格单元 + 对比弹窗大图）              │
└───────────────────────────┬──────────────────────────────────┘
                            │ preload 白名单 API（contextIsolation）
┌───────────────────────────┴──────────────────────────────────┐
│ Main  (Electron / Node)                                       │
│  ├─ 索引服务：目录扫描、流式解析、增量比对、失效检测            │
│  ├─ 图像服务：sharp 解码 → sRGB → 缩略图 / 预览缓冲             │
│  ├─ 导出服务：CPU LUT 应用 → 编码 → 原子落盘                    │
│  ├─ 任务中心：统一队列（扫描 / 缩略图 / 导出）                  │
│  ├─ 存储：better-sqlite3                                      │
│  └─ 系统：目录选择对话框、窗口、菜单                            │
└──────────────────────────────────────────────────────────────┘
```

### 1.2 三条关键数据流

| 流 | 路径 | 说明 |
|---|---|---|
| 预览 | `sharp 解码 → sRGB raw → IPC → GPU texture → 3D LUT → 画布` | 全程 GPU，不落盘 |
| 网格缩略图 | `sharp 解码 → 缩放 → 缓存 → IPC → GPU texture → 3D LUT → 单元` | 缓存命中则跳过解码 |
| 导出 | `sharp 解码 → sRGB 16bit raw → CPU LUT → sharp 编码 → 临时文件 → 原子改名` | CPU，与预览同算法 |

**预览与导出必须共用同一套 LUT 采样算法**（GPU 与 CPU 各一份实现，行为一致），由 parity 测试保证（见 §9.3）。

---

## 2. 技术栈

| 层 | 选型 | 版本 | 理由 |
|---|---|---|---|
| 运行时 | Electron | ^33 | 跨平台桌面、Node 文件系统直连 UNC |
| 构建 | electron-vite | ^2 | main/preload/renderer 三段式开箱可用，ESM 支持好 |
| 前端 | Vue 3 + TypeScript | Vue ^3.5 | `<script setup>` + Vite 生态 |
| 状态 | Pinia | ^2 | 与 Vue 3 契合，store 拆分清晰 |
| 数据库 | better-sqlite3 | ^11 | 同步 API，无需异步 ORM；需按 Electron ABI 重编译 |
| 图像 | sharp | ^0.33 | libvips 支撑：解码、缩放、ICC 转换、编码 |
| EXIF | exifr | ^7 | 纯 JS，无需原生模块 |
| 测试 | Vitest | ^2 | 与 Vite 同源，配置简单 |
| 打包 | electron-builder | ^25 | 出 msi/exe |
| 原生模块重编译 | @electron/rebuild | ^3 | 适配 Electron 的 Node ABI |

**原生模块注意事项**

```ts
// electron.vite.config.ts
import { externalizeDepsPlugin } from 'electron-vite'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

export default defineConfig({
  main: { plugins: [externalizeDepsPlugin()] },   // better-sqlite3 / sharp 必须外置
  preload: { plugins: [externalizeDepsPlugin()] },
  renderer: {}
})
```

`better-sqlite3` 与 `sharp` 必须外置（不打包进 asar），并在 `postinstall` 执行 `electron-rebuild`，否则打包后 `require` 失败或 ABI 不匹配。

---

## 3. 进程模型与 IPC 契约

### 3.1 安全基线与窗口外观

```ts
// main/index.ts
new BrowserWindow({
  width: 1440,
  height: 900,
  minWidth: 1080,
  minHeight: 680,
  show: false,
  backgroundColor: '#141418',
  // 自绘标题栏，但保留系统的最小化 / 最大化 / 关闭按钮
  titleBarStyle: 'hidden',
  titleBarOverlay: { color: '#1b1b21', symbolColor: '#e7e7ee', height: 42 },
  webPreferences: {
    preload: join(__dirname, '../preload/index.js'),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: false,          // preload 需要 require('electron')
    webSecurity: true
  }
})

// 默认最大化启动；自动化冒烟模式除外（需要固定尺寸截图）
mainWindow.on('ready-to-show', () => {
  if (!isSmoke()) mainWindow.maximize()
  mainWindow.show()
})
```

**自绘标题栏要点**

- 标题栏整体加 `-webkit-app-region: drag`，内部按钮加 `no-drag`
- 右侧预留 150px 给系统按钮（`titleBarOverlay` 绘制在窗口右上角）
- 主题切换时通过 IPC `window:setOverlay` 同步按钮配色
- 验证：`getBounds()` 与 `getContentBounds()` 应完全一致（说明窗口已无系统边框）

**面板尺寸拖拽**

| 分隔条 | 方向 | 范围 | 持久化键 |
|---|---|---|---|
| 左栏 ↔ 内容区 | 竖直 | 190–520 px | `settings.sidebarWidth` |
| 照片目录 ↔ LUT | 水平 | 比例 0.2–0.8 | `settings.treePaneRatio` |

拖动过程中直接改响应式状态（不落盘），`pointerup` 时写回设置。

### 3.2 IPC 通道清单

所有通道集中在 `src/shared/ipc.ts` 中定义常量与类型，两端共享。

| 方向 | 通道 | 载荷 | 返回 |
|---|---|---|---|
| invoke | `dir:pick` | `{ kind: 'photo' \| 'lut' }` | `string[]` 选中的目录 |
| invoke | `dir:scan` | `{ rootIds: number[] }` | `{ taskId: number }` |
| invoke | `dir:remove` | `{ rootId: number }` | `void` |
| invoke | `lut:list` | `{ rootId?, tagIds?, sort }` | `LutMeta[]` |
| invoke | `lut:detail` | `{ lutId: number }` | `LutDetail`（含解析后的头部信息） |
| invoke | `lut:rename` | `{ lutId, name }` | `void` |
| invoke | `lut:rescan` | `{ rootId }` | `{ taskId }` |
| invoke | `photo:list` | `{ dirPath?, recursive, sort }` | `PhotoMeta[]` |
| invoke | `photo:children` | `{ dirPath }` | `{ dirs: DirNode[]; photos: PhotoMeta[] }` |
| invoke | `photo:thumb` | `{ photoId, size }` | `ArrayBuffer`（JPEG/PNG 字节） |
| invoke | `photo:preview` | `{ photoId, maxSize }` | `ArrayBuffer`（16bit raw 或 8bit raw） |
| invoke | `tag:list` | — | `Tag[]` |
| invoke | `tag:upsert` | `{ id?, name }` | `Tag` |
| invoke | `tag:remove` | `{ id }` | `void` |
| invoke | `tag:assign` | `{ lutId, tagIds }` | `void` |
| invoke | `export:run` | `{ lutId, range, photoIds?, dirPath?, outputDir, options: { intensity, ...ExportOptions } }` | `{ taskId }` |
| invoke | `export:cancel` | `{ taskId }` | `void` |
| invoke | `settings:get` | — | `Settings` |
| invoke | `settings:set` | `{ patch }` | `void` |
| on | `task:progress` | `TaskProgress` | — |
| on | `task:done` | `TaskResult` | — |
| on | `index:updated` | `{ rootId, added, updated, missing }` | — |

### 3.3 共享类型（`src/shared/types.ts`）

```ts
export interface LutMeta {
  id: number
  rootId: number
  name: string
  fileName: string
  path: string
  format: 'cube' | '3dl'
  size: number          // 网格边长 N（17 / 33 / 65）
  domainMin: [number, number, number]
  domainMax: [number, number, number]
  hash: string
  status: 'valid' | 'missing' | 'invalid'
  error?: string
  tagIds: number[]
  sortOrder: number
  createdAt: number
  lastUsedAt: number | null
}

export interface PhotoMeta {
  id: number
  rootId: number
  path: string
  name: string
  width: number
  height: number
  mtime: number
  size: number
  exif?: { camera?: string; lens?: string; takenAt?: string }
}

/** 照片目录树的节点（懒加载，仅在展开时请求子级） */
export interface DirNode {
  path: string
  name: string
  photoCount: number
  hasChildren: boolean
}

export type TaskKind = 'scan' | 'thumbnail' | 'export'
export interface TaskProgress {
  taskId: number
  kind: TaskKind
  total: number
  done: number
  label: string        // 当前文件 / 目录
  cancellable: boolean
}

export type ExportRange = 'single' | 'byDir' | 'byFilter' | 'manual'

/**
 * 导出入口上下文，决定范围选项的可用集、默认值与 lutId 的取值来源。
 * lutId：compare-modal 取 viewingLutId；title-bar 取 effectiveLutId。
 */
export type ExportOrigin =
  | { from: 'compare-modal'; photoId: number; lutId: number }  // 范围锁定 single
  | { from: 'title-bar'; lutId: number }                       // 四项可选，默认 byDir

export interface ExportOptions {
  format: 'jpeg' | 'png' | 'tiff'
  quality: number          // 1-100，PNG/TIFF 忽略
  nameTemplate: string     // {原名} {lut} {n}
  overwrite: 'skip' | 'replace' | 'increment'
  keepExif: boolean
  keepIcc: boolean
}
```

---

## 4. 工程目录结构

```
lutcurator/
├─ electron.vite.config.ts
├─ package.json
├─ tsconfig.json / tsconfig.node.json / tsconfig.web.json
├─ resources/                 # 图标、构建资源
├─ src/
│  ├─ shared/                 # 主/渲染进程共享（不 import node: 或 vue）
│  │  ├─ ipc.ts               # 通道常量与 invoke 封装
│  │  ├─ types.ts
│  │  └─ lut-format.ts        # 纯 TS：.cube/.3dl 解析（主进程与测试共用）
│  ├─ main/
│  │  ├─ index.ts             # 应用入口、窗口
│  │  ├─ db/
│  │  │  ├─ index.ts          # better-sqlite3 实例、迁移
│  │  │  └─ schema.sql
│  │  ├─ services/
│  │  │  ├─ scanner.ts        # 目录扫描、增量、失效检测
│  │  │  ├─ lutService.ts     # LUT 入库、查询、标签
│  │  │  ├─ photoService.ts   # 照片索引、EXIF、缩略图
│  │  │  ├─ thumbCache.ts     # 缩略图磁盘缓存
│  │  │  ├─ exportService.ts  # 导出管线
│  │  │  ├─ lutApply.ts       # CPU 版 LUT 应用（与 shader 对齐）
│  │  │  └─ taskCenter.ts     # 统一任务队列
│  │  └─ ipc/                 # 各通道的 handler
│  ├─ preload/
│  │  └─ index.ts             # contextBridge 暴露白名单 API
│  └─ renderer/
│     ├─ index.html
│     └─ src/
│        ├─ main.ts
│        ├─ App.vue
│        ├─ stores/           # pinia
│        │  ├─ library.ts     # 目录树、标签、筛选、排序
│        │  ├─ preview.ts     # 生效 LUT、强度、模式、当前对象
│        │  ├─ task.ts        # 任务进度
│        │  └─ settings.ts
│        ├─ gl/
│        │  ├─ renderer.ts    # WebGL2 上下文、着色器、纹理管理
│        │  ├─ lutTexture.ts  # 3D 纹理上传 + LRU
│        │  └─ shaders.ts     # GLSL 源码
│        ├─ components/
│        │  ├─ AppShell.vue
│        │  ├─ SideNav.vue
│        │  ├─ GridView.vue
│        │  ├─ GridCell.vue
│        │  ├─ CompareModal.vue
│        │  ├─ ExportDialog.vue
│        │  ├─ Welcome.vue
│        │  └─ StatusBar.vue
│        └─ styles/
├─ tests/
│  ├─ unit/                   # 解析器、插值、命名模板
│  ├─ fixture/                # .cube / .3dl / 图片样本
│  └─ parity/                 # GPU vs CPU 一致性
└─ docs/
```

---

## 5. 数据模型

### 5.1 DDL（`schema.sql`）

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS root (
  id         INTEGER PRIMARY KEY,
  path       TEXT NOT NULL UNIQUE,
  kind       TEXT NOT NULL CHECK (kind IN ('photo','lut')),
  added_at   INTEGER NOT NULL,
  last_scan  INTEGER
);

CREATE TABLE IF NOT EXISTS lut (
  id           INTEGER PRIMARY KEY,
  root_id      INTEGER NOT NULL REFERENCES root(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  file_name    TEXT NOT NULL,
  path         TEXT NOT NULL UNIQUE,
  format       TEXT NOT NULL CHECK (format IN ('cube','3dl')),
  size_n       INTEGER NOT NULL,               -- 网格边长
  domain_min   TEXT NOT NULL,                  -- JSON [r,g,b]
  domain_max   TEXT NOT NULL,
  hash         TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'valid'
                 CHECK (status IN ('valid','missing','invalid')),
  error        TEXT,
  sort_order   INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_lut_root   ON lut(root_id);
CREATE INDEX IF NOT EXISTS idx_lut_status ON lut(status);
CREATE INDEX IF NOT EXISTS idx_lut_hash   ON lut(hash);

CREATE TABLE IF NOT EXISTS dir (
  id       INTEGER PRIMARY KEY,
  root_id  INTEGER NOT NULL REFERENCES root(id) ON DELETE CASCADE,
  path     TEXT NOT NULL UNIQUE,
  parent   TEXT,
  name     TEXT NOT NULL,
  mtime    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_dir_parent ON dir(parent);

CREATE TABLE IF NOT EXISTS tag (
  id    INTEGER PRIMARY KEY,
  name  TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS lut_tag (
  lut_id INTEGER NOT NULL REFERENCES lut(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tag(id) ON DELETE CASCADE,
  PRIMARY KEY (lut_id, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_lut_tag_tag ON lut_tag(tag_id);

CREATE TABLE IF NOT EXISTS photo (
  id          INTEGER PRIMARY KEY,
  root_id     INTEGER NOT NULL REFERENCES root(id) ON DELETE CASCADE,
  path        TEXT NOT NULL UNIQUE,
  dir_path    TEXT NOT NULL,
  name        TEXT NOT NULL,
  ext         TEXT NOT NULL,
  mtime       INTEGER NOT NULL,
  size        INTEGER NOT NULL,
  width       INTEGER,
  height      INTEGER,
  exif        TEXT,                             -- JSON
  thumb_path  TEXT,
  status      TEXT NOT NULL DEFAULT 'ok',
  sort_order  INTEGER NOT NULL DEFAULT 0,
  indexed_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_photo_dir   ON photo(dir_path);
CREATE INDEX IF NOT EXISTS idx_photo_root  ON photo(root_id);

CREATE TABLE IF NOT EXISTS photo_tag (
  photo_id INTEGER NOT NULL REFERENCES photo(id) ON DELETE CASCADE,
  tag_id   INTEGER NOT NULL REFERENCES tag(id) ON DELETE CASCADE,
  PRIMARY KEY (photo_id, tag_id)
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER PRIMARY KEY
);
```

### 5.2 关键设计说明

| 主题 | 说明 |
|---|---|
| LUT 不复制文件 | `lut.path` 指向磁盘原文件；`root_id` 用于批量失效扫描 |
| 失效保留 | 删除文件不删记录，只改 `status='missing'`；`lut_tag` 保持不变，恢复后原样可用 |
| 内容哈希 | `hash` 为文件内容 SHA-256 的前 16 字节十六进制；用于识别「同名不同内容」 |
| 标签与照片 | `photo_tag` 预留但 v1 只在 LUT 上使用（照片侧整理靠目录） |
| 排序 | `sort_order` 为稀疏整数，拖拽排序时在相邻两项间取中值，避免全表重排 |
| WAL | 读写并发，渲染进程查询不被扫描写入阻塞 |

---

## 6. 核心模块设计

### 6.1 LUT 解析器（`src/shared/lut-format.ts`）

纯函数、无 IO，可同时运行在主进程与单元测试中。

#### 6.1.1 `.cube` 格式

```
TITLE "Teal & Orange v3"
LUT_3D_SIZE 33
DOMAIN_MIN 0.0 0.0 0.0
DOMAIN_MAX 1.0 1.0 1.0
0.000000 0.000000 0.000000
...（共 33³ = 35937 行，红通道变化最快）
```

解析规则：

1. 逐行扫描，`#` 开头为注释，空行跳过。
2. 关键字：`TITLE`（字符串）、`LUT_1D_SIZE`、`LUT_3D_SIZE`（整数）、`DOMAIN_MIN` / `DOMAIN_MAX`（3 个浮点）、`LUT_3D_INPUT_RANGE`（旧式，等价 DOMAIN）。
3. 数据行为 3 个浮点数。出现 `LUT_3D_SIZE` 时应有 `N³` 行；出现 `LUT_1D_SIZE` 时应有 `N` 行（v1 不支持 1D LUT，解析时标记为 `invalid` 并给出原因）。
4. **数据顺序：红通道变化最快**。文件线性序号 `i` 对应：

   ```
   r = i % N
   g = (i / N) % N
   b = i / (N * N)
   ```

5. 存储到内部数组 `data[(b * N + g) * N + r]`，即内存中 **红索引最快**，与 3D 纹理坐标 `(x=r, y=g, z=b)` 对齐。

#### 6.1.2 `.3dl` 格式

```
# comment
<r> <g> <b>      ← 蓝通道变化最快
```

解析规则：

1. 无头信息。读取全部三元组，数量为 `M`。
2. 网格边长 `N = round(cbrt(M))`，校验 `N³ === M`。
3. **通道顺序与 `.cube` 相反**：文件线性序号 `i` 对应

   ```
   b = i % N
   g = (i / N) % N
   r = i / (N * N)
   ```

   写入内部数组时做转置：`data[(b' * N + g') * N + r']`，其中 `r' = b, g' = g, b' = r`。
4. **位深推断**：取全部数值最大值 `M_max`，按下表推断：

   | `M_max` | 推断位深 | 归一化 |
   |---|---|---|
   | ≤ 255 | 8 bit | `v / 255` |
   | ≤ 1023 | 10 bit | `v / 1023` |
   | ≤ 4095 | 12 bit | `v / 4095` |
   | > 4095 | 16 bit | `v / 65535` |

   推断结果写入 UI 提示（FR-LUT.10）。

#### 6.1.3 定义域归一化

应用 LUT 前的输入映射：

```
t = clamp((v - domainMin) / (domainMax - domainMin), 0, 1)
out = lut(t)
```

`.3dl` 无定义域信息，固定为 `[0,1]`。

#### 6.1.4 校验

| 校验 | 方法 | 处理 |
|---|---|---|
| 尺寸一致 | 数据点数量必须等于 `N³` | 不满足 → `invalid`（硬错误） |
| 数值合法 | 每个分量必须是有限数 | 不满足 → `invalid`（硬错误） |
| 灰阶中性偏离 | 对 7 级中性灰采样，取通道最大差值 | 超过 0.02 → **仅告警**，条目保持 `valid` |

**为什么灰阶中性不作为拒绝条件**：创建型 LUT（teal & orange、棕褐、漂白等）本来就会刻意偏移中性色，
用中性校验拒绝会把大量合法 LUT 挡在门外。实测 48 支测试 LUT 中多数偏离超过 0.02。
因此该检查只写入 `warnings`，在界面上提示，供用户自行判断是否加载错了文件。

`.3dl` 的转置正确性由单元测试保证（恒等 `.3dl` 必须采样回恒等），而不是运行时启发式判断。

#### 6.1.5 解析器接口

```ts
export interface ParsedLut {
  format: 'cube' | '3dl'
  title?: string
  size: number                     // N
  domainMin: [number, number, number]
  domainMax: [number, number, number]
  data: Float32Array              // 长度 N³*3，内部红最快
  bitDepth?: number               // .3dl 推断
  warnings: string[]
}

export function parseCube(text: string): ParsedLut        // 抛 ParseError
export function parse3dl(text: string): ParsedLut         // 抛 ParseError
export function parseLut(text: string, fileName: string): ParsedLut
export function validateNeutrality(lut: ParsedLut): boolean
```

### 6.2 渲染引擎（`src/renderer/gl/`）

#### 6.2.1 WebGL2 上下文

```ts
const gl = canvas.getContext('webgl2', {
  alpha: false,
  premultipliedAlpha: false,
  preserveDrawingBuffer: false,
  powerPreference: 'high-performance'
})
```

#### 6.2.2 LUT 3D 纹理

```ts
// 33³ RGB32F = 428KB；65³ = 2.6MB
const tex = gl.createTexture()
gl.bindTexture(gl.TEXTURE_3D, tex)
gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
// ... T, R
gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB32F, N, N, N, 0, gl.RGB, gl.FLOAT, lut.data)
```

- 使用 `RGB32F` 保证 16bit/浮点 LUT 精度；不支持时降级为 `RGB16F`，再降级为 `RGBA8`（仅 8bit 精度，需在文档标注）。
- `texelFetch` 取样，避免硬件过滤差异导致预览与导出不一致。

#### 6.2.3 着色器（`shaders.ts`）

```glsl
#version 300 es
precision highp float;
precision highp sampler3D;

uniform sampler2D uSrc;      // 源图（sRGB 编码值）
uniform sampler3D uLut;      // LUT（红最快）
uniform float  uIntensity;   // 0..1
uniform float  uSplit;       // <0 表示不分割，否则为分割位置 0..1
uniform vec3   uDomainMin;
uniform vec3   uDomainMax;

out vec4 outColor;

vec3 fetchLut(ivec3 p) {
  return texelFetch(uLut, p, 0).rgb;
}

vec3 sampleTetrahedral(vec3 rgb) {
  ivec3 N  = textureSize(uLut, 0);
  ivec3 hi = N - ivec3(1);

  // 定义域归一化到 0..1，再映射到网格坐标
  vec3 t = clamp((rgb - uDomainMin) / max(uDomainMax - uDomainMin, vec3(1e-6)),
                 0.0, 1.0);
  vec3 p = t * vec3(hi);
  ivec3 i0 = clamp(ivec3(floor(p)), ivec3(0), hi);
  ivec3 i1 = min(i0 + ivec3(1), hi);
  vec3  f  = p - vec3(i0);

  vec3 c000 = fetchLut(ivec3(i0.x, i0.y, i0.z));
  vec3 c100 = fetchLut(ivec3(i1.x, i0.y, i0.z));
  vec3 c010 = fetchLut(ivec3(i0.x, i1.y, i0.z));
  vec3 c001 = fetchLut(ivec3(i0.x, i0.y, i1.z));
  vec3 c110 = fetchLut(ivec3(i1.x, i1.y, i0.z));
  vec3 c101 = fetchLut(ivec3(i1.x, i0.y, i1.z));
  vec3 c011 = fetchLut(ivec3(i0.x, i1.y, i1.z));
  vec3 c111 = fetchLut(ivec3(i1.x, i1.y, i1.z));

  float fr = f.x, fg = f.y, fb = f.z;
  vec3  res;

  if (fr >= fg) {
    if (fg >= fb) {                       // fr >= fg >= fb
      res = c000*(1.0-fr) + c100*(fr-fg) + c110*(fg-fb) + c111*fb;
    } else if (fr >= fb) {                // fr >= fb > fg
      res = c000*(1.0-fr) + c100*(fr-fb) + c101*(fb-fg) + c111*fg;
    } else {                              // fb > fr >= fg
      res = c000*(1.0-fb) + c001*(fb-fr) + c101*(fr-fg) + c111*fg;
    }
  } else {
    if (fb >= fg) {                       // fb >= fg > fr
      res = c000*(1.0-fb) + c001*(fb-fg) + c011*(fg-fr) + c111*fr;
    } else if (fb >= fr) {                // fg > fb >= fr
      res = c000*(1.0-fg) + c010*(fg-fb) + c011*(fb-fr) + c111*fr;
    } else {                              // fg > fr > fb
      res = c000*(1.0-fg) + c010*(fg-fr) + c110*(fr-fb) + c111*fb;
    }
  }
  return res;
}

void main() {
  vec2 uv = gl_FragCoord.xy / uResolution;
  vec3 src = texture(uSrc, vec2(uv.x, 1.0 - uv.y)).rgb;

  vec3 graded = sampleTetrahedral(src);
  vec3 outc   = mix(src, graded, uIntensity);

  if (uSplit >= 0.0 && uv.x > uSplit) {
    outc = src;                          // 分割线右侧显示原图
  }
  outColor = vec4(outc, 1.0);
}
```

> 说明：`uSplit` 右侧显示原图，对应线框图「原图 | LUT 效果」的左右布局；若改为左原图右效果，只需翻转 `uSplit` 比较方向。

#### 6.2.4 网格渲染策略

**实际实现（与最初设想的差异）**

最初计划「一个可见 canvas + viewport/scissor 切分」。实现时改为：

```
1 个 OffscreenCanvas（WebGL2） ← 全局唯一渲染器
   ↓ 每绘制一个单元：
   resize → render → transferToImageBitmap()
   ↓
各单元自己的 2D <canvas>（drawImage 贴图）
```

| 手段 | 说明 |
|---|---|
| **保持宽高比** | 着色器用 `uScale` 把四边形缩放到「contain」尺寸，剩余区域填充底色。照片比例与格子不一致时**留边而非拉伸**；网格格子比例由当前照片（或第一张照片）的真实比例决定 |
| 单 WebGL 上下文 | 整个应用只有 1 个 WebGL2 上下文，彻底规避浏览器上下文上限与泄漏 |
| 单元 2D canvas | 每个单元一个 2D canvas 承载贴图，随 DOM 布局自然滚动/缩放，无需手工同步 |
| 每单元一次 draw | 绑定该单元的 LUT 纹理后 `drawArrays(TRIANGLE_STRIP, 0, 4)`，再转 ImageBitmap |
| LUT 纹理 LRU | 上限 32 支；淘汰最久未用 |
| 源图纹理 LRU | 按 `photoId:size` 缓存（网格 512px、弹窗 2048px 各一份），上限 24 张 |
| 并发加载 | 资源 IPC 并发上限 4，避免一次性请求几十张图把主进程打死 |

代价：单元贴图要多一次 GPU→ImageBitmap 拷贝；收益：上下文数量恒定、滚动与缩放完全交给浏览器合成器。
实测 48 单元网格首屏无卡顿。

弹窗使用同一渲染器，直接绘制到弹窗自己的 2D canvas，因此拖拽分割线时无额外上下文开销。

**纹理预算**

```
33³ RGB32F = 33³ × 3 × 4 B = 431 KB
65³ RGB32F = 65³ × 3 × 4 B = 2.63 MB
```

24 × 431 KB ≈ 10 MB；8 × 2.63 MB ≈ 21 MB。上限建议 64 MB。

### 6.3 导出管线（`src/main/services/exportService.ts`）

#### 6.3.1 流程

```
1. 校验入参：lutId 必填且 status='valid'；按 range 解析目标文件列表
     single    → [photoIds[0]] 或 origin.photoId，长度必须为 1
     byDir     → 该 dirPath 递归下的全部照片
     byFilter  → 当前筛选结果快照（由渲染进程展开成 photoIds 传入）
     manual    → 传入的 photoIds
   —— 空列表直接返回错误，不创建任务
2. 逐个文件：
   a. sharp(path).rotate().toColourspace('srgb').ensureAlpha().raw()
         → RGBA8 原始像素（EXIF 方向已应用，ICC 已转 sRGB）
   b. applyLutRgba8(pixels, w, h, lut, intensity)   // CPU 逐像素四面体插值
   c. sharp(graded, { raw: { channels: 4 } })
         .withMetadata({ orientation: 1 })
         .withExif(结构化 EXIF)                    // 可选
         .withIccProfile(srcMeta.icc)              // 可选
         .jpeg/png/tiff(...)
   d. 写入 目标目录/.lutelier-tmp-xxx
   e. 按覆盖策略判定最终文件名 → 原子 rename
3. 汇报进度；可取消（每个文件之间检查 cancel token）
```

**与最初设想的差异**
- 中间缓冲用 RGBA8 而非 16bit ushort：源码是 8bit JPEG，放大到 16bit 不增加信息，反而翻倍内存与耗时。
  LUT 计算仍在 float 域进行，只写回时量化一次，实测与参考采样器差值 ≤1/255。
- EXIF 不能直接塞原始 Buffer（sharp 会按对象解析而报错），改为用 exifr 解析常用字段后按 IFD 结构写回。
- 输出分辨率保持原图，不做缩放。

**强度来源**：导出与预览必须用同一强度值，否则 parity 无意义。强度随 `export:run` 一起传入，由 `ExportOrigin` 携带的上下文决定（`compare-modal` 用弹窗当前强度，`title-bar` 用全局强度）。因此 `export:run` 载荷实际为：

```ts
{ lutId, range, photoIds?, dirPath?, outputDir,
  options: ExportOptions & { intensity: number } }
```

#### 6.3.2 CPU 版 LUT 应用（`lutApply.ts`）

必须与 §6.2.3 着色器**逐步等价**：

```ts
export function applyLut(
  src: Uint16Array,        // 16bit，0..65535
  width: number, height: number,
  lut: ParsedLut,
  intensity: number
): Uint16Array {
  const out = new Uint16Array(src.length)
  const N = lut.size
  const hi = N - 1
  const dMin = lut.domainMin, dMax = lut.domainMax

  for (let i = 0; i < src.length; i += 3) {
    const r = src[i] / 65535, g = src[i+1] / 65535, b = src[i+2] / 65535

    const tr = clamp01((r - dMin[0]) / (dMax[0] - dMin[0]))
    const tg = clamp01((g - dMin[1]) / (dMax[1] - dMin[1]))
    const tb = clamp01((b - dMin[2]) / (dMax[2] - dMin[2]))

    const [lr, lg, lb] = sampleTetrahedralCpu(lut, tr, tg, tb)

    out[i]   = to16(mix(r, lr, intensity))
    out[i+1] = to16(mix(g, lg, intensity))
    out[i+2] = to16(mix(b, lb, intensity))
  }
  return out
}
```

`sampleTetrahedralCpu` 复刻着色器的六个分支与权重，索引方式为：

```ts
const idx = (r: number, g: number, b: number) => (b * N + g) * N + r
```

**精度约定**：GPU 用 `highp float`（fp32），CPU 用 `Math.fround` 保持一致；16bit 输入下最终误差应 ≤ 1 LSB，因此 parity 阈值定为 8bit 源 < 1/255、16bit 源 < 2/255。

#### 6.3.3 命名模板

模板变量：

| 变量 | 含义 |
|---|---|
| `{原名}` | 不含扩展名的原始文件名 |
| `{lut}` | 生效 LUT 的名称（非法字符替换为 `_`） |
| `{n}` | 序号（从 1 开始，按导出顺序） |

非法字符清理：`< > : " / \ | ? *` → `_`；结尾的 `.` 与空格去除；Windows 保留名（CON/PRN/AUX/NUL/COM1..9/LPT1..9）加前缀 `_`。

#### 6.3.4 原子写与覆盖策略

```ts
// 写入临时文件 → rename，rename 在同卷上是原子的
const tmp = path.join(dir, `.lutelier-tmp-${taskId}-${index}${ext}`)
await pipeline.write(tmp)
switch (options.overwrite) {
  case 'skip':      if (existsSync(final)) { await rm(tmp); skipped++; break } await rename(tmp, final); break
  case 'replace':   await rm(final, { force: true }); await rename(tmp, final); break
  case 'increment': let target = final, k = 1
                   while (existsSync(target)) { target = insertSuffix(final, k++) }
                   await rename(tmp, target); break
}
```

### 6.4 扫描与索引（`scanner.ts`）

```
扫描根目录 R：
  1. 列出 R 下的所有文件（递归）
  2. 过滤扩展名：
       photo: jpg jpeg tif tiff png webp
       lut:   cube 3dl
     其余扩展名计数为 unsupported（界面提示，不入库）
  3. 对每个文件：
       - photo: 与 photo 表按 path 比对
           mtime & size 未变 → 跳过
           变了 → 更新记录 + 重新提取 EXIF + 缩略图失效
           新增 → 插入 + 提取 EXIF
       - lut:  与 lut 表按 path 比对
           不存在 → 解析并插入（失败则 status='invalid'）
           存在 → 检查文件是否仍可读
                    不可读 → status='missing'
                    可读 且 hash 不同 → 重新解析并更新
                    可读 且 hash 相同 → 仅刷新 last_scan
  4. 目录整体消失 → 其下所有记录 status='missing'
  5. 每处理 N 个文件推送一次进度（节流 100ms）
  6. 结束后写 root.last_scan
```

**取消**：通过 `AbortSignal` 传入，遍历与文件读取循环中检查。

#### 6.4.1 目录树懒加载（文件级）

左栏照片树需要展开到文件级，因此提供按需查询：

```sql
-- 子目录
SELECT DISTINCT dir_path FROM photo
 WHERE dir_path LIKE ? || '%' AND dir_path <> ?
   AND substr(dir_path, length(?) + 2) NOT LIKE '%\%' ESCAPE '\'
-- 直接子文件
SELECT * FROM photo WHERE dir_path = ? ORDER BY name
```

或更稳妥地：扫描时即在 `photo` 表记录 `dir_path`，并另建 `dir` 表维护父子关系，查询走 `dir` 表而非字符串前缀匹配（避免 `LIKE` 的转义与索引失效问题）。

```sql
CREATE TABLE dir (
  id       INTEGER PRIMARY KEY,
  root_id  INTEGER NOT NULL REFERENCES root(id) ON DELETE CASCADE,
  path     TEXT NOT NULL UNIQUE,
  parent   TEXT,                       -- 父目录 path，根目录为 NULL
  name     TEXT NOT NULL,
  mtime    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_dir_parent ON dir(parent);
```

树节点的懒加载流程：渲染节点 → `photo:children({ dirPath })` → 返回子目录 + 该目录下的照片文件 → 展开时再请求下一层。

**增量依据**：`root.last_scan` + 目录 mtime。目录 mtime 未变则整棵跳过（快速路径）。注意 SMB 上目录 mtime 不可靠，因此**对 SMB 根目录禁用该优化**，始终逐文件比对（哈希可跳过解析）。

### 6.5 缩略图缓存（`thumbCache.ts`）

- 路径：`<userData>/thumbs/<hash前2>/<photoId>-<size>.jpg`
- 键：`photoId + ':' + size + ':' + mtime`，mtime 变化则失效
- 缩略图密度档位（小/中/大）对应不同的 `size` 参数，缓存键含 size，因此切换档位不会互相污染
- 生成：`sharp(path).rotate().resize(size, size, { fit: 'inside' }).jpeg({ quality: 82 }).toBuffer()`
- 清理：LRU + 总容量上限（默认 2 GB），超限时按 mtime 删除最旧
- EXIF 方向：`sharp` 自动应用 EXIF orientation（`rotate()` 无参数即按 EXIF 旋转）

### 6.6 任务中心（`taskCenter.ts`）

```ts
interface Task {
  id: number
  kind: 'scan' | 'thumbnail' | 'export'
  total: number
  done: number
  label: string
  cancelled: boolean
  controller?: AbortController
}
```

- 单一队列，任务串行执行（导出可并行度 2，受 CPU 核数限制）
- 进度经 `task:progress` 事件推送，节流 100ms
- 取消：设置 `cancelled = true` 并 abort
- 失败：记录错误，继续下一个

### 6.7 前端状态与组件

#### 旁通（预览不应用 LUT）

```
preview.bypassLut : boolean
  ├─ GridView    → 单元的 lutId 传 null
  ├─ CompareModal→ lutId 传 null
  └─ 导出        → 不受影响，始终应用生效 LUT
```

旁通是**查看辅助**，不是导出语义，因此不参与导出链路。

#### 标签新建流程

```
点「+」
  → tag:create(name)          // 主进程保证名称唯一：冲突时追加序号
  → editingTagId = 新标签 id，输入框自动聚焦
  → 失焦 / 回车
       名称非空 → tag:upsert 改名
       名称为空 → tag:remove 删除该标签（并取消其筛选状态）
```

**为什么要先创建再改名**：如果「+」只是打开输入框，那么用户失焦时什么都不会发生，
「删除」这个语义无从谈起。先落地再改名，才能让「留空 = 撤销这次新建」成立。
主进程用独立的 `tag:create` 而不是复用 `tag:upsert`，避免同名时复用了旧标签，
否则「留空删除」会误删一个早已存在的同名标签。

#### 相片浏览布局（固定 Justified）

相片浏览**不提供布局切换**，固定采用 Justified（群晖 Photos 风格）：
每行等高、行内按各自比例缩放，整行正好填满左右边界，无留白；
顺序严格从左到右、从上到下。LUT 浏览模式所有单元是同一张照片，保持等宽网格。

**Justified 布局算法**（两趟）

```
输入：items[]（含各自 aspect = 宽/高）、容器宽度 avail、目标行高 targetH、间距 gap

第 1 趟 · 分行
  逐项累加 aspectSum
  当 aspectSum * targetH + gap*(n-1) >= avail 时收束成一行

第 2 趟 · 反算行高
  thumbH = (avail - gap*(n-1)) / Σaspect
  每项宽 = aspect * thumbH，横向依次排开，整行正好填满左右边界
```

与「列式瀑布流」的区别：列式瀑布流把每张图放进当前最矮的列，会**打乱顺序**；
Justified 按行推进，顺序严格从左到右、从上到下，符合按拍摄时间浏览的直觉。
这也是 Lightroom / Google Photos 采用的方案。

行高 `targetH` 不单独定义一套高度档位，而是由缩略图密度对应的**单元宽度**换算：
`targetH = 实际列宽 ÷ 基准照片宽高比`（比例夹取在 0.5–2 之间）。
实际列宽与 LUT 网格使用同一套 auto-fill 列宽计算（容器宽度扣除间距后平均分列），
基准照片在相片浏览取列表第一张，在 LUT 浏览取当前底图；因此同一张竖图在两种模式下的
单元尺寸一致（宽度 = 实际列宽，高度 = 宽度 ÷ 比例）。

#### 预览图质量

首选项提供「预览图质量」三档，决定预览纹理的解码尺寸上限：

| 档位 | 网格纹理 | 对比弹窗纹理 |
|---|---|---|
| 精细 | 1024 px | 3072 px |
| 均衡（默认） | 512 px | 2048 px |
| 节约 | 384 px | 1280 px |

尺寸由 `settings.gridTextureSize` / `settings.modalTextureSize` 派生，
网格单元、预热任务与对比弹窗都读取同一份值；切换质量后按新尺寸重新加载纹理。

#### LUT 面板标题栏与搜索

- 标题栏左侧为 `LUT · 数量`；右侧依次是眼睛（旁通）、放大镜（搜索）、加号（添加 LUT 目录）。
- 点击放大镜会在标题栏下方展开输入框；**回车**把关键词写入 `preview.lutQuery`，
  按 LUT 名称 / 文件名过滤 `filteredLuts`，左栏列表与 LUT 浏览网格共用同一份结果。
- 再次点击放大镜或按 `Esc` 清除过滤并收起输入框。
- LUT 列表按 `dirName` 分组；组标题显示该组（过滤后）数量，点击可折叠/展开。
  折叠状态保存在渲染进程 `localStorage`（键 `lutelier.lutGroupsCollapsed`），不写数据库，
  重启后保留。

#### 对比弹窗最大化

`preview.compareMaximized` 控制：最大化时弹窗铺满主窗体内容区（不进入操作系统全屏），
并**让出顶部 `--titlebar-height`（42px）**——右上角系统绘制的窗口按钮组永远悬浮在最上层，
弹窗顶到窗口最上会与按钮重叠。最大化后隐藏右侧信息栏，让对比区域尽可能大；
`Esc` 在最大化状态下先还原，再按一次才关闭弹窗。

全项目弹窗的关闭统一使用右上角 `CloseButton`（X 图标），不再显示「关闭」文字按钮。

#### 纹理 LRU 与绘制时序

渲染纹理按**字节预算**分池（网格 96MB / 弹窗 192MB / LUT 96MB），超出的按 LRU 淘汰。
两个必须注意的点：

1. **绘制必须紧随上传**。`GridCell` 里若 `await ensurePhoto()` 之后还有别的 `await`，
   中途的等待窗口足以让后续上传把刚传的纹理挤出缓存，导致该单元永远画不出来
   （canvas 停留在默认的 300×150，界面表现为一直转骨架屏）。
   因此照片与 LUT **并行准备**：`await Promise.all([ensurePhoto(), ensureLut()])`。
2. **使用即刷新 LRU**。绘制时通过 cache 的 `get()` 访问纹理，命中即移到队尾，
   避免它成为下一个被淘汰的对象。

#### 滚动性能

大图库（尤其照片放在 NAS 上）滚动时的开销分四层治理：

1. **可见区间只在跨条目时更新**。滚动事件在 rAF 中推进，只有首/尾索引真正变化时
   才写响应式状态；同一行内滚动不触发任何 Vue 渲染。
2. **绘制帧预算**。格子解码完成后不直接绘制，而是进入 rAF 队列，每帧最多 3 个、
   约 6ms；优先处理与当前离屏缓冲同尺寸的任务，减少 drawing buffer 重建；
   已卸载/已过期的任务直接丢弃。
3. **按目标尺寸渲染**。离屏画布不再固定 1024²，而是取单元格的实际设备像素
   （最大边封顶 1024、按 8px 量化），单格位图从 4MB 降到几十 KB~1MB。
   网格纹理解码尺寸也由当前布局的最大单元推导，受预览质量上限约束。
4. **本地缩略图缓存 + 编码传输**。主进程首次解码原图后生成**无损 WebP**
   （mtime + size + 尺寸作为缓存键，存于 `userData/preview-cache`，总量超过
   1.5GB 按 mtime 淘汰）；之后网格预览直接读取本地编码文件并经 IPC 传输，
   渲染进程用 `createImageBitmap` 解码后直接上传纹理，避免 1–4MB 原始 RGBA
   的复制。缓存键使用数据库中的 mtime/size，不再对网络盘逐张 stat。
5. **过期加载抑制**。GridView 同步维护当前可见照片的纹理键集合；快速滚动时，
   滚出视野的旧请求在解码返回后跳过纹理上传，避免挤出可见单元的纹理。
6. 滚动期间暂停骨架 shimmer 动画，单格加 `contain: layout paint`。

#### 评分

LUT 与照片各有独立的 0–5 星评分，存于 `lut.rating` / `photo.rating`（0 = 未评分），
只写本地 SQLite，不修改 `.cube` 文件。数据链路：

- 卡片标题栏右侧、对比弹窗信息栏使用同一个 `StarRating` 组件；
- 点星 `stopPropagation`，不触发卡片打开/选择；再次点击当前星级清零；
- 照片模式多选时点星，对选中集合批量评分；
- 无效/缺失的 LUT 只显示星级、禁止交互；
- 顶部「评分」下拉按精确星级多选筛选（未评分 / 1–5★，取并集），
  LUT 与照片的筛选状态各自独立；
- 筛选后的照片集合 `preview.filteredPhotos` 统一供网格、键盘导航、全选、
  区间选择、对比弹窗翻页、状态栏与导出「当前筛选结果」使用；
- 排序新增「评分」：`rating DESC, name ASC`。

#### 缩略图密度

| 档位 | 单元宽度 |
|---|---|
| 小 | 186 px |
| 标准 | 268 px |
| 大 | 368 px |

格子高度按照片真实比例推导，不写死。

**Pinia store 划分**

| Store | 职责 |
|---|---|
| `library` | 根目录树（懒加载）、LUT 列表、照片列表、标签、筛选条件、排序、**多选照片集** |
| `preview` | **生效 LUT**（全局唯一，仅左栏列表可改）、强度、当前模式、**底图照片 ID**、当前照片目录、**弹窗查看中的 LUT**（与生效 LUT 独立） |
| `task` | 任务进度、导出队列 |
| `settings` | 主题、根目录、导出默认值、缩略图密度、预览图质量 |

**两个 LUT 概念必须分开实现**

```ts
// preview store
state: {
  effectiveLutId: number | null   // 全局生效；决定相片浏览模式网格内容与标题栏导出的 LUT
  viewingLutId: number | null     // 对比弹窗打开时才有值；弹窗导出用这支
}
```

| 动作 | `effectiveLutId` | `viewingLutId` |
|---|---|---|
| 左栏 LUT 列表点击 | **改变** | 不变（若弹窗未开则为 null） |
| 点击网格单元 | **不变** | 设为该单元的 LUT |
| 关闭弹窗 | 不变 | 置 null |

任何代码路径都不得因为「打开弹窗」而修改 `effectiveLutId`（对应 FR-BROWSE.15）。

**组件树**

```
AppShell
├─ TitleBar            模式切换（LUT浏览/相片浏览）+ 首选项 + 导出按钮
├─ SideNav
│  ├─ PhotoTree        照片目录树，**懒加载到文件级**；点击文件 → 设为底图
│  ├─ LutList          **常驻 LUT 列表**（标题栏含旁通/搜索/添加）；点击 → 设为生效 LUT
│  └─ TagFilter        标签，筛选 LUT 列表与网格
├─ ToolBar             当前操作对象 + 排序 + 缩略图密度
├─ GridView            相片浏览固定 Justified / LUT 浏览等宽网格
│  └─ GridCell         缩略图 + 名称 + 选中态
├─ StatusBar           统计 / 任务进度 / 导出队列
├─ CompareModal        对比弹窗（原图|LUT 分割 + 强度 + 元数据 + 标签，可最大化）
├─ ExportDialog        输出位置 + 范围 + 高级设置（范围集随入口变化）
└─ Welcome             首次启动引导
```

**左栏的职责划分**

| 分区 | 作用 | 与网格的关系 |
|---|---|---|
| 照片目录树 | 定位照片；点击文件设为底图 | 决定「哪一张照片」 |
| LUT 列表 | 定位并选择生效 LUT | 决定「哪一支 LUT 生效」；在 LUT 浏览模式下，其筛选结果即网格内容 |
| 标签 | 缩小 LUT 候选集 | 同时过滤 LUT 列表与网格 |

> LUT 浏览模式下，左栏 LUT 列表与网格展示的是同一批 LUT。分工：列表用于**精确选择与元数据识别**，网格用于**并排视觉比较**。二者共用同一份筛选结果，不做二次过滤。

**网格单元渲染**：每个 `GridCell` 持有一块 canvas 或共享一个大 canvas（推荐共享，见 §6.2.4）。实现上采用**单个共享 canvas + viewport/scissor 切分**，避免上百个 WebGL 上下文。

---

## 7. 关键算法与公式

### 7.1 sRGB 传输函数（解码到线性时使用）

```
linear(c) = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055)^2.4
```

v1 的 LUT 应用在 **gamma 编码域**进行（与 Lightroom / Resolve 对照片 LUT 的行为一致），因此渲染管线中不需要 sRGB↔Linear 往返；此函数仅在需要计算「感知亮度」等场景时备用。

### 7.2 强度混合

```
out = mix(src, lut(src), t),  t ∈ [0,1]
```

采用**逐通道线性插值**，在 gamma 域进行。

### 7.3 四面体插值权重

见 §6.2.3。六个分支的权重和恒为 1，且在分界面上连续。

### 7.4 内容哈希

```ts
const hash = createHash('sha256').update(buffer).digest('hex').slice(0, 32)
```

仅读取文件前 1 MB + 文件大小参与哈希（避免大文件 IO），并结合 `size` 与 `mtime` 做二次判定；严格模式可读全文件。

---

## 8. 错误处理

### 8.1 错误码

| 码 | 场景 | 界面文案方向 |
|---|---|---|
| `E_DIR_NOT_FOUND` | 路径不存在 | 该目录不存在，可能已被移动或重命名 |
| `E_DIR_UNREACHABLE` | 网络不可达 | 无法连接到服务器，请检查网络 |
| `E_DIR_PERMISSION` | 凭据缺失/权限不足 | 没有访问权限，请确认域账号凭据 |
| `E_LUT_PARSE` | LUT 解析失败 | 文件解析失败：{原因} |
| `E_LUT_NEUTRALITY` | 通道顺序校验失败 | 通道顺序校验失败，可能不是有效的 3D LUT |
| `E_PHOTO_DECODE` | 图片解码失败 | 无法解码该文件 |
| `E_PHOTO_UNSUPPORTED` | HEIC/RAW 等 | 不支持的格式（已跳过 N 个文件） |
| `E_EXPORT_WRITE` | 写入失败 | 写入失败：{原因} |
| `E_EXPORT_DISK` | 磁盘空间不足 | 磁盘空间不足 |

### 8.2 SMB 错误区分

Windows 下访问 UNC 路径的典型错误与映射：

| 系统错误 | 判定 | 提示 |
|---|---|---|
| `ENOENT` | 共享名或路径拼写错误 | 路径不存在 |
| `EACCES` / `EPERM` | 凭据不足、域策略限制 | 无访问权限，请确认域账号 |
| `ETIMEDOUT` / `ENETUNREACH` | 服务器离线或网络不通 | 无法连接服务器 |
| `EHOSTDOWN` | 服务器宕机 | 服务器不可用 |

实现要点：`fs.stat` 失败时读取 `err.code` 映射到上述类别，禁止统一报「访问失败」。

### 8.3 全局兜底

- 主进程 IPC handler 全部 try/catch，返回 `{ ok: false, code, message }` 而非抛出
- 渲染进程对每个 store action 包裹错误提示（toast）
- 未捕获异常写入 `%APPDATA%/LUTelier/logs/main.log`

---

## 9. 测试策略

### 9.1 单元测试（Vitest）

| 模块 | 用例 |
|---|---|
| `.cube` 解析 | 头信息解析、数据顺序（验证红最快）、DOMAIN 非 0–1、1D LUT 拒绝、注释与空行、损坏文件 |
| `.3dl` 解析 | 通道转置正确性、尺寸推断、位深推断四种分支 |
| 归一化 | 定义域映射、越界钳制 |
| 灰阶校验 | 中性 LUT 通过、故意转置的 LUT 被拒 |
| 四面体插值 | 单元网格内插值、六个分支的权重和为 1、边界点精确命中 |
| 命名模板 | 各变量替换、非法字符清理、保留名处理、同名递增 |
| 强度混合 | t=0 与 t=1 的端点行为 |

### 9.2 集成测试

- 扫描：临时目录构造文件树，验证入库、增量、失效、恢复
- 导出：临时目录跑完整导出，验证文件数、命名、EXIF、覆盖策略
- IPC：handler 的入参校验与错误码

### 9.3 Parity 测试（GPU vs CPU）★关键

```
1. 取 fixture 图（8bit 与 16bit 各一张）
2. GPU 路径：离屏 canvas 渲染整图 → 读取像素
3. CPU 路径：applyLut + 编码 → 读取像素
4. 逐像素比较最大差值
5. 阈值：8bit 源 < 1/255；16bit 源 < 2/255
```

**此测试是合并门禁**：任何影响 LUT 采样或强度混合的改动都必须通过。

### 9.4 手工验收

对照 `requirements.md` §6 的 12 条端到端场景。

---

## 10. 性能预算

| 项 | 预算 | 手段 |
|---|---|---|
| 网格渲染 | ≥30 FPS @ 200 单元 | 虚拟化 + 共享 canvas + LRU |
| 网格 LUT 纹理 | ≤64 MB | LRU + 优先小网格 |
| 预览大图响应 | ≤100 ms | GPU 实时，不等 IO |
| 导出（6000×4000） | ≤3 s | 16bit 循环 + `Math.fround`；后续可换 WASM |
| 扫描 1000 张 | ≤60 s | 流式 + 节流推送 + 增量 |
| 冷启动 | ≤3 s | 索引库懒加载，首屏只查根目录 |

**CPU 导出优化路径**（若超预算）：`Float32Array` → `Uint16Array` 查表预计算（把 LUT 采样结果预乘成 65536 级 LUT）；进一步可移至 WASM。

---

## 11. 构建与发布

### 11.1 electron-vite 配置要点

```ts
export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: { rollupOptions: { input: { index: resolve(__dirname, 'src/main/index.ts') } } }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: { rollupOptions: { input: { index: resolve(__dirname, 'src/preload/index.ts') } } }
  },
  renderer: {
    root: 'src/renderer',
    build: { rollupOptions: { input: { index: resolve(__dirname, 'src/renderer/index.html') } } }
  }
})
```

### 11.2 原生模块

```json
{
  "scripts": {
    "postinstall": "electron-builder install-app-deps",
    "rebuild": "electron-rebuild -f -w better-sqlite3 -w sharp"
  }
}
```

### 11.3 electron-builder

```json
{
  "appId": "com.lutelier.app",
  "productName": "LUTelier",
  "directories": { "output": "release" },
  "files": ["out/**/*", "resources/**/*"],
  "asarUnpack": ["**/*.node"],
  "win": { "target": ["nsis", "portable"] }
}
```

- `asarUnpack` 必须包含 `**/*.node`（better-sqlite3 / sharp 的原生二进制）
- `portable` 目标便于摄影师绿色携带

### 11.4 版本与发布

- 版本号遵循 semver；数据目录按 `userData` 下的 `lutelier/` 分版本迁移
- 数据库迁移：`schema_version` 表 + 顺序迁移脚本

---

## 12. 里程碑与任务分解

| 里程碑 | 任务 | 产出 | 验收 |
|---|---|---|---|
| **M0 骨架** | electron-vite + Vue 3 脚手架；preload 白名单；SQLite 迁移框架；主题切换（默认暗色）；AppShell 三区布局 | 能启动的空壳 | `npm run dev` 启动，暗色主题，两栏布局 |
| **M1 索引** | 目录扫描；`.cube`/`.3dl` 解析器 + 单测；入库/失效/恢复；EXIF 提取；缩略图缓存 | 索引能力 | 1000 张目录扫描 <60s；LUT 解析单测全绿 |
| **M2 预览** | WebGL2 渲染器；3D 纹理 + LRU；四面体插值 shader；网格虚拟化；对比弹窗；强度滑块 | 预览能力 | 灰阶中性；强度端点正确；≥30 FPS |
| **M3 整理** | 标签 CRUD 与筛选；左栏常驻 LUT 列表（点击设为生效 LUT）；照片树懒加载到文件级；照片多选（Ctrl/Shift/Ctrl+A）；排序 + 拖拽排序；快捷键 | 整理能力 | 标签筛选实时生效且持久化；左栏点选可改生效 LUT；树可展开到文件；多选数量正确 |
| **M4 导出** | CPU LUT 应用；导出服务；命名模板；覆盖策略；EXIF/ICC；任务中心；parity 测试 | 出片能力 | parity 阈值达标；批量导出与取消可用 |
| **M5 发布** | 空状态引导；首选项页；Windows 打包；日志；崩溃兜底 | 可分发 v1 | msi/portable 安装运行正常 |

**M2 与 M4 的联调风险最高**：两者共用同一套 LUT 采样语义。建议在 M1 完成后就并行写好 CPU 版 `applyLut` 与 shader，用 parity 测试锁死行为，再分别接入。

---

## 13. 风险登记册

| # | 风险 | 概率 | 影响 | 缓解 |
|---|---|---|---|---|
| R1 | `.3dl` 转置错误静默通过 | 中 | 高（出错误颜色，用户不信任产品） | 灰阶中性校验 + 转置/非转置对照渲染自检（§6.1.4） |
| R2 | GPU 与 CPU 结果不一致 | 中 | 高（预览≠导出，信任崩塌） | parity 测试作为合并门禁；采样算法同源派生 |
| R3 | ICC 未转 sRGB 导致偏色 | 中 | 中 | 解码统一 `.toColourspace('srgb')`；加针对性用例 |
| R4 | 大网格 GPU 纹理显存超限 | 中 | 中 | LRU + 网格单元虚拟化 + 纹理预算监控 |
| R5 | SMB 在域环境凭据失效 | 高 | 中 | 三类错误区分提示；目录级重试；不缓存失败状态 |
| R6 | 原生模块打包后无法加载 | 中 | 高（应用起不来） | `externalizeDepsPlugin` + `asarUnpack` + `postinstall` 重编译，CI 验证安装包启动 |
| R7 | CPU 导出太慢（JS 逐像素） | 中 | 中 | 预乘 LUT 查表；必要时 WASM；导出走多进程并行 |
| R8 | 16bit 源与 8bit 预览观感差异 | 低 | 低 | 预览也支持 16bit 路径；文档说明 |
| R9 | 大目录首次扫描体验差 | 中 | 中 | 骨架屏 + 进度 + 可取消 + 增量复用 |
| R10 | 需求持续收缩导致架构返工 | 中 | 中 | 核心抽象（root/lut/photo/task）保持稳定，功能层可插拔 |
| R11 | `effectiveLutId` 与 `viewingLutId` 混用，导致弹窗操作意外改变全局状态 | 中 | 中 | 两个字段分开放置 + 单一 setter（`setEffectiveLut` / `openCompare`）+ 命名禁止缩写为 `lutId`；验收场景第 8 条专门覆盖 |
| R12 | 照片树展开到文件级后节点数量爆炸 | 中 | 中 | 懒加载（只请求已展开层）+ 目录内照片分页（默认每页 200）+ 虚拟滚动 |

---

## 附录 A：参考

- `.cube` 与 `.3dl` 格式差异：https://patternspace.caplaz.com/guides/lut-formats
- `.cube` 文件格式说明：https://www.rawcut.art/learn/what-is-a-cube-file
- `.3dl` 文件格式说明：https://www.rawcut.art/learn/what-is-a-3dl-file
- 四面体插值与三角线性插值对比：https://www.rawcraft.app/guides/what-is-a-lut
