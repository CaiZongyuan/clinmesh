import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { agentCapabilityGrantSchema, agentClientSchema } from '@clinmesh/contracts/agent'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  applyMigrations,
  canonicalStateHash,
  openClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import {
  WORLD_PREFLIGHT_SNAPSHOT_DIR_PREFIX,
  WorkspaceRepository,
} from '../src/infrastructure/sqlite/workspace-repository.ts'
import {
  CAPABILITY_ACCESS_LEVELS,
  CAPABILITY_PORT_KEYS,
  CAPABILITY_PROVIDERS,
  DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
  DEFAULT_UNCONNECTED_CAPABILITY_SOURCE_LABEL_ZH,
  DEFAULT_UNCONNECTED_PATIENT_CHANNEL_SOURCE_LABEL_ZH,
  MEDICATION_LIST_PORT,
  RuntimeAssemblyStore,
  WorldModeBootError,
  assertBootWorldModeCompatible,
  buildCapabilityMatrix,
  capabilityMatrixResponseSchema,
  computeCapabilityReadOnly,
  createDefaultInternalCapabilityBindings,
  createDefaultRuntimeAssemblyProfile,
  parseRuntimeAssemblyProfile,
  replaceFileSync,
  runtimeAssemblyProfileV2Schema,
  type CapabilityAccessLevel,
  type CapabilityProvider,
} from '../src/kernel/index.ts'
import { DEFAULT_ENABLED_MODULE_IDS } from '../src/modules/data-governance/index.ts'
import { initializeLiveWorld } from '../src/live-init.ts'
import { createClinMeshRuntime, createClinMeshServerRuntime } from '../src/runtime.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'
import { withTestPractitionerRoleClient } from './fixtures/request-role.ts'

const TEST_PASSWORD = 'synthetic-w1-4-password'
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function fileFingerprint(filePath: string): { readonly sha256: string; readonly mtimeMs: number } {
  return {
    sha256: createHash('sha256').update(readFileSync(filePath)).digest('hex'),
    mtimeMs: statSync(filePath).mtimeMs,
  }
}

function snapshotDirectoryFiles(dirPath: string): Readonly<Record<string, { readonly sha256: string; readonly mtimeMs: number }>> {
  const entries = readdirSync(dirPath, { withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => entry.name)
    .sort()
  const snapshot: Record<string, { readonly sha256: string; readonly mtimeMs: number }> = {}
  for (const name of entries) {
    snapshot[name] = fileFingerprint(join(dirPath, name))
  }
  return snapshot
}

function snapshotDatabaseState(databasePath: string): {
  readonly canonicalHash: string
  readonly tableCounts: Readonly<Record<string, number>>
} {
  const db = openClinMeshDatabase({ databasePath, busyTimeoutMs: 5_000 })
  try {
    const tables = z.array(z.object({ name: z.string() })).parse(
      db.driver.prepare(`
        SELECT name FROM sqlite_schema
        WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
        ORDER BY name
      `).all(),
    ).map(row => row.name)
    const tableCounts: Record<string, number> = {}
    for (const table of tables) {
      const countRow = z.object({ count: z.number().int() }).parse(
        db.driver.prepare(`SELECT COUNT(*) AS count FROM "${table.replaceAll('"', '""')}"`).get(),
      )
      tableCounts[table] = countRow.count
    }
    return {
      canonicalHash: canonicalStateHash(db),
      tableCounts,
    }
  } finally {
    db.close()
  }
}

async function signIn(
  app: { request(input: string, init?: RequestInit): Response | Promise<Response> },
  email: string,
  password: string = TEST_PASSWORD,
): Promise<string> {
  const response = await app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'http://localhost',
    },
    body: JSON.stringify({ email, password }),
  })
  expect(response.status).toBe(200)
  return response.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
}

