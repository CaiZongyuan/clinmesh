import type { Vec3 } from './mpr-geometry.ts'

export type SurfaceRenderStyle = 'standard' | 'glacier' | 'ivory' | 'wireframe'

export interface CameraOrbitState {
  readonly azimuthRad: number
  readonly elevationRad: number
  readonly zoomFactor: number
}

export interface ParsedMsbgSurface {
  readonly version: number
  readonly vertexCount: number
  readonly triangleCount: number
  readonly flags: number
  readonly vertices: Float32Array
  readonly normals: Float32Array
  readonly indices: Uint32Array
  readonly boundsMin: Vec3
  readonly boundsMax: Vec3
}

export interface SurfaceMeshLayer {
  readonly id: string
  readonly surface: ParsedMsbgSurface
  readonly colorRgb: readonly [number, number, number]
  readonly opacity: number
  readonly visible: boolean
}

export const SURFACE_CAMERA_PRESETS: ReadonlyArray<{
  readonly id: string
  readonly labelZh: string
  readonly labelEn: string
  readonly orbit: CameraOrbitState
}> = [
  { id: 'anterior', labelZh: '前位', labelEn: 'Anterior', orbit: { azimuthRad: -0.65, elevationRad: 0.25, zoomFactor: 1 } },
  { id: 'posterior', labelZh: '后位', labelEn: 'Posterior', orbit: { azimuthRad: 2.49, elevationRad: 0.2, zoomFactor: 1 } },
  { id: 'lateral', labelZh: '侧位', labelEn: 'Lateral', orbit: { azimuthRad: 1.57, elevationRad: 0.12, zoomFactor: 1.1 } },
  { id: 'superior', labelZh: '顶视', labelEn: 'Superior', orbit: { azimuthRad: -0.2, elevationRad: 1.15, zoomFactor: 1.05 } },
] as const

/**
 * Parses an MSBG v1 packed WebGL2 binary surface geometry buffer produced by
 * Medical Spatial Core `spatial.reconstruct` (`surface.msbg`) into typed LPS mm arrays.
 */
