import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { OFFLINE_RUNTIME_ASSET_PATHS } from '../../apps/server/src/runtime-asset-paths.ts'
import { verifyProductionArtifacts } from './verify-production-artifacts.ts'

const tempDirs: string[] = []
const serverReq = createRequire(resolve(import.meta.dirname, '../../apps/server/package.json'))
const SHIPPED_QUICKJS_WASM_BYTES = readFileSync(serverReq.resolve('quickjs-wasi/quickjs.wasm'))

function createFixture(files: Record<string, string | Uint8Array>): string {
  const root = mkdtempSync(join(tmpdir(), 'clinmesh-prod-artifacts-'))
  tempDirs.push(root)
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(root, relPath)
    mkdirSync(dirname(absPath), { recursive: true })
    if (typeof content === 'string') {
      writeFileSync(absPath, content, 'utf8')
    } else {
      writeFileSync(absPath, content)
    }
  }
  return root
}

function buildValidV2RecognitionPackFiles(
  packId = 'sample-pack',
  overrides?: {
    manifestOverrides?: Record<string, unknown>
    omitSection?: string
    triggersOverride?: Record<string, unknown>
  },
): Record<string, string> {
  const prefix = `apps/server/dist/disease-packs/${packId}`
  const dataSections: Record<string, string> = {
    'data/clinical.json': `${JSON.stringify({
      toolPolicy: { allowedTools: ['outpatient.disease-packs.read'], forbiddenActions: [] },
    }, null, 2)}\n`,
    'data/exam-suite.json': `${JSON.stringify({
      examSuite: {
        cases: [{
          caseId: 'sample-pos-1',
          expectedActive: true,
          facts: [{ category: 'diagnosis', code: 'I25.1', display: '冠心病' }],
          titleZh: '正例',
        }],
        passThreshold: 1,
      },
    }, null, 2)}\n`,
    'data/recognition-card.json': `${JSON.stringify({
      recognitionCard: {
        differentialPackIds: [],
        escalationGuidanceZh: '提示进一步专科评估',
        id: `${packId}-card`,
        summaryZh: '测试识别包摘要',
        titleZh: '测试识别包',
      },
    }, null, 2)}\n`,
    'data/triggers.json': `${JSON.stringify(overrides?.triggersOverride ?? {
      inapplicablePopulations: [],
      triggers: [{
        anchors: [{ category: 'diagnosis', conceptCodes: ['I25.1'] }],
        condition: {
          category: 'diagnosis',
          itemCodes: ['I25.1'],
          kind: 'fact',
          presence: 'present',
          requireEligible: true,
        },
        descriptionZh: '测试触发',
        id: 'sample-dx-trigger',
      }],
    }, null, 2)}\n`,
  }
  if (overrides?.omitSection !== undefined) {
    delete dataSections[overrides.omitSection]
  }
  const checksumFiles = Object.entries(dataSections)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, content]) => ({
      path,
      sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
    }))
  const manifest: Record<string, unknown> = {
    dependencies: [],
    formatVersion: 2,
    id: packId,
    operators: [],
    packType: 'recognition',
    platformVersionRange: '>=0.1.0 <2.0.0',
    publisher: 'clinmesh-official',
    referenceDataDependencies: [],
    signingKeyId: null,
    specialty: 'cardiology',
    status: 'draft',
    supportedTasks: ['early-triage-recognition'],
    terminologyDependencies: [],
    titleEn: 'Sample Official Pack',
    titleZh: '示例官方识别包',
    version: '1.0.0',
    ...overrides?.manifestOverrides,
  }
  const files: Record<string, string> = {
    [`${prefix}/manifest.json`]: `${JSON.stringify(manifest, null, 2)}\n`,
    [`${prefix}/checksums.json`]: `${JSON.stringify({ files: checksumFiles }, null, 2)}\n`,
  }
  for (const [relPath, content] of Object.entries(dataSections)) {
    files[`${prefix}/${relPath}`] = content
  }
  return files
}

