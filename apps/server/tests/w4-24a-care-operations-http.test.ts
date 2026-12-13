import { createHmac, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workItemListOutput, workItemMutationOutput } from '@clinmesh/contracts/care-work-item'
import { editClinicalChangesetResponseSchema, previewClinicalChangesetSignResponseSchema, signClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { apiErrorSchema, PRACTITIONER_ROLE_HEADER, workspaceEventFrameSchema } from '@clinmesh/contracts/his'
import { afterEach, describe, expect, it } from 'vitest'
import { getAssemblyPresetDefinition } from '@clinmesh/contracts/runtime-assembly'
import { getPresetDefaultEnabledModuleIds } from '../src/kernel/index.ts'
import { initializeLiveWorld } from '../src/live-init.ts'
import { DISEASE_PACK_DECLARATION_READ_PORT } from '../src/modules/clinical-evidence/ports.ts'
import { CARE_TEAM_WRITE_PORT, DEFAULT_DEMO_PASSWORD, IDENTITY_PORT } from '../src/modules/identity/ports.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { createFollowupNurseAccountFixture } from './fixtures/followup-nurse.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

function signHs256Jwt(payload: Record<string, unknown>, secret: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const signature = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url')
  return `${header}.${body}.${signature}`
}

async function signIn(app: { request: (input: string, init?: RequestInit) => Promise<Response> | Response }, email: string, password: string): Promise<string> {
  const response = await app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({ email, password }),
  })
  expect(response.status, `sign-in failed for ${email}`).toBe(200)
  return response.headers.get('set-cookie')!.split(';', 1)[0]!
}

