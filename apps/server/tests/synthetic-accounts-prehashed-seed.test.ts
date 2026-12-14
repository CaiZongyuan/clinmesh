import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { sessionContextSchema } from '@clinmesh/contracts/his'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  applyMigrations,
  canonicalStateHash,
  openClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import type { SqlitePerformanceObserver } from '../src/infrastructure/sqlite/performance-observer.ts'
import {
  DEFAULT_DEMO_PASSWORD,
  IdentityService,
  syntheticAccounts,
} from '../src/modules/identity/index.ts'
import { CommandExecutor, FhirRepository } from '../src/kernel/index.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'

const seededAccountRowSchema = z.object({
  account_created_at: z.number().int().positive(),
  account_id: z.string().min(1),
  account_row_id: z.string().min(1),
  account_updated_at: z.number().int().positive(),
  email: z.email(),
  email_verified: z.literal(0),
  issuer: z.literal('local:credential'),
  name: z.string().min(1),
  password: z.string().regex(/^[a-f0-9]{32}:[a-f0-9]{128}$/),
  provider_id: z.literal('credential'),
  user_created_at: z.number().int().positive(),
  user_id: z.string().min(1),
  user_updated_at: z.number().int().positive(),
})

function instrumentScryptCalls(): {
  readonly count: () => number
  readonly reset: () => void
  readonly restore: () => void
} {
  let calls = 0
  const originalScrypt = crypto.scrypt
  const originalScryptSync = crypto.scryptSync
  const cryptoMutable = crypto as unknown as Record<string, unknown>
  cryptoMutable.scrypt = function instrumentedScrypt(...args: unknown[]) {
    calls += 1
    return (originalScrypt as (...params: unknown[]) => unknown).apply(this, args)
  }
  cryptoMutable.scryptSync = function instrumentedScryptSync(...args: unknown[]) {
    calls += 1
    return (originalScryptSync as (...params: unknown[]) => unknown).apply(this, args)
  }
  syncBuiltinESMExports()
  return {
    count: () => calls,
    reset: () => { calls = 0 },
    restore: () => {
      cryptoMutable.scrypt = originalScrypt
      cryptoMutable.scryptSync = originalScryptSync
      syncBuiltinESMExports()
    },
  }
}

const REPO_ROOT = resolve(import.meta.dirname, '../../..')