export function parseMsbgBinarySurface(input: ArrayBuffer | Uint8Array): ParsedMsbgSurface {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  if (bytes.byteLength < 24) {
    throw new Error('MSBG 二进制三维网格头部损坏（长度不足 24 字节）。')
  }
  if (bytes[0] !== 0x4d || bytes[1] !== 0x53 || bytes[2] !== 0x42 || bytes[3] !== 0x47) {
    throw new Error('无效的 MSBG 网格魔数头部。')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const version = view.getUint32(4, true)
  if (version !== 1) {
    throw new Error(`不支持的 MSBG 版本：${version}`)
  }
  const vertexCount = view.getUint32(8, true)
  const triangleCount = view.getUint32(12, true)
  const flags = view.getUint32(16, true)
  const hasNormals = (flags & 1) !== 0

  let offset = 24
  const vertexBytes = vertexCount * 3 * 4
  const normalBytes = hasNormals ? vertexCount * 3 * 4 : 0
  const indexBytes = triangleCount * 3 * 4
  if (bytes.byteLength < offset + vertexBytes + normalBytes + indexBytes) {
    throw new Error('MSBG 三维网格数据被截断。')
  }

  const vertices = new Float32Array(vertexCount * 3)
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (let i = 0; i < vertices.length; i += 3) {
    const x = view.getFloat32(offset + i * 4, true)
    const y = view.getFloat32(offset + (i + 1) * 4, true)
    const z = view.getFloat32(offset + (i + 2) * 4, true)
    vertices[i] = x
    vertices[i + 1] = y
    vertices[i + 2] = z
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (z < minZ) minZ = z
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
    if (z > maxZ) maxZ = z
  }
  offset += vertexBytes

  const normals = new Float32Array(vertexCount * 3)
  if (hasNormals) {
    for (let i = 0; i < normals.length; i += 1) {
      normals[i] = view.getFloat32(offset + i * 4, true)
    }
    offset += normalBytes
  }

  const indices = new Uint32Array(triangleCount * 3)
  for (let i = 0; i < indices.length; i += 1) {
    indices[i] = view.getUint32(offset + i * 4, true)
  }

  if (!hasNormals) {
    computeVertexNormals(vertices, indices, normals)
  }

  if (!Number.isFinite(minX)) {
    minX = -50; minY = -50; minZ = -50
    maxX = 50; maxY = 50; maxZ = 50
  }

  return {
    version,
    vertexCount,
    triangleCount,
    flags,
    vertices,
    normals,
    indices,
    boundsMin: [minX, minY, minZ],
    boundsMax: [maxX, maxY, maxZ],
  }
}

/**
 * Serializes a parsed MSBG v1 surface mesh (LPS mm coordinates) into standard
 * little-endian binary STL without external 3D library dependencies.
 */
export function serializeMsbgToBinaryStl(surface: ParsedMsbgSurface, headerLabel = 'ClinMesh Medical Spatial LPS mm'): Uint8Array {
  const triCount = surface.triangleCount
  const buf = new ArrayBuffer(84 + triCount * 50)
  const out = new Uint8Array(buf)
  const view = new DataView(buf)
  const headerBytes = new TextEncoder().encode(headerLabel.slice(0, 80))
  out.set(headerBytes, 0)
  view.setUint32(80, triCount, true)

  const verts = surface.vertices
  const idx = surface.indices
  let offset = 84
  for (let t = 0; t < triCount; t += 1) {
    const i0 = idx[t * 3]! * 3
    const i1 = idx[t * 3 + 1]! * 3
    const i2 = idx[t * 3 + 2]! * 3
    const x0 = verts[i0]!; const y0 = verts[i0 + 1]!; const z0 = verts[i0 + 2]!
    const x1 = verts[i1]!; const y1 = verts[i1 + 1]!; const z1 = verts[i1 + 2]!
    const x2 = verts[i2]!; const y2 = verts[i2 + 1]!; const z2 = verts[i2 + 2]!
    const ax = x1 - x0; const ay = y1 - y0; const az = z1 - z0
    const bx = x2 - x0; const by = y2 - y0; const bz = z2 - z0
    let nx = ay * bz - az * by
    let ny = az * bx - ax * bz
    let nz = ax * by - ay * bx
    const len = Math.hypot(nx, ny, nz)
    if (len > 1e-12) {
      nx /= len; ny /= len; nz /= len
    }
    view.setFloat32(offset, nx, true); offset += 4
    view.setFloat32(offset, ny, true); offset += 4
    view.setFloat32(offset, nz, true); offset += 4
    view.setFloat32(offset, x0, true); offset += 4
    view.setFloat32(offset, y0, true); offset += 4
    view.setFloat32(offset, z0, true); offset += 4
    view.setFloat32(offset, x1, true); offset += 4
    view.setFloat32(offset, y1, true); offset += 4
    view.setFloat32(offset, z1, true); offset += 4
    view.setFloat32(offset, x2, true); offset += 4
    view.setFloat32(offset, y2, true); offset += 4
    view.setFloat32(offset, z2, true); offset += 4
    view.setUint16(offset, 0, true); offset += 2
  }
  return out
}

/**
 * Serializes a parsed MSBG v1 surface mesh (LPS mm coordinates) into standard
 * Wavefront ASCII OBJ with vertex positions and normals.
 */
export function serializeMsbgToObj(surface: ParsedMsbgSurface, objectName = 'surface'): string {
  const safeName = objectName.replace(/[^\w.-]+/g, '_') || 'surface'
  const lines: string[] = [
    '# ClinMesh Medical Spatial surface mesh (patient LPS mm)',
    `o ${safeName}`,
  ]
  const verts = surface.vertices
  const norms = surface.normals
  for (let i = 0; i < surface.vertexCount; i += 1) {
    const b = i * 3
    lines.push(`v ${verts[b]!.toFixed(5)} ${verts[b + 1]!.toFixed(5)} ${verts[b + 2]!.toFixed(5)}`)
  }
  for (let i = 0; i < surface.vertexCount; i += 1) {
    const b = i * 3
    lines.push(`vn ${norms[b]!.toFixed(5)} ${norms[b + 1]!.toFixed(5)} ${norms[b + 2]!.toFixed(5)}`)
  }
  const idx = surface.indices
  for (let t = 0; t < surface.triangleCount; t += 1) {
    const a = idx[t * 3]! + 1
    const b = idx[t * 3 + 1]! + 1
    const c = idx[t * 3 + 2]! + 1
    lines.push(`f ${a}//${a} ${b}//${b} ${c}//${c}`)
  }
  return `${lines.join('\n')}\n`
}

function computeVertexNormals(vertices: Float32Array, indices: Uint32Array, normals: Float32Array): void {
  normals.fill(0)
  for (let i = 0; i < indices.length; i += 3) {
    const i0 = indices[i]! * 3
    const i1 = indices[i + 1]! * 3
    const i2 = indices[i + 2]! * 3
    const ax = vertices[i1]! - vertices[i0]!
    const ay = vertices[i1 + 1]! - vertices[i0 + 1]!
    const az = vertices[i1 + 2]! - vertices[i0 + 2]!
    const bx = vertices[i2]! - vertices[i0]!
    const by = vertices[i2 + 1]! - vertices[i0 + 1]!
    const bz = vertices[i2 + 2]! - vertices[i0 + 2]!
    const nx = ay * bz - az * by
    const ny = az * bx - ax * bz
    const nz = ax * by - ay * bx
    normals[i0]! += nx; normals[i0 + 1]! += ny; normals[i0 + 2]! += nz
    normals[i1]! += nx; normals[i1 + 1]! += ny; normals[i1 + 2]! += nz
    normals[i2]! += nx; normals[i2 + 1]! += ny; normals[i2 + 2]! += nz
  }
  for (let i = 0; i < normals.length; i += 3) {
    const len = Math.hypot(normals[i]!, normals[i + 1]!, normals[i + 2]!) || 1
    normals[i]! /= len
    normals[i + 1]! /= len
    normals[i + 2]! /= len
  }
}

function multiplyMat4(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16)
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      out[col * 4 + row] =
        a[row]! * b[col * 4]!
        + a[4 + row]! * b[col * 4 + 1]!
        + a[8 + row]! * b[col * 4 + 2]!
        + a[12 + row]! * b[col * 4 + 3]!
    }
  }
  return out
}

