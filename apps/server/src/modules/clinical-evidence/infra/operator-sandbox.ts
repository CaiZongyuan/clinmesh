import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import {
  CompileFlags,
  EvalFlags,
  Intrinsics,
  QuickJS,
  type JSValueHandle,
  type WasiOptions,
} from 'quickjs-wasi'
import {
  parsePlatformOperatorResult,
  platformOperatorInputSchema,
  type DiseasePackOperatorFailureReason,
  type PlatformOperatorInput,
  type PlatformOperatorOutputKind,
  type PlatformOperatorResult,
} from '@clinmesh/contracts/disease-pack-operators'

/**
 * 专病包算子 QuickJS 沙箱限额（基于 `quickjs-wasi@3.6.2` 本机实测）：
 * - 内存 16 MiB、栈 256 KiB、输入 JSON 上限 1 MiB；
 * - 指令预算以中断回调计数为主（确定性），另设 50 ms 墙钟兜底覆盖冷编译与执行全过程；
 * - 输出不设额外字节上限，由 16 MiB 内存上限与严格结果 schema 共同约束。
 */
export const OPERATOR_SANDBOX_LIMITS = Object.freeze({
  maxBytecodeCacheEntries: 512,
  maxInputJsonBytes: 1 * 1024 * 1024,
  maxInterruptTicks: 100,
  maxStackSizeBytes: 256 * 1024,
  memoryLimitBytes: 16 * 1024 * 1024,
  wallClockTimeoutMs: 50,
} as const)

/**
 * 执行实例仅保留纯计算所需内建能力；裁掉 DATE、EVAL、PROXY、PROMISE、WEAK_REF、
 * PERFORMANCE、DOM_EXCEPTION 与 ATOB_BTOA。
 */
const EXECUTION_INTRINSICS =
  Intrinsics.REGEXP
  | Intrinsics.JSON
  | Intrinsics.MAP_SET
  | Intrinsics.TYPED_ARRAYS
  | Intrinsics.BIG_INT

/**
 * 实测 `quickjs-wasi@3.6.2` 裁剪内建能力后 `Math.random`、`eval`、`Function` 与
 * `queueMicrotask` 仍作为全局存在；在只用于编译的实例中预编译本脚本并在载入算子前执行。
 */
const HARDENING_BOOTSTRAP_SOURCE = [
  'delete globalThis.eval;',
  'delete globalThis.Function;',
  'delete globalThis.queueMicrotask;',
  'delete Math.random;',
].join('\n')

const WASI_ERRNO_SUCCESS = 0
const WASI_ERRNO_NOSYS = 52

const LOCKED_DOWN_WASI: WasiOptions = (memory) => ({
  clock_time_get(_clockId: number, _precision: bigint, resultPtr: number): number {
    new DataView(memory.buffer).setBigUint64(resultPtr, 0n, true)
    return WASI_ERRNO_SUCCESS
  },
  fd_write(_fd: number, _iovsPtr: number, _iovsLen: number, nwrittenPtr: number): number {
    new DataView(memory.buffer).setUint32(nwrittenPtr, 0, true)
    return WASI_ERRNO_NOSYS
  },
  random_get(bufPtr: number, bufLen: number): number {
    new Uint8Array(memory.buffer, bufPtr, bufLen).fill(0)
    return WASI_ERRNO_SUCCESS
  },
})

const compiledWasmModuleByPath = new Map<string, WebAssembly.Module>()

export interface ResolveQuickJsWasmPathOptions {
  readonly allowPackageFallback?: boolean | undefined
  readonly moduleDir?: string | undefined
  readonly wasmPath?: string | undefined
}

/**
 * 解析 `quickjs.wasm` 物理路径：
 * 1. 显式指定 `wasmPath`；
 * 2. 从模块目录向上查找随服务端生产构建产物携带的 `quickjs.wasm`（无源码树可独立加载）；
 * 3. 开发／测试态回退至 `quickjs-wasi/quickjs.wasm` 包内路径。
 */
