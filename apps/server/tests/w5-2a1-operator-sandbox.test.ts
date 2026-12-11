import { describe, expect, it, vi } from 'vitest'
import { QuickJS } from 'quickjs-wasi'
import type { PlatformOperatorInput } from '@clinmesh/contracts/disease-pack-operators'
import {
  OPERATOR_SANDBOX_LIMITS,
  QuickJsOperatorSandbox,
} from '../src/modules/clinical-evidence/infra/operator-sandbox.ts'

const CONTENT_HASH = 'a'.repeat(64)
const FIXED_CLOCK = () => 0

function sampleInput(overrides: Partial<PlatformOperatorInput> = {}): PlatformOperatorInput {
  return {
    asOf: '2026-12-09T10:00:00+08:00',
    facts: [
      {
        category: 'laboratory',
        effectiveAt: '2026-12-01T08:00:00+08:00',
        eligibleForScoringAndRedLine: true,
        factId: 'fact-ldl-1',
        ingestedAt: '2026-12-01T08:05:00+08:00',
        institutionScope: 'local',
        itemCode: {
          code: '13457-7',
          display: '低密度脂蛋白胆固醇',
          system: 'http://loinc.org',
        },
        presence: 'present',
        recordStatus: 'final',
        reportedAt: '2026-12-01T08:02:00+08:00',
        specimenOrSite: null,
        value: {
          normalizedValue: { unit: 'mmol/L', value: 2.6 },
          rawText: '2.6 mmol/L',
        },
      },
    ],
    params: {
      targetMmolL: 1.8,
    },
    subject: {
      ageYears: 62,
      sex: 'male',
    },
    ...overrides,
  }
}

function makeRequest(
  sourceCode: string,
  overrides: Partial<Parameters<QuickJsOperatorSandbox['execute']>[0]> = {},
) {
  return {
    expectedOutputKind: 'quantity' as const,
    input: sampleInput(),
    operatorId: 'fixture-op',
    operatorVersion: 1,
    packContentHash: CONTENT_HASH,
    packId: 'fixture-pack',
    packVersion: '1.0.0',
    sourceCode,
    ...overrides,
  }
}

