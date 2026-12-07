<p align="center">
  <img src="resources/icon.svg" width="88" alt="LUTelier" />
</p>

<h1 align="center">LUTelier</h1>

<p align="center"><b>免费开源的 LUT 管理与照片调色预览工作台</b></p>

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-0.2.0-4c9aff" />
  <img alt="license" src="https://img.shields.io/badge/license-MIT-4ec97f" />
  <img alt="platform" src="https://img.shields.io/badge/platform-Windows%20x64-0078D6" />
  <img alt="electron" src="https://img.shields.io/badge/Electron-33-47848F" />
  <img alt="vue" src="https://img.shields.io/badge/Vue-3-42B883" />
</p>

> 选一张照片，几十支 LUT 同时铺开；选一支 LUT，整组照片一起变。
> 找到对的颜色，然后一键导出。

![LUTelier 相片浏览模式](docs/screenshots/photo-browse.jpg)

---

## 为什么是 LUTelier

调色师的 LUT 收藏往往散落在几个硬盘、几十个文件夹里，名字重复、效果全凭记忆。LUTelier 把「找 LUT」这件事变成真正的视觉选择：

- **看得见，才选得快** —— LUT 不是文件名列表，而是一墙实时渲染的效果图。
- **本地优先** —— 只读取并引用你磁盘上的原文件，不复制、不修改、不上传。
- **预览即所得** —— 预览与导出共用同一套四面体插值，所见即所得。

## 核心功能

| 模块 | 能力 |
|---|---|
| **双浏览模式** | **LUT 浏览**：一张底图 × 全部 LUT 铺成网格，横向比较色彩；**相片浏览**：一支 LUT × 整组照片，快速判断风格是否适合整套拍摄 |
| **实时 GPU 渲染** | WebGL2 渲染，网格滚动流畅，缩略图密度三档可调 |
| **像素级对比** | 点击任意网格单元弹出对比窗，原图 / LUT 效果分割对比，中线可拖动，强度 0–100% 连续混合 |
| **LUT 库管理** | 引用本地或 SMB 目录并递归扫描，支持 `.cube` / `.3dl`，网格 16³–65³，自动校验与失效检测；按目录分组、可折叠 |
| **标签与排序** | 创建 / 重命名 / 删除 / 筛选标签；按名称、加入时间、最近使用、评分排序，或拖拽自定义顺序 |
| **五星评分** | LUT 与照片独立评分，卡片与对比弹窗均可打分；支持按星级多选筛选、批量评分 |
| **批量导出** | 单张、当前目录、筛选结果或手动多选；JPEG / PNG / TIFF，命名模板、覆盖策略、保留 EXIF / ICC |
| **任务中心** | 扫描与导出共用任务队列，状态栏实时显示进度并可取消 |
| **沉浸式界面** | 自绘标题栏、暗 / 亮主题，侧栏与分区可拖拽调整，快捷键覆盖浏览、对比与强度调节 |

## 界面一览

| LUT 浏览：一张照片 × 全部 LUT | 对比：原图 vs LUT 效果 |
|---|---|
| ![LUT 浏览](docs/screenshots/lut-browse.jpg) | ![对比](docs/screenshots/compare.jpg) |

| 首选项：目录、标签与导出默认值 | 导出：按范围批量输出 |
|---|---|
| ![首选项](docs/screenshots/preferences.jpg) | ![导出](docs/screenshots/export.jpg) |

## 快速开始

### 环境要求

- Windows 10 / 11（x64）
- 支持 WebGL2 的显卡
- 源码运行需要 Node.js 18+

### 从源码运行

```bash
npm install     # 会自动为 Electron ABI 重编译原生模块
npm run dev     # 启动开发模式
npm run build   # 构建产物到 out/
npm run dist    # 打包 Windows 安装包到 release/
```

首次启动会引导你添加 **照片目录** 与 **LUT 目录**；也可以随时在「首选项」中增删。

### 使用流程

1. **接入素材** —— 添加本地文件夹或 SMB 共享（复用系统凭据），自动递归索引。
2. **浏览比较** —— 切到「LUT 浏览」横向比较色彩，或切到「相片浏览」验证整套照片。
3. **放大确认** —— 点击缩略图打开对比窗，拖动中线、调整强度，看清每一处差异。
4. **整理收藏** —— 给常用的 LUT 打标签，按风格筛选，拖拽排出自己的顺序。
5. **批量导出** —— 选择范围与输出设置，导出应用 LUT 后的成品。

## 技术栈

| 层 | 选型 |
|---|---|
| 桌面壳 | Electron 33 |
| 界面 | Vue 3 + Pinia + TypeScript |
| 图像渲染 | WebGL2 + 四面体插值，CPU 路径用于导出与一致性校验 |
| 数据 | better-sqlite3（本地索引与设置） |
| 图像处理 | sharp（缩略图解码）、自研 LUT 解析与导出 |
| 构建 | electron-vite + electron-builder |

## 工程结构

```
src/
├─ shared/     类型、IPC 常量、LUT 解析器、命名规则（主/渲染共用，纯 TS）
├─ main/       Electron 主进程：数据库、扫描、解码、导出、任务队列、IPC
├─ preload/    contextBridge 白名单 API
└─ renderer/   Vue 3 + Pinia 界面、WebGL2 渲染器
tests/         单元与集成测试
docs/          需求说明书、详细设计、界面截图
```

核心不变量：

- 全局生效的 LUT 唯一；
- 对比是「LUT 结果 vs 原图」；
- 预览与导出共用同一套插值语义。

## 开发与测试

```bash
npm test             # 单元 + 集成测试（28 个用例）
npm run typecheck    # 主进程与渲染进程类型检查
```

### 测试数据

`test/image` 放 40 张 JPEG（6000×3376，约 630 MB），`test/lut` 放 48 支 `.cube`（约 45 MB）。

> 出于仓库体积考虑，`test/` 未纳入版本控制（见 `.gitignore`）。运行测试前请自行把照片与 LUT 放到这两个目录。

测试覆盖：解析器（含 `.3dl` 转置）、四面体插值、CPU / 参考采样器一致性、真实 LUT 全覆盖、端到端像素管线。

### 自动化验证

内置受环境变量控制的冒烟入口，可在无人值守下启动应用、预置目录、执行脚本并截图：

```bash
LUTELIER_SEED_PHOTO="E:/path/to/photos" \
LUTELIER_SEED_LUT="E:/path/to/luts" \
LUTELIER_SMOKE="out.png" \
npx electron .
```

`LUTELIER_SMOKE_STEPS_FILE` 可指向一个 JSON 步骤文件，依次执行 `js` 并在每步后截图。
`window.__lutelierParity(photoId, lutId, intensity, size)` 用于 GPU / CPU 一致性自检。

## 版本边界

v0.2.0 继续聚焦 sRGB 照片工作流，刻意保持克制：

- 不支持 RAW / HEIC；
- 不做曝光、色温、曲线、直方图等编辑功能；
- 不支持 LUT 堆叠。

## 文档

- [更新日志](CHANGELOG.md)
- [需求说明书](docs/requirements.md)
- [详细设计](docs/design.md)
- [界面线框](docs/mockups/layout-two-column.html)
- [原始脑图](docs/lutcurator.xmind)

## 许可证

[MIT](LICENSE) © 2026 Sun Rising
