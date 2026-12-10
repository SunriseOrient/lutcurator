export const IPC = {
  dirPick: 'dir:pick',
  dirAdd: 'dir:add',
  dirList: 'dir:list',
  dirRemove: 'dir:remove',
  dirScan: 'dir:scan',
  dirChildren: 'dir:children',

  lutList: 'lut:list',
  lutData: 'lut:data',
  lutRename: 'lut:rename',
  lutSetTags: 'lut:setTags',
  lutTouch: 'lut:touch',
  lutReorder: 'lut:reorder',
  lutSetRating: 'lut:setRating',

  photoList: 'photo:list',
  photoPreview: 'photo:preview',
  photoSetRating: 'photo:setRating',

  tagList: 'tag:list',
  tagUpsert: 'tag:upsert',
  tagCreate: 'tag:create',
  tagRemove: 'tag:remove',

  exportRun: 'export:run',
  exportCancel: 'export:cancel',
  exportPickDir: 'export:pickDir',

  settingsGet: 'settings:get',
  settingsSet: 'settings:set',

  /** 应用元信息（版本、作者、仓库链接）与系统浏览器跳转 */
  appInfo: 'app:info',
  shellOpenExternal: 'shell:openExternal',

  /** 仅供渲染进程做 GPU/CPU 一致性自检 */
  debugApplyLut: 'debug:applyLut',

  /** 渲染进程把异常写进主进程日志文件 */
  appLog: 'app:log',
  appLogPath: 'app:logPath',

  /** 同步系统窗口按钮（最小化/最大化/关闭）的配色 */
  windowSetOverlay: 'window:setOverlay',

  taskProgress: 'task:progress',
  taskDone: 'task:done',
  indexUpdated: 'index:updated'
} as const

export type IpcChannel = (typeof IPC)[keyof typeof IPC]
