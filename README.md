# LUTelier

免费开源的 **LUT 管理与照片调色预览工作台**。

连接本地或 SMB 照片库，加载自定义 LUT，为 LUT 打标签，用实时网格快速比对，并把应用 LUT 后的照片批量导出。

- 产品名：**LUTelier**
- 包名 / 仓库：`lutcurator`
- 协议：MIT
- 平台：Windows（x64）

---

## 功能

| 模块 | 说明 |
|---|---|
| 数据源 | 本地文件夹、SMB 共享（UNC 路径，复用系统凭据，无需单独登录） |
| LUT 库 | 引用磁盘目录并递归扫描，支持 `.cube` / `.3dl`，网格 16³–65³，失效检测与自动恢复 |
| 浏览 | **LUT 浏览**（一张照片 × 多个 LUT）、**相片浏览**（一个 LUT × 多张照片），实时 GPU 渲染 |
| 对比 | 点击网格单元弹出模态对比窗：原图 / LUT 效果分割对比，中线可拖 |
| 强度 | 0–100% 混合，`mix(原图, LUT 结果, t)` |
| 整理 | 标签（创建 / 重命名 / 删除 / 筛选）、排序（名称 / 加入时间 / 最近使用）、拖拽自定义排序 |
| 导出 | 一键导出 + 折叠高级项；JPEG / PNG / TIFF，命名模板、覆盖策略、保留 EXIF |
| 任务 | 扫描、导出共用任务队列，状态栏显示进度并可取消；缩略图生成进度也在状态栏实时显示 |
| 界面 | 自绘标题栏 + 系统最小化/最大化/关闭按钮；左右栏宽度、左栏内两个分区高度均可拖拽调整 |

**不做**：RAW、HEIC、搜索、分组、星标、曝光/色温调整、直方图、LUT 堆叠。

---

## 快速开始

```bash
npm install          # 会自动为 Electron ABI 重编译原生模块
npm run dev          # 开发模式
npm run build        # 构建三端产物到 out/
npm run dist         # 打包 Windows 安装包到 release/
```

首次启动会引导添加 **照片目录** 与 **LUT 目录**。

---

## 开发

```bash
npm test             # 单元 + 集成测试（28 个用例）
npm run typecheck    # 主进程与渲染进程类型检查
```

### 测试数据

`test/image` 放 40 张 JPEG（6000×3376，约 630 MB），`test/lut` 放 48 支 `.cube`（约 45 MB）。

> 出于仓库体积考虑，`test/` 未纳入版本控制（见 `.gitignore`）。运行测试前请自行把照片与 LUT 放到这两个目录。

测试覆盖：解析器（含 `.3dl` 转置）、四面体插值、CPU/参考采样器一致性、真实 LUT 全覆盖、端到端像素管线。

### 自动化验证

内置受环境变量控制的冒烟入口，可在无人值守下启动应用、预置目录、执行脚本并截图：

```bash
LUTELIER_SEED_PHOTO="E:/path/to/photos" \
LUTELIER_SEED_LUT="E:/path/to/luts" \
LUTELIER_SMOKE="out.png" \
npx electron .
```

`LUTELIER_SMOKE_STEPS_FILE` 可指向一个 JSON 步骤文件，依次执行 `js` 并在每步后截图。
`window.__lutelierParity(photoId, lutId, intensity, size)` 用于 GPU/CPU 一致性自检。

---

## 工程结构

```
src/
├─ shared/     类型、IPC 常量、LUT 解析器、命名规则（主/渲染共用，纯 TS）
├─ main/       Electron 主进程：数据库、扫描、解码、导出、任务队列、IPC
├─ preload/    contextBridge 白名单 API
└─ renderer/   Vue 3 + Pinia 界面、WebGL2 渲染器
tests/         单元与集成测试
docs/          需求说明书、详细设计、界面线框
```

核心不变量：**全局生效的 LUT 唯一**；对比是「LUT 结果 vs 原图」；预览与导出共用同一套四面体插值语义。

---

## 文档

- [需求说明书](docs/requirements.md)
- [详细设计](docs/design.md)
- [界面线框](docs/mockups/layout-two-column.html)
- [原始脑图](docs/lutcurator.xmind)
