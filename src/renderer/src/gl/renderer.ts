import { FRAG_SRC, VERT_SRC } from './shaders'

type Target = HTMLCanvasElement | OffscreenCanvas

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

export class LutRenderer {
  private gl: WebGL2RenderingContext
  private program: WebGLProgram
  private vao: WebGLVertexArrayObject
  private uniforms: Record<string, WebGLUniformLocation | null> = {}

  private photoTextures = new Map<string, PhotoTexture>()
  private lutTextures = new Map<number, LutTexture>()
  private photoOrder: string[] = []
  private lutOrder: number[] = []

  private readonly PHOTO_LIMIT = 48
  private readonly LUT_LIMIT = 64

  constructor(private canvas: Target) {
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance'
    }) as WebGL2RenderingContext | null

    if (!gl) throw new Error('WebGL2 不可用')

    this.gl = gl
    this.program = buildProgram(gl, VERT_SRC, FRAG_SRC)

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

  resize(width: number, height: number): void {
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width
      this.canvas.height = height
    }
  }

  /** 上传照片纹理（RGBA8） */
  uploadPhoto(key: string, width: number, height: number, data: ArrayBuffer): void {
    const gl = this.gl
    const existing = this.photoTextures.get(key)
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

    if (existing) {
      this.touch(this.photoOrder, key)
    } else {
      this.photoTextures.set(key, { tex, width, height })
      this.photoOrder.push(key)
      this.evictPhotos()
    }
  }

  hasPhoto(key: string): boolean {
    return this.photoTextures.has(key)
  }

  /** 使用后刷新 LRU 位置，避免刚用过的纹理被优先淘汰 */
  touchPhoto(key: string): void {
    if (this.photoTextures.has(key)) this.touch(this.photoOrder, key)
  }

  touchLut(lutId: number): void {
    if (this.lutTextures.has(lutId)) this.touch(this.lutOrder, lutId)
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
    const existing = this.lutTextures.get(lutId)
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

    if (existing) {
      existing.size = size
      existing.domainMin = domainMin
      existing.domainMax = domainMax
      this.touch(this.lutOrder, lutId)
    } else {
      this.lutTextures.set(lutId, { tex, size, domainMin, domainMax })
      this.lutOrder.push(lutId)
      this.evictLuts()
    }
  }

  hasLut(lutId: number): boolean {
    return this.lutTextures.has(lutId)
  }

  /** 绘制一帧。photoKey 缺失时画纯色占位。 */
  render(photoKey: string, lutId: number | null, opts: RenderOptions): void {
    const gl = this.gl
    const w = this.canvas.width
    const h = this.canvas.height
    gl.viewport(0, 0, w, h)
    gl.disable(gl.SCISSOR_TEST)
    gl.clearColor(0.08, 0.08, 0.09, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)

    const photo = this.photoTextures.get(photoKey)
    if (!photo) return

    const lut = lutId != null ? this.lutTextures.get(lutId) : undefined

    gl.useProgram(this.program)
    gl.bindVertexArray(this.vao)

    // 保持宽高比：把四边形缩放到「contain」尺寸，剩余区域由清屏色填充
    const canvasAspect = w / h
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

  /** 把当前画面转成 ImageBitmap（OffscreenCanvas 专用，低成本） */
  transferBitmap(): ImageBitmap {
    return (this.canvas as OffscreenCanvas).transferToImageBitmap()
  }

  dispose(): void {
    const gl = this.gl
    for (const p of this.photoTextures.values()) gl.deleteTexture(p.tex)
    for (const l of this.lutTextures.values()) gl.deleteTexture(l.tex)
    this.photoTextures.clear()
    this.lutTextures.clear()
    gl.deleteProgram(this.program)
    gl.deleteVertexArray(this.vao)
  }

  private touch<T>(order: T[], key: T): void {
    const i = order.indexOf(key)
    if (i >= 0) order.splice(i, 1)
    order.push(key)
  }

  private evictPhotos(): void {
    const gl = this.gl
    while (this.photoOrder.length > this.PHOTO_LIMIT) {
      const key = this.photoOrder.shift()!
      const p = this.photoTextures.get(key)
      if (p) {
        gl.deleteTexture(p.tex)
        this.photoTextures.delete(key)
      }
    }
  }

  private evictLuts(): void {
    const gl = this.gl
    while (this.lutOrder.length > this.LUT_LIMIT) {
      const id = this.lutOrder.shift()!
      const l = this.lutTextures.get(id)
      if (l) {
        gl.deleteTexture(l.tex)
        this.lutTextures.delete(id)
      }
    }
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
