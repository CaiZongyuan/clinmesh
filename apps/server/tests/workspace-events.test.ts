import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PRACTITIONER_ROLE_HEADER, workspaceEventFrameSchema as frame } from '@clinmesh/contracts/his'
import { expect, it } from 'vitest'
import { z } from 'zod'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { createTriagedCase } from './fixtures/outpatient-workflow-http-helpers.ts'

const path = '/api/his/v1/workspace/events'
const origin = 'http://localhost'
const password = 'Synthetic-Test-123!'

it('streams committed ticks, resumes only within the same staff session and closes on logout', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-events-'))
  const runtime = await createClinMeshRuntime({
    businessNow: () => new Date('2026-08-24T01:00:00Z'),
    authBaseUrl: origin, authSecret: 'test-auth-secret-with-at-least-32-characters',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters', databasePath: join(dir, 'test.sqlite'),
    demoPassword: password, migrationMode: 'apply', trustedOrigins: [origin],
  })
  try {
    const login = async () => {
      const response = await runtime.app.request('/api/auth/sign-in/email', {
        method: 'POST', headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'doctor@demo.clinmesh.local', password }),
      })
      expect(response.status).toBe(200)
      return response.headers.get('set-cookie')!.split(';')[0]!
    }
    const cookie = await login()
    const headers = { cookie, [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor' }
    const open = async (extra = {}, signal: AbortSignal | null = null) => {
      const response = await runtime.app.request(path, { headers: { ...headers, ...extra }, signal })
      expect(response.status).toBe(200)
      const reader = response.body!.getReader()
      return { reader, next: async () => frame.parse(JSON.parse(new TextDecoder().decode((await reader.read()).value))) }
    }
    expect((await runtime.app.request(path, { headers: { cookie } })).status).toBe(400)
    expect((await runtime.app.request(path, { headers: { cookie, [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-registrar' } })).status).toBe(403)
    const first = await open()
    const ready = await first.next()
    expect(ready.type).toBe('ready')
    await first.reader.cancel()
    const actor = await runtime.identity.resolveRequestActor(new Headers(headers), 'GET', path)
    const clock = runtime.commands.businessClock
    const tick = () => clock.advanceTo(actor, new Date(Date.parse(clock.now(actor)) + 1000).toISOString())
    tick()
    const resumed = await open({ 'last-event-id': ready.cursor })
    expect(await resumed.next()).toEqual({ type: 'invalidate', cursor: expect.any(String), event: {
      family: 'clock', subjectId: actor.workspaceId, revision: clock.revision(actor),
    } })
    const foreign = await open({ cookie: await login(), 'last-event-id': ready.cursor })
    expect(await foreign.next()).toEqual({ type: 'gap', cursor: expect.any(String) })
    await foreign.reader.cancel()
    await resumed.reader.cancel()
    const triaged = await createTriagedCase(runtime, password)
    const live = await open()
    const slow = await open()
    await slow.next()
    const checkpoint = await live.next()
    const execute = (silent = false) => runtime.commands.execute({
      context: actor, operation: 'encounter.diagnosis.draft.set', input: {}, expectedVersions: {}, silent,
      dataSchema: z.object({}), idempotencyKey: 'stream-commit',
    }, tx => {
      tx.enqueue({ kind: 'pharmacy.ready', dedupKey: 'stream-ready', payload: { caseId: triaged.caseId, prescriptionId: 'private' } })
      return { data: {}, effects: [{ kind: 'updated', reference: `Encounter/${triaged.registration.encounterId}`, versionId: '3' }] }
    })
    expect(() => runtime.commands.runInTransaction(() => { execute(); throw new Error('rollback') })).toThrow('rollback')
    execute(true)
    execute()
    execute()
    expect(await runtime.dispatcher.dispatchOnce({ kinds: ['pharmacy.ready'] })).toMatchObject({ status: 'completed' })
    tick()
    for (const family of ['outpatient', 'queue']) {
      expect(await live.next()).toEqual({ type: 'invalidate', cursor: expect.any(String), event: {
        family, subjectId: triaged.caseId, revision: expect.any(Number),
      } })
    }
    expect(await live.next()).toMatchObject({ event: { family: 'clock' } })
    const assignment = z.object({ assignment_id: z.string() }).parse(runtime.database.driver.prepare(
      'SELECT assignment_id FROM care_team_assignment WHERE subject_id = ? AND subject_kind = ?'
    ).get(triaged.caseId, 'outpatient'))
    runtime.commands.execute({ context: actor, operation: 'care-team.transfer', input: {}, expectedVersions: {},
      dataSchema: z.object({}), idempotencyKey: 'assignment-change',
    }, () => ({ data: {}, effects: [{ kind: 'updated', reference: `CareTeamAssignment/${assignment.assignment_id}`, versionId: '2' }] }))
    tick()
    expect(await live.next()).toMatchObject({ event: { family: 'outpatient', subjectId: triaged.caseId } })
    expect(await live.next()).toMatchObject({ event: { family: 'clock' } })
    runtime.commands.execute({
      context: actor, operation: 'consultation.roleplay.answer', input: {}, expectedVersions: {},
      dataSchema: z.object({}), idempotencyKey: 'consultation-change',
    }, () => ({ data: {}, effects: [{ kind: 'updated', reference: `Consultation/${triaged.caseId}`, versionId: '3' }] }))
    tick()
    expect(await live.next()).toMatchObject({ event: { family: 'outpatient', subjectId: triaged.caseId } })
    expect(await live.next()).toMatchObject({ event: { family: 'clock' } })
    runtime.database.driver.prepare('DELETE FROM care_team_assignment WHERE subject_id = ?').run(triaged.caseId)
    expect(await slow.next()).toMatchObject({ event: { family: 'clock' } })
    await slow.reader.cancel()
    const revoked = await open({ 'last-event-id': checkpoint.cursor })
    expect(await revoked.next()).toMatchObject({ event: { family: 'clock' } })
    await revoked.reader.cancel()
    for (let i = 0; i < 257; i++) tick()
    expect(await live.next()).toEqual({ type: 'gap', cursor: expect.any(String) })
    const abort = new AbortController()
    const pending = await open({}, abort.signal)
    await pending.next()
    const read = pending.reader.read()
    abort.abort()
    expect(await Promise.race([read.then(result => result.done), new Promise(resolve => setTimeout(resolve, 500))])).toBe(true)
    await runtime.app.request('/api/auth/sign-out', { method: 'POST', headers: { cookie, origin } })
    tick()
    expect((await live.reader.read()).done).toBe(true)
    const remaining = await open({ cookie: await login() })
    expect((await remaining.next()).type).toBe('ready')
    const pendingRead = remaining.reader.read()
    await runtime.close()
    expect((await pendingRead).done).toBe(true)
  } finally {
    await runtime.close()
    await rm(dir, { recursive: true, force: true })
  }
})
