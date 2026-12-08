import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  applyMigrations,
  canonicalStateHash,
  openClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import { WorkspaceRepository } from '../src/infrastructure/sqlite/workspace-repository.ts'
import {
  CAPABILITY_ACCESS_LEVELS,
  CAPABILITY_PORT_KEYS,
  CAPABILITY_PROVIDERS,
  DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
  DEFAULT_UNCONNECTED_CAPABILITY_SOURCE_LABEL_ZH,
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
import { createClinMeshRuntime } from '../src/runtime.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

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
      sourceLabelZh: DEFAULT_UNCONNECTED_CAPABILITY_SOURCE_LABEL_ZH,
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

  it('assertBootWorldModeCompatible enforces mismatch vs live-not-yet-supported priority across multi-workspace rows', () => {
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

  it('rejects LIVE_WORLD_NOT_YET_SUPPORTED for both existing live workspace and fresh empty DB with zero DB/file writes', async () => {
    // Case 2: Existing live DB + live config -> LIVE_WORLD_NOT_YET_SUPPORTED, zero writes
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
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS],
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
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })).rejects.toSatisfy((error: unknown) => (
      error instanceof WorldModeBootError
      && error.code === 'LIVE_WORLD_NOT_YET_SUPPORTED'
      && error.configuredWorldMode === 'live'
    ))

    expect(snapshotDatabaseState(dbPathExisting)).toEqual(beforeExisting)
    expect(readFileSync(assemblyPathExisting, 'utf8')).toBe(liveConfigText)
    expect(existsSync(catalogPathExisting)).toBe(false)

    // Case 3: Fresh empty DB (0 workspace rows) + live config -> LIVE_WORLD_NOT_YET_SUPPORTED, default workspace NOT installed!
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
      demoPassword: TEST_PASSWORD,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })).rejects.toSatisfy((error: unknown) => (
      error instanceof WorldModeBootError
      && error.code === 'LIVE_WORLD_NOT_YET_SUPPORTED'
      && error.databaseWorldModes.length === 0
    ))

    const afterEmpty = snapshotDatabaseState(dbPathEmpty)
    expect(afterEmpty).toEqual(beforeEmpty)
    expect(afterEmpty.tableCounts.workspace).toBe(0)
    expect(afterEmpty.tableCounts.workspace_actor).toBe(0)
    expect(afterEmpty.tableCounts.fhir_resource).toBe(0)
    expect(readFileSync(assemblyPathEmpty, 'utf8')).toBe(liveConfigText)
    expect(existsSync(catalogPathEmpty)).toBe(false)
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

    const runtime = await createClinMeshRuntime({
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
    })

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
      for (const item of adminProfile.capabilityMatrix) {
        expect(item).toEqual({
          portKey: item.portKey,
          provider: 'internal',
          accessLevel: 'full-internal',
          readOnly: false,
          sourceLabelZh: DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
        })
      }

      // 3. GET /api/assembly/v1/capabilities: unauth -> 401, any staff (outpatient-doctor & admin) -> 200 with exact minimal fields.
      const unauthCapResp = await runtime.app.request('/api/assembly/v1/capabilities')
      expect(unauthCapResp.status).toBe(401)

      const doctorCapResp = await runtime.app.request('/api/assembly/v1/capabilities', {
        headers: { cookie: doctorCookie },
      })
      expect(doctorCapResp.status).toBe(200)
      const doctorCapRaw = await doctorCapResp.json() as Record<string, unknown>
      expect(Object.keys(doctorCapRaw)).toEqual(['items'])
      const doctorCap = capabilityMatrixResponseSchema.parse(doctorCapRaw)
      expect(doctorCap.items).toHaveLength(11)
      expect(doctorCap.items.map(item => item.portKey)).toEqual([...CAPABILITY_PORT_KEYS])
      for (const item of doctorCap.items) {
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
})