describe('W4-24a care operations HTTP contract, launch routing, and invalidation stream', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('supports seeded followup-nurse login, SSO launch to /care-operations, full work-item disposition with patientName, longitudinal SSE invalidation, and clinical privilege isolation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w4-24a-http-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const hmacSecret = 'w4-24a-launch-hmac-secret-at-least-32-chars'
    const nowMs = Date.parse('2026-06-01T02:00:00.000Z')
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'w4-24a-auth-secret-at-least-32-chars',
      cursorSecret: 'w4-24a-cursor-secret-at-least-32-chars',
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword: DEFAULT_DEMO_PASSWORD,
      launch: {
        allowHmacDegraded: true,
        allowedIssuers: ['https://his.demo.local'],
        audience: 'http://localhost',
        hmacSecret,
      },
      migrationMode: 'apply',
      now: () => new Date(nowMs),
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      trustedOrigins: ['http://localhost'],
    })
    cleanups.push(() => runtime.close())

    // 1. 诊间拉起随访护士 -> 重定向至 /care-operations
    const ticket = signHs256Jwt({
      aud: 'http://localhost',
      email: 'followup@demo.clinmesh.local',
      exp: Math.trunc(nowMs / 1000) + 45,
      iat: Math.trunc(nowMs / 1000),
      intent: 'care-operations',
      iss: 'https://his.demo.local',
      jti: `jti-${randomUUID()}`,
      sub: 'actor-followup-nurse',
    }, hmacSecret)
    const launchRes = await runtime.app.request('/api/his/v1/launch/context-exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      body: JSON.stringify({ ticket, displayMode: 'new-tab' }),
    })
    expect(launchRes.status, await launchRes.clone().text()).toBe(303)
    const location = launchRes.headers.get('location')
    expect(location).toBe('/care-operations?practitionerRoleId=practitioner-role-followup-nurse')

    // 2. 医生签批照护计划并快进虚拟时间生成待联系随访工作项
    const doctorCookie = await signIn(runtime.app, 'doctor@demo.clinmesh.local', DEFAULT_DEMO_PASSWORD)
    const nurseCookie = await signIn(runtime.app, 'followup@demo.clinmesh.local', DEFAULT_DEMO_PASSWORD)
    const doctorHeaders = {
      'content-type': 'application/json',
      cookie: doctorCookie,
      origin: 'http://localhost',
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor',
    }
    const nurseHeaders = {
      'content-type': 'application/json',
      cookie: nurseCookie,
      origin: 'http://localhost',
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-followup-nurse',
    }
    const doctorActor = (await runtime.moduleHost.ports.resolve(IDENTITY_PORT).resolveSessionContext(new Headers(doctorHeaders))).actor
    const patientId = randomUUID()
    runtime.fhir.forModule('identity').create(doctorActor, {
      resourceType: 'Patient',
      id: patientId,
      active: true,
      birthDate: '1968-03-15',
      name: [{ text: '合成林素梅' }],
    })
    const source = { subjectKind: 'patient' as const, subjectId: patientId }
    runtime.commands.runInTransaction(() => runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT).recordBackupDoctorTakeover(doctorActor, {
      ...source,
      patientId,
      organizationId: doctorActor.organizationId!,
      practitionerRoleId: doctorActor.practitionerRoleId!,
    }))
    const pack = { packId: 'coronary-cad', packVersion: '2026-12-11.r1' }
    const postDoctor = (path: string, body: unknown) => runtime.app.request(path, {
      method: 'POST',
      headers: { ...doctorHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify(body),
    })
    expect((await postDoctor(`/api/his/v1/patients/${patientId}/disease-pack-bindings/confirm`, {
      input: { packId: pack.packId, responsibility: { kind: 'patient', id: patientId }, expectedRevision: 0, reason: '冠心病随访', evidence: [{ kind: 'clinician-assessment', note: '合成评估' }] },
    })).status).toBe(200)
    expect((await postDoctor(`/api/his/v1/patients/${patientId}/disease-pack-bindings/adopt`, {
      input: { ...source, ...pack, expectedRevision: 0, reason: '冠心病随访' },
    })).status).toBe(200)
    const protocol = runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT).getDeclaration(pack.packId, pack.packVersion)!.followUpProtocols[0]!
    const edited = await postDoctor('/api/his/v1/clinical-changesets/actions/edit', {
      input: {
        ...source,
        expectedRev: 0,
        edits: [{
          groupKind: 'longitudinal-action',
          operations: [{
            kind: 'set',
            fieldPath: 'longitudinal.actions',
            value: {
              patientId,
              actions: [{
                ...pack,
                kind: 'activate' as const,
                bindingRevision: 1,
                decisionId: 'followup.main',
                protocol,
                goals: ['规律服用阿司匹林与他汀'],
                reason: '院后随访计划',
                unitPool: true,
              }],
            },
          }],
        }],
      },
    })
    expect(edited.status, await edited.clone().text()).toBe(200)
    const changeset = editClinicalChangesetResponseSchema.parse(await edited.json()).data.changeset
    const groupId = changeset.groups.find(g => g.status === 'draft')!.groupId
    const preview = await postDoctor('/api/his/v1/clinical-changesets/actions/preview-sign', {
      input: { ...source, expectedRev: changeset.rev, selectedGroupIds: [groupId] },
    })
    expect(preview.status).toBe(200)
    const { payloadDigest, expectedVersions } = previewClinicalChangesetSignResponseSchema.parse(await preview.json())
    const signed = await postDoctor('/api/his/v1/clinical-changesets/actions/sign', {
      input: { ...source, expectedRev: changeset.rev, selectedGroupIds: [groupId], previewDigest: payloadDigest, expectedVersions },
    })
    expect(signed.status).toBe(200)
    signClinicalChangesetResponseSchema.parse(await signed.json())

    // 推进业务时钟生成 T+7 工作项
    const clockScope = { workspaceId: doctorActor.workspaceId, epoch: doctorActor.epoch, scenarioRunId: doctorActor.scenarioRunId }
    const startMs = Date.parse(runtime.commands.businessClock.now(clockScope))
    runtime.commands.businessClock.advanceTo(clockScope, new Date(startMs + 8 * 86_400_000).toISOString())
    await runtime.commands.businessClock.waitForDueWork(clockScope)

    // 3. 随访护士订阅失效流并读取队列（校验 patientName 回填与状态 pending-contact）
    const eventsAbort = new AbortController()
    cleanups.push(async () => { eventsAbort.abort() })
    const eventStreamRes = await runtime.app.request('/api/his/v1/workspace/events', {
      headers: { cookie: nurseCookie, [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-followup-nurse' },
      signal: eventsAbort.signal,
    })
    expect(eventStreamRes.status).toBe(200)
    const reader = eventStreamRes.body!.getReader()
    const readFrame = async () => workspaceEventFrameSchema.parse(JSON.parse(new TextDecoder().decode((await reader.read()).value).trim().split('\n')[0]!))
    expect((await readFrame()).type).toBe('ready')

    const listRes = await runtime.app.request('/api/his/v1/longitudinal/work-items', { headers: nurseHeaders })
    expect(listRes.status).toBe(200)
    const listed = workItemListOutput.parse(await listRes.json())
    const item = listed.workItems.find(entry => entry.patientId === patientId)
    expect(item).toBeDefined()
    expect(item!.patientName).toBe('合成林素梅')
    expect(item!.status).toBe('pending-contact')

    // 4. 随访护士依次执行认领 -> 登记交付 -> 升级 -> 结案，并确认收到 longitudinal 失效事件
    const postNurse = (path: string, body: unknown) => runtime.app.request(path, {
      method: 'POST',
      headers: { ...nurseHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify(body),
    })
    const claimRes = await postNurse(`/api/his/v1/longitudinal/work-items/${item!.workItemId}/claim`, {
      input: { expectedRevision: item!.revision },
    })
    expect(claimRes.status, await claimRes.clone().text()).toBe(200)
    const claimed = workItemMutationOutput.parse(await claimRes.json()).data.workItem
    expect(claimed.claimedByRoleId).toBe('practitioner-role-followup-nurse')
    expect(await readFrame()).toMatchObject({
      type: 'invalidate',
      event: { family: 'longitudinal', subjectId: item!.workItemId },
    })

    const contactRes = await postNurse(`/api/his/v1/longitudinal/work-items/${item!.workItemId}/record-contact`, {
      input: {
        expectedRevision: claimed.revision,
        connected: true,
        notified: true,
        entryDelivered: true,
        deliveryChannel: 'manual-phone',
        deliveryBasis: '电话核实并人工告知随访说明',
        outcome: 'entry-delivered',
      },
    })
    expect(contactRes.status, await contactRes.clone().text()).toBe(200)
    const delivered = workItemMutationOutput.parse(await contactRes.json()).data.workItem
    expect(delivered.status).toBe('awaiting-patient')
    expect(delivered.deliveredAt).not.toBeNull()
    expect(delivered.replyDeadlineAt).not.toBeNull()

    const escalateRes = await postNurse(`/api/his/v1/longitudinal/work-items/${item!.workItemId}/escalate`, {
      input: { expectedRevision: delivered.revision, reason: '患者诉胸闷不适需医生评估' },
    })
    expect(escalateRes.status, await escalateRes.clone().text()).toBe(200)
    const escalated = workItemMutationOutput.parse(await escalateRes.json()).data.workItem
    expect(escalated.status).toBe('pending-escalation')

    const resolveRes = await postNurse(`/api/his/v1/longitudinal/work-items/${item!.workItemId}/resolve`, {
      input: { expectedRevision: escalated.revision, mode: 'manual', resolutionKind: 'manual-resolved', resolutionNote: '已电话完成随访核实并交代复诊事项' },
    })
    expect(resolveRes.status, await resolveRes.clone().text()).toBe(200)
    const resolved = workItemMutationOutput.parse(await resolveRes.json()).data.workItem
    expect(resolved.status).toBe('resolved')

    await reader.cancel()

    // 5. 权限隔离：随访护士严禁访问临床签批操作
    const signDenied = await postNurse('/api/his/v1/clinical-changesets/actions/sign', {
      input: { ...source, expectedRev: 1, selectedGroupIds: [groupId], previewDigest: '0'.repeat(64), expectedVersions: {} },
    })
    expect(signDenied.status).toBe(403)
    expect(apiErrorSchema.parse(await signDenied.json())).toMatchObject({ error: { code: 'ROLE_NOT_ALLOWED' } })
  })

  it('rejects followup-nurse SSO launch and returns 503 MODULE_DISABLED for work-items when longitudinal-care is disabled (P-01)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w4-24a-p01-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const databasePath = join(dir, 'p01.sqlite')
    const hmacSecret = 'w4-24a-p01-launch-hmac-secret-at-least-32-chars'
    const nowMs = Date.parse('2026-06-01T02:00:00.000Z')
    const adminPassword = 'ClinMesh-P01-Admin-Password-2026!'
    await initializeLiveWorld({
      databasePath,
      adminEmail: 'admin@p01.example',
      adminDisplayName: 'P01管理员',
      adminPassword,
      hospitalOrganizationId: 'org-p01',
      hospitalName: '专科试点医院',
      departments: [{ id: 'dept-p01', name: '全科门诊' }],
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
    })
    const p01 = getAssemblyPresetDefinition('p-01')
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'w4-24a-p01-auth-secret-at-least-32-chars',
      cursorSecret: 'w4-24a-p01-cursor-secret-at-least-32-chars',
      databasePath,
      launch: {
        allowHmacDegraded: true,
        allowedIssuers: ['https://his.demo.local'],
        audience: 'http://localhost',
        hmacSecret,
      },
      migrationMode: 'verify',
      now: () => new Date(nowMs),
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
      assembly: {
        preset: 'p-01',
        worldMode: p01.worldMode,
        capabilityScope: p01.capabilityScope,
        enabledModules: getPresetDefaultEnabledModuleIds({ preset: 'p-01' }),
      },
    })
    cleanups.push(() => runtime.close())

    const nurse = await createFollowupNurseAccountFixture(runtime, {
      adminEmail: 'admin@p01.example',
      adminPassword,
      departmentId: 'dept-p01',
      suffix: 'p01',
    })

    const ticket = signHs256Jwt({
      aud: 'http://localhost',
      email: nurse.email,
      exp: Math.trunc(nowMs / 1000) + 45,
      iat: Math.trunc(nowMs / 1000),
      intent: 'care-operations',
      iss: 'https://his.demo.local',
      jti: `jti-p01-${randomUUID()}`,
      sub: nurse.actorId,
    }, hmacSecret)
    const launchRes = await runtime.app.request('/api/his/v1/launch/context-exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      body: JSON.stringify({ ticket, displayMode: 'new-tab' }),
    })
    expect(launchRes.status, await launchRes.clone().text()).toBe(403)
    expect(apiErrorSchema.parse(await launchRes.json())).toMatchObject({
      error: { code: 'LAUNCH_ROLE_NOT_MATCHED' },
    })

    const workItemsRes = await runtime.app.request('/api/his/v1/longitudinal/work-items', {
      headers: { cookie: nurse.cookie, [PRACTITIONER_ROLE_HEADER]: nurse.practitionerRoleId },
    })
    expect(workItemsRes.status).toBe(503)
    expect(apiErrorSchema.parse(await workItemsRes.json())).toMatchObject({
      error: { code: 'MODULE_DISABLED' },
    })
  })
})
