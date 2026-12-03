import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openClinMeshDatabase } from '../src/infrastructure/sqlite/database.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

describe('test runtime snapshot isolation and production security defaults', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup()
    }
  })

  it('preserves default scrypt hashing and FULL synchronous durability on createClinMeshRuntime', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-prod-defaults-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const password = `ProdDefault-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    cleanups.push(() => runtime.close())

    const rawDb = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: join(directory, 'raw-default.sqlite'),
    })
    cleanups.push(async () => { rawDb.close() })
    // Default openClinMeshDatabase preserves SQLite FULL durability (2) when synchronous is omitted.
    expect(rawDb.driver.pragma('synchronous', { simple: true })).toBe(2)

    // Default createClinMeshRuntime never disables synchronous durability (stays >= NORMAL, never OFF=0).
    expect(Number(runtime.database.driver.pragma('synchronous', { simple: true }))).toBeGreaterThanOrEqual(1)

    const row = runtime.database.driver.prepare(
      "SELECT password FROM account WHERE provider_id = 'credential' LIMIT 1",
    ).get() as { password: string } | undefined
    expect(row?.password).toBeDefined()
    expect(row!.password.startsWith('fast-sha256:')).toBe(false)
    // Better Auth default scrypt stores `<hex-salt>:<hex-derived-key>`.
    expect(row!.password).toMatch(/^[a-f0-9]+:[a-f0-9]+$/)

    const ok = await runtime.app.request('/api/auth/sign-in/email', {
      body: JSON.stringify({ email: 'doctor@demo.clinmesh.local', password }),
      headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      method: 'POST',
    })
    expect(ok.status).toBe(200)

    const bad = await runtime.app.request('/api/auth/sign-in/email', {
      body: JSON.stringify({ email: 'doctor@demo.clinmesh.local', password: 'Wrong-Password-1!' }),
      headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      method: 'POST',
    })
    expect(bad.status).toBe(401)

    // Opening an existing scrypt-seeded DB via createTestClinMeshRuntime verifies existing scrypt hashes cleanly.
    await runtime.close()
    const reopened = await createTestClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    cleanups.push(() => reopened.close())
    const reopenedOk = await reopened.app.request('/api/auth/sign-in/email', {
      body: JSON.stringify({ email: 'doctor@demo.clinmesh.local', password }),
      headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      method: 'POST',
    })
    expect(reopenedOk.status).toBe(200)
  })

  it('physically isolates template-backed test runtimes, rekeys passwords, and preserves data across restarts', async () => {
    const dirA = await mkdtemp(join(tmpdir(), 'clinmesh-iso-a-'))
    const dirB = await mkdtemp(join(tmpdir(), 'clinmesh-iso-b-'))
    cleanups.push(() => rm(dirA, { recursive: true, force: true }))
    cleanups.push(() => rm(dirB, { recursive: true, force: true }))

    const passwordA = `IsoA-${randomUUID()}-Aa1!`
    const passwordB = `IsoB-${randomUUID()}-Aa1!`
    const dbPathA = join(dirA, 'clinmesh.sqlite')
    const dbPathB = join(dirB, 'clinmesh.sqlite')

    const runtimeA = await createTestClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: dbPathA,
      demoPassword: passwordA,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    cleanups.push(() => runtimeA.close())

    const runtimeB = await createTestClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: dbPathB,
      demoPassword: passwordB,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    cleanups.push(() => runtimeB.close())

    // Test runtime explicitly enables fast temp-DB synchronous=OFF (0).
    expect(runtimeA.database.driver.pragma('synchronous', { simple: true })).toBe(0)
    expect(runtimeB.database.driver.pragma('synchronous', { simple: true })).toBe(0)

    // Password isolation: A's password works only on A, B's password works only on B.
    const signIn = (rt: typeof runtimeA, email: string, password: string) => rt.app.request('/api/auth/sign-in/email', {
      body: JSON.stringify({ email, password }),
      headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      method: 'POST',
    })
    const resA = await signIn(runtimeA, 'registrar@demo.clinmesh.local', passwordA)
    expect(resA.status).toBe(200)
    expect((await signIn(runtimeA, 'registrar@demo.clinmesh.local', passwordB)).status).toBe(401)

    const resB = await signIn(runtimeB, 'registrar@demo.clinmesh.local', passwordB)
    expect(resB.status).toBe(200)
    expect((await signIn(runtimeB, 'registrar@demo.clinmesh.local', passwordA)).status).toBe(401)

    // Physical data isolation: creating a patient in A does not appear in B.
    const cookieA = resA.headers.get('set-cookie')!.split(';', 1)[0]!
    const cookieB = resB.headers.get('set-cookie')!.split(';', 1)[0]!
    const identifier = `ISO-${randomUUID()}`
    const created = await runtimeA.app.request('/api/his/v1/patients', {
      body: JSON.stringify({
        expectedVersions: {},
        input: { birthDate: '1990-01-01', gender: 'female', identifier, name: '合成隔离患者' },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: cookieA,
        'idempotency-key': randomUUID(),
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(created.status).toBe(200)

    const searchB = await runtimeB.app.request(`/api/his/v1/patients?query=${encodeURIComponent(identifier)}`, {
      headers: { cookie: cookieB },
    })
    expect(searchB.status).toBe(200)
    expect((await searchB.json() as { items: unknown[] }).items).toHaveLength(0)

    // Default file-backed catalog DB exists next to the operational DB and survives restarts.
    const catalogPathA = join(dirA, 'clinmesh-catalog.sqlite')
    expect(existsSync(catalogPathA)).toBe(true)

    // Restart on existing DB path does not overwrite with template snapshot.
    await runtimeA.close()
    const restartedA = await createTestClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: dbPathA,
      demoPassword: passwordA,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    cleanups.push(() => restartedA.close())

    const resRestarted = await signIn(restartedA, 'registrar@demo.clinmesh.local', passwordA)
    expect(resRestarted.status).toBe(200)
    const restartedCookie = resRestarted.headers.get('set-cookie')!.split(';', 1)[0]!
    const searchRestarted = await restartedA.app.request(`/api/his/v1/patients?query=${encodeURIComponent(identifier)}`, {
      headers: { cookie: restartedCookie },
    })
    expect(searchRestarted.status).toBe(200)
    expect((await searchRestarted.json() as { items: unknown[] }).items).toHaveLength(1)
    expect(existsSync(catalogPathA)).toBe(true)
  })
})