describe('Runtime Assembly Profile v2 schema, v1 read-upgrade, and capability matrix helpers', () => {
  it('covers all (provider × accessLevel) enum combinations for computeCapabilityReadOnly and builds deterministic 11-port matrix', () => {
    const writableAccessLevels = new Set<CapabilityAccessLevel>([
      'L3-controlled-write',
      'full-internal',
    ])

    let checkedCombinations = 0
    for (const provider of CAPABILITY_PROVIDERS) {
      for (const accessLevel of CAPABILITY_ACCESS_LEVELS) {
        const expectedReadOnly = provider === 'unconnected' || !writableAccessLevels.has(accessLevel)
        expect(
          computeCapabilityReadOnly(provider, accessLevel),
          `provider=${provider}, accessLevel=${accessLevel}`,
        ).toBe(expectedReadOnly)
        checkedCombinations += 1
      }
    }
    expect(checkedCombinations).toBe(15)

    // Partial bindings: missing ports deterministically resolve as unconnected read-only entries.
    const matrix = buildCapabilityMatrix({
      'staff-identity': {
        provider: 'external-adapter',
        accessLevel: 'L2-context-launch',
        sourceLabelZh: '院内单点登录',
      },
      'external-clinical-write': {
        provider: 'external-adapter',
        accessLevel: 'L3-controlled-write',
        sourceLabelZh: '院内 HIS 受控回写接口',
      },
      'medication-list': {
        provider: 'unconnected',
        accessLevel: 'L3-controlled-write',
        sourceLabelZh: '未接院内药房',
      },
      'charge-capture': {
        provider: 'internal',
        accessLevel: 'full-internal',
        sourceLabelZh: DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
      },
    })

    expect(matrix).toHaveLength(11)
    expect(matrix.map(item => item.portKey)).toEqual([...CAPABILITY_PORT_KEYS])
    expect(matrix.find(item => item.portKey === 'staff-identity')).toEqual({
      portKey: 'staff-identity',
      provider: 'external-adapter',
      accessLevel: 'L2-context-launch',
      readOnly: true,
      sourceLabelZh: '院内单点登录',
    })
    expect(matrix.find(item => item.portKey === 'external-clinical-write')).toEqual({
      portKey: 'external-clinical-write',
      provider: 'external-adapter',
      accessLevel: 'L3-controlled-write',
      readOnly: false,
      sourceLabelZh: '院内 HIS 受控回写接口',
    })
    expect(matrix.find(item => item.portKey === 'medication-list')).toEqual({
      portKey: 'medication-list',
      provider: 'unconnected',
      accessLevel: 'L3-controlled-write',
      readOnly: true,
      sourceLabelZh: '未接院内药房',
    })
    expect(matrix.find(item => item.portKey === 'charge-capture')).toEqual({
      portKey: 'charge-capture',
      provider: 'internal',
      accessLevel: 'full-internal',
      readOnly: false,
      sourceLabelZh: DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
    })
    expect(matrix.find(item => item.portKey === 'patient-channel')).toEqual({
      portKey: 'patient-channel',
      provider: 'unconnected',
      accessLevel: 'L0.5-upload',
      readOnly: true,
      outreachMode: 'manual-contact',
      sourceLabelZh: DEFAULT_UNCONNECTED_PATIENT_CHANNEL_SOURCE_LABEL_ZH,
    })
  })

  it('validates v2 schema strictly and defaults paymentGatePolicy to required', () => {
    const parsed = runtimeAssemblyProfileV2Schema.parse({
      schemaVersion: 2,
      worldMode: 'sandbox',
      capabilityScope: 'full-hospital',
      enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
      capabilityBindings: createDefaultInternalCapabilityBindings(),
      activatedPacks: {},
      updatedAt: '2026-12-08T01:00:00.000Z',
    })
    expect(parsed.paymentGatePolicy).toBe('required')
    expect(Object.keys(parsed.capabilityBindings)).toHaveLength(11)

    // Unknown narrow port keys MUST be rejected.
    expect(() => runtimeAssemblyProfileV2Schema.parse({
      ...parsed,
      capabilityBindings: {
        ...parsed.capabilityBindings,
        'unknown-port': {
          provider: 'internal' as CapabilityProvider,
          accessLevel: 'full-internal' as CapabilityAccessLevel,
          sourceLabelZh: '非法端口',
        },
      },
    })).toThrow()

    // Blank sourceLabelZh MUST be rejected.
    expect(() => runtimeAssemblyProfileV2Schema.parse({
      ...parsed,
      capabilityBindings: {
        'staff-identity': {
          provider: 'internal',
          accessLevel: 'full-internal',
          sourceLabelZh: '   ',
        },
      },
    })).toThrow()

    // Unknown top-level keys MUST be rejected.
    expect(() => runtimeAssemblyProfileV2Schema.parse({
      ...parsed,
      extraField: true,
    })).toThrow()

    // createDefaultRuntimeAssemblyProfile({ preset }) derives worldMode, capabilityScope, paymentGatePolicy, and default modules.
    const p01Default = createDefaultRuntimeAssemblyProfile({
      preset: 'p-01',
      now: () => new Date('2026-12-08T01:00:00.000Z'),
    })
    expect(p01Default).toMatchObject({
      schemaVersion: 2,
      preset: 'p-01',
      worldMode: 'live',
      capabilityScope: 'specialist-lite',
      paymentGatePolicy: 'external',
      enabledModules: [
        'identity',
        'hospital-catalog',
        'data-governance',
        'clinical-evidence',
        'cds',
        'outpatient',
        'clinical-proposal',
        'agent-runtime',
      ],
    })
    const p02WithFhir = createDefaultRuntimeAssemblyProfile({
      preset: 'p-02',
      enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'fhir-interop'],
      now: () => new Date('2026-12-08T01:00:00.000Z'),
    })
    expect(p02WithFhir.worldMode).toBe('live')
    expect(p02WithFhir.capabilityScope).toBe('specialist-lite')
    expect(p02WithFhir.paymentGatePolicy).toBe('external')
    expect(p02WithFhir.enabledModules).toEqual(['identity', 'hospital-catalog', 'data-governance', 'fhir-interop'])

    // Contradictory preset + worldMode / capabilityScope MUST be rejected by schema & parseRuntimeAssemblyProfile
    // while preserving WorldModeBootError('LIVE_FULL_HOSPITAL_NOT_ALLOWED') priority for live × full-hospital.
    expect(() => runtimeAssemblyProfileV2Schema.parse({
      ...p01Default,
      worldMode: 'sandbox',
    })).toThrow(/PRESET_WORLD_MODE_MISMATCH/)
    expect(() => parseRuntimeAssemblyProfile({
      ...p01Default,
      worldMode: 'sandbox',
    })).toThrow(/PRESET_WORLD_MODE_MISMATCH/)

    expect(() => runtimeAssemblyProfileV2Schema.parse({
      ...parsed,
      preset: 'specialist-lite',
      capabilityScope: 'full-hospital',
    })).toThrow(/PRESET_CAPABILITY_SCOPE_MISMATCH/)
    expect(() => parseRuntimeAssemblyProfile({
      ...parsed,
      preset: 'specialist-lite',
      capabilityScope: 'full-hospital',
    })).toThrow(/PRESET_CAPABILITY_SCOPE_MISMATCH/)

    expect(() => parseRuntimeAssemblyProfile({
      ...parsed,
      preset: 'full-hospital',
      worldMode: 'live',
      capabilityScope: 'full-hospital',
    })).toThrow(expect.objectContaining({
      name: 'WorldModeBootError',
      code: 'LIVE_FULL_HOSPITAL_NOT_ALLOWED',
    }))
    expect(() => createDefaultRuntimeAssemblyProfile({
      preset: 'p-01',
      worldMode: 'sandbox',
    })).toThrow(/PRESET_WORLD_MODE_MISMATCH/)
  })

  it('reads historical v1 profiles as sandbox × full-hospital v2 in memory without modifying disk, then upgrades on disk once on first write', () => {
    const dir = makeTempDir('clinmesh-v1-upgrade-')
    const filePath = join(dir, 'runtime-assembly.json')
    const legacyV1 = {
      schemaVersion: 1,
      enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'billing'],
      activatedPacks: {
        hospitalConfig: 'cn-renhe-general@2026-12-01.r1',
      },
      lastKnownGood: {
        enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'billing'],
        verifiedAt: '2026-12-01T10:00:00.000Z',
      },
      updatedAt: '2026-12-01T10:05:00.000Z',
    }
    const rawV1Text = `${JSON.stringify(legacyV1, null, 2)}\n`
    writeFileSync(filePath, rawV1Text, 'utf8')

    let diskWrites = 0
    const store = new RuntimeAssemblyStore({
      filePath,
      replaceFile: (tempPath, targetPath) => {
        diskWrites += 1
        replaceFileSync(tempPath, targetPath)
      },
    })

    // Repeated reads upgrade in-memory deterministically with ZERO disk writes.
    const firstRead = store.read()
    const secondRead = store.read()
    expect(diskWrites).toBe(0)
    expect(readFileSync(filePath, 'utf8')).toBe(rawV1Text)
    expect(firstRead).toEqual(secondRead)
    expect(firstRead).toEqual({
      schemaVersion: 2,
      worldMode: 'sandbox',
      capabilityScope: 'full-hospital',
      enabledModules: legacyV1.enabledModules,
      paymentGatePolicy: 'required',
      capabilityBindings: createDefaultInternalCapabilityBindings(),
      activatedPacks: legacyV1.activatedPacks,
      lastKnownGood: legacyV1.lastKnownGood,
      updatedAt: legacyV1.updatedAt,
    })
    expect(Object.keys(firstRead!.capabilityBindings)).toEqual([...CAPABILITY_PORT_KEYS])

    // First write persists v2 to disk once; subsequent reads observe schemaVersion 2 directly from disk.
    const updated = store.update(current => ({
      ...current,
      updatedAt: '2026-12-08T02:00:00.000Z',
    }))
    expect(diskWrites).toBe(1)
    expect(updated.schemaVersion).toBe(2)

    const rawOnDisk = JSON.parse(readFileSync(filePath, 'utf8')) as { schemaVersion?: unknown }
    expect(rawOnDisk.schemaVersion).toBe(2)
    expect(runtimeAssemblyProfileV2Schema.parse(rawOnDisk)).toEqual(updated)

    // Subsequent read does not write again.
    expect(store.read()).toEqual(updated)
    expect(diskWrites).toBe(1)

    // parseRuntimeAssemblyProfile also rejects invalid v1 payloads.
    expect(() => parseRuntimeAssemblyProfile({
      schemaVersion: 1,
      enabledModules: ['nonexistent-module'],
      activatedPacks: {},
      updatedAt: '2026-12-01T10:05:00.000Z',
    })).toThrow()
  })

  it('assertBootWorldModeCompatible enforces mismatch, live full-hospital prohibition, demo password prohibition, and allows valid live specialist-lite', () => {
    expect(() => assertBootWorldModeCompatible({
      configuredWorldMode: 'sandbox',
      workspaces: [],
    })).not.toThrow()

    expect(() => assertBootWorldModeCompatible({
      configuredWorldMode: 'sandbox',
      workspaces: [{ workspaceId: 'ws-a', worldMode: 'sandbox' }],
    })).not.toThrow()

    expect(() => assertBootWorldModeCompatible({
      configuredWorldMode: 'live',
      configuredCapabilityScope: 'specialist-lite',
      demoPasswordConfigured: false,
      workspaces: [{ workspaceId: 'ws-live', worldMode: 'live' }],
    })).not.toThrow()

    expect(() => assertBootWorldModeCompatible({
      configuredWorldMode: 'live',
      configuredCapabilityScope: 'full-hospital',
      workspaces: [{ workspaceId: 'ws-live', worldMode: 'live' }],
    })).toThrow(expect.objectContaining({
      name: 'WorldModeBootError',
      code: 'LIVE_FULL_HOSPITAL_NOT_ALLOWED',
    }))

    expect(() => assertBootWorldModeCompatible({
      configuredWorldMode: 'live',
      configuredCapabilityScope: 'specialist-lite',
      demoPasswordConfigured: true,
      workspaces: [{ workspaceId: 'ws-live', worldMode: 'live' }],
    })).toThrow(expect.objectContaining({
      name: 'WorldModeBootError',
      code: 'LIVE_DEMO_PASSWORD_FORBIDDEN',
    }))

    expect(() => assertBootWorldModeCompatible({
      configuredWorldMode: 'live',
      workspaces: [
        { workspaceId: 'ws-live', worldMode: 'live' },
        { workspaceId: 'ws-sandbox', worldMode: 'sandbox' },
      ],
    })).toThrow(expect.objectContaining({
      name: 'WorldModeBootError',
      code: 'WORLD_MODE_MISMATCH',
    }))
  })
})