const SHIPPED_OPERATOR_SANDBOX_ESM = `
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EvalFlags, Intrinsics, QuickJS } from 'quickjs-wasi';

export class QuickJsOperatorSandbox {
  #moduleDir;
  constructor(options = {}) {
    if (options.allowPackageFallback !== false) {
      throw new Error('Production smoke must disable package fallback');
    }
    this.#moduleDir = options.moduleDir;
  }
  async execute(request) {
    const wasmBytes = readFileSync(join(this.#moduleDir, 'quickjs.wasm'));
    const wasmModule = new WebAssembly.Module(wasmBytes);
    const compiler = await QuickJS.create({ wasm: wasmModule });
    let bytecode;
    try {
      bytecode = compiler.compile(request.sourceCode, '<smoke>', EvalFlags.TYPE_GLOBAL | EvalFlags.STRICT);
    } finally {
      compiler.dispose();
    }
    const vm = await QuickJS.create({
      wasm: wasmModule,
      intrinsics: Intrinsics.JSON | Intrinsics.REGEXP | Intrinsics.MAP_SET | Intrinsics.TYPED_ARRAYS | Intrinsics.BIG_INT,
    });
    try {
      vm.evalBytecode(bytecode).dispose();
      const fn = vm.global.getProp('evaluate');
      const arg = vm.newString(JSON.stringify(request.input));
      const res = vm.callFunction(fn, vm.undefined, arg);
      const out = res.toString();
      res.dispose();
      arg.dispose();
      fn.dispose();
      return { ok: true, result: JSON.parse(out) };
    } finally {
      vm.dispose();
    }
  }
}
`

function cleanFixtureFiles(): Record<string, string | Uint8Array> {
  return {
    'apps/server/package.json': JSON.stringify({ name: '@clinmesh/server', dependencies: { hono: '4.13.3', 'quickjs-wasi': '3.6.2' } }),
    'apps/web/package.json': JSON.stringify({ name: '@clinmesh/web', dependencies: { react: '19.2.3' } }),
    'apps/server/dist/index.js': 'export const app = () => "/api/agents/sessions";\n',
    'apps/server/dist/operator-sandbox.js': SHIPPED_OPERATOR_SANDBOX_ESM,
    'apps/server/dist/quickjs.wasm': SHIPPED_QUICKJS_WASM_BYTES,
    ...buildValidV2RecognitionPackFiles('sample-pack'),
    ...Object.fromEntries(OFFLINE_RUNTIME_ASSET_PATHS.map(path => [`apps/server/dist/${path}`, '{}'])),
    'apps/web/dist/index.html': '<!doctype html><html><body><script src="/assets/main.js"></script></body></html>\n',
    'apps/web/dist/assets/main.js': 'export const routes = ["/", "/settings", "/settings/developer/canvas"];\n',
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { force: true, recursive: true })
  }
})