describe('QuickJsOperatorSandbox (W5-2a1)', () => {
  it('enforces the measured default resource limits without an extra output JSON byte cap', () => {
    expect(OPERATOR_SANDBOX_LIMITS.memoryLimitBytes).toBe(16 * 1024 * 1024)
    expect(OPERATOR_SANDBOX_LIMITS.maxStackSizeBytes).toBe(256 * 1024)
    expect(OPERATOR_SANDBOX_LIMITS.maxInputJsonBytes).toBe(1 * 1024 * 1024)
    expect(OPERATOR_SANDBOX_LIMITS.maxInterruptTicks).toBe(100)
    expect(OPERATOR_SANDBOX_LIMITS.cpuTimeBudgetMs).toBe(50)
    expect(OPERATOR_SANDBOX_LIMITS.wallClockTimeoutMs).toBe(1000)
    expect('maxOutputJsonBytes' in OPERATOR_SANDBOX_LIMITS).toBe(false)
  })

  it('validates request.input strictly against platformOperatorInputSchema before serializing to guest code', async () => {
    const sandbox = new QuickJsOperatorSandbox({ nowMs: FIXED_CLOCK })
    const source = `function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'u', value: 1 }); }`

    // Reject extra identity fields on subject
    const badSubjectInput = {
      ...sampleInput(),
      subject: {
        ageYears: 62,
        name: '张三',
        sex: 'male',
      },
    } as unknown as PlatformOperatorInput
    await expect(sandbox.execute(makeRequest(source, { input: badSubjectInput }))).rejects.toThrow(/Unrecognized key/)

    // Reject non-scorable fact passed directly to sandbox
    const badFactInput = {
      ...sampleInput(),
      facts: [
        {
          ...sampleInput().facts[0]!,
          presence: 'not-asked',
        },
      ],
    } as unknown as PlatformOperatorInput
    await expect(sandbox.execute(makeRequest(source, { input: badFactInput }))).rejects.toThrow()
  })

  it('executes a pure operator deterministically, caches bytecode by pack+hash+operator key, and isolates global state across calls', async () => {
    const sandbox = new QuickJsOperatorSandbox({ nowMs: FIXED_CLOCK })
    const source = `
      function evaluate(inputJson) {
        const input = JSON.parse(inputJson);
        globalThis.__leakedCounter = (globalThis.__leakedCounter || 0) + 1;
        const firstVal = input.facts[0]?.value?.normalizedValue?.value ?? 0;
        const delta = Number((firstVal - input.params.targetMmolL).toFixed(4));
        return JSON.stringify({
          kind: 'quantity',
          unit: 'mmol/L',
          value: delta + (globalThis.__leakedCounter - 1) * 1000,
        });
      }
    `

    const first = await sandbox.execute(makeRequest(source))
    expect(first.ok).toBe(true)
    expect(first.cacheHit).toBe(false)
    if (first.ok) {
      expect(first.result).toEqual({
        kind: 'quantity',
        unit: 'mmol/L',
        value: 0.8,
      })
    }

    const second = await sandbox.execute(makeRequest(source))
    expect(second.ok).toBe(true)
    expect(second.cacheHit).toBe(true)
    if (second.ok) {
      // Global mutation from first call must NOT leak into second call; output is identical
      expect(second.result).toEqual({
        kind: 'quantity',
        unit: 'mmol/L',
        value: 0.8,
      })
    }

    // Changing packContentHash misses the bytecode cache and recompiles
    const third = await sandbox.execute(makeRequest(source, { packContentHash: 'b'.repeat(64) }))
    expect(third.ok).toBe(true)
    expect(third.cacheHit).toBe(false)
    expect(sandbox.cachedBytecodeCount).toBe(2)
  })

  it.each([false, true])('keeps unrelated host microtasks outside the continuous CPU-metered sandbox call (cached: %s)', async (cached) => {
    let clock = 0
    let armed = false
    let hostTaskScheduled = false
    let hostTaskRan = false
    const sandbox = new QuickJsOperatorSandbox({
      nowMs: () => {
        if (armed && !hostTaskScheduled) {
          hostTaskScheduled = true
          queueMicrotask(() => {
            clock += 75
            hostTaskRan = true
          })
        }
        return clock
      },
    })
    const request = makeRequest(`function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'u', value: 1 }); }`)
    if (cached) expect((await sandbox.execute(request)).ok).toBe(true)
    armed = true
    const outcome = await sandbox.execute(request)
    expect(hostTaskRan).toBe(true)
    expect(outcome).toMatchObject({
      ok: true, cacheHit: cached, durationMs: 0,
      result: { kind: 'quantity', unit: 'u', value: 1 },
    })
  })

  it('prunes clock, random, dynamic eval, weakref, performance, Promise, Proxy, queueMicrotask, and all host capabilities', async () => {
    const sandbox = new QuickJsOperatorSandbox({ nowMs: FIXED_CLOCK })
    const capabilityProbe = `
      function evaluate() {
        let fnCtorBlocked = false;
        try {
          (function () {}).constructor('return 1')();
        } catch (_err) {
          fnCtorBlocked = true;
        }
        const report = {
          date: typeof Date,
          evalFn: typeof eval,
          functionCtor: typeof Function,
          mathRandom: typeof Math.random,
          performance: typeof performance,
          promise: typeof Promise,
          proxy: typeof Proxy,
          queueMicrotask: typeof queueMicrotask,
          weakRef: typeof WeakRef,
          process: typeof process,
          fetch: typeof fetch,
          require: typeof require,
          console: typeof console,
          setTimeout: typeof setTimeout,
          fnCtorBlocked,
        };
        const allBlocked =
          report.date === 'undefined' &&
          report.evalFn === 'undefined' &&
          report.functionCtor === 'undefined' &&
          report.mathRandom === 'undefined' &&
          report.performance === 'undefined' &&
          report.promise === 'undefined' &&
          report.proxy === 'undefined' &&
          report.queueMicrotask === 'undefined' &&
          report.weakRef === 'undefined' &&
          report.process === 'undefined' &&
          report.fetch === 'undefined' &&
          report.require === 'undefined' &&
          report.console === 'undefined' &&
          report.setTimeout === 'undefined' &&
          report.fnCtorBlocked === true;
        return JSON.stringify({
          kind: 'classification',
          code: allBlocked ? 'all-pruned' : JSON.stringify(report),
        });
      }
    `

    const outcome = await sandbox.execute(makeRequest(capabilityProbe, { expectedOutputKind: 'classification' }))
    expect(outcome.ok).toBe(true)
    if (outcome.ok) {
      expect(outcome.result).toEqual({
        kind: 'classification',
        code: 'all-pruned',
      })
    }
  })

  it('allows an operator to return unavailable(insufficient-input) cleanly without failing', async () => {
    const sandbox = new QuickJsOperatorSandbox({ nowMs: FIXED_CLOCK })
    const source = `
      function evaluate(inputJson) {
        const input = JSON.parse(inputJson);
        if (input.facts.length === 0) {
          return JSON.stringify({ kind: 'unavailable', reason: 'insufficient-input' });
        }
        return JSON.stringify({ kind: 'classification', code: 'has-facts' });
      }
    `

    const outcome = await sandbox.execute(makeRequest(source, {
      expectedOutputKind: 'classification',
      input: sampleInput({ facts: [] }),
    }))
    expect(outcome.ok).toBe(true)
    if (outcome.ok) {
      expect(outcome.result).toEqual({
        kind: 'unavailable',
        reason: 'insufficient-input',
      })
    }
  })

  it('deterministically interrupts malicious and faulty operators without affecting healthy operators', async () => {
    // Hold timing clocks fixed while checking deterministic instruction, memory and stack limits.
    const sandbox = new QuickJsOperatorSandbox({ nowMs: FIXED_CLOCK, cpuTimeMs: FIXED_CLOCK })

    const maliciousCases: Array<{
      readonly label: string
      readonly expectedReason: string
      readonly source: string
      readonly expectedOutputKind?: 'quantity' | 'score'
    }> = [
      {
        label: 'infinite-loop',
        expectedReason: 'instruction-budget-exceeded',
        source: `function evaluate() { while (true) {} }`,
      },
      {
        label: 'catastrophic-regex',
        expectedReason: 'instruction-budget-exceeded',
        source: `function evaluate() { const ok = /^(a+)+$/.test('a'.repeat(30) + '!'); return JSON.stringify({ kind: 'quantity', unit: 'u', value: ok ? 1 : 0 }); }`,
      },
      {
        label: 'memory-bomb',
        expectedReason: 'memory-limit-exceeded',
        source: `function evaluate() { const arr = []; while (true) { arr.push(new Array(10000).fill(1)); } }`,
      },
      {
        label: 'oversized-string',
        expectedReason: 'memory-limit-exceeded',
        source: `function evaluate() { let s = 'a'; for (let i = 0; i < 30; i++) s += s; return s; }`,
      },
      {
        label: 'stack-overflow',
        expectedReason: 'stack-overflow',
        source: `function evaluate() { function dive(n) { return dive(n + 1) + 1; } return String(dive(0)); }`,
      },
      {
        label: 'read-clock',
        expectedReason: 'runtime-exception',
        source: `function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'ms', value: Date.now() }); }`,
      },
      {
        label: 'read-random',
        expectedReason: 'runtime-exception',
        source: `function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'u', value: Math.random() }); }`,
      },
      {
        label: 'dynamic-eval',
        expectedReason: 'runtime-exception',
        source: `function evaluate() { return eval('JSON.stringify({ kind: "quantity", unit: "u", value: 1 })'); }`,
      },
      {
        label: 'dynamic-function-ctor',
        expectedReason: 'runtime-exception',
        source: `function evaluate() { return (function(){}).constructor('return "{}"')(); }`,
      },
      {
        label: 'throws-error',
        expectedReason: 'runtime-exception',
        source: `function evaluate() { throw new Error('boom'); }`,
      },
      {
        label: 'syntax-error',
        expectedReason: 'compile-error',
        source: `function evaluate( { broken`,
      },
      {
        label: 'missing-evaluate',
        expectedReason: 'missing-entrypoint',
        source: `var notEvaluate = 42;`,
      },
      {
        label: 'non-string-return-with-tricky-toString',
        expectedReason: 'output-invalid',
        source: `function evaluate() { return { toString() { while (true) {} } }; }`,
      },
      {
        label: 'invalid-json-output',
        expectedReason: 'output-invalid',
        source: `function evaluate() { return '{not json'; }`,
      },
      {
        label: 'wrong-output-kind',
        expectedReason: 'output-invalid',
        expectedOutputKind: 'score',
        source: `function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'mmol/L', value: 1.5 }); }`,
      },
      {
        label: 'extra-output-field',
        expectedReason: 'output-invalid',
        source: `function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'mmol/L', value: 1.5, extra: true }); }`,
      },
      {
        label: 'forged-operator-failed',
        expectedReason: 'output-invalid',
        source: `function evaluate() { return JSON.stringify({ kind: 'unavailable', reason: 'operator-failed' }); }`,
      },
    ]

    for (const testCase of maliciousCases) {
      const outcome = await sandbox.execute(makeRequest(testCase.source, {
        expectedOutputKind: testCase.expectedOutputKind ?? 'quantity',
        operatorId: testCase.label,
      }))
      expect(outcome.ok, `case ${testCase.label} should fail`).toBe(false)
      if (!outcome.ok) {
        expect(outcome.deterministic, `case ${testCase.label} should be deterministic`).toBe(true)
        expect(outcome.reason, `case ${testCase.label} reason`).toBe(testCase.expectedReason)
      }
    }

    // Healthy operator still runs cleanly right after all malicious runs
    const healthy = await sandbox.execute(makeRequest(
      `function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'mmol/L', value: 2.1 }); }`,
      { operatorId: 'healthy-after-attacks' },
    ))
    expect(healthy.ok).toBe(true)
    if (healthy.ok) {
      expect(healthy.result).toEqual({ kind: 'quantity', unit: 'mmol/L', value: 2.1 })
    }
  })

  it.each([false, true])('accepts external wall-clock waiting without charging the CPU budget (cached: %s)', async cached => {
    let wall = 0
    let cpu = 0
    let armed = false
    const create = QuickJS.createSync
    const spy = vi.spyOn(QuickJS, 'createSync').mockImplementation(options => {
      const vm = create(options)
      if (armed) { wall += 250; cpu += 5 }
      return vm
    })
    try {
      const sandbox = new QuickJsOperatorSandbox({ nowMs: () => wall, cpuTimeMs: () => cpu })
      const request = makeRequest(`function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'u', value: 1 }); }`)
      if (cached) expect((await sandbox.execute(request)).ok).toBe(true)
      armed = true
      expect(await sandbox.execute(request)).toMatchObject({
        ok: true, cacheHit: cached, durationMs: cached ? 250 : 500,
        result: { kind: 'quantity', unit: 'u', value: 1 },
      })
    } finally { spy.mockRestore() }
  })

  it.each([false, true])('excludes host instance loading, hardening, and disposal from the CPU budget (cached: %s)', async cached => {
    let wall = 0
    let cpu = 0
    let armed = false
    const create = QuickJS.createSync
    const spy = vi.spyOn(QuickJS, 'createSync').mockImplementation(options => {
      const vm = create(options)
      if (armed) { wall += 250; cpu += 75 }
      const compile = vm.compile.bind(vm)
      vi.spyOn(vm, 'compile').mockImplementation((...args) => {
        if (armed) cpu += 5
        return compile(...args)
      })
      let hardened = false
      const evalBytecode = vm.evalBytecode.bind(vm)
      vi.spyOn(vm, 'evalBytecode').mockImplementation((...args) => {
        if (armed) {
          cpu += hardened ? 5 : 75
          if (!hardened) wall += 100
        }
        hardened = true
        return evalBytecode(...args)
      })
      const dispose = vm.dispose.bind(vm)
      vi.spyOn(vm, 'dispose').mockImplementation(() => {
        if (armed) cpu += 75
        dispose()
      })
      return vm
    })
    try {
      const sandbox = new QuickJsOperatorSandbox({ nowMs: () => wall, cpuTimeMs: () => cpu })
      const request = makeRequest(`function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'u', value: 1 }); }`)
      expect((await sandbox.execute(request)).ok).toBe(true)
      if (!cached) sandbox.clearBytecodeCache()
      armed = true
      expect(await sandbox.execute(request)).toMatchObject({
        ok: true, cacheHit: cached, durationMs: cached ? 350 : 600,
        result: { kind: 'quantity', unit: 'u', value: 1 },
      })
    } finally { spy.mockRestore() }
  })

  it('shares one CPU budget across cold compilation and guest execution while excluding host loading', async () => {
    let cpu = 0
    const create = QuickJS.createSync
    const spy = vi.spyOn(QuickJS, 'createSync').mockImplementation(options => {
      const vm = create(options)
      cpu += 75
      const compile = vm.compile.bind(vm)
      vi.spyOn(vm, 'compile').mockImplementation((...args) => {
        cpu += 30
        return compile(...args)
      })
      let hardened = false
      const evalBytecode = vm.evalBytecode.bind(vm)
      vi.spyOn(vm, 'evalBytecode').mockImplementation((...args) => {
        cpu += hardened ? 30 : 75
        hardened = true
        return evalBytecode(...args)
      })
      return vm
    })
    try {
      const sandbox = new QuickJsOperatorSandbox({ nowMs: FIXED_CLOCK, cpuTimeMs: () => cpu })
      const request = makeRequest(`function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'u', value: 1 }); }`)
      const outcome = await sandbox.execute(request)
      expect(outcome).toMatchObject({
        ok: false, reason: 'cpu-budget-exceeded', deterministic: false, cpuTimeMs: 60, interruptTicks: 0,
      })
      if (!outcome.ok) expect(outcome.detail).toContain('execution')
    } finally { spy.mockRestore() }
  })

  it('enforces the CPU budget in interrupt, cold-compile, and zero-callback phases', async () => {
    let interruptCpu = 0
    const interruptSandbox = new QuickJsOperatorSandbox({
      maxInterruptTicks: 100_000,
      nowMs: FIXED_CLOCK,
      cpuTimeMs: () => { interruptCpu += 2; return interruptCpu },
    })
    const interrupted = await interruptSandbox.execute(makeRequest(
      `function evaluate() { while (true) {} }`, { operatorId: 'cpu-interrupt' },
    ))
    expect(interrupted).toMatchObject({ ok: false, deterministic: false, reason: 'cpu-budget-exceeded' })
    expect(interrupted.interruptTicks).toBeGreaterThan(0)

    let compileCpu = 0
    const compileSandbox = new QuickJsOperatorSandbox({
      nowMs: FIXED_CLOCK,
      cpuTimeMs: () => { compileCpu += 60; return compileCpu },
    })
    const compiled = await compileSandbox.execute(makeRequest(
      `function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'u', value: 1 }); }`,
      { operatorId: 'cpu-cold-compile' },
    ))
    expect(compiled).toMatchObject({ ok: false, deterministic: false, reason: 'cpu-budget-exceeded', interruptTicks: 0 })
    if (!compiled.ok) expect(compiled.detail).toContain('cold compilation')

    let stall = false
    let cpu = 0
    const sandbox = new QuickJsOperatorSandbox({
      nowMs: FIXED_CLOCK,
      cpuTimeMs: () => { if (stall) cpu += 60; return cpu },
    })
    const request = makeRequest(`function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'u', value: 1 }); }`, { operatorId: 'cpu-zero-tick' })
    expect((await sandbox.execute(request)).ok).toBe(true)
    stall = true
    expect(await sandbox.execute(request)).toMatchObject({
      ok: false, deterministic: false, reason: 'cpu-budget-exceeded', cacheHit: true, interruptTicks: 0,
    })
  })

  it.each([
    `function evaluate() { while (true) {} }`,
    `function evaluate() { let sum = 0; for (let i = 0; i < 10000000; i++) sum += i; return JSON.stringify({kind:'quantity',unit:'u',value:sum}); }`,
  ])('rejects real unbounded or heavy computation with the native thread CPU clock', async source => {
    const sandbox = new QuickJsOperatorSandbox({ maxInterruptTicks: 1_000_000 })
    const outcome = await sandbox.execute(makeRequest(source))
    expect(outcome).toMatchObject({ ok: false, deterministic: false, reason: 'cpu-budget-exceeded' })
    if (!outcome.ok) expect(outcome.cpuTimeMs).toBeGreaterThan(50)
  })

  it('rejects real large-source cold compilation with the native thread CPU clock', async () => {
    const sandbox = new QuickJsOperatorSandbox()
    const outcome = await sandbox.execute(makeRequest(
      `${'0;\n'.repeat(400_000)}\nfunction evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'u', value: 1 }); }`,
      { operatorId: 'large-source-compilation' },
    ))
    expect(outcome).toMatchObject({ ok: false, deterministic: false, reason: 'cpu-budget-exceeded', cacheHit: false })
    if (!outcome.ok) {
      expect(outcome.cpuTimeMs).toBeGreaterThan(50)
      expect(outcome.detail).toContain('cold compilation')
    }
    expect(sandbox.cachedBytecodeCount).toBe(0)
  })

  it('keeps host instance loading within the wall-clock watchdog coverage', async () => {
    let wall = 0
    const create = QuickJS.createSync
    const spy = vi.spyOn(QuickJS, 'createSync').mockImplementation(options => {
      const vm = create(options)
      wall += 1100
      return vm
    })
    try {
      const sandbox = new QuickJsOperatorSandbox({ nowMs: () => wall, cpuTimeMs: FIXED_CLOCK })
      const outcome = await sandbox.execute(makeRequest(`function evaluate() { while (true) {} }`))
      expect(outcome).toMatchObject({
        ok: false, deterministic: false, reason: 'wall-clock-timeout', cpuTimeMs: 0, durationMs: 2200,
      })
      expect(outcome.interruptTicks).toBeGreaterThan(0)
    } finally { spy.mockRestore() }
  })

  it('uses the independent wide wall-clock watchdog only in interrupt callbacks', async () => {
    let wall = 0
    const sandbox = new QuickJsOperatorSandbox({
      nowMs: () => { wall += 100; return wall }, cpuTimeMs: FIXED_CLOCK, maxInterruptTicks: 100_000,
    })
    const outcome = await sandbox.execute(makeRequest(`function evaluate() { while (true) {} }`))
    expect(outcome).toMatchObject({ ok: false, deterministic: false, reason: 'wall-clock-timeout', cpuTimeMs: 0 })
    expect(outcome.interruptTicks).toBeGreaterThan(0)
  })

  it('rejects serialized input JSON exceeding 1 MiB before instantiating a VM', async () => {
    const sandbox = new QuickJsOperatorSandbox({ nowMs: FIXED_CLOCK })
    const hugeFact = sampleInput().facts[0]!
    const oversizedInput = sampleInput({
      facts: Array.from({ length: 12 }, (_, idx) => ({
        ...hugeFact,
        factId: `huge-fact-${idx}`,
        value: {
          normalizedValue: 'x'.repeat(100_000),
          rawText: 'x'.repeat(100_000),
        },
      })),
    })

    const outcome = await sandbox.execute(makeRequest(
      `function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'u', value: 1 }); }`,
      { input: oversizedInput, operatorId: 'oversized-input' },
    ))
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.reason).toBe('input-too-large')
    }
  })

  it('executes cleanly over 2000 scorable facts within the default 1 MiB input and instruction budgets', async () => {
    // Hold timing clocks fixed while checking the 1 MiB input and instruction budgets.
    const sandbox = new QuickJsOperatorSandbox({ nowMs: FIXED_CLOCK, cpuTimeMs: FIXED_CLOCK })
    const baseFact = sampleInput().facts[0]!
    const input2000 = sampleInput({
      facts: Array.from({ length: 2000 }, (_, idx) => ({
        ...baseFact,
        factId: `fact-${idx}`,
        value: {
          normalizedValue: { unit: 'mmol/L', value: 1.5 + (idx % 5) * 0.5 },
          rawText: 'lab',
        },
      })),
    })

    const source = `
      function evaluate(inputJson) {
        const input = JSON.parse(inputJson);
        let sum = 0;
        for (let i = 0; i < input.facts.length; i++) {
          sum += input.facts[i].value.normalizedValue.value;
        }
        return JSON.stringify({
          kind: 'quantity',
          unit: 'mmol/L',
          value: Number((sum / input.facts.length).toFixed(4)),
        });
      }
    `

    const outcome = await sandbox.execute(makeRequest(source, {
      input: input2000,
      operatorId: 'batch-2000',
    }))
    expect(outcome.ok).toBe(true)
    if (outcome.ok) {
      expect(outcome.result).toEqual({
        kind: 'quantity',
        unit: 'mmol/L',
        value: 2.5,
      })
    }
  })
})
