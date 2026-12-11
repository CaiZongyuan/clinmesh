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
 * - 指令预算以中断回调计数为主（确定性），另设 50 ms 本线程 CPU 预算累计算子源码编译与客体执行，不计宿主实例装载与加固；
 * - 1000 ms 墙钟看门狗仅在中断回调中防止异常挂起，不用于常规完成判定；
 * - 输出不设额外字节上限，由 16 MiB 内存上限与严格结果 schema 共同约束。
 */
export const OPERATOR_SANDBOX_LIMITS = Object.freeze({
  maxBytecodeCacheEntries: 512,
  maxInputJsonBytes: 1 * 1024 * 1024,
  maxInterruptTicks: 100,
  maxStackSizeBytes: 256 * 1024,
  memoryLimitBytes: 16 * 1024 * 1024,
  cpuTimeBudgetMs: 50,
  wallClockTimeoutMs: 1000,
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
  readonly cpuTimeMs?: (() => number) | undefined
  readonly cpuTimeBudgetMs?: number | undefined
  readonly nowMs?: (() => number) | undefined
  readonly wallClockTimeoutMs?: number | undefined
  readonly wasmBytes?: Uint8Array | undefined
  readonly wasmPath?: string | undefined
}

type TimingFailureReason = 'cpu-budget-exceeded' | 'wall-clock-timeout'

interface OperatorCallBudget {
  readonly cpuTimeMs: () => number
  readonly durationMs: () => number
  readonly measureCpu: <T>(operation: () => T) => T
}

class OperatorTimeBudgetError extends Error {
  constructor(readonly reason: TimingFailureReason, phase: 'cold compilation' | 'execution', elapsedMs: number, limitMs: number) {
    super(`Operator ${phase} exceeded ${reason === 'cpu-budget-exceeded' ? 'CPU time budget' : 'wall-clock watchdog'} (${elapsedMs.toFixed(1)}ms > ${limitMs}ms)`)
    this.name = 'OperatorTimeBudgetError'
  }
}

function formatErrorDetail(error: unknown): string {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  return raw.trim().slice(0, 480) || 'unknown sandbox error'
}

function classifyVmError(
  error: unknown,
  interruptReason: 'instruction-budget-exceeded' | TimingFailureReason | null,
): { readonly deterministic: boolean; readonly reason: DiseasePackOperatorFailureReason } {
  if (error instanceof OperatorTimeBudgetError) return { deterministic: false, reason: error.reason }
  if (interruptReason === 'instruction-budget-exceeded') {
    return { deterministic: true, reason: 'instruction-budget-exceeded' }
  }
  if (interruptReason === 'cpu-budget-exceeded' || interruptReason === 'wall-clock-timeout') {
    return { deterministic: false, reason: interruptReason }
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
 * - 确定性中断计数与 50 ms 本线程 CPU 预算共同约束计算，累计冷编译与零回调客体执行，排除宿主实例装载与加固；
 * - 独立的 1000 ms 墙钟看门狗仅在中断回调检查，不把调度等待作为常规计算超限。
 */
export class QuickJsOperatorSandbox {
  readonly #bytecodeCache = new Map<string, Uint8Array>()
  readonly #maxBytecodeCacheEntries: number
  readonly #maxInputJsonBytes: number
  readonly #maxInterruptTicks: number
  readonly #maxStackSizeBytes: number
  readonly #memoryLimitBytes: number
  readonly #cpuTimeMs: () => number
  readonly #cpuTimeBudgetMs: number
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
    this.#cpuTimeMs = options?.cpuTimeMs ?? (() => {
      const used = process.threadCpuUsage()
      return (used.user + used.system) / 1000
    })
    this.#cpuTimeBudgetMs = options?.cpuTimeBudgetMs ?? OPERATOR_SANDBOX_LIMITS.cpuTimeBudgetMs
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

  #assertCpuBudget(budget: OperatorCallBudget, phase: 'cold compilation' | 'execution'): void {
    const elapsedMs = budget.cpuTimeMs()
    if (elapsedMs > this.#cpuTimeBudgetMs) {
      throw new OperatorTimeBudgetError('cpu-budget-exceeded', phase, elapsedMs, this.#cpuTimeBudgetMs)
    }
  }

  #interruptTimingFailure(budget: OperatorCallBudget): TimingFailureReason | null {
    if (budget.cpuTimeMs() > this.#cpuTimeBudgetMs) return 'cpu-budget-exceeded'
    if (budget.durationMs() > this.#wallClockTimeoutMs) return 'wall-clock-timeout'
    return null
  }

  #compileInIsolatedCompiler(
    sourceCode: string,
    filename: string,
    budget?: OperatorCallBudget,
  ): Uint8Array {
    const wasm = this.#ensureWasmModule()
    let interruptReason: TimingFailureReason | null = null
    const compiler = QuickJS.createSync({
      ...(budget === undefined ? {} : {
        interruptHandler: () => {
          interruptReason = this.#interruptTimingFailure(budget)
          return interruptReason !== null
        },
      }),
      maxStackSize: this.#maxStackSizeBytes,
      memoryLimit: this.#memoryLimitBytes,
      wasi: LOCKED_DOWN_WASI,
      wasm,
    })
    try {
      if (budget !== undefined) this.#assertCpuBudget(budget, 'cold compilation')
      const compile = () => compiler.compile(
        sourceCode,
        filename,
        EvalFlags.TYPE_GLOBAL | EvalFlags.STRICT,
        CompileFlags.STRIP_SOURCE,
      )
      const bytecode = budget === undefined ? compile() : budget.measureCpu(compile)
      if (budget !== undefined) this.#assertCpuBudget(budget, 'cold compilation')
      return bytecode
    } catch (error) {
      if (interruptReason !== null && budget !== undefined) {
        const cpu = interruptReason === 'cpu-budget-exceeded'
        throw new OperatorTimeBudgetError(interruptReason, 'cold compilation',
          cpu ? budget.cpuTimeMs() : budget.durationMs(), cpu ? this.#cpuTimeBudgetMs : this.#wallClockTimeoutMs)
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
    budget: OperatorCallBudget,
  ): { readonly bytecode: Uint8Array; readonly cacheHit: boolean } {
    const key = this.#cacheKey(request)
    const cached = this.#bytecodeCache.get(key)
    if (cached !== undefined) {
      return { bytecode: cached, cacheHit: true }
    }
    const filename = `${request.packId}/${request.operatorId}@${request.operatorVersion}.js`
    const bytecode = this.#compileInIsolatedCompiler(request.sourceCode, filename, budget)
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

    // 墙钟覆盖实例准备；CPU 只累计包内容控制的编译与客体执行，两段共用 50 ms。
    const callStartedMs = this.#nowMs()
    let usedCpuMs = 0
    let cpuStartedMs: number | null = null
    const cpuTimeMs = () => usedCpuMs + (cpuStartedMs === null ? 0 : Math.max(0, this.#cpuTimeMs() - cpuStartedMs))
    const budget: OperatorCallBudget = {
      cpuTimeMs,
      durationMs: () => Math.max(0, this.#nowMs() - callStartedMs),
      measureCpu: <T>(operation: () => T): T => {
        cpuStartedMs = this.#cpuTimeMs()
        try {
          return operation()
        } finally {
          usedCpuMs = cpuTimeMs()
          cpuStartedMs = null
        }
      },
    }

    let operatorBytecode: Uint8Array
    let cacheHit = false
    try {
      const compiled = this.#getOrCompileOperatorBytecode(request, budget)
      operatorBytecode = compiled.bytecode
      cacheHit = compiled.cacheHit
    } catch (error) {
      if (error instanceof OperatorTimeBudgetError) {
        return {
          cacheHit: false,
          detail: formatErrorDetail(error),
          deterministic: false,
          cpuTimeMs: cpuTimeMs(),
          durationMs: Math.max(0, this.#nowMs() - callStartedMs),
          interruptTicks: 0,
          ok: false,
          reason: error.reason,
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
    let interruptReason: 'instruction-budget-exceeded' | TimingFailureReason | null = null

    const vm = QuickJS.createSync({
      interruptHandler: () => {
        if (!guestActive) return false
        interruptTicks += 1
        if (interruptTicks > this.#maxInterruptTicks) {
          interruptReason = 'instruction-budget-exceeded'
          return true
        }
        interruptReason = this.#interruptTimingFailure(budget)
        return interruptReason !== null
      },
      intrinsics: EXECUTION_INTRINSICS,
      maxStackSize: this.#maxStackSizeBytes,
      memoryLimit: this.#memoryLimitBytes,
      wasi: LOCKED_DOWN_WASI,
      wasm,
    })

    const handles: Record<'evaluate' | 'input' | 'result', JSValueHandle | null> = {
      evaluate: null,
      input: null,
      result: null,
    }

    try {
      vm.evalBytecode(hardeningBytecode).dispose()

      guestActive = true
      handles.result = budget.measureCpu(() => {
        vm.evalBytecode(operatorBytecode).dispose()
        handles.evaluate = vm.global.getProp('evaluate')
        if (!handles.evaluate.isFunction) return null
        handles.input = vm.newString(inputJson)
        return vm.callFunction(handles.evaluate, vm.undefined, handles.input)
      })
      guestActive = false
      this.#assertCpuBudget(budget, 'execution')

      if (handles.result === null) {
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

      const elapsedAfterEvalMs = Math.max(0, this.#nowMs() - callStartedMs)

      if (!handles.result.isString) {
        return {
          cacheHit,
          detail: `Operator evaluate() must return a JSON string (received typeof '${handles.result.typeof}')`,
          deterministic: true,
          durationMs: elapsedAfterEvalMs,
          interruptTicks,
          ok: false,
          reason: 'output-invalid',
        }
      }

      const outputJson = handles.result.toString()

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
      handles.result?.dispose()
      handles.input?.dispose()
      handles.evaluate?.dispose()
      vm.dispose()
    }
  }
}