function perspectiveMat4(fovRad: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1 / Math.tan(fovRad / 2)
  const nf = 1 / (near - far)
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ])
}

function lookAtMat4(eye: Vec3, center: Vec3, up: Vec3): Float32Array {
  let zx = eye[0] - center[0]
  let zy = eye[1] - center[1]
  let zz = eye[2] - center[2]
  const zLen = Math.hypot(zx, zy, zz) || 1
  zx /= zLen; zy /= zLen; zz /= zLen

  let xx = up[1] * zz - up[2] * zy
  let xy = up[2] * zx - up[0] * zz
  let xz = up[0] * zy - up[1] * zx
  const xLen = Math.hypot(xx, xy, xz) || 1
  xx /= xLen; xy /= xLen; xz /= xLen

  const yx = zy * xz - zz * xy
  const yy = zz * xx - zx * xz
  const yz = zx * xy - zy * xx

  return new Float32Array([
    xx, yx, zx, 0,
    xy, yy, zy, 0,
    xz, yz, zz, 0,
    -(xx * eye[0] + xy * eye[1] + xz * eye[2]),
    -(yx * eye[0] + yy * eye[1] + yz * eye[2]),
    -(zx * eye[0] + zy * eye[1] + zz * eye[2]),
    1,
  ])
}

const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;
uniform mat4 uMvp;
out vec3 vNormal;
out vec3 vWorldPos;
void main() {
  vNormal = normalize(aNormal);
  vWorldPos = aPosition;
  gl_Position = uMvp * vec4(aPosition, 1.0);
}`

const FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;
in vec3 vNormal;
in vec3 vWorldPos;
uniform vec3 uColor;
uniform vec3 uCameraPos;
uniform float uAlpha;
uniform int uStyle;
out vec4 fragColor;
void main() {
  vec3 n = normalize(vNormal);
  if (!gl_FrontFacing) n = -n;
  vec3 viewDir = normalize(uCameraPos - vWorldPos);
  vec3 light1 = normalize(viewDir + vec3(0.35, -0.45, 0.55));
  vec3 light2 = normalize(vec3(-0.6, 0.4, -0.45));
  float diff1 = max(dot(n, light1), 0.0);
  float diff2 = max(dot(n, light2), 0.0) * 0.35;
  float ambient = uStyle == 1 ? 0.38 : uStyle == 2 ? 0.42 : 0.28;
  vec3 halfVec = normalize(light1 + viewDir);
  float spec = pow(max(dot(n, halfVec), 0.0), 32.0) * 0.3;
  vec3 base = uStyle == 1 ? mix(uColor, vec3(0.68, 0.88, 0.98), 0.45)
    : uStyle == 2 ? mix(uColor, vec3(0.95, 0.92, 0.84), 0.45)
    : uColor;
  vec3 lit = base * (ambient + diff1 * 0.72 + diff2) + vec3(spec);
  fragColor = vec4(clamp(lit, 0.0, 1.0), uAlpha);
}`