describe('Pre-boot zero-write world mode enforcement and assembly HTTP endpoints', () => {
  it('rejects WORLD_MODE_MISMATCH with zero DB and assembly file writes across missing, v1, sandbox-v2, and live-v2 profiles', async () => {
    // Case 1a: Non-demo live workspace in DB + missing assembly file (defaults to sandbox) -> WORLD_MODE_MISMATCH, file NOT created!
    const dirLiveDbMissingFile = makeTempDir('clinmesh-world-mismatch-missing-')
    const dbPathMissing = join(dirLiveDbMissingFile, 'clinmesh.sqlite')
    const assemblyPathMissing = join(dirLiveDbMissingFile, 'runtime-assembly.json')
    const catalogPathMissing = join(dirLiveDbMissingFile, 'clinmesh-catalog.sqlite')
    {
      const db = openClinMeshDatabase({ databasePath: dbPathMissing, busyTimeoutMs: 5_000 })
      try {
        applyMigrations(db)
        db.driver.prepare(`
          INSERT INTO workspace (workspace_id, name, active_epoch, created_at, world_mode)
          VALUES ('ws-hospital-prod', '某三甲医院真实工作区', NULL, '2026-12-08T01:00:00.000Z', 'live')
        `).run()
      } finally {
        db.close()
      }
    }
    const beforeMissing = snapshotDatabaseState(dbPathMissing)
    const dirMissingBefore = snapshotDirectoryFiles(dirLiveDbMissingFile)
    const dirMissingStatBefore = statSync(dirLiveDbMissingFile, { bigint: true })
    const dirMissingEntriesBefore = readdirSync(dirLiveDbMissingFile).toSorted()
    expect(Object.keys(dirMissingBefore)).toEqual(['clinmesh.sqlite'])
    expect(existsSync(assemblyPathMissing)).toBe(false)

    await expect(createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w14',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
      databasePath: dbPathMissing,
      databaseSynchronous: 'NORMAL',
      dataGovernance: {
        runtimeDataDir: dirLiveDbMissingFile,
        runtimeAssemblyPath: assemblyPathMissing,
        syncOnBoot: false,
      },
      demoPassword: TEST_PASSWORD,
      migrationMode: 'verify',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })).rejects.toSatisfy((error: unknown) => (
      error instanceof WorldModeBootError
      && error.code === 'WORLD_MODE_MISMATCH'
      && error.configuredWorldMode === 'sandbox'
      && error.databaseWorldModes.length === 1
      && error.databaseWorldModes[0]?.workspaceId === 'ws-hospital-prod'
    ))

    // Fast-path immutable node:sqlite open: zero copy, zero sidecars, AND directory mtimeMs/mtimeNs + listing unchanged!
    const dirMissingStatAfter = statSync(dirLiveDbMissingFile, { bigint: true })
    expect(dirMissingStatAfter.mtimeNs).toBe(dirMissingStatBefore.mtimeNs)
    expect(dirMissingStatAfter.mtimeMs).toBe(dirMissingStatBefore.mtimeMs)
    expect(readdirSync(dirLiveDbMissingFile).toSorted()).toEqual(dirMissingEntriesBefore)
    expect(snapshotDirectoryFiles(dirLiveDbMissingFile)).toEqual(dirMissingBefore)
    expect(existsSync(`${dbPathMissing}-wal`)).toBe(false)
    expect(existsSync(`${dbPathMissing}-shm`)).toBe(false)
    expect(snapshotDatabaseState(dbPathMissing)).toEqual(beforeMissing)
    expect(existsSync(assemblyPathMissing)).toBe(false)
    expect(existsSync(catalogPathMissing)).toBe(false)

    // Case 1b: Non-demo live workspace in DB + historical v1 assembly file (reads as sandbox) -> WORLD_MODE_MISMATCH, v1 file untouched!
    const v1Content = `${JSON.stringify({
      schemaVersion: 1,
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS],
      activatedPacks: {},
      updatedAt: '2026-12-01T12:00:00.000Z',
    }, null, 2)}\n`
    writeFileSync(assemblyPathMissing, v1Content, 'utf8')

    await expect(createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w14',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
      databasePath: dbPathMissing,
      databaseSynchronous: 'NORMAL',
      dataGovernance: {
        runtimeDataDir: dirLiveDbMissingFile,
        runtimeAssemblyPath: assemblyPathMissing,
        syncOnBoot: false,
      },
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })).rejects.toSatisfy((error: unknown) => (
      error instanceof WorldModeBootError && error.code === 'WORLD_MODE_MISMATCH'
    ))

    expect(snapshotDatabaseState(dbPathMissing)).toEqual(beforeMissing)
    expect(readFileSync(assemblyPathMissing, 'utf8')).toBe(v1Content)
    expect(existsSync(catalogPathMissing)).toBe(false)

    // Case 1c: Sandbox workspace in DB + v2 live assembly file -> WORLD_MODE_MISMATCH, zero DB/file writes!
    const dirSandboxDbLiveConfig = makeTempDir('clinmesh-world-mismatch-live-cfg-')
    const dbPathSandbox = join(dirSandboxDbLiveConfig, 'clinmesh.sqlite')
    const assemblyPathLive = join(dirSandboxDbLiveConfig, 'runtime-assembly.json')
    const catalogPathSandbox = join(dirSandboxDbLiveConfig, 'clinmesh-catalog.sqlite')
    {
      const db = openClinMeshDatabase({ databasePath: dbPathSandbox, busyTimeoutMs: 5_000 })
      try {
        applyMigrations(db)
        new WorkspaceRepository(db).install({
          createdAt: '2026-12-08T01:00:00.000Z',
          epoch: 'epoch-1',
          scenarioId: 'sandbox-contract',
          scenarioRunId: 'run-1',
          workspaceId: 'ws-sandbox-custom',
          workspaceName: '沙盒空间',
        })
      } finally {
        db.close()
      }
    }
    const liveProfileText = `${JSON.stringify(createDefaultRuntimeAssemblyProfile({
      worldMode: 'live',
      capabilityScope: 'specialist-lite',
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS],
      now: () => new Date('2026-12-08T01:00:00.000Z'),
    }), null, 2)}\n`
    writeFileSync(assemblyPathLive, liveProfileText, 'utf8')
    const beforeSandbox = snapshotDatabaseState(dbPathSandbox)

    await expect(createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w14',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
      databasePath: dbPathSandbox,
      databaseSynchronous: 'NORMAL',
      dataGovernance: {
        runtimeDataDir: dirSandboxDbLiveConfig,
        runtimeAssemblyPath: assemblyPathLive,
        syncOnBoot: false,
      },
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })).rejects.toSatisfy((error: unknown) => (
      error instanceof WorldModeBootError
      && error.code === 'WORLD_MODE_MISMATCH'
      && error.configuredWorldMode === 'live'
    ))

    expect(snapshotDatabaseState(dbPathSandbox)).toEqual(beforeSandbox)
    expect(readFileSync(assemblyPathLive, 'utf8')).toBe(liveProfileText)
    expect(existsSync(catalogPathSandbox)).toBe(false)
  })

  it('boots initialized live specialist-lite DB cleanly while rejecting missing-admin, fresh empty DB, live full-hospital, and demoPassword with zero DB/file writes', async () => {
    // Case 2: Existing live DB WITHOUT administrator -> LIVE_ADMINISTRATOR_REQUIRED (and LIVE_DEMO_PASSWORD_FORBIDDEN if demoPassword provided), zero writes
    const dirExistingLive = makeTempDir('clinmesh-live-existing-')
    const dbPathExisting = join(dirExistingLive, 'clinmesh.sqlite')
    const assemblyPathExisting = join(dirExistingLive, 'runtime-assembly.json')
    const catalogPathExisting = join(dirExistingLive, 'clinmesh-catalog.sqlite')
    {
      const db = openClinMeshDatabase({ databasePath: dbPathExisting, busyTimeoutMs: 5_000 })
      try {
        applyMigrations(db)
        db.driver.prepare(`
          INSERT INTO workspace (workspace_id, name, active_epoch, created_at, world_mode)
          VALUES ('ws-cardiology-live', '心内科真实世界空间', NULL, '2026-12-08T01:00:00.000Z', 'live')
        `).run()
      } finally {
        db.close()
      }
    }
    const liveConfigText = `${JSON.stringify(createDefaultRuntimeAssemblyProfile({
      worldMode: 'live',
      capabilityScope: 'specialist-lite',
      enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
      now: () => new Date('2026-12-08T01:00:00.000Z'),
    }), null, 2)}\n`
    writeFileSync(assemblyPathExisting, liveConfigText, 'utf8')
    const beforeExisting = snapshotDatabaseState(dbPathExisting)

    await expect(createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w14',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
      databasePath: dbPathExisting,
      databaseSynchronous: 'NORMAL',
      dataGovernance: {
        runtimeDataDir: dirExistingLive,
        runtimeAssemblyPath: assemblyPathExisting,
        syncOnBoot: false,
      },
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })).rejects.toSatisfy((error: unknown) => (
      error instanceof WorldModeBootError
      && error.code === 'LIVE_ADMINISTRATOR_REQUIRED'
      && error.configuredWorldMode === 'live'
    ))

    expect(snapshotDatabaseState(dbPathExisting)).toEqual(beforeExisting)
    expect(readFileSync(assemblyPathExisting, 'utf8')).toBe(liveConfigText)
    expect(existsSync(catalogPathExisting)).toBe(false)

    // Case 3: Fresh empty DB (0 workspace rows) + live config -> LIVE_ADMINISTRATOR_REQUIRED, default workspace NOT installed!
    const dirEmptyLive = makeTempDir('clinmesh-live-empty-')
    const dbPathEmpty = join(dirEmptyLive, 'clinmesh.sqlite')
    const assemblyPathEmpty = join(dirEmptyLive, 'runtime-assembly.json')
    const catalogPathEmpty = join(dirEmptyLive, 'clinmesh-catalog.sqlite')
    {
      const db = openClinMeshDatabase({ databasePath: dbPathEmpty, busyTimeoutMs: 5_000 })
      try {
        applyMigrations(db)
      } finally {
        db.close()
      }
    }
    writeFileSync(assemblyPathEmpty, liveConfigText, 'utf8')
    const beforeEmpty = snapshotDatabaseState(dbPathEmpty)
    expect(beforeEmpty.tableCounts.workspace).toBe(0)

    await expect(createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w14',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
      databasePath: dbPathEmpty,
      databaseSynchronous: 'NORMAL',
      dataGovernance: {
        runtimeDataDir: dirEmptyLive,
        runtimeAssemblyPath: assemblyPathEmpty,
        syncOnBoot: false,
      },
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })).rejects.toSatisfy((error: unknown) => (
      error instanceof WorldModeBootError
      && error.code === 'LIVE_ADMINISTRATOR_REQUIRED'
      && error.databaseWorldModes.length === 0
    ))

    const afterEmpty = snapshotDatabaseState(dbPathEmpty)
    expect(afterEmpty).toEqual(beforeEmpty)
    expect(afterEmpty.tableCounts.workspace).toBe(0)
    expect(afterEmpty.tableCounts.workspace_actor).toBe(0)
    expect(afterEmpty.tableCounts.fhir_resource).toBe(0)
    expect(readFileSync(assemblyPathEmpty, 'utf8')).toBe(liveConfigText)
    expect(existsSync(catalogPathEmpty)).toBe(false)

    // Case 4: Valid live-init DB boots live x specialist-lite cleanly without demoPassword,
    // while still rejecting live x full-hospital and demoPassword fail-closed!
    const dirValidLive = makeTempDir('clinmesh-live-valid-boot-')
    const dbPathValid = join(dirValidLive, 'clinmesh.sqlite')
    await initializeLiveWorld({
      databasePath: dbPathValid,
      adminEmail: 'admin@live-w14.example',
      adminDisplayName: '真实世界管理员',
      adminPassword: 'liveadminpass12',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
    })

    await expect(createClinMeshRuntime({
      assembly: {
        capabilityScope: 'full-hospital',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
        worldMode: 'live',
      },
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w14',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
      databasePath: dbPathValid,
      dataGovernance: { syncOnBoot: false },
      migrationMode: 'verify',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      trustedOrigins: ['http://localhost'],
    })).rejects.toSatisfy((error: unknown) => (
      error instanceof WorldModeBootError && error.code === 'LIVE_FULL_HOSPITAL_NOT_ALLOWED'
    ))

    const liveRuntime = await createClinMeshRuntime({
      assembly: {
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
        worldMode: 'live',
      },
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w14',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
      databasePath: dbPathValid,
      dataGovernance: { syncOnBoot: false },
      migrationMode: 'verify',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      trustedOrigins: ['http://localhost'],
    })
    try {
      expect(liveRuntime.worldMode).toBe('live')
      expect(liveRuntime.businessClock.mode).toBe('wall')
      const cookie = await signIn(liveRuntime.app, 'admin@live-w14.example', 'liveadminpass12')
      expect(cookie).toContain('better-auth.session_token=')
    } finally {
      await liveRuntime.close()
    }
  })

  it('upgrades a historical v1 assembly file to v2 on boot, enforces PUT worldMode immutability, and serves profile & capabilities endpoints with strict RBAC and exact fields', async () => {
    const dir = makeTempDir('clinmesh-v2-http-')
    const dbPath = join(dir, 'clinmesh.sqlite')
    const assemblyPath = join(dir, 'runtime-assembly.json')

    // Seed a historical v1 profile before first boot.
    const initialEnabled = [...DEFAULT_ENABLED_MODULE_IDS, 'drg-cn', 'voice', 'fhir-interop']
    writeFileSync(
      assemblyPath,
      `${JSON.stringify({
        schemaVersion: 1,
        enabledModules: initialEnabled,
        activatedPacks: {
          hospitalConfig: 'cn-renhe-general@2026-12-01.r1',
        },
        updatedAt: '2026-12-01T08:00:00.000Z',
      }, null, 2)}\n`,
      'utf8',
    )

    const runtime = withTestPractitionerRoleClient(await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w14',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
      databasePath: dbPath,
      databaseSynchronous: 'NORMAL',
      dataGovernance: {
        runtimeDataDir: dir,
        runtimeAssemblyPath: assemblyPath,
        syncOnBoot: false,
      },
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      now: () => new Date('2026-12-08T02:00:00.000Z'),
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    }))

    try {
      // 1. Persisted assembly file on disk has been upgraded to v2 on boot.
      const diskAfterBoot = runtimeAssemblyProfileV2Schema.parse(
        JSON.parse(readFileSync(assemblyPath, 'utf8')) as unknown,
      )
      expect(diskAfterBoot.schemaVersion).toBe(2)
      expect(diskAfterBoot.worldMode).toBe('sandbox')
      expect(diskAfterBoot.capabilityScope).toBe('full-hospital')
      expect(diskAfterBoot.paymentGatePolicy).toBe('required')
      expect(Object.keys(diskAfterBoot.capabilityBindings)).toEqual([...CAPABILITY_PORT_KEYS])

      const adminCookie = await signIn(runtime.app, 'admin@demo.clinmesh.local')
      const doctorCookie = await signIn(runtime.app, 'doctor@demo.clinmesh.local')

      // 2. GET /api/assembly/v1/profile: unauth -> 401, non-admin -> 403, admin -> 200 with v2 + 11-item capabilityMatrix.
      const unauthProfileResp = await runtime.app.request('/api/assembly/v1/profile')
      expect(unauthProfileResp.status).toBe(401)

      const doctorProfileResp = await runtime.app.request('/api/assembly/v1/profile', {
        headers: { cookie: doctorCookie },
      })
      expect(doctorProfileResp.status).toBe(403)
      expect(await doctorProfileResp.json()).toMatchObject({
        error: { code: 'ROLE_NOT_ALLOWED' },
      })

      const adminProfileResp = await runtime.app.request('/api/assembly/v1/profile', {
        headers: { cookie: adminCookie },
      })
      expect(adminProfileResp.status).toBe(200)
      const adminProfile = await adminProfileResp.json() as {
        activeModules: string[]
        desiredProfile: {
          schemaVersion: number
          worldMode: string
          capabilityScope: string
          paymentGatePolicy: string
          capabilityBindings: Record<string, unknown>
        }
        capabilityMatrix: Array<{
          portKey: string
          provider: string
          accessLevel: string
          readOnly: boolean
          sourceLabelZh: string
        }>
      }
      expect(adminProfile.desiredProfile.schemaVersion).toBe(2)
      expect(adminProfile.desiredProfile.worldMode).toBe('sandbox')
      expect(adminProfile.desiredProfile.capabilityScope).toBe('full-hospital')
      expect(adminProfile.desiredProfile.paymentGatePolicy).toBe('required')
      expect(adminProfile.capabilityMatrix).toHaveLength(11)
      expect(adminProfile.capabilityMatrix.map(item => item.portKey)).toEqual([...CAPABILITY_PORT_KEYS])
      const kernelUnconnectedByDefault = new Set(['external-clinical-write', 'patient-channel'])
      for (const item of adminProfile.capabilityMatrix) {
        if (kernelUnconnectedByDefault.has(item.portKey)) {
          const isPatientChannel = item.portKey === 'patient-channel'
          expect(item).toEqual({
            portKey: item.portKey,
            provider: 'unconnected',
            configuredProvider: 'internal',
            accessLevel: 'L0.5-upload',
            readOnly: true,
            ...(isPatientChannel ? { outreachMode: 'manual-contact' } : {}),
            sourceLabelZh: isPatientChannel
              ? DEFAULT_UNCONNECTED_PATIENT_CHANNEL_SOURCE_LABEL_ZH
              : DEFAULT_UNCONNECTED_CAPABILITY_SOURCE_LABEL_ZH,
          })
        } else {
          expect(item).toEqual({
            portKey: item.portKey,
            provider: 'internal',
            accessLevel: 'full-internal',
            readOnly: false,
            sourceLabelZh: DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
          })
        }
      }

      // 3. GET /api/assembly/v1/capabilities: unauth -> 401, any staff (outpatient-doctor & admin) -> 200 with exact minimal fields.
      const unauthCapResp = await runtime.app.request('/api/assembly/v1/capabilities')
      expect(unauthCapResp.status).toBe(401)

      const doctorCapResp = await runtime.app.request('/api/assembly/v1/capabilities', {
        headers: { cookie: doctorCookie },
      })
      expect(doctorCapResp.status).toBe(200)
      const doctorCapRaw = await doctorCapResp.json() as Record<string, unknown>
      expect(Object.keys(doctorCapRaw).toSorted()).toEqual([
        'agentWriteApproval',
        'deploymentPolicy',
        'guidelineVerificationLevel',
        'items',
        'launchSignature',
        'plugins',
        'referenceDataLevel',
      ])
      const doctorCap = capabilityMatrixResponseSchema.parse(doctorCapRaw)
      expect(doctorCap.referenceDataLevel).toBe('fixture')
      expect(doctorCap.guidelineVerificationLevel).toBe('unavailable')
      expect(doctorCap.items).toHaveLength(11)
      expect(doctorCap.items.map(item => item.portKey)).toEqual([...CAPABILITY_PORT_KEYS])
      expect(doctorCap.plugins.length).toBeGreaterThanOrEqual(5)
      expect(doctorCap.deploymentPolicy).toHaveLength(8)
      expect(doctorCap.launchSignature).toBe('disabled')
      for (const item of doctorCap.items) {
        if (kernelUnconnectedByDefault.has(item.portKey)) {
          const isPatientChannel = item.portKey === 'patient-channel'
          expect(Object.keys(item).toSorted()).toEqual(
            isPatientChannel
              ? ['accessLevel', 'configuredProvider', 'outreachMode', 'portKey', 'provider', 'readOnly', 'sourceLabelZh']
              : ['accessLevel', 'configuredProvider', 'portKey', 'provider', 'readOnly', 'sourceLabelZh'],
          )
          expect(item.provider).toBe('unconnected')
          expect(item.configuredProvider).toBe('internal')
          expect(item.accessLevel).toBe('L0.5-upload')
          expect(item.readOnly).toBe(true)
          expect(item.sourceLabelZh).toBe(
            isPatientChannel
              ? DEFAULT_UNCONNECTED_PATIENT_CHANNEL_SOURCE_LABEL_ZH
              : DEFAULT_UNCONNECTED_CAPABILITY_SOURCE_LABEL_ZH,
          )
          if (isPatientChannel) expect(item.outreachMode).toBe('manual-contact')
        } else {
          expect(Object.keys(item).toSorted()).toEqual([
            'accessLevel',
            'portKey',
            'provider',
            'readOnly',
            'sourceLabelZh',
          ])
          expect(item.provider).toBe('internal')
          expect(item.accessLevel).toBe('full-internal')
          expect(item.readOnly).toBe(false)
          expect(item.sourceLabelZh).toBe(DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH)
        }
      }

      const adminCapResp = await runtime.app.request('/api/assembly/v1/capabilities', {
        headers: { cookie: adminCookie },
      })
      expect(adminCapResp.status).toBe(200)
      expect(await adminCapResp.json()).toEqual(doctorCap)

      // 4. PUT /api/assembly/v1/profile rejects worldMode mutation (409 WORLD_MODE_IMMUTABLE) and invalid values (400).
      const beforePutDisk = readFileSync(assemblyPath, 'utf8')
      const mutateWorldResp = await runtime.app.request('/api/assembly/v1/profile', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          worldMode: 'live',
          enabledModules: adminProfile.activeModules,
        }),
      })
      expect(mutateWorldResp.status).toBe(409)
      expect(await mutateWorldResp.json()).toMatchObject({
        error: {
          code: 'WORLD_MODE_IMMUTABLE',
          details: {
            currentWorldMode: 'sandbox',
            requestedWorldMode: 'live',
          },
        },
      })
      expect(readFileSync(assemblyPath, 'utf8')).toBe(beforePutDisk)

      const invalidWorldResp = await runtime.app.request('/api/assembly/v1/profile', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          worldMode: 'invalid-world',
          enabledModules: adminProfile.activeModules,
        }),
      })
      expect(invalidWorldResp.status).toBe(400)
      expect(readFileSync(assemblyPath, 'utf8')).toBe(beforePutDisk)

      // Keeping worldMode unchanged ('sandbox') while toggling an optional module succeeds and persists v2.
      const validPutResp = await runtime.app.request('/api/assembly/v1/profile', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          worldMode: 'sandbox',
          enabledModules: [...adminProfile.activeModules, 'lakehouse'],
        }),
      })
      expect(validPutResp.status).toBe(200)
      const validPutBody = await validPutResp.json() as {
        requiresRestart: boolean
        profile: { schemaVersion: number; worldMode: string; enabledModules: string[] }
      }
      expect(validPutBody.requiresRestart).toBe(true)
      expect(validPutBody.profile.schemaVersion).toBe(2)
      expect(validPutBody.profile.worldMode).toBe('sandbox')
      expect(validPutBody.profile.enabledModules).toContain('lakehouse')
    } finally {
      await runtime.close()
    }
  })

  it('rejects nonexistent DB with live config, malformed assembly file, and pre-0135 DB with live config BEFORE open/migration with identical physical file hashes', async () => {
    const liveConfigText = `${JSON.stringify(createDefaultRuntimeAssemblyProfile({
      worldMode: 'live',
      capabilityScope: 'specialist-lite',
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS],
      now: () => new Date('2026-12-08T02:00:00.000Z'),
    }), null, 2)}\n`

    // 1. Brand-new nonexistent DB path + migrationMode: 'apply' + worldMode: 'live' -> SQLite file is NEVER created!
    const dirNewDb = makeTempDir('clinmesh-live-nonexistent-db-')
    const newDbPath = join(dirNewDb, 'clinmesh.sqlite')
    const newAssemblyPath = join(dirNewDb, 'runtime-assembly.json')
    const newCatalogPath = join(dirNewDb, 'clinmesh-catalog.sqlite')
    writeFileSync(newAssemblyPath, liveConfigText, 'utf8')
    const assemblyFpBefore = fileFingerprint(newAssemblyPath)
    expect(existsSync(newDbPath)).toBe(false)

    await expect(createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w14',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
      databasePath: newDbPath,
      databaseSynchronous: 'NORMAL',
      dataGovernance: {
        runtimeDataDir: dirNewDb,
        runtimeAssemblyPath: newAssemblyPath,
        syncOnBoot: false,
      },
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })).rejects.toSatisfy((error: unknown) => (
      error instanceof WorldModeBootError
      && error.code === 'LIVE_ADMINISTRATOR_REQUIRED'
      && error.databaseWorldModes.length === 0
    ))

    expect(existsSync(newDbPath)).toBe(false)
    expect(existsSync(newCatalogPath)).toBe(false)
    expect(fileFingerprint(newAssemblyPath)).toEqual(assemblyFpBefore)

    // 1b. In-memory DB (`:memory:` and `file::memory:?cache=shared`) + migrationMode: 'apply' + live config -> rejected before DB open.
    for (const memPath of [':memory:', 'file::memory:?cache=shared'] as const) {
      await expect(createClinMeshRuntime({
        authBaseUrl: 'http://localhost',
        authSecret: 'test-auth-secret-32-bytes-minimum-w14',
        cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
        databasePath: memPath,
        dataGovernance: {
          runtimeDataDir: dirNewDb,
          runtimeAssemblyPath: newAssemblyPath,
          syncOnBoot: false,
        },
        migrationMode: 'apply',
        passwordHasher: FAST_TEST_PASSWORD_HASHER,
        skipStartupExamVerification: true,
        trustedOrigins: ['http://localhost'],
      })).rejects.toSatisfy((error: unknown) => (
        error instanceof WorldModeBootError && error.code === 'LIVE_ADMINISTRATOR_REQUIRED'
      ))

      await expect(createClinMeshRuntime({
        authBaseUrl: 'http://localhost',
        authSecret: 'test-auth-secret-32-bytes-minimum-w14',
        cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
        databasePath: memPath,
        dataGovernance: {
          runtimeDataDir: dirNewDb,
          runtimeAssemblyPath: newAssemblyPath,
          syncOnBoot: false,
        },
        demoPassword: TEST_PASSWORD,
        migrationMode: 'apply',
        passwordHasher: FAST_TEST_PASSWORD_HASHER,
        skipStartupExamVerification: true,
        trustedOrigins: ['http://localhost'],
      })).rejects.toSatisfy((error: unknown) => (
        error instanceof WorldModeBootError && error.code === 'LIVE_DEMO_PASSWORD_FORBIDDEN'
      ))
    }

    // 2. Malformed runtime-assembly.json + migrationMode: 'apply' -> fails BEFORE opening/creating DB!
    const dirMalformed = makeTempDir('clinmesh-malformed-assembly-')
    const malformedDbPath = join(dirMalformed, 'clinmesh.sqlite')
    const malformedAssemblyPath = join(dirMalformed, 'runtime-assembly.json')
    writeFileSync(malformedAssemblyPath, '{ not valid json', 'utf8')
    const malformedFpBefore = fileFingerprint(malformedAssemblyPath)

    await expect(createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w14',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
      databasePath: malformedDbPath,
      dataGovernance: {
        runtimeDataDir: dirMalformed,
        runtimeAssemblyPath: malformedAssemblyPath,
        syncOnBoot: false,
      },
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })).rejects.toThrow(SyntaxError)

    expect(existsSync(malformedDbPath)).toBe(false)
    expect(fileFingerprint(malformedAssemblyPath)).toEqual(malformedFpBefore)

    // 3. Existing pre-0135 DB + migrationMode: 'apply' + worldMode: 'live' -> rejects WORLD_MODE_MISMATCH BEFORE 0135 applies,
    //    leaving BOTH the physical SQLite file bytes/mtime AND runtime-assembly.json bytes/mtime 100% identical!
    const dirPre0135 = makeTempDir('clinmesh-pre-0135-world-mismatch-')
    const pre0135DbPath = join(dirPre0135, 'clinmesh.sqlite')
    const pre0135AssemblyPath = join(dirPre0135, 'runtime-assembly.json')
    const pre0135CatalogPath = join(dirPre0135, 'clinmesh-catalog.sqlite')
    const preMigrationDir = join(dirPre0135, 'pre-0135-migrations')
    mkdirSync(preMigrationDir)
    const drizzleDir = fileURLToPath(new URL('../drizzle', import.meta.url))
    for (const file of readdirSync(drizzleDir).filter(f => /^\d{4}_[a-z0-9-]+\.sql$/.test(f) && f < '0135_workspace-world-mode.sql')) {
      copyFileSync(join(drizzleDir, file), join(preMigrationDir, file))
    }
    {
      const legacyDb = openClinMeshDatabase({ databasePath: pre0135DbPath, busyTimeoutMs: 5_000 })
      try {
        applyMigrations(legacyDb, preMigrationDir)
        new WorkspaceRepository(legacyDb).install({
          createdAt: '2026-12-08T01:00:00.000Z',
          epoch: 'epoch-1',
          scenarioId: 'pre-0135-legacy',
          scenarioRunId: 'run-1',
          workspaceId: 'ws-legacy-pre-0135',
          workspaceName: '旧库空间',
        })
      } finally {
        legacyDb.close()
      }
    }
    writeFileSync(pre0135AssemblyPath, liveConfigText, 'utf8')
    const pre0135DirBefore = snapshotDirectoryFiles(dirPre0135)
    expect(Object.keys(pre0135DirBefore)).toEqual(['clinmesh.sqlite', 'runtime-assembly.json'])
    const pre0135DbFpBefore = fileFingerprint(pre0135DbPath)
    const pre0135AssemblyFpBefore = fileFingerprint(pre0135AssemblyPath)

    await expect(createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w14',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
      databasePath: pre0135DbPath,
      dataGovernance: {
        runtimeDataDir: dirPre0135,
        runtimeAssemblyPath: pre0135AssemblyPath,
        syncOnBoot: false,
      },
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })).rejects.toSatisfy((error: unknown) => (
      error instanceof WorldModeBootError
      && error.code === 'WORLD_MODE_MISMATCH'
      && error.configuredWorldMode === 'live'
      && error.databaseWorldModes.length === 1
      && error.databaseWorldModes[0]?.workspaceId === 'ws-legacy-pre-0135'
      && error.databaseWorldModes[0]?.worldMode === 'sandbox'
    ))

    // Exact directory entries (zero -wal/-shm sidecars created) and physical file bytes/mtimeMs MUST be identical.
    expect(snapshotDirectoryFiles(dirPre0135)).toEqual(pre0135DirBefore)
    expect(existsSync(`${pre0135DbPath}-wal`)).toBe(false)
    expect(existsSync(`${pre0135DbPath}-shm`)).toBe(false)
    expect(fileFingerprint(pre0135DbPath)).toEqual(pre0135DbFpBefore)
    expect(fileFingerprint(pre0135AssemblyPath)).toEqual(pre0135AssemblyFpBefore)
    expect(existsSync(pre0135CatalogPath)).toBe(false)
    {
      const verifyDb = openClinMeshDatabase({ databasePath: pre0135DbPath, busyTimeoutMs: 5_000 })
      try {
        const applied0135 = verifyDb.driver.prepare(
          "SELECT 1 FROM schema_migration WHERE migration_id = '0135_workspace-world-mode.sql'",
        ).get()
        expect(applied0135).toBeUndefined()
      } finally {
        verifyDb.close()
      }
    }

    // 4. Uncheckpointed committed WAL frames (live workspace row present ONLY in -wal, both with live writer
    //    and crash-leftover -wal without -shm) are still detected by pre-boot check with ZERO mutations in the DB directory.
    const dirUncheckpointedWal = makeTempDir('clinmesh-uncheckpointed-wal-')
    const walDbPath = join(dirUncheckpointedWal, 'clinmesh.sqlite')
    const walAssemblyPath = join(dirUncheckpointedWal, 'runtime-assembly.json')
    const crashDir = makeTempDir('clinmesh-crash-wal-only-')
    const crashDbPath = join(crashDir, 'clinmesh.sqlite')
    const crashAssemblyPath = join(crashDir, 'runtime-assembly.json')
    const sandboxConfigText = `${JSON.stringify(createDefaultRuntimeAssemblyProfile({
      worldMode: 'sandbox',
      capabilityScope: 'full-hospital',
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS],
      now: () => new Date('2026-12-08T02:00:00.000Z'),
    }), null, 2)}\n`
    writeFileSync(walAssemblyPath, sandboxConfigText, 'utf8')
    writeFileSync(crashAssemblyPath, sandboxConfigText, 'utf8')

    const writerDb = openClinMeshDatabase({ databasePath: walDbPath, busyTimeoutMs: 5_000 })
    try {
      applyMigrations(writerDb)
      writerDb.driver.pragma('wal_autocheckpoint = 0')
      writerDb.driver.pragma('wal_checkpoint(TRUNCATE)')
      writerDb.driver.prepare(`
        INSERT INTO workspace (workspace_id, name, active_epoch, created_at, world_mode)
        VALUES ('ws-wal-live-only', '未检查点 WAL 真实世界', NULL, '2026-12-08T02:00:00.000Z', 'live')
      `).run()
      expect(existsSync(`${walDbPath}-wal`)).toBe(true)
      expect(statSync(`${walDbPath}-wal`).size).toBeGreaterThan(0)

      // Snapshot a crash-leftover DB + -wal (explicitly WITHOUT -shm) before closing writer.
      copyFileSync(walDbPath, crashDbPath)
      copyFileSync(`${walDbPath}-wal`, `${crashDbPath}-wal`)

      const walDirBefore = snapshotDirectoryFiles(dirUncheckpointedWal)
      const tmpPreflightBeforeWal = new Set(
        readdirSync(tmpdir()).filter(name => name.includes('clinmesh-world-preflight-')),
      )
      await expect(createClinMeshRuntime({
        authBaseUrl: 'http://localhost',
        authSecret: 'test-auth-secret-32-bytes-minimum-w14',
        cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
        databasePath: walDbPath,
        dataGovernance: {
          runtimeDataDir: dirUncheckpointedWal,
          runtimeAssemblyPath: walAssemblyPath,
          syncOnBoot: false,
        },
        demoPassword: TEST_PASSWORD,
        migrationMode: 'apply',
        passwordHasher: FAST_TEST_PASSWORD_HASHER,
        skipStartupExamVerification: true,
        trustedOrigins: ['http://localhost'],
      })).rejects.toSatisfy((error: unknown) => (
        error instanceof WorldModeBootError
        && error.code === 'WORLD_MODE_MISMATCH'
        && error.configuredWorldMode === 'sandbox'
        && error.databaseWorldModes.length === 1
        && error.databaseWorldModes[0]?.workspaceId === 'ws-wal-live-only'
        && error.databaseWorldModes[0]?.worldMode === 'live'
      ))
      expect(snapshotDirectoryFiles(dirUncheckpointedWal)).toEqual(walDirBefore)
      expect(
        readdirSync(dirUncheckpointedWal).filter(name => name.startsWith(WORLD_PREFLIGHT_SNAPSHOT_DIR_PREFIX)),
      ).toEqual([])
      expect(
        readdirSync(tmpdir()).filter(name => name.includes('clinmesh-world-preflight-') && !tmpPreflightBeforeWal.has(name)),
      ).toEqual([])
    } finally {
      writerDb.close()
    }

    const crashDirBefore = snapshotDirectoryFiles(crashDir)
    const crashDirStatBefore = statSync(crashDir, { bigint: true })
    const tmpPreflightBeforeCrash = new Set(
      readdirSync(tmpdir()).filter(name => name.includes('clinmesh-world-preflight-')),
    )
    expect(Object.keys(crashDirBefore)).toEqual([
      'clinmesh.sqlite',
      'clinmesh.sqlite-wal',
      'runtime-assembly.json',
    ])
    await expect(createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w14',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
      databasePath: crashDbPath,
      dataGovernance: {
        runtimeDataDir: crashDir,
        runtimeAssemblyPath: crashAssemblyPath,
        syncOnBoot: false,
      },
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })).rejects.toSatisfy((error: unknown) => (
      error instanceof WorldModeBootError
      && error.code === 'WORLD_MODE_MISMATCH'
      && error.configuredWorldMode === 'sandbox'
      && error.databaseWorldModes.length === 1
      && error.databaseWorldModes[0]?.workspaceId === 'ws-wal-live-only'
      && error.databaseWorldModes[0]?.worldMode === 'live'
    ))
    expect(snapshotDirectoryFiles(crashDir)).toEqual(crashDirBefore)
    expect(statSync(crashDir, { bigint: true }).mtimeNs).toBe(crashDirStatBefore.mtimeNs)
    expect(existsSync(`${crashDbPath}-shm`)).toBe(false)
    expect(
      readdirSync(crashDir).filter(name => name.startsWith(WORLD_PREFLIGHT_SNAPSHOT_DIR_PREFIX)),
    ).toEqual([])
    expect(
      readdirSync(tmpdir()).filter(name => name.includes('clinmesh-world-preflight-') && !tmpPreflightBeforeCrash.has(name)),
    ).toEqual([])

    // 4b. A 0-byte `-wal` sidecar (e.g. left after `wal_checkpoint(TRUNCATE)`) still hits the O(1) `immutable=1` fast path
    //     with ZERO directory `mtimeNs` change and zero snapshot directories created.
    const zeroWalDir = makeTempDir('clinmesh-zero-byte-wal-')
    const zeroWalDbPath = join(zeroWalDir, 'clinmesh.sqlite')
    const zeroWalAssemblyPath = join(zeroWalDir, 'runtime-assembly.json')
    {
      const db = openClinMeshDatabase({ databasePath: zeroWalDbPath, busyTimeoutMs: 5_000 })
      try {
        applyMigrations(db)
        new WorkspaceRepository(db).install({
          createdAt: '2026-12-08T02:00:00.000Z',
          epoch: 'epoch-1',
          scenarioId: 'zero-wal-fast-path',
          scenarioRunId: 'run-1',
          workspaceId: 'ws-zero-wal-sandbox',
          workspaceName: '零字节 WAL 快路径工作区',
        })
        db.driver.pragma('wal_checkpoint(TRUNCATE)')
      } finally {
        db.close()
      }
    }
    writeFileSync(`${zeroWalDbPath}-wal`, Buffer.alloc(0))
    expect(statSync(`${zeroWalDbPath}-wal`).size).toBe(0)
    writeFileSync(zeroWalAssemblyPath, liveConfigText, 'utf8')
    const zeroWalDirStatBefore = statSync(zeroWalDir, { bigint: true })
    const zeroWalFilesBefore = snapshotDirectoryFiles(zeroWalDir)
    await expect(createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w14',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
      databasePath: zeroWalDbPath,
      dataGovernance: {
        runtimeDataDir: zeroWalDir,
        runtimeAssemblyPath: zeroWalAssemblyPath,
        syncOnBoot: false,
      },
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })).rejects.toSatisfy((error: unknown) => (
      error instanceof WorldModeBootError
      && error.code === 'WORLD_MODE_MISMATCH'
      && error.configuredWorldMode === 'live'
      && error.databaseWorldModes.length === 1
      && error.databaseWorldModes[0]?.workspaceId === 'ws-zero-wal-sandbox'
      && error.databaseWorldModes[0]?.worldMode === 'sandbox'
    ))
    expect(snapshotDirectoryFiles(zeroWalDir)).toEqual(zeroWalFilesBefore)
    expect(statSync(zeroWalDir, { bigint: true }).mtimeNs).toBe(zeroWalDirStatBefore.mtimeNs)
    expect(existsSync(`${zeroWalDbPath}-shm`)).toBe(false)

    // 5. Stale `.clinmesh-world-preflight-*` sibling dirs (legacy format + dead PID) are UNTOUCHED on a rejected boot
    //    and SWEPT on a valid boot, while alive-PID preflight dirs and unrelated sibling dirs stay intact!
    const staleDir = makeTempDir('clinmesh-stale-preflight-')
    const staleDbPath = join(staleDir, 'clinmesh.sqlite')
    const staleAssemblyPath = join(staleDir, 'runtime-assembly.json')
    const deadChild = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' })
    expect(deadChild.status).toBe(0)
    expect(deadChild.pid).toBeTypeOf('number')
    const staleLegacySnapshotDir = join(staleDir, `${WORLD_PREFLIGHT_SNAPSHOT_DIR_PREFIX}leftover-sigkill`)
    const staleDeadPidSnapshotDir = join(staleDir, `${WORLD_PREFLIGHT_SNAPSHOT_DIR_PREFIX}${deadChild.pid}-crashed`)
    const alivePidSnapshotDir = join(staleDir, `${WORLD_PREFLIGHT_SNAPSHOT_DIR_PREFIX}${process.pid}-active`)
    const unrelatedSiblingDir = join(staleDir, 'unrelated-sibling-dir')
    mkdirSync(staleLegacySnapshotDir, { mode: 0o700 })
    writeFileSync(join(staleLegacySnapshotDir, 'preflight.sqlite'), 'leftover-legacy', 'utf8')
    mkdirSync(staleDeadPidSnapshotDir, { mode: 0o700 })
    writeFileSync(join(staleDeadPidSnapshotDir, 'preflight.sqlite'), 'leftover-dead-pid', 'utf8')
    mkdirSync(alivePidSnapshotDir, { mode: 0o700 })
    writeFileSync(join(alivePidSnapshotDir, 'preflight.sqlite'), 'active-peer-snapshot', 'utf8')
    mkdirSync(unrelatedSiblingDir)
    writeFileSync(join(unrelatedSiblingDir, 'keep.txt'), 'keep', 'utf8')
    {
      const db = openClinMeshDatabase({ databasePath: staleDbPath, busyTimeoutMs: 5_000 })
      try {
        applyMigrations(db)
        new WorkspaceRepository(db).install({
          createdAt: '2026-12-08T02:00:00.000Z',
          epoch: 'epoch-1',
          scenarioId: 'stale-sweep-test',
          scenarioRunId: 'run-1',
          workspaceId: 'ws-stale-sandbox',
          workspaceName: '残留清扫测试空间',
        })
      } finally {
        db.close()
      }
    }
    // Rejected boot (live profile against sandbox DB): all preflight dirs MUST stay untouched (zero-write guarantee!)
    writeFileSync(staleAssemblyPath, liveConfigText, 'utf8')
    const staleDirStatBeforeReject = statSync(staleDir, { bigint: true })
    await expect(createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w14',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
      databasePath: staleDbPath,
      dataGovernance: {
        runtimeDataDir: staleDir,
        runtimeAssemblyPath: staleAssemblyPath,
        syncOnBoot: false,
      },
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })).rejects.toSatisfy((error: unknown) => (
      error instanceof WorldModeBootError && error.code === 'WORLD_MODE_MISMATCH'
    ))
    expect(existsSync(staleLegacySnapshotDir)).toBe(true)
    expect(existsSync(staleDeadPidSnapshotDir)).toBe(true)
    expect(existsSync(alivePidSnapshotDir)).toBe(true)
    expect(existsSync(unrelatedSiblingDir)).toBe(true)
    expect(statSync(staleDir, { bigint: true }).mtimeNs).toBe(staleDirStatBeforeReject.mtimeNs)

    // Valid boot (sandbox profile): legacy-format and dead-PID preflight dirs are swept,
    // while alive-PID preflight dir and unrelated sibling dir remain untouched.
    writeFileSync(staleAssemblyPath, sandboxConfigText, 'utf8')
    const validBootRuntime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w14',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
      databasePath: staleDbPath,
      databaseSynchronous: 'NORMAL',
      dataGovernance: {
        runtimeDataDir: staleDir,
        runtimeAssemblyPath: staleAssemblyPath,
        syncOnBoot: false,
      },
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })
    try {
      expect(existsSync(staleLegacySnapshotDir)).toBe(false)
      expect(existsSync(staleDeadPidSnapshotDir)).toBe(false)
      expect(existsSync(alivePidSnapshotDir)).toBe(true)
      expect(readFileSync(join(alivePidSnapshotDir, 'preflight.sqlite'), 'utf8')).toBe('active-peer-snapshot')
      expect(existsSync(unrelatedSiblingDir)).toBe(true)
      expect(readFileSync(join(unrelatedSiblingDir, 'keep.txt'), 'utf8')).toBe('keep')
    } finally {
      await validBootRuntime.close()
    }
  })

  it('preserves non-default v2 fields on PUT (including missing-file fallback), anchors immutability to booted worldMode, rejects disallowed keys, and rejects Agent/malformed Bearer on /capabilities', async () => {
    const dir = makeTempDir('clinmesh-v2-hardening-')
    const dbPath = join(dir, 'clinmesh.sqlite')
    const assemblyPath = join(dir, 'runtime-assembly.json')

    const customBindings = {
      ...createDefaultInternalCapabilityBindings(),
      'staff-identity': {
        provider: 'external-adapter' as const,
        accessLevel: 'L2-context-launch' as const,
        sourceLabelZh: '院内 SSO 认证',
      },
      'medication-list': {
        provider: 'unconnected' as const,
        accessLevel: 'L1-readonly' as const,
        sourceLabelZh: '未接院内药房',
      },
    }
    const seededV2 = createDefaultRuntimeAssemblyProfile({
      worldMode: 'sandbox',
      capabilityScope: 'specialist-lite',
      paymentGatePolicy: 'external',
      capabilityBindings: customBindings,
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'drg-cn', 'voice', 'fhir-interop'],
      activatedPacks: {
        hospitalConfig: 'cn-renhe-general@2026-12-01.r1',
      },
      now: () => new Date('2026-12-08T02:00:00.000Z'),
    })
    writeFileSync(assemblyPath, `${JSON.stringify(seededV2, null, 2)}\n`, 'utf8')

    const runtime = withTestPractitionerRoleClient(await createClinMeshServerRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w14',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
      databasePath: dbPath,
      databaseSynchronous: 'NORMAL',
      dataGovernance: {
        runtimeDataDir: dir,
        runtimeAssemblyPath: assemblyPath,
        syncOnBoot: false,
      },
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      now: () => new Date('2026-12-08T02:10:00.000Z'),
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    }))

    try {
      const adminCookie = await signIn(runtime.app, 'admin@demo.clinmesh.local')
      const activeModules = [...runtime.moduleHost.bootedModules]

      // 1. Disallowed v2 keys in PUT /api/assembly/v1/profile are rejected with 400 INVALID_INPUT.
      for (const extraPayload of [
        { enabledModules: activeModules, capabilityScope: 'full-hospital' },
        { enabledModules: activeModules, paymentGatePolicy: 'waived' },
        { enabledModules: activeModules, capabilityBindings: {} },
      ]) {
        const resp = await runtime.app.request('/api/assembly/v1/profile', {
          method: 'PUT',
          headers: {
            'content-type': 'application/json',
            cookie: adminCookie,
            origin: 'http://localhost',
          },
          body: JSON.stringify(extraPayload),
        })
        expect(resp.status).toBe(400)
        expect(await resp.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } })
      }

      // 2. Valid PUT preserves non-default v2 fields (`specialist-lite`, `external`, custom `capabilityBindings`).
      const putPreserveResp = await runtime.app.request('/api/assembly/v1/profile', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          enabledModules: [...activeModules, 'lakehouse'],
        }),
      })
      expect(putPreserveResp.status).toBe(200)
      const putPreserveBody = await putPreserveResp.json() as {
        profile: {
          schemaVersion: number
          worldMode: string
          capabilityScope: string
          paymentGatePolicy: string
          capabilityBindings: Record<string, unknown>
        }
      }
      expect(putPreserveBody.profile).toMatchObject({
        schemaVersion: 2,
        worldMode: 'sandbox',
        capabilityScope: 'specialist-lite',
        paymentGatePolicy: 'external',
        capabilityBindings: customBindings,
      })

      // 3. If the profile file disappears at runtime, GET and PUT fall back to `#activeBootProfile` preserving non-default v2 fields & activatedPacks.
      rmSync(assemblyPath, { force: true })
      const getMissingResp = await runtime.app.request('/api/assembly/v1/profile', {
        headers: { cookie: adminCookie },
      })
      expect(getMissingResp.status).toBe(200)
      const getMissingBody = await getMissingResp.json() as {
        desiredProfile: {
          capabilityScope: string
          paymentGatePolicy: string
          capabilityBindings: Record<string, unknown>
          activatedPacks: Record<string, unknown>
        }
      }
      expect(getMissingBody.desiredProfile).toMatchObject({
        capabilityScope: 'specialist-lite',
        paymentGatePolicy: 'external',
        capabilityBindings: customBindings,
        activatedPacks: { hospitalConfig: 'cn-renhe-general@2026-12-01.r1' },
      })

      const putAfterMissingResp = await runtime.app.request('/api/assembly/v1/profile', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          enabledModules: activeModules,
        }),
      })
      expect(putAfterMissingResp.status).toBe(200)
      expect(await putAfterMissingResp.json()).toMatchObject({
        profile: {
          worldMode: 'sandbox',
          capabilityScope: 'specialist-lite',
          paymentGatePolicy: 'external',
          capabilityBindings: customBindings,
          activatedPacks: { hospitalConfig: 'cn-renhe-general@2026-12-01.r1' },
        },
      })

      // 4. Even if disk file is externally tampered to `worldMode: 'live'`, PUT anchors immutability to booted `#activeBootProfile.worldMode` and rejects with 409 WORLD_MODE_IMMUTABLE.
      const tamperedDisk = runtimeAssemblyProfileV2Schema.parse({
        ...seededV2,
        worldMode: 'live',
      })
      writeFileSync(assemblyPath, `${JSON.stringify(tamperedDisk, null, 2)}\n`, 'utf8')
      const putTamperedResp = await runtime.app.request('/api/assembly/v1/profile', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          enabledModules: activeModules,
        }),
      })
      expect(putTamperedResp.status).toBe(409)
      expect(await putTamperedResp.json()).toMatchObject({
        error: {
          code: 'WORLD_MODE_IMMUTABLE',
          details: {
            currentWorldMode: 'sandbox',
            persistedWorldMode: 'live',
          },
        },
      })

      // 5. GET /api/assembly/v1/capabilities rejects Agent Bearer tokens (403) and malformed Bearer headers (401).
      const malformedBearerResp = await runtime.app.request('/api/assembly/v1/capabilities', {
        headers: { authorization: 'Bearer invalid-malformed-token' },
      })
      expect(malformedBearerResp.status).toBe(401)

      const malformedSchemeResp = await runtime.app.request('/api/assembly/v1/capabilities', {
        headers: { authorization: 'Basic dXNlcjpwYXNz' },
      })
      expect(malformedSchemeResp.status).toBe(401)

      const clientResp = await runtime.app.request('/api/agent/v1/clients', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          'idempotency-key': 'w1-4-agent-cap-client',
          origin: 'http://localhost',
        },
        body: JSON.stringify({ name: 'Capabilities Boundary Test Agent' }),
      })
      expect(clientResp.status).toBe(200)
      const client = agentClientSchema.parse(await clientResp.json())

      const grantResp = await runtime.app.request('/api/agent/v1/grants', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          'idempotency-key': 'w1-4-agent-cap-grant',
          origin: 'http://localhost',
        },
        body: JSON.stringify({
          agentClientId: client.agentClientId,
          operationIds: ['doctor.case.get'],
          practitionerRoleId: 'practitioner-role-outpatient-doctor',
          ttlSeconds: 3_600,
        }),
      })
      expect(grantResp.status).toBe(200)
      const grant = agentCapabilityGrantSchema.parse(await grantResp.json())

      const agentCapResp = await runtime.app.request('/api/assembly/v1/capabilities', {
        headers: { authorization: `Bearer ${grant.token}` },
      })
      expect(agentCapResp.status).toBe(403)
      expect(await agentCapResp.json()).toMatchObject({
        error: { code: 'OPERATION_NOT_ALLOWED' },
      })
    } finally {
      await runtime.close()
    }
  })

  it('rejects contradictory slice preset + worldMode / capabilityScope and preset-vs-persisted-profile worldMode mismatches BEFORE opening DB', async () => {
    const dir = makeTempDir('clinmesh-preset-mismatch-')
    const untouchedDb = join(dir, 'never-opened.sqlite')

    // 1. Slice preset: 'p-01' (live) + explicit worldMode: 'sandbox' -> WORLD_MODE_MISMATCH before DB open
    await expect(createClinMeshRuntime({
      assembly: {
        preset: 'p-01',
        worldMode: 'sandbox',
        capabilityScope: 'specialist-lite',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
      },
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w14',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
      databasePath: untouchedDb,
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })).rejects.toSatisfy((error: unknown) => (
      error instanceof WorldModeBootError && error.code === 'WORLD_MODE_MISMATCH'
    ))
    expect(existsSync(untouchedDb)).toBe(false)

    // 2. Slice preset: 'specialist-lite' + capabilityScope: 'full-hospital' -> PRESET_CAPABILITY_SCOPE_MISMATCH before DB open
    await expect(createClinMeshRuntime({
      assembly: {
        preset: 'specialist-lite',
        worldMode: 'sandbox',
        capabilityScope: 'full-hospital',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
      },
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w14',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
      databasePath: untouchedDb,
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })).rejects.toThrow(/PRESET_CAPABILITY_SCOPE_MISMATCH/)
    expect(existsSync(untouchedDb)).toBe(false)

    // 3. Slice preset: 'p-01' (omitting explicit worldMode) over persisted sandbox profile -> WORLD_MODE_MISMATCH before DB open
    const sandboxAssemblyPath = join(dir, 'sandbox-profile.json')
    writeFileSync(sandboxAssemblyPath, `${JSON.stringify(createDefaultRuntimeAssemblyProfile({
      preset: 'full-hospital',
      now: () => new Date('2026-12-08T02:00:00.000Z'),
    }), null, 2)}\n`, 'utf8')
    await expect(createClinMeshRuntime({
      assembly: {
        preset: 'p-01',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
      },
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w14',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
      databasePath: untouchedDb,
      dataGovernance: { runtimeAssemblyPath: sandboxAssemblyPath, syncOnBoot: false },
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })).rejects.toSatisfy((error: unknown) => (
      error instanceof WorldModeBootError
      && error.code === 'WORLD_MODE_MISMATCH'
      && error.configuredWorldMode === 'live'
    ))
    expect(existsSync(untouchedDb)).toBe(false)
  })

  it('projects actual post-link port bindings in /api/assembly/v1/capabilities for missing vs injected external-adapter implementations', async () => {
    const dir = makeTempDir('clinmesh-actual-port-bindings-')
    const runtime = await createClinMeshRuntime({
      assembly: {
        capabilityScope: 'specialist-lite',
        worldMode: 'sandbox',
        enabledModules: [
          'identity',
          'hospital-catalog',
          'data-governance',
          'clinical-evidence',
          'cds',
          'outpatient',
        ],
        capabilityBindings: {
          ...createDefaultInternalCapabilityBindings(),
          // 声明为 external-adapter 但运行时未注入实现 -> 实际应投影为 unconnected（保留 configuredProvider: 'external-adapter'）
          'diagnostic-report-feed': {
            provider: 'external-adapter',
            accessLevel: 'L1-readonly',
            sourceLabelZh: '院内 LIS 报告源',
          },
          // 声明为 external-adapter 且运行时真实注入了外部适配器 -> 实际应投影为 external-adapter
          'medication-list': {
            provider: 'external-adapter',
            accessLevel: 'L1-readonly',
            sourceLabelZh: '院内药房在用药目录',
          },
        },
        externalPorts: [{
          token: MEDICATION_LIST_PORT,
          providerModuleId: 'external',
          implementation: {
            portKey: 'medication-list',
            provider: 'external-adapter',
            async queryActiveMedications() {
              return {
                status: 'ready' as const,
                provider: 'external-adapter' as const,
                data: { medications: [], retrievedAt: '2026-12-08T02:00:00.000Z' },
              }
            },
          },
        }],
      },
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-32-bytes-minimum-w14',
      cursorSecret: 'test-cursor-secret-32-bytes-minimum-w14',
      databasePath: join(dir, 'slice.sqlite'),
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })

    try {
      const loginResp = await runtime.app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost' },
        body: JSON.stringify({ email: 'admin@demo.clinmesh.local', password: TEST_PASSWORD }),
      })
      expect(loginResp.status).toBe(200)
      const adminCookie = (loginResp.headers.get('set-cookie') ?? '').split(';')[0]!

      const capsResp = await runtime.app.request('/api/assembly/v1/capabilities', {
        headers: { cookie: adminCookie },
      })
      expect(capsResp.status).toBe(200)
      const caps = capabilityMatrixResponseSchema.parse(await capsResp.json())
      const byKey = new Map(caps.items.map(item => [item.portKey, item]))

      // 真实由内置模块注册的 3 个端口为 internal
      expect(byKey.get('staff-identity')?.provider).toBe('internal')
      expect(byKey.get('patient-encounter-feed')?.provider).toBe('internal')
      expect(byKey.get('external-evidence-source')?.provider).toBe('internal')

      // 默认内核占位端口必须如实报告 unconnected（严禁误报为 internal）
      expect(byKey.get('patient-channel')).toMatchObject({
        provider: 'unconnected',
        configuredProvider: 'internal',
        readOnly: true,
      })
      expect(byKey.get('external-clinical-write')).toMatchObject({
        provider: 'unconnected',
        configuredProvider: 'internal',
        readOnly: true,
      })

      // 配置为 external-adapter 但未注入实现 -> 如实报告 unconnected 并标出 configuredProvider
      expect(byKey.get('diagnostic-report-feed')).toMatchObject({
        provider: 'unconnected',
        configuredProvider: 'external-adapter',
        accessLevel: 'L0.5-upload',
        readOnly: true,
      })
      expect(byKey.get('diagnostic-report-feed')?.sourceLabelZh).toContain('未注入实现')

      // 配置为 external-adapter 且已注入实现 -> 如实报告 external-adapter
      expect(byKey.get('medication-list')).toEqual({
        portKey: 'medication-list',
        provider: 'external-adapter',
        accessLevel: 'L1-readonly',
        readOnly: true,
        sourceLabelZh: '院内药房在用药目录',
      })
    } finally {
      await runtime.close()
    }
  })

  it('performs strictly zero filesystem writes in server entry index.ts when live boot rejects a missing database inside a non-existent directory', () => {
    const dir = makeTempDir('clinmesh-index-zero-write-')
    const nonExistentParentDir = join(dir, 'never-created-db-dir')
    const missingDbPath = join(nonExistentParentDir, 'nested', 'live.sqlite')
    const assemblyPath = join(dir, 'runtime-assembly.json')
    writeFileSync(assemblyPath, `${JSON.stringify(createDefaultRuntimeAssemblyProfile({
      preset: 'p-01',
      now: () => new Date('2026-12-08T02:00:00.000Z'),
    }), null, 2)}\n`, 'utf8')

    const serverRoot = fileURLToPath(new URL('..', import.meta.url))
    const tsxBin = join(serverRoot, 'node_modules', '.bin', 'tsx')
    const entryPath = join(serverRoot, 'src', 'index.ts')
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      CLINMESH_AUTH_BASE_URL: 'http://127.0.0.1:0',
      CLINMESH_AUTH_SECRET: 'test-auth-secret-32-bytes-minimum-w14',
      CLINMESH_CURSOR_SECRET: 'test-cursor-secret-32-bytes-minimum-w14',
      CLINMESH_DATABASE_PATH: missingDbPath,
      CLINMESH_RUNTIME_ASSEMBLY_PATH: assemblyPath,
    }
    delete childEnv.CLINMESH_DEMO_PASSWORD
    const runResult = spawnSync(tsxBin, [entryPath], {
      cwd: dir,
      encoding: 'utf8',
      env: childEnv,
      timeout: 30_000,
    })

    expect(runResult.status).not.toBe(0)
    expect(`${runResult.stdout}\n${runResult.stderr}`).toContain('LIVE_ADMINISTRATOR_REQUIRED')
    expect(existsSync(nonExistentParentDir)).toBe(false)
    expect(existsSync(missingDbPath)).toBe(false)
  }, 35_000)
})