export function resolveQuickJsWasmPath(options?: ResolveQuickJsWasmPathOptions): string {
  if (options?.wasmPath !== undefined) {
    const resolved = resolve(options.wasmPath)
    if (!existsSync(resolved)) {
      throw new Error(`QuickJS WASM binary was not found at explicit path: ${resolved}`)
    }
    return resolved
  }

  let current = resolve(options?.moduleDir ?? import.meta.dirname)
  for (let depth = 0; depth < 7; depth += 1) {
    const candidate = join(current, 'quickjs.wasm')
    if (existsSync(candidate)) {
      return candidate
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }

  if (options?.allowPackageFallback !== false) {
    const req = createRequire(import.meta.url)
    return req.resolve('quickjs-wasi/quickjs.wasm')
  }

  throw new Error(`QuickJS WASM binary was not found under ${options?.moduleDir ?? import.meta.dirname}`)
}

function loadWasmModule(options?: ResolveQuickJsWasmPathOptions & { readonly wasmBytes?: Uint8Array | undefined }): WebAssembly.Module {
  if (options?.wasmBytes !== undefined) {
    return new WebAssembly.Module(new Uint8Array(options.wasmBytes))
  }
  const wasmPath = resolveQuickJsWasmPath(options)
  const cached = compiledWasmModuleByPath.get(wasmPath)
  if (cached !== undefined) {
    return cached
  }
  const bytes = readFileSync(wasmPath)
  const compiled = new WebAssembly.Module(bytes)
  compiledWasmModuleByPath.set(wasmPath, compiled)
  return compiled
}

export interface OperatorSandboxExecutionRequest {
  readonly expectedOutputKind: PlatformOperatorOutputKind
  readonly input: PlatformOperatorInput
  readonly operatorId: string
  readonly operatorVersion: number
  readonly packContentHash: string
  readonly packId: string
  readonly packVersion: string
  readonly sourceCode: string
}

export type OperatorSandboxExecutionOutcome =
  | {
      readonly cacheHit: boolean
      readonly durationMs: number
      readonly interruptTicks: number
      readonly ok: true
      readonly result: PlatformOperatorResult
    }
  | {
      readonly cacheHit: boolean
      readonly detail: string
      readonly deterministic: boolean
      readonly cpuTimeMs?: number
      readonly durationMs: number
      readonly interruptTicks: number
      readonly ok: false
      readonly reason: DiseasePackOperatorFailureReason | 'input-too-large'
    }

export interface QuickJsOperatorSandboxOptions {
  readonly allowPackageFallback?: boolean | undefined
  readonly maxBytecodeCacheEntries?: number | undefined
  readonly maxInputJsonBytes?: number | undefined
  readonly maxInterruptTicks?: number | undefined
  readonly maxStackSizeBytes?: number | undefined
  readonly memoryLimitBytes?: number | undefined
  readonly moduleDir?: string | undefined
  readonly nowMs?: (() => number) | undefined
  readonly wallClockTimeoutMs?: number | undefined
  readonly wasmBytes?: Uint8Array | undefined
  readonly wasmPath?: string | undefined
}

class CompileWallClockTimeoutError extends Error {
  constructor(elapsedMs: number, limitMs: number) {
    super(`Operator cold compilation exceeded wall-clock timeout (${elapsedMs.toFixed(1)}ms > ${limitMs}ms)`)
    this.name = 'CompileWallClockTimeoutError'
  }
}

function formatErrorDetail(error: unknown): string {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  return raw.trim().slice(0, 480) || 'unknown sandbox error'
}

function classifyVmError(
  error: unknown,
  interruptReason: 'instruction-budget-exceeded' | 'wall-clock-timeout' | null,
): { readonly deterministic: boolean; readonly reason: DiseasePackOperatorFailureReason } {
  if (interruptReason === 'instruction-budget-exceeded') {
    return { deterministic: true, reason: 'instruction-budget-exceeded' }
  }
  if (interruptReason === 'wall-clock-timeout') {
    return { deterministic: false, reason: 'wall-clock-timeout' }
  }
  const detail = formatErrorDetail(error)
  if (/out of memory|string too long/i.test(detail)) {
    return { deterministic: true, reason: 'memory-limit-exceeded' }
  }
  if (/Maximum call stack size exceeded|stack overflow/i.test(detail)) {
    return { deterministic: true, reason: 'stack-overflow' }
  }
  return { deterministic: true, reason: 'runtime-exception' }
}

/**
 * 专病包算子 QuickJS-WASM 无能力沙箱执行器：
 * - 入口严格使用 `platformOperatorInputSchema` 校验后再序列化进入客体；
 * - 编译与执行分离：仅在独立编译实例中生成字节码，并按 `(packId, packVersion, contentHash, opId@opVersion)` 缓存；
 * - 每次调用新建隔离执行实例、调用后立即销毁，裁掉时钟、随机数、动态求值、弱引用、性能计时、Promise 与 Proxy，不注入任何宿主函数；
 * - 主中断预算为确定性中断回调计数，辅以覆盖整次调用（含冷编译与零回调阶段）的 50 ms 墙钟兜底。
 */
export class QuickJsOperatorSandbox {
  readonly #bytecodeCache = new Map<string, Uint8Array>()
  readonly #maxBytecodeCacheEntries: number
  readonly #maxInputJsonBytes: number
  readonly #maxInterruptTicks: number
  readonly #maxStackSizeBytes: number
  readonly #memoryLimitBytes: number
  readonly #nowMs: () => number
  readonly #wallClockTimeoutMs: number
  readonly #wasmOptions: ResolveQuickJsWasmPathOptions & { readonly wasmBytes?: Uint8Array | undefined }
  #hardeningBytecode: Uint8Array | null = null
  #wasmModule: WebAssembly.Module | null = null

  constructor(options?: QuickJsOperatorSandboxOptions) {
    this.#maxBytecodeCacheEntries = options?.maxBytecodeCacheEntries ?? OPERATOR_SANDBOX_LIMITS.maxBytecodeCacheEntries
    this.#maxInputJsonBytes = options?.maxInputJsonBytes ?? OPERATOR_SANDBOX_LIMITS.maxInputJsonBytes
    this.#maxInterruptTicks = options?.maxInterruptTicks ?? OPERATOR_SANDBOX_LIMITS.maxInterruptTicks
    this.#maxStackSizeBytes = options?.maxStackSizeBytes ?? OPERATOR_SANDBOX_LIMITS.maxStackSizeBytes
    this.#memoryLimitBytes = options?.memoryLimitBytes ?? OPERATOR_SANDBOX_LIMITS.memoryLimitBytes
    this.#nowMs = options?.nowMs ?? (() => performance.now())
    this.#wallClockTimeoutMs = options?.wallClockTimeoutMs ?? OPERATOR_SANDBOX_LIMITS.wallClockTimeoutMs
    this.#wasmOptions = {
      ...(options?.allowPackageFallback === undefined ? {} : { allowPackageFallback: options.allowPackageFallback }),
      ...(options?.moduleDir === undefined ? {} : { moduleDir: options.moduleDir }),
      ...(options?.wasmBytes === undefined ? {} : { wasmBytes: options.wasmBytes }),
      ...(options?.wasmPath === undefined ? {} : { wasmPath: options.wasmPath }),
    }
  }

  get cachedBytecodeCount(): number {
    return this.#bytecodeCache.size
  }

  clearBytecodeCache(): void {
    this.#bytecodeCache.clear()
  }

  #ensureWasmModule(): WebAssembly.Module {
    if (this.#wasmModule === null) {
      this.#wasmModule = loadWasmModule(this.#wasmOptions)
    }
    return this.#wasmModule
  }

  #compileInIsolatedCompiler(
    sourceCode: string,
    filename: string,
    callStartedMs?: number,
  ): Uint8Array {
    const wasm = this.#ensureWasmModule()
    let timedOut = false
    const compiler = QuickJS.createSync({
      ...(callStartedMs === undefined ? {} : {
        interruptHandler: () => {
          if (this.#nowMs() - callStartedMs > this.#wallClockTimeoutMs) {
            timedOut = true
            return true
          }
          return false
        },
      }),
      maxStackSize: this.#maxStackSizeBytes,
      memoryLimit: this.#memoryLimitBytes,
      wasi: LOCKED_DOWN_WASI,
      wasm,
    })
    try {
      const bytecode = compiler.compile(
        sourceCode,
        filename,
        EvalFlags.TYPE_GLOBAL | EvalFlags.STRICT,
        CompileFlags.STRIP_SOURCE,
      )
      if (callStartedMs !== undefined) {
        const elapsedMs = Math.max(0, this.#nowMs() - callStartedMs)
        if (elapsedMs > this.#wallClockTimeoutMs) {
          throw new CompileWallClockTimeoutError(elapsedMs, this.#wallClockTimeoutMs)
        }
      }
      return bytecode
    } catch (error) {
      if (timedOut) {
        const elapsedMs = callStartedMs === undefined ? this.#wallClockTimeoutMs : Math.max(0, this.#nowMs() - callStartedMs)
        throw new CompileWallClockTimeoutError(elapsedMs, this.#wallClockTimeoutMs)
      }
      throw error
    } finally {
      compiler.dispose()
    }
  }

  #ensureHardeningBytecode(): Uint8Array {
    if (this.#hardeningBytecode === null) {
      this.#hardeningBytecode = this.#compileInIsolatedCompiler(HARDENING_BOOTSTRAP_SOURCE, '<sandbox-harden>')
    }
    return this.#hardeningBytecode
  }

  #cacheKey(request: Pick<OperatorSandboxExecutionRequest, 'packId' | 'packVersion' | 'packContentHash' | 'operatorId' | 'operatorVersion'>): string {
    return `${request.packId}@${request.packVersion}:${request.packContentHash}:${request.operatorId}@${request.operatorVersion}`
  }

  #getOrCompileOperatorBytecode(
    request: Pick<OperatorSandboxExecutionRequest, 'packId' | 'packVersion' | 'packContentHash' | 'operatorId' | 'operatorVersion' | 'sourceCode'>,
    callStartedMs: number,
  ): { readonly bytecode: Uint8Array; readonly cacheHit: boolean } {
    const key = this.#cacheKey(request)
    const cached = this.#bytecodeCache.get(key)
    if (cached !== undefined) {
      return { bytecode: cached, cacheHit: true }
    }
    const filename = `${request.packId}/${request.operatorId}@${request.operatorVersion}.js`
    const bytecode = this.#compileInIsolatedCompiler(request.sourceCode, filename, callStartedMs)
    if (this.#bytecodeCache.size >= this.#maxBytecodeCacheEntries) {
      const oldestKey = this.#bytecodeCache.keys().next().value
      if (oldestKey !== undefined) {
        this.#bytecodeCache.delete(oldestKey)
      }
    }
    this.#bytecodeCache.set(key, bytecode)
    return { bytecode, cacheHit: false }
  }

  async execute(request: OperatorSandboxExecutionRequest): Promise<OperatorSandboxExecutionOutcome> {
    // 严格在沙箱输入边界通过契约 schema 校验，仅序列化经校验的数据对象，防止未声明字段（如 subject 身份字段）透传客体。
    const validatedInput = platformOperatorInputSchema.parse(request.input)
    const inputJson = JSON.stringify(validatedInput)
    const inputBytes = Buffer.byteLength(inputJson, 'utf8')
    if (inputBytes > this.#maxInputJsonBytes) {
      return {
        cacheHit: false,
        detail: `Serialized operator input exceeds limit (${inputBytes} > ${this.#maxInputJsonBytes} bytes)`,
        deterministic: true,
        durationMs: 0,
        interruptTicks: 0,
        ok: false,
        reason: 'input-too-large',
      }
    }

    // 进程级一次性 WASM 模块与加固字节码初始化独立于单次算子调用预算。
    const wasm = this.#ensureWasmModule()
    const hardeningBytecode = this.#ensureHardeningBytecode()

    // 计时段内同步完成冷编译、实例装载与执行，避免将其他宿主任务计入 50 ms 兜底。
    const callStartedMs = this.#nowMs()
    const callStartedCpu = process.threadCpuUsage()
    const cpuTimeMs = () => {
      const used = process.threadCpuUsage(callStartedCpu)
      return (used.user + used.system) / 1000
    }

    let operatorBytecode: Uint8Array
    let cacheHit = false
    try {
      const compiled = this.#getOrCompileOperatorBytecode(request, callStartedMs)
      operatorBytecode = compiled.bytecode
      cacheHit = compiled.cacheHit
    } catch (error) {
      if (error instanceof CompileWallClockTimeoutError) {
        return {
          cacheHit: false,
          detail: formatErrorDetail(error),
          deterministic: false,
          cpuTimeMs: cpuTimeMs(),
          durationMs: Math.max(0, this.#nowMs() - callStartedMs),
          interruptTicks: 0,
          ok: false,
          reason: 'wall-clock-timeout',
        }
      }
      return {
        cacheHit: false,
        detail: formatErrorDetail(error),
        deterministic: true,
        cpuTimeMs: cpuTimeMs(),
        durationMs: Math.max(0, this.#nowMs() - callStartedMs),
        interruptTicks: 0,
        ok: false,
        reason: 'compile-error',
      }
    }

    let guestActive = false
    let interruptTicks = 0
    let interruptReason: 'instruction-budget-exceeded' | 'wall-clock-timeout' | null = null

    const vm = QuickJS.createSync({
      interruptHandler: () => {
        if (!guestActive) return false
        interruptTicks += 1
        if (interruptTicks > this.#maxInterruptTicks) {
          interruptReason = 'instruction-budget-exceeded'
          return true
        }
        if (this.#nowMs() - callStartedMs > this.#wallClockTimeoutMs) {
          interruptReason = 'wall-clock-timeout'
          return true
        }
        return false
      },
      intrinsics: EXECUTION_INTRINSICS,
      maxStackSize: this.#maxStackSizeBytes,
      memoryLimit: this.#memoryLimitBytes,
      wasi: LOCKED_DOWN_WASI,
      wasm,
    })

    let evaluateHandle: JSValueHandle | null = null
    let inputHandle: JSValueHandle | null = null
    let resultHandle: JSValueHandle | null = null

    try {
      vm.evalBytecode(hardeningBytecode).dispose()

      guestActive = true
      vm.evalBytecode(operatorBytecode).dispose()

      evaluateHandle = vm.global.getProp('evaluate')
      if (!evaluateHandle.isFunction) {
        guestActive = false
        return {
          cacheHit,
          detail: 'Operator script must define a global evaluate(inputJson) function',
          deterministic: true,
          durationMs: Math.max(0, this.#nowMs() - callStartedMs),
          interruptTicks,
          ok: false,
          reason: 'missing-entrypoint',
        }
      }

      inputHandle = vm.newString(inputJson)
      resultHandle = vm.callFunction(evaluateHandle, vm.undefined, inputHandle)
      guestActive = false

      const elapsedAfterEvalMs = Math.max(0, this.#nowMs() - callStartedMs)
      if (elapsedAfterEvalMs > this.#wallClockTimeoutMs) {
        return {
          cacheHit,
          detail: `Operator execution exceeded wall-clock timeout (${elapsedAfterEvalMs.toFixed(1)}ms > ${this.#wallClockTimeoutMs}ms)`,
          deterministic: false,
          cpuTimeMs: cpuTimeMs(),
          durationMs: elapsedAfterEvalMs,
          interruptTicks,
          ok: false,
          reason: 'wall-clock-timeout',
        }
      }

      if (!resultHandle.isString) {
        return {
          cacheHit,
          detail: `Operator evaluate() must return a JSON string (received typeof '${resultHandle.typeof}')`,
          deterministic: true,
          durationMs: elapsedAfterEvalMs,
          interruptTicks,
          ok: false,
          reason: 'output-invalid',
        }
      }

      const outputJson = resultHandle.toString()

      let rawParsed: unknown
      try {
        rawParsed = JSON.parse(outputJson)
      } catch (parseError) {
        return {
          cacheHit,
          detail: `Operator returned malformed JSON: ${formatErrorDetail(parseError)}`,
          deterministic: true,
          durationMs: Math.max(0, this.#nowMs() - callStartedMs),
          interruptTicks,
          ok: false,
          reason: 'output-invalid',
        }
      }

      let validated: PlatformOperatorResult
      try {
        validated = parsePlatformOperatorResult(rawParsed, request.expectedOutputKind)
      } catch (validationError) {
        return {
          cacheHit,
          detail: `Operator output failed schema validation: ${formatErrorDetail(validationError)}`,
          deterministic: true,
          durationMs: Math.max(0, this.#nowMs() - callStartedMs),
          interruptTicks,
          ok: false,
          reason: 'output-invalid',
        }
      }

      if (validated.kind === 'unavailable' && validated.reason === 'operator-failed') {
        return {
          cacheHit,
          detail: 'Operator returned reserved unavailable reason operator-failed',
          deterministic: true,
          durationMs: Math.max(0, this.#nowMs() - callStartedMs),
          interruptTicks,
          ok: false,
          reason: 'output-invalid',
        }
      }

      return {
        cacheHit,
        durationMs: Math.max(0, this.#nowMs() - callStartedMs),
        interruptTicks,
        ok: true,
        result: validated,
      }
    } catch (error) {
      guestActive = false
      const classified = classifyVmError(error, interruptReason)
      return {
        cacheHit,
        detail: formatErrorDetail(error),
        deterministic: classified.deterministic,
        cpuTimeMs: cpuTimeMs(),
        durationMs: Math.max(0, this.#nowMs() - callStartedMs),
        interruptTicks,
        ok: false,
        reason: classified.reason,
      }
    } finally {
      resultHandle?.dispose()
      inputHandle?.dispose()
      evaluateHandle?.dispose()
      vm.dispose()
    }
  }
}