describe('verifyProductionArtifacts', () => {
  it.each([
    ['disease-pack-author.js', 'export const forbidden = true'],
    ['hidden-signing.js', 'export const keyOption = "private-key-file"'],
    ['hidden-builder.js', 'export function compileOperator(source) { return source }'],
  ])('拒绝生产作者命令或改名后的编译签名代码 %s', async (name, content) => {
    const files = cleanFixtureFiles()
    files[`apps/server/dist/${name}`] = content
    const result = await verifyProductionArtifacts(createFixture(files))
    expect(result.violations).toContainEqual(expect.objectContaining({ category: 'pack-authoring', target: 'server', file: `apps/server/dist/${name}` }))
  })

  it('rejects repository-only exam audits in runtime bundles', async () => {
    const files = cleanFixtureFiles()
    files['apps/server/dist/repository-audit.js'] = 'export function collectPackIdScanViolations() {}'
    const result = await verifyProductionArtifacts(createFixture(files))
    expect(result.violations).toContainEqual(expect.objectContaining({ category: 'repository-pack-exam', target: 'server' }))
  })

  it('passes on clean server and web production build artifacts including isolated QuickJS sandbox smoke', async () => {
    const root = createFixture(cleanFixtureFiles())
    const result = await verifyProductionArtifacts(root)

    expect(result.violations).toEqual([])
    expect(result.scannedFiles).toEqual({ server: 11, web: 2 })
  })

  it.each(OFFLINE_RUNTIME_ASSET_PATHS)('requires offline runtime asset %s in server dist', async (path) => {
    const files = cleanFixtureFiles()
    const missingPath = `apps/server/dist/${path}`
    delete files[missingPath]
    const result = await verifyProductionArtifacts(createFixture(files))
    expect(result.violations).toContainEqual(
      expect.objectContaining({ file: missingPath, category: 'missing-build-artifact' }),
    )
  })

  it('rejects missing entrypoint, missing/corrupted wasm, extra output fields, or inlined QuickJS artifacts', async () => {
    const withoutEntrypoint = cleanFixtureFiles()
    delete withoutEntrypoint['apps/server/dist/operator-sandbox.js']
    const missingEntrypointResult = await verifyProductionArtifacts(createFixture(withoutEntrypoint))
    expect(missingEntrypointResult.violations.some(
      v => v.category === 'missing-operator-sandbox' && v.file === 'apps/server/dist/operator-sandbox.js',
    )).toBe(true)

    const withoutWasm = cleanFixtureFiles()
    delete withoutWasm['apps/server/dist/quickjs.wasm']
    const missingWasmResult = await verifyProductionArtifacts(createFixture(withoutWasm))
    expect(missingWasmResult.violations.some(
      v => v.category === 'missing-operator-sandbox' && v.file === 'apps/server/dist/quickjs.wasm',
    )).toBe(true)

    const corruptedWasmResult = await verifyProductionArtifacts(createFixture({
      ...cleanFixtureFiles(),
      'apps/server/dist/quickjs.wasm': new Uint8Array([0x00, 0x01, 0x02, 0x03]),
    }))
    expect(corruptedWasmResult.violations.some(v => v.category === 'invalid-operator-sandbox')).toBe(true)

    const extraFieldResult = await verifyProductionArtifacts(createFixture({
      ...cleanFixtureFiles(),
      'apps/server/dist/operator-sandbox.js': `
        export class QuickJsOperatorSandbox {
          async execute() {
            return { ok: true, result: { kind: 'quantity', unit: 'mmol/L', value: 0.8, extra: true } };
          }
        }
      `,
    }))
    expect(extraFieldResult.violations.some(
      v => v.category === 'invalid-operator-sandbox' && v.detail.includes('strict schema validation'),
    )).toBe(true)

    const inlinedQuickJsResult = await verifyProductionArtifacts(createFixture({
      ...cleanFixtureFiles(),
      'apps/server/dist/index.js': 'export function leak() { return exports.qjs_init2(0); }\n',
    }))
    expect(inlinedQuickJsResult.violations.some(v => v.category === 'inlined-operator-sandbox')).toBe(true)
  })

  it('rejects official packs whose declared operator conflicts with or is absent from disease-pack-operators.lock.json', async () => {
    const opSource = `function evaluate() { return JSON.stringify({ kind: 'quantity', unit: 'u', value: 1 }); }\n`
    const opSha = createHash('sha256').update(opSource, 'utf8').digest('hex')
    const basePack = buildValidV2RecognitionPackFiles('sample-pack')
    const manifestObj = JSON.parse(basePack['apps/server/dist/disease-packs/sample-pack/manifest.json']!) as Record<string, unknown>
    manifestObj.operators = [{
      entryFile: 'operators/calc.js',
      id: 'calc',
      inputCategories: ['laboratory'],
      maxInputFacts: 16,
      outputKind: 'quantity',
      params: [],
      sha256: opSha,
      version: 1,
    }]
    const checksumsObj = JSON.parse(basePack['apps/server/dist/disease-packs/sample-pack/checksums.json']!) as { files: Array<{ path: string; sha256: string }> }
    checksumsObj.files.push({ path: 'operators/calc.js', sha256: opSha })
    checksumsObj.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    const packWithOp: Record<string, string | Uint8Array> = {
      ...cleanFixtureFiles(),
      ...basePack,
      'apps/server/dist/disease-packs/sample-pack/manifest.json': `${JSON.stringify(manifestObj, null, 2)}\n`,
      'apps/server/dist/disease-packs/sample-pack/checksums.json': `${JSON.stringify(checksumsObj, null, 2)}\n`,
      'apps/server/dist/disease-packs/sample-pack/operators/calc.js': opSource,
    }

    // Matching lock passes
    const matchingRes = await verifyProductionArtifacts(createFixture({
      ...packWithOp,
      'data/manifests/disease-pack-operators.lock.json': JSON.stringify({
        packs: { 'sample-pack': [{ id: 'calc', implementationSha256: opSha, version: 1 }] },
        schemaVersion: 1,
      }),
    }))
    expect(matchingRes.violations).toEqual([])

    // Conflicting hash in lock fails
    const conflictRes = await verifyProductionArtifacts(createFixture({
      ...packWithOp,
      'data/manifests/disease-pack-operators.lock.json': JSON.stringify({
        packs: { 'sample-pack': [{ id: 'calc', implementationSha256: 'f'.repeat(64), version: 1 }] },
        schemaVersion: 1,
      }),
    }))
    expect(conflictRes.violations.some(v => v.category === 'invalid-official-disease-pack' && v.detail.includes('calc@1'))).toBe(true)

    // Missing lock entry fails
    const unlockedRes = await verifyProductionArtifacts(createFixture({
      ...packWithOp,
      'data/manifests/disease-pack-operators.lock.json': JSON.stringify({
        packs: { 'sample-pack': [] },
        schemaVersion: 1,
      }),
    }))
    expect(unlockedRes.violations.some(v => v.category === 'invalid-official-disease-pack' && v.detail.includes('calc@1'))).toBe(true)
  })

  it('rejects missing, schema-invalid, tampered, or key-leaking shipped official disease packs in server dist', async () => {
    const missingPacksRoot = createFixture({
      'apps/server/package.json': JSON.stringify({ name: '@clinmesh/server' }),
      'apps/web/package.json': JSON.stringify({ name: '@clinmesh/web' }),
      'apps/server/dist/index.js': 'export const ok = true;\n',
      'apps/server/dist/quickjs.wasm': SHIPPED_QUICKJS_WASM_BYTES,
      'apps/web/dist/index.html': '<!doctype html><html></html>\n',
      'apps/web/dist/assets/main.js': 'export const ok = true;\n',
    })
    const missingResult = await verifyProductionArtifacts(missingPacksRoot)
    expect(missingResult.violations.some(v => v.category === 'missing-official-disease-packs')).toBe(true)

    const tamperedRoot = createFixture({
      ...cleanFixtureFiles(),
      'apps/server/dist/disease-packs/sample-pack/data/triggers.json': '{"triggers":["tampered"]}\n',
    })
    const tamperedResult = await verifyProductionArtifacts(tamperedRoot)
    expect(tamperedResult.violations.some(v => v.category === 'invalid-official-disease-pack' && v.detail.includes('文件校验和不符'))).toBe(true)

    // Missing publisher must be rejected via real v2 manifest schema
    const missingPublisherPack = buildValidV2RecognitionPackFiles('sample-pack')
    const badManifest = JSON.parse(missingPublisherPack['apps/server/dist/disease-packs/sample-pack/manifest.json']!) as Record<string, unknown>
    delete badManifest.publisher
    missingPublisherPack['apps/server/dist/disease-packs/sample-pack/manifest.json'] = `${JSON.stringify(badManifest, null, 2)}\n`
    const missingPublisherResult = await verifyProductionArtifacts(createFixture({
      ...cleanFixtureFiles(),
      ...missingPublisherPack,
    }))
    expect(missingPublisherResult.violations.some(v => v.category === 'invalid-official-disease-pack' && v.detail.includes('publisher'))).toBe(true)

    // Missing required data section (recognition-card.json) must be rejected
    const missingSectionBase = cleanFixtureFiles()
    delete missingSectionBase['apps/server/dist/disease-packs/sample-pack/data/recognition-card.json']
    const missingSectionResult = await verifyProductionArtifacts(createFixture({
      ...missingSectionBase,
      ...buildValidV2RecognitionPackFiles('sample-pack', { omitSection: 'data/recognition-card.json' }),
    }))
    expect(missingSectionResult.violations.some(v => v.category === 'invalid-official-disease-pack')).toBe(true)

    // Empty triggers list must be rejected
    const emptyTriggersResult = await verifyProductionArtifacts(createFixture({
      ...cleanFixtureFiles(),
      ...buildValidV2RecognitionPackFiles('sample-pack', { triggersOverride: { triggers: [] } }),
    }))
    expect(emptyTriggersResult.violations.some(v => v.category === 'invalid-official-disease-pack' && v.detail.includes('triggers'))).toBe(true)

    // Private key file inside shipped pack must be rejected
    const keyLeakResult = await verifyProductionArtifacts(createFixture({
      ...cleanFixtureFiles(),
      'apps/server/dist/disease-packs/sample-pack/signing.pem': 'FAKE-KEY\n',
    }))
    expect(keyLeakResult.violations.some(v => v.category === 'forbidden-private-key')).toBe(true)
  })

  it('fails closed when server or web dist directories or entrypoints are missing', async () => {
    const root = createFixture({
      'apps/server/package.json': JSON.stringify({ name: '@clinmesh/server' }),
      'apps/web/package.json': JSON.stringify({ name: '@clinmesh/web' }),
    })
    const result = await verifyProductionArtifacts(root)

    expect(result.violations.some(v => v.target === 'server' && v.category === 'missing-build-artifact')).toBe(true)
    expect(result.violations.some(v => v.target === 'web' && v.category === 'missing-build-artifact')).toBe(true)
  })

  it('rejects dev-only component catalog routes, chunks, and markers in web production bundles', async () => {
    const root = createFixture({
      ...cleanFixtureFiles(),
      'apps/web/dist/assets/component-catalog-abc123.js': 'export const x = "component-catalog-sink";\n',
      'apps/web/dist/assets/main.js': 'const r = { path: "/components" }; const s = "/settings/developer/components";\n',
    })
    const result = await verifyProductionArtifacts(root)

    const catalogViolations = result.violations.filter(v => v.category === 'dev-component-catalog')
    expect(catalogViolations.length).toBeGreaterThanOrEqual(4)
  })

  it('rejects dev-reflection routes, tools, disk writers, and chunks in server and web production bundles', async () => {
    const root = createFixture({
      ...cleanFixtureFiles(),
      'apps/server/dist/assets/agent-dev-reflection-123.js': 'export const t = "dev_reflect_friction";\n',
      'apps/server/dist/index.js': 'app.get("/api/agents/dev-reflections", () => persistDevReflectionToDisk());\n',
      'apps/web/dist/assets/main.js': 'const p = "/settings/developer/reflections"; const id = "assistant-dev-reflection-card";\n',
    })
    const result = await verifyProductionArtifacts(root)

    const reflViolations = result.violations.filter(v => v.category === 'dev-reflection')
    expect(reflViolations.some(v => v.target === 'server')).toBe(true)
    expect(reflViolations.some(v => v.target === 'web')).toBe(true)
    expect(reflViolations.length).toBeGreaterThanOrEqual(5)
  })

  it('rejects removed placeholder notifications UI in web production bundles', async () => {
    const root = createFixture({
      ...cleanFixtureFiles(),
      'apps/web/dist/assets/main.js': 'const text = "当前无待处理通知";\n',
    })
    const result = await verifyProductionArtifacts(root)

    expect(result.violations.some(v => v.category === 'placeholder-notifications')).toBe(true)
  })

  it('rejects agent benchmarks, docs portal, and local dev launcher references in production bundles', async () => {
    const root = createFixture({
      ...cleanFixtureFiles(),
      'apps/server/package.json': JSON.stringify({
        name: '@clinmesh/server',
        dependencies: { '@clinmesh/docs': 'workspace:*' },
      }),
      'apps/server/dist/assets/magpie-runner-abc.js': 'import "apps/server/benchmarks/run-benchmark";\n',
      'apps/server/dist/assets/backend-tasks-def.js': 'export const f = "clinical-fixture";\n',
      'apps/server/dist/index.js': 'import "scripts/dev/dev-lan.ts";\n',
      'apps/web/dist/assets/main.js': 'import "@clinmesh/docs"; const x = "project-doc-site";\n',
    })
    const result = await verifyProductionArtifacts(root)

    expect(result.violations.some(v => v.category === 'agent-benchmarks' && v.file.includes('magpie-runner'))).toBe(true)
    expect(result.violations.some(v => v.category === 'agent-benchmarks' && v.file.includes('backend-tasks'))).toBe(true)
    expect(result.violations.some(v => v.category === 'docs-portal' && v.target === 'package-manifest')).toBe(true)
    expect(result.violations.some(v => v.category === 'docs-portal' && v.target === 'web')).toBe(true)
    expect(result.violations.some(v => v.category === 'local-dev-launcher' && v.target === 'server')).toBe(true)
  })

  it('rejects bare CJS require/__dirname/__filename and inlined undici/pdfjs/openjpeg/typescript in server ESM bundles', async () => {
    const root = createFixture({
      ...cleanFixtureFiles(),
      'apps/server/dist/assets/leaked-undici.js': 'const http2 = require("node:http2"); export class ProxyAgent extends DispatcherBase {}\n',
      'apps/server/dist/assets/leaked-pdf.js': 'GlobalWorkerOptions.workerSrc ||= "./pdf.worker.mjs";\n',
      'apps/server/dist/assets/leaked-openjpeg.js': 'var OpenJPEGWASM = (() => __dirname + "/");\n',
      'apps/server/dist/drg-rules-prepare.js': 'function isFileSystemCaseSensitive() { return __filename; }\n',
    })
    const result = await verifyProductionArtifacts(root)

    expect(result.violations).toContainEqual(expect.objectContaining({
      category: 'esm-cjs-leak',
      file: 'apps/server/dist/assets/leaked-undici.js',
    }))
    expect(result.violations).toContainEqual(expect.objectContaining({
      category: 'inlined-runtime-dependency',
      file: 'apps/server/dist/assets/leaked-undici.js',
    }))
    expect(result.violations).toContainEqual(expect.objectContaining({
      category: 'inlined-runtime-dependency',
      file: 'apps/server/dist/assets/leaked-pdf.js',
    }))
    expect(result.violations).toContainEqual(expect.objectContaining({
      category: 'esm-cjs-leak',
      file: 'apps/server/dist/assets/leaked-openjpeg.js',
    }))
    expect(result.violations).toContainEqual(expect.objectContaining({
      category: 'inlined-runtime-dependency',
      file: 'apps/server/dist/assets/leaked-openjpeg.js',
    }))
    expect(result.violations).toContainEqual(expect.objectContaining({
      category: 'inlined-runtime-dependency',
      file: 'apps/server/dist/drg-rules-prepare.js',
    }))
  })
})
