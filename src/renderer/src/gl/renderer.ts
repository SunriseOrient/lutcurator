import { FRAG_SRC, VERT_SRC } from './shaders'

type Target = HTMLCanvasElement | OffscreenCanvas

/** 网格缩略图与对比弹窗用独立纹理池，避免大图把小纹理全部挤掉 */
export type PhotoBucket = 'grid' | 'modal'

interface LutTexture {
  tex: WebGLTexture
  size: number
  domainMin: [number, number, number]
  domainMax: [number, number, number]
}

interface PhotoTexture {
  tex: WebGLTexture
  width: number
  height: number
}

export interface RenderOptions {
  intensity: number
  /** >= 0 时启用分割对比：左侧原图，右侧 LUT */
  split?: number
}

const GRID_BUDGET = 96 * 1024 * 1024
const MODAL_BUDGET = 192 * 1024 * 1024
const LUT_BUDGET = 96 * 1024 * 1024

/**
 * 按字节计量的 LRU。避免「条数封顶」在 2048/3072 纹理上把显存吃到 GB 级。
 * Map 的插入顺序天然就是 LRU 顺序，命中时 delete + set 即可。
 */
class ByteLru<K, V> {
  private map = new Map<K, { value: V; bytes: number }>()
  private total = 0

  constructor(
    private readonly limit: number,
    private readonly onEvict: (value: V) => void
  ) {}

  get(key: K): V | undefined {
    const entry = this.map.get(key)
    if (!entry) return undefined
    this.map.delete(key)
    this.map.set(key, entry)
    return entry.value
  }

  has(key: K): boolean {
    return this.map.has(key)
  }

  set(key: K, value: V, bytes: number): void {
    const old = this.map.get(key)
    if (old) {
      this.total -= old.bytes
      this.map.delete(key)
    }
    this.map.set(key, { value, bytes })
    this.total += bytes
    // 至少保留一条，避免单条超预算时把自己也淘汰
    while (this.total > this.limit && this.map.size > 1) {
      const oldest = this.map.keys().next().value as K
      const entry = this.map.get(oldest)
      this.map.delete(oldest)
      if (entry) {
        this.total -= entry.bytes
        this.onEvict(entry.value)
      }
    }
  }

  delete(key: K): void {
    const entry = this.map.get(key)
    if (!entry) return
    this.map.delete(key)
    this.total -= entry.bytes
    this.onEvict(entry.value)
  }

  values(): V[] {
    return Array.from(this.map.values(), (e) => e.value)
  }

  clear(): void {
    for (const entry of this.map.values()) this.onEvict(entry.value)
    this.map.clear()
    this.total = 0
  }
}

export class LutRenderer {
  private gl: WebGL2RenderingContext
  private program: WebGLProgram
  private vao: WebGLVertexArrayObject
  private uniforms: Record<string, WebGLUniformLocation | null> = {}

  private photoCaches: Record<PhotoBucket, ByteLru<string, PhotoTexture>>
  private lutCache: ByteLru<number, LutTexture>
  /** WebGL 上下文已丢失：所有纹理与程序作废，需要整只渲染器重建 */
  lost = false