interface UploadedMeshBuffers {
  readonly vao: WebGLVertexArrayObject
  readonly vboPos: WebGLBuffer
  readonly vboNorm: WebGLBuffer
  readonly ebo: WebGLBuffer
  readonly indexCount: number
  readonly lineEbo: WebGLBuffer
  readonly lineCount: number
}

/**
 * Pure WebGL2 MSBG v1 3D Surface renderer with zero external 3D library dependencies.
 */
export class NativeSurface3DRenderer {
  readonly #canvas: HTMLCanvasElement
  readonly #gl: WebGL2RenderingContext | null
  #program: WebGLProgram | null
  readonly #buffers = new Map<string, { readonly surface: ParsedMsbgSurface; readonly gpu: UploadedMeshBuffers }>()
  #crosshairVao: WebGLVertexArrayObject | null = null
  #crosshairVboPos: WebGLBuffer | null = null
  #crosshairVboNorm: WebGLBuffer | null = null
  #contextLost = false
  readonly #onContextLost: (event: Event) => void
  readonly #onContextRestored: () => void
  readonly #onExternalRestore?: (() => void) | undefined

  constructor(
    canvas: HTMLCanvasElement,
    options: { readonly onContextRestored?: (() => void) | undefined } = {},
  ) {
    this.#canvas = canvas
    this.#onExternalRestore = options.onContextRestored
    const raw = canvas.getContext('webgl2', { antialias: true, alpha: true, preserveDrawingBuffer: false })
    const gl = raw && typeof raw.createShader === 'function' ? raw : null
    this.#gl = gl
    this.#program = gl ? this.#createProgram(gl) : null

    this.#onContextLost = (event: Event) => {
      event.preventDefault()
      this.#contextLost = true
      this.#buffers.clear()
      this.#crosshairVao = null
      this.#crosshairVboPos = null
      this.#crosshairVboNorm = null
      this.#program = null
    }
    this.#onContextRestored = () => {
      this.#contextLost = false
      if (this.#gl) {
        this.#program = this.#createProgram(this.#gl)
      }
      this.#onExternalRestore?.()
    }
    if (typeof canvas.addEventListener === 'function') {
      canvas.addEventListener('webglcontextlost', this.#onContextLost)
      canvas.addEventListener('webglcontextrestored', this.#onContextRestored)
    }
  }

  get supported(): boolean {
    return this.#gl !== null && (this.#program !== null || this.#contextLost)
  }

  get uploadedLayerCount(): number {
    return this.#buffers.size
  }

  #createProgram(gl: WebGL2RenderingContext): WebGLProgram | null {
    const vs = gl.createShader(gl.VERTEX_SHADER)
    const fs = gl.createShader(gl.FRAGMENT_SHADER)
    if (!vs || !fs) return null
    gl.shaderSource(vs, VERTEX_SHADER_SRC)
    gl.compileShader(vs)
    gl.shaderSource(fs, FRAGMENT_SHADER_SRC)
    gl.compileShader(fs)
    const program = gl.createProgram()
    if (!program) return null
    gl.attachShader(program, vs)
    gl.attachShader(program, fs)
    gl.linkProgram(program)
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program)
      return null
    }
    return program
  }

  #ensureUploaded(id: string, surface: ParsedMsbgSurface): UploadedMeshBuffers | null {
    const gl = this.#gl
    if (!gl) return null
    const existing = this.#buffers.get(id)
    if (existing?.surface === surface) return existing.gpu
    if (existing) this.#deleteGpu(gl, existing.gpu)

    const vao = gl.createVertexArray()
    const vboPos = gl.createBuffer()
    const vboNorm = gl.createBuffer()
    const ebo = gl.createBuffer()
    const lineEbo = gl.createBuffer()
    if (!vao || !vboPos || !vboNorm || !ebo || !lineEbo) return null

    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, vboPos)
    gl.bufferData(gl.ARRAY_BUFFER, surface.vertices, gl.STATIC_DRAW)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0)

    gl.bindBuffer(gl.ARRAY_BUFFER, vboNorm)
    gl.bufferData(gl.ARRAY_BUFFER, surface.normals, gl.STATIC_DRAW)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0)

    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebo)
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, surface.indices, gl.STATIC_DRAW)

    const lineIndices = new Uint32Array(surface.triangleCount * 6)
    for (let t = 0; t < surface.triangleCount; t += 1) {
      const a = surface.indices[t * 3]!
      const b = surface.indices[t * 3 + 1]!
      const c = surface.indices[t * 3 + 2]!
      const base = t * 6
      lineIndices[base] = a; lineIndices[base + 1] = b
      lineIndices[base + 2] = b; lineIndices[base + 3] = c
      lineIndices[base + 4] = c; lineIndices[base + 5] = a
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, lineEbo)
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, lineIndices, gl.STATIC_DRAW)
    gl.bindVertexArray(null)

    const gpu: UploadedMeshBuffers = {
      vao,
      vboPos,
      vboNorm,
      ebo,
      indexCount: surface.indices.length,
      lineEbo,
      lineCount: lineIndices.length,
    }
    this.#buffers.set(id, { surface, gpu })
    return gpu
  }

  #deleteGpu(gl: WebGL2RenderingContext, gpu: UploadedMeshBuffers): void {
    gl.deleteVertexArray(gpu.vao)
    gl.deleteBuffer(gpu.vboPos)
    gl.deleteBuffer(gpu.vboNorm)
    gl.deleteBuffer(gpu.ebo)
    gl.deleteBuffer(gpu.lineEbo)
  }

  #pruneRemovedBuffers(gl: WebGL2RenderingContext, activeIds: ReadonlySet<string>): void {
    for (const [id, entry] of [...this.#buffers.entries()]) {
      if (!activeIds.has(id)) {
        this.#deleteGpu(gl, entry.gpu)
        this.#buffers.delete(id)
      }
    }
  }

  render(options: {
    readonly width: number
    readonly height: number
    readonly layers: readonly SurfaceMeshLayer[]
    readonly orbit: CameraOrbitState
    readonly style: SurfaceRenderStyle
    readonly crosshairLps?: Vec3 | null | undefined
  }): void {
    const gl = this.#gl
    const program = this.#program
    if (!gl || !program || this.#contextLost) return

    const activeIds = new Set(options.layers.map(layer => layer.id))
    this.#pruneRemovedBuffers(gl, activeIds)

    gl.viewport(0, 0, Math.max(1, options.width), Math.max(1, options.height))
    gl.clearColor(0.04, 0.06, 0.1, 1)
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    gl.enable(gl.DEPTH_TEST)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)

    const nonEmptyLayers = options.layers.filter(l => l.surface.triangleCount > 0)
    const visible = nonEmptyLayers.filter(l => l.visible)
    if (visible.length === 0) return

    // Compute bounds across all non-empty loaded layers so toggling a single layer's
    // visibility never causes the 3D camera center or zoom to jump unexpectedly.
    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let minZ = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    let maxZ = Number.NEGATIVE_INFINITY
    for (const layer of nonEmptyLayers) {
      const bMin = layer.surface.boundsMin
      const bMax = layer.surface.boundsMax
      if (bMin[0] < minX) minX = bMin[0]
      if (bMin[1] < minY) minY = bMin[1]
      if (bMin[2] < minZ) minZ = bMin[2]
      if (bMax[0] > maxX) maxX = bMax[0]
      if (bMax[1] > maxY) maxY = bMax[1]
      if (bMax[2] > maxZ) maxZ = bMax[2]
    }
    const center: Vec3 = [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2]
    const radius = Math.max(10, Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) * 0.5)
    const dist = (radius * 2.6) / Math.max(0.25, Math.min(8, options.orbit.zoomFactor))
    const elev = Math.max(-1.45, Math.min(1.45, options.orbit.elevationRad))
    const az = options.orbit.azimuthRad
    const eye: Vec3 = [
      center[0] + dist * Math.cos(elev) * Math.sin(az),
      center[1] - dist * Math.cos(elev) * Math.cos(az),
      center[2] + dist * Math.sin(elev),
    ]

    const aspect = Math.max(1, options.width) / Math.max(1, options.height)
    const proj = perspectiveMat4(Math.PI / 4, aspect, Math.max(0.5, dist * 0.02), dist * 8)
    const view = lookAtMat4(eye, center, [0, 0, 1])
    const mvp = multiplyMat4(proj, view)

    gl.useProgram(program)
    const uMvp = gl.getUniformLocation(program, 'uMvp')
    const uColor = gl.getUniformLocation(program, 'uColor')
    const uCameraPos = gl.getUniformLocation(program, 'uCameraPos')
    const uAlpha = gl.getUniformLocation(program, 'uAlpha')
    const uStyle = gl.getUniformLocation(program, 'uStyle')
    gl.uniformMatrix4fv(uMvp, false, mvp)
    gl.uniform3f(uCameraPos, eye[0], eye[1], eye[2])
    gl.uniform1i(uStyle, options.style === 'glacier' ? 1 : options.style === 'ivory' ? 2 : 0)

    const sorted = [...visible].sort((a, b) => b.opacity - a.opacity)
    for (const layer of sorted) {
      const gpu = this.#ensureUploaded(layer.id, layer.surface)
      if (!gpu) continue
      gl.bindVertexArray(gpu.vao)
      gl.uniform3f(uColor, layer.colorRgb[0] / 255, layer.colorRgb[1] / 255, layer.colorRgb[2] / 255)
      gl.uniform1f(uAlpha, Math.max(0.05, Math.min(1, layer.opacity)))
      gl.depthMask(layer.opacity >= 0.98)
      if (options.style === 'wireframe') {
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gpu.lineEbo)
        gl.drawElements(gl.LINES, gpu.lineCount, gl.UNSIGNED_INT, 0)
      } else {
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gpu.ebo)
        gl.drawElements(gl.TRIANGLES, gpu.indexCount, gl.UNSIGNED_INT, 0)
      }
    }
    gl.depthMask(true)

    // Render synced 3D LPS crosshair indicator if present
    if (options.crosshairLps) {
      this.#drawCrosshair(gl, program, options.crosshairLps, radius * 0.22)
    }

    gl.bindVertexArray(null)
  }

  #drawCrosshair(gl: WebGL2RenderingContext, program: WebGLProgram, point: Vec3, arm: number): void {
    if (!this.#crosshairVao) {
      const vao = gl.createVertexArray()
      const vboPos = gl.createBuffer()
      const vboNorm = gl.createBuffer()
      if (!vao || !vboPos || !vboNorm) return
      gl.bindVertexArray(vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, vboPos)
      gl.bufferData(gl.ARRAY_BUFFER, 18 * 4, gl.DYNAMIC_DRAW)
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0)
      gl.bindBuffer(gl.ARRAY_BUFFER, vboNorm)
      const norms = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1])
      gl.bufferData(gl.ARRAY_BUFFER, norms, gl.STATIC_DRAW)
      gl.enableVertexAttribArray(1)
      gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0)
      gl.bindVertexArray(null)
      this.#crosshairVao = vao
      this.#crosshairVboPos = vboPos
      this.#crosshairVboNorm = vboNorm
    }
    const [x, y, z] = point
    const verts = new Float32Array([
      x - arm, y, z, x + arm, y, z,
      x, y - arm, z, x, y + arm, z,
      x, y, z - arm, x, y, z + arm,
    ])
    gl.bindVertexArray(this.#crosshairVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.#crosshairVboPos)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, verts)
    gl.uniform1i(gl.getUniformLocation(program, 'uStyle'), 0)
    gl.uniform1f(gl.getUniformLocation(program, 'uAlpha'), 0.95)
    gl.uniform3f(gl.getUniformLocation(program, 'uColor'), 1.0, 0.85, 0.2)
    gl.drawArrays(gl.LINES, 0, 6)
  }

  dispose(): void {
    if (typeof this.#canvas.removeEventListener === 'function') {
      this.#canvas.removeEventListener('webglcontextlost', this.#onContextLost)
      this.#canvas.removeEventListener('webglcontextrestored', this.#onContextRestored)
    }
    const gl = this.#gl
    if (!gl) return
    for (const entry of this.#buffers.values()) {
      this.#deleteGpu(gl, entry.gpu)
    }
    this.#buffers.clear()
    if (this.#crosshairVao) gl.deleteVertexArray(this.#crosshairVao)
    if (this.#crosshairVboPos) gl.deleteBuffer(this.#crosshairVboPos)
    if (this.#crosshairVboNorm) gl.deleteBuffer(this.#crosshairVboNorm)
    if (this.#program) gl.deleteProgram(this.#program)
    this.#program = null
  }
}