describe('sandbox synthetic accounts prehashed scrypt seed', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    let firstError: unknown
    for (const cleanup of cleanups.splice(0).reverse()) {
      try {
        await cleanup()
      } catch (error) {
        firstError ??= error
      }
    }
    if (firstError !== undefined) throw firstError
  })

  it('keeps DEFAULT_DEMO_PASSWORD aligned with .env.example, docs/guides/deployment.md, and README.md', () => {
    const envExample = parseEnv(readFileSync(join(REPO_ROOT, '.env.example'), 'utf8'))
    expect(envExample.CLINMESH_DEMO_PASSWORD).toBe(DEFAULT_DEMO_PASSWORD)

    const deploymentGuide = readFileSync(join(REPO_ROOT, 'docs/guides/deployment.md'), 'utf8')
    expect(deploymentGuide).toContain(`\`${DEFAULT_DEMO_PASSWORD}\``)

    const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8')
    expect(readme).toContain(`\`${DEFAULT_DEMO_PASSWORD}\``)
  })

  it('seeds all 11 sandbox synthetic accounts in one transaction with 0 scrypt calls, 11 distinct salts, and full real better-auth sign-in compatibility', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-prehashed-seed-'))
    cleanups.push(() => rm(directory, { force: true, recursive: true }))

    const scryptProbe = instrumentScryptCalls()
    cleanups.push(async () => { scryptProbe.restore() })

    let inTransaction = false
    let accountSeedTransactionId = 0
    const userAccountWriteTransactionIds = new Set<number>()
    let userAccountWriteCount = 0
    const observer: SqlitePerformanceObserver = {
      observeStatement(measurement) {
        const normalized = measurement.sql.trim().toUpperCase()
        if (/^BEGIN\b/.test(normalized)) {
          inTransaction = true
          accountSeedTransactionId += 1
          return
        }
        if (/^(?:COMMIT|ROLLBACK)\b/.test(normalized)) {
          inTransaction = false
          return
        }
        if (
          measurement.kind === 'write'
          && /^INSERT\s+INTO\s+(?:USER|ACCOUNT)\b/.test(normalized)
        ) {
          userAccountWriteCount += 1
          userAccountWriteTransactionIds.add(inTransaction ? accountSeedTransactionId : -1)
        }
      },
      observeTransaction() {},
    }

    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: DEFAULT_DEMO_PASSWORD,
      migrationMode: 'apply',
      performanceObserver: observer,
      trustedOrigins: ['http://localhost'],
    })
    cleanups.push(() => runtime.close())

    // Cold sandbox startup with DEFAULT_DEMO_PASSWORD must execute 0 scrypt calculations
    // and insert all 11 user + 11 account rows inside a single SQLite transaction.
    expect(scryptProbe.count()).toBe(0)
    expect(userAccountWriteCount).toBe(syntheticAccounts.length * 2)
    expect([...userAccountWriteTransactionIds]).toHaveLength(1)
    expect([...userAccountWriteTransactionIds][0]).toBeGreaterThan(0)
    expect(runtime.database.diagnostics()).toMatchObject({
      foreignKeys: true,
      integrity: 'ok',
    })
    expect(runtime.database.driver.pragma('foreign_key_check')).toEqual([])

    const rows = z.array(seededAccountRowSchema).parse(runtime.database.driver.prepare(`
      SELECT
        user.id AS user_id,
        user.name AS name,
        user.email AS email,
        user.email_verified AS email_verified,
        user.created_at AS user_created_at,
        user.updated_at AS user_updated_at,
        account.id AS account_row_id,
        account.issuer AS issuer,
        account.account_id AS account_id,
        account.provider_id AS provider_id,
        account.password AS password,
        account.created_at AS account_created_at,
        account.updated_at AS account_updated_at
      FROM user
      JOIN account ON account.user_id = user.id
      ORDER BY user.email
    `).all())

    expect(rows).toHaveLength(syntheticAccounts.length)
    expect(rows).toHaveLength(11)
    expect(rows.some(row => row.email === 'followup@demo.clinmesh.local')).toBe(true)

    const salts = new Set<string>()
    for (const row of rows) {
      expect(row.account_id).toBe(row.user_id)
      expect(row.password.startsWith('fast-sha256:')).toBe(false)
      const [salt] = row.password.split(':')
      expect(salt).toMatch(/^[a-f0-9]{32}$/)
      salts.add(salt!)
    }
    expect(salts.size).toBe(syntheticAccounts.length)

    // Real better-auth sign-in must verify every account with real scrypt.
    scryptProbe.reset()
    for (const account of syntheticAccounts) {
      const signInResponse = await runtime.app.request('/api/auth/sign-in/email', {
        body: JSON.stringify({
          email: account.email,
          password: DEFAULT_DEMO_PASSWORD,
        }),
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost',
        },
        method: 'POST',
      })
      expect(signInResponse.status, `sign-in failed for ${account.email}`).toBe(200)
      const cookie = signInResponse.headers.get('set-cookie')?.split(';', 1)[0]
      expect(cookie).toBeDefined()

      const contextResponse = await runtime.app.request('/api/auth/context', {
        headers: { cookie: cookie! },
      })
      expect(contextResponse.status).toBe(200)
      const context = sessionContextSchema.parse(await contextResponse.json())
      expect(context.user.email).toBe(account.email)
      expect(context.user.name).toBe(account.name)
    }

    // Proves real scrypt verification actually executed for all 11 logins (non-tautological probe check).
    expect(scryptProbe.count()).toBe(syntheticAccounts.length)

    const wrongPasswordResponse = await runtime.app.request('/api/auth/sign-in/email', {
      body: JSON.stringify({
        email: 'doctor@demo.clinmesh.local',
        password: 'Wrong-Demo-Password-2026!',
      }),
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(wrongPasswordResponse.status).toBe(401)
  })

  it('keeps repeat restarts on an already seeded sandbox database idempotent with 0 scrypt calls and unchanged canonicalStateHash', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-prehashed-restart-'))
    cleanups.push(() => rm(directory, { force: true, recursive: true }))
    const databasePath = join(directory, 'clinmesh.sqlite')

    const scryptProbe = instrumentScryptCalls()
    cleanups.push(async () => { scryptProbe.restore() })

    const initial = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath,
      demoPassword: DEFAULT_DEMO_PASSWORD,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    let beforeHash: string
    try {
      beforeHash = canonicalStateHash(initial.database)
    } finally {
      await initial.close()
    }

    scryptProbe.reset()
    const restarted = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath,
      demoPassword: DEFAULT_DEMO_PASSWORD,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    cleanups.push(() => restarted.close())

    expect(scryptProbe.count()).toBe(0)
    expect(canonicalStateHash(restarted.database)).toBe(beforeHash)

    const signInResponse = await restarted.app.request('/api/auth/sign-in/email', {
      body: JSON.stringify({
        email: 'admin@demo.clinmesh.local',
        password: DEFAULT_DEMO_PASSWORD,
      }),
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(signInResponse.status).toBe(200)
  })

  it('falls back to native better-auth sign-up when configured with a non-default password and rejects DEFAULT_DEMO_PASSWORD', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-custom-password-'))
    cleanups.push(() => rm(directory, { force: true, recursive: true }))
    const customPassword = `Custom-${crypto.randomUUID()}-Aa1!`
    expect(customPassword).not.toBe(DEFAULT_DEMO_PASSWORD)

    const scryptProbe = instrumentScryptCalls()
    cleanups.push(async () => { scryptProbe.restore() })

    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: customPassword,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    cleanups.push(() => runtime.close())

    expect(scryptProbe.count()).toBe(syntheticAccounts.length)

    const customSignIn = await runtime.app.request('/api/auth/sign-in/email', {
      body: JSON.stringify({
        email: 'doctor@demo.clinmesh.local',
        password: customPassword,
      }),
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(customSignIn.status).toBe(200)

    const defaultPasswordSignIn = await runtime.app.request('/api/auth/sign-in/email', {
      body: JSON.stringify({
        email: 'doctor@demo.clinmesh.local',
        password: DEFAULT_DEMO_PASSWORD,
      }),
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(defaultPasswordSignIn.status).toBe(401)
  })

  it('does not use the sandbox prehashed seed outside sandbox world or on non-cold databases', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-prehashed-guards-'))
    cleanups.push(() => rm(directory, { force: true, recursive: true }))

    const scryptProbe = instrumentScryptCalls()
    cleanups.push(async () => { scryptProbe.restore() })

    // 1. Live world must not take the sandbox prehashed shortcut even with DEFAULT_DEMO_PASSWORD.
    const liveDbPath = join(directory, 'live.sqlite')
    const liveDb = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: liveDbPath,
    })
    cleanups.push(async () => { liveDb.close() })
    applyMigrations(liveDb)
    liveDb.driver.prepare(`
      INSERT INTO workspace (workspace_id, name, active_epoch, created_at, world_mode)
      VALUES ('workspace-live-seed', '真实世界测试空间', NULL, '2026-12-08T01:00:00.000Z', 'live')
    `).run()
    const liveIdentity = new IdentityService(liveDb, {
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      commands: new CommandExecutor(liveDb, new FhirRepository(liveDb)),
      trustedOrigins: ['http://localhost'],
    })
    await liveIdentity.seedSyntheticAccounts({
      password: DEFAULT_DEMO_PASSWORD,
      workspaceId: 'workspace-live-seed',
    })
    expect(scryptProbe.count()).toBe(syntheticAccounts.length)

    // 2. Non-cold sandbox database (pre-existing user row) must fall back to native sign-up.
    const nonColdPath = join(directory, 'non-cold.sqlite')
    const rawDb = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: nonColdPath,
    })
    try {
      applyMigrations(rawDb)
      const nowMs = Date.now()
      rawDb.driver.prepare(`
        INSERT INTO user (id, name, email, email_verified, image, created_at, updated_at)
        VALUES ('preexisting-user', '已有用户', 'existing@example.local', 0, NULL, ?, ?)
      `).run(nowMs, nowMs)
    } finally {
      rawDb.close()
    }

    scryptProbe.reset()
    const nonColdRuntime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: nonColdPath,
      demoPassword: DEFAULT_DEMO_PASSWORD,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    cleanups.push(() => nonColdRuntime.close())
    expect(scryptProbe.count()).toBe(syntheticAccounts.length)

    const signInResponse = await nonColdRuntime.app.request('/api/auth/sign-in/email', {
      body: JSON.stringify({
        email: 'registrar@demo.clinmesh.local',
        password: DEFAULT_DEMO_PASSWORD,
      }),
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(signInResponse.status).toBe(200)
  })
})