  constructor(private canvas: Target) {
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      // 渲染结果只通过 transferToImageBitmap 取走，不需要保留绘制缓冲
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance'
    }) as WebGL2RenderingContext | null

    if (!gl) throw new Error('WebGL2 不可用')

    this.gl = gl

    // GPU 重置 / 显存压力会让上下文丢失。丢失后所有纹理作废、后续上传全部失败，
    // 表现就是「突然所有缩略图都加载不出来」。这里只做标记，由 engine 负责重建。
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault()
      this.lost = true
    })
    this.program = buildProgram(gl, VERT_SRC, FRAG_SRC)
    this.photoCaches = {
      grid: new ByteLru<string, PhotoTexture>(GRID_BUDGET, (p) => gl.deleteTexture(p.tex)),
      modal: new ByteLru<string, PhotoTexture>(MODAL_BUDGET, (p) => gl.deleteTexture(p.tex))
    }
    this.lutCache = new ByteLru<number, LutTexture>(LUT_BUDGET, (l) => gl.deleteTexture(l.tex))

    const vao = gl.createVertexArray()
    if (!vao) throw new Error('创建 VAO 失败')
    this.vao = vao
    gl.bindVertexArray(vao)

    const buf = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, buf)
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
      gl.STATIC_DRAW
    )
    const loc = gl.getAttribLocation(this.program, 'aPos')
    gl.enableVertexAttribArray(loc)
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)

    for (const name of [
      'uPhoto',
      'uLut',
      'uIntensity',
      'uSplit',
      'uDMin',
      'uDMax',
      'uHasLut',
      'uScale'
    ]) {
      this.uniforms[name] = gl.getUniformLocation(this.program, name)
    }
  }

  get canvasSizeKey(): string {
    return `${this.canvas.width}x${this.canvas.height}`
  }

  /** 上传照片纹理（RGBA8） */
  uploadPhoto(
    key: string,
    width: number,
    height: number,
    data: ArrayBuffer,
    bucket: PhotoBucket = 'grid'
  ): void {
    const gl = this.gl
    const cache = this.photoCaches[bucket]
    const existing = cache.get(key)
    const tex = existing?.tex ?? gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA8,
      width,
      height,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array(data)
    )
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)

    cache.set(key, { tex, width, height }, width * height * 4)
  }

  /**
   * 从 ImageBitmap 上传照片纹理（网格缩略图的编码 WebP 路径）。
   * bitmap 通过 imageOrientation:'flipY' 创建，因此这里不再做 UNPACK 翻转。
   */
  uploadPhotoBitmap(
    key: string,
    width: number,
    height: number,
    bitmap: ImageBitmap,
    bucket: PhotoBucket = 'grid'
  ): void {
    const gl = this.gl
    const cache = this.photoCaches[bucket]
    const existing = cache.get(key)
    const tex = existing?.tex ?? gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, bitmap)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    cache.set(key, { tex, width, height }, width * height * 4)
  }

  hasPhoto(key: string, bucket: PhotoBucket = 'grid'): boolean {
    return this.photoCaches[bucket].has(key)
  }

  /** 上传 LUT 3D 纹理（Float32，红变化最快） */
  uploadLut(
    lutId: number,
    size: number,
    domainMin: [number, number, number],
    domainMax: [number, number, number],
    data: ArrayBuffer
  ): void {
    const gl = this.gl
    const existing = this.lutCache.get(lutId)
    const tex = existing?.tex ?? gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_3D, tex)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    gl.texImage3D(
      gl.TEXTURE_3D,
      0,
      gl.RGB32F,
      size,
      size,
      size,
      0,
      gl.RGB,
      gl.FLOAT,
      new Float32Array(data)
    )
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE)

    this.lutCache.set(lutId, { tex, size, domainMin, domainMax }, size * size * size * 3 * 4)
  }

  hasLut(lutId: number): boolean {
    return this.lutCache.has(lutId)
  }

  /**
   * 网格绘制：离屏画布保持固定尺寸，只在其左下角开辟一个与目标同比例的
   * viewport。旧实现每个单元格都改 canvas.width/height，会触发 WebGL
   * drawing buffer 重建（瀑布流里每个格子尺寸都不同）。
   *
   * @returns 实际渲染区域的宽高。画布原点在左下角，读取时需要
   *          y = canvasHeight - vh。
   */
  /**
   * 网格缩略图：按单元格的实际设备像素尺寸渲染。
   * 位图大小随格子尺寸而定，小格子不再承担固定 1024²（4MB）的传输与分配。
   */
  renderGrid(
    photoKey: string,
    lutId: number | null,
    opts: RenderOptions,
    width: number,
    height: number
  ): void {
    this.ensureCanvasSize(width, height)
    this.renderInternal(photoKey, lutId, opts, width, height, 'grid')
  }

  /** 按目标尺寸 1:1 绘制：对比弹窗，或需要精确比对时 */
  renderSized(
    photoKey: string,
    lutId: number | null,
    opts: RenderOptions,
    width: number,
    height: number,
    bucket: PhotoBucket = 'modal'
  ): void {
    this.ensureCanvasSize(width, height)
    this.renderInternal(photoKey, lutId, opts, width, height, bucket)
  }

  /** 把当前画面转成 ImageBitmap（OffscreenCanvas 专用） */
  transferBitmap(): ImageBitmap {
    return (this.canvas as OffscreenCanvas).transferToImageBitmap()
  }

  dispose(): void {
    for (const cache of Object.values(this.photoCaches)) cache.clear()
    this.lutCache.clear()
    const gl = this.gl
    gl.deleteProgram(this.program)
    gl.deleteVertexArray(this.vao)
  }

  /* ------------------------------------------------------------------ */

  private ensureCanvasSize(width: number, height: number): void {
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width
      this.canvas.height = height
    }
  }

  private renderInternal(
    photoKey: string,
    lutId: number | null,
    opts: RenderOptions,
    vw: number,
    vh: number,
    bucket: PhotoBucket
  ): void {
    const gl = this.gl
    gl.viewport(0, 0, vw, vh)
    // 只清 viewport 区域：画布其余部分不会被读取（固定画布复用）
    gl.enable(gl.SCISSOR_TEST)
    gl.scissor(0, 0, vw, vh)
    gl.clearColor(0.08, 0.08, 0.09, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.disable(gl.SCISSOR_TEST)

    const photo = this.photoCaches[bucket].get(photoKey)
    if (!photo) return

    const lut = lutId != null ? this.lutCache.get(lutId) : undefined

    gl.useProgram(this.program)
    gl.bindVertexArray(this.vao)

    // 保持宽高比：把四边形缩放到「contain」尺寸，剩余区域由清屏色填充
    const canvasAspect = vw / vh
    const photoAspect = photo.width / photo.height
    let scaleX = 1
    let scaleY = 1
    if (photoAspect > canvasAspect) {
      scaleY = canvasAspect / photoAspect
    } else if (photoAspect < canvasAspect) {
      scaleX = photoAspect / canvasAspect
    }
    gl.uniform2f(this.uniforms.uScale, scaleX, scaleY)

    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, photo.tex)
    gl.uniform1i(this.uniforms.uPhoto, 0)

    if (lut) {
      gl.activeTexture(gl.TEXTURE1)
      gl.bindTexture(gl.TEXTURE_3D, lut.tex)
      gl.uniform1i(this.uniforms.uLut, 1)
      gl.uniform3fv(this.uniforms.uDMin, lut.domainMin)
      gl.uniform3fv(this.uniforms.uDMax, lut.domainMax)
      gl.uniform1i(this.uniforms.uHasLut, 1)
    } else {
      gl.uniform1i(this.uniforms.uHasLut, 0)
    }

    gl.uniform1f(this.uniforms.uIntensity, opts.intensity)
    gl.uniform1f(this.uniforms.uSplit, opts.split ?? -1)

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }
}

function buildProgram(
  gl: WebGL2RenderingContext,
  vs: string,
  fs: string
): WebGLProgram {
  const v = compile(gl, gl.VERTEX_SHADER, vs)
  const f = compile(gl, gl.FRAGMENT_SHADER, fs)
  const p = gl.createProgram()
  if (!p) throw new Error('创建着色器程序失败')
  gl.attachShader(p, v)
  gl.attachShader(p, f)
  gl.linkProgram(p)
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    throw new Error(`着色器链接失败：${gl.getProgramInfoLog(p)}`)
  }
  gl.deleteShader(v)
  gl.deleteShader(f)
  return p
}

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type)
  if (!sh) throw new Error('创建着色器失败')
  gl.shaderSource(sh, src)
  gl.compileShader(sh)
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh)
    gl.deleteShader(sh)
    throw new Error(`着色器编译失败：${log}`)
  }
  return sh
}
