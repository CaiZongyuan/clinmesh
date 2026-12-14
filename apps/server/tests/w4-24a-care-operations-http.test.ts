import { createHmac, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workItemListOutput, workItemMutationOutput, workItemOutreachListOutput } from '@clinmesh/contracts/care-work-item'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { editClinicalChangesetResponseSchema, previewClinicalChangesetSignResponseSchema, signClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { apiErrorSchema, PRACTITIONER_ROLE_HEADER, workspaceEventFrameSchema } from '@clinmesh/contracts/his'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getAssemblyPresetDefinition } from '@clinmesh/contracts/runtime-assembly'
import { getPresetDefaultEnabledModuleIds } from '../src/kernel/index.ts'
import { initializeLiveWorld } from '../src/live-init.ts'
import { DISEASE_PACK_DECLARATION_READ_PORT } from '../src/modules/clinical-evidence/ports.ts'
import { CARE_TEAM_WRITE_PORT, DEFAULT_DEMO_PASSWORD, IDENTITY_PORT, type AccessJudgmentPort } from '../src/modules/identity/ports.ts'
import { workItemStore } from '../src/modules/longitudinal-care/infra/work-item-store.ts'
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

    // 4a. 签发一次性患者随访入口（#959 前置要求：登记入口交付前须已签发有效随访入口）
    const issueRes = await postNurse('/api/his/v1/identity/patient-channel/entries', {
      input: { scopeKind: 'followup', scopeId: item!.workItemId },
    })
    expect(issueRes.status, await issueRes.clone().text()).toBe(200)
    const issued = issueEntryResponseSchema.parse(await issueRes.json())
    expect(issued.entryPath).toMatch(/^\/p\/followup#[A-Za-z0-9_-]{43}$/)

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

    // 受权查询外发记录：返回人工交付记录且绝不返回明文令牌
    const outreachRes = await runtime.app.request(`/api/his/v1/longitudinal/work-items/${item!.workItemId}/outreach-attempts`, {
      headers: nurseHeaders,
    })
    expect(outreachRes.status, await outreachRes.clone().text()).toBe(200)
    const outreachText = await outreachRes.clone().text()
    expect(outreachText).not.toContain(issued.entryToken!)
    const outreach = workItemOutreachListOutput.parse(await outreachRes.json())
    expect(outreach.attempts.some(attempt => attempt.triggerSource === 'manual-contact' && attempt.status === 'delivered')).toBe(true)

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

  it('restricts longitudinal SSE invalidation events to outpatient-doctor and followup-nurse even for patient-subject work items', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w4-24a-sse-role-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const nowMs = Date.parse('2026-06-01T02:00:00.000Z')
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'w4-24a-sse-auth-secret-at-least-32-chars',
      cursorSecret: 'w4-24a-sse-cursor-secret-at-least-32-chars',
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword: DEFAULT_DEMO_PASSWORD,
      migrationMode: 'apply',
      now: () => new Date(nowMs),
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      trustedOrigins: ['http://localhost'],
    })
    cleanups.push(() => runtime.close())

    const doctorCookie = await signIn(runtime.app, 'doctor@demo.clinmesh.local', DEFAULT_DEMO_PASSWORD)
    const nurseCookie = await signIn(runtime.app, 'followup@demo.clinmesh.local', DEFAULT_DEMO_PASSWORD)
    const inpatientDoctorCookie = await signIn(runtime.app, 'inpatient-doctor@demo.clinmesh.local', DEFAULT_DEMO_PASSWORD)

    const doctorActor = (await runtime.moduleHost.ports.resolve(IDENTITY_PORT).resolveSessionContext(new Headers({
      cookie: doctorCookie,
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor',
    }))).actor
    const nurseActor = (await runtime.moduleHost.ports.resolve(IDENTITY_PORT).resolveSessionContext(new Headers({
      cookie: nurseCookie,
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-followup-nurse',
    }))).actor
    const inpatientDoctorActor = (await runtime.moduleHost.ports.resolve(IDENTITY_PORT).resolveSessionContext(new Headers({
      cookie: inpatientDoctorCookie,
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-inpatient-doctor',
    }))).actor

    const patientId = randomUUID()
    runtime.fhir.forModule('identity').create(doctorActor, {
      resourceType: 'Patient',
      id: patientId,
      active: true,
      birthDate: '1970-05-20',
      name: [{ text: '合成王建军' }],
    })
    // 加入随访护士所在机构的患者级单元池与住院医生的病区入院池，使住院医生对患者有读权但无权读取随访工作项
    runtime.commands.runInTransaction(() => {
      const careTeamWrite = runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT)
      careTeamWrite.recordLongitudinalUnitPool(doctorActor, {
        subjectKind: 'patient',
        subjectId: patientId,
        patientId,
        organizationId: nurseActor.organizationId!,
        sourceKind: 'escalation-pool',
        sourceReference: `Patient/${patientId}`,
      })
      careTeamWrite.recordInpatientAdmissionPool(doctorActor, {
        admissionId: `adm-${randomUUID()}`,
        assignedAt: new Date(nowMs).toISOString(),
        patientId,
        organizationId: inpatientDoctorActor.organizationId!,
        wardId: inpatientDoctorActor.locationId!,
        sourceReference: `Patient/${patientId}`,
      })
    })

    const workItemId = `wi-patient-subject-${randomUUID()}`
    const nowIso = new Date(nowMs).toISOString()
    runtime.database.driver.prepare(`
      INSERT INTO care_work_item (
        workspace_id, epoch, work_item_id, patient_id, organization_id,
        care_plan_id, care_plan_version, timepoint_id, stable_key,
        kind, tier, status, assigned_role_id, due_at, followup_card_json,
        revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, NULL, NULL, 't-plus-7', ?, 'symptom-check', 'routine', 'pending-contact', NULL, ?, ?, 1, ?, ?)
    `).run(
      nurseActor.workspaceId,
      nurseActor.epoch,
      workItemId,
      patientId,
      nurseActor.organizationId!,
      `patient-subject:${workItemId}`,
      nowIso,
      JSON.stringify({
        protocolId: 'coronary-cad-followup',
        protocolVersion: '1.0.0',
        protocolTitleZh: '患者级随访核对',
        timepointId: 't-plus-7',
        timepointLabelZh: '第 7 天',
        offsetDays: 7,
        windowBeforeDays: 1,
        windowAfterDays: 3,
        mandatoryInPerson: false,
        goals: ['规律复诊'],
        generationMode: 'deterministic-structured-card',
        collectionItems: [
          {
            id: 'chest-pain',
            kind: 'symptom-question',
            conceptCode: '29857009',
            labelZh: '近期是否有胸痛或胸闷加重',
            required: true,
          },
        ],
        educationNodes: [],
      }),
      nowIso,
      nowIso,
    )

    const nurseAbort = new AbortController()
    const inpatientAbort = new AbortController()
    cleanups.push(async () => {
      nurseAbort.abort()
      inpatientAbort.abort()
    })

    const nurseEvents = await runtime.app.request('/api/his/v1/workspace/events', {
      headers: { cookie: nurseCookie, [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-followup-nurse' },
      signal: nurseAbort.signal,
    })
    const inpatientEvents = await runtime.app.request('/api/his/v1/workspace/events', {
      headers: { cookie: inpatientDoctorCookie, [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-inpatient-doctor' },
      signal: inpatientAbort.signal,
    })
    expect(nurseEvents.status).toBe(200)
    expect(inpatientEvents.status).toBe(200)

    const nurseReader = nurseEvents.body!.getReader()
    const inpatientReader = inpatientEvents.body!.getReader()
    const readFrame = async (reader: ReadableStreamDefaultReader<Uint8Array>) =>
      workspaceEventFrameSchema.parse(JSON.parse(new TextDecoder().decode((await reader.read()).value).trim().split('\n')[0]!))

    expect((await readFrame(nurseReader)).type).toBe('ready')
    expect((await readFrame(inpatientReader)).type).toBe('ready')

    // 随访护士认领患者级工作项，触发 longitudinal 失效事件，随后推进时钟 1 秒作为有序屏障
    const claimRes = await runtime.app.request(`/api/his/v1/longitudinal/work-items/${workItemId}/claim`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: nurseCookie,
        origin: 'http://localhost',
        'idempotency-key': randomUUID(),
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-followup-nurse',
      },
      body: JSON.stringify({ input: { expectedRevision: 1 } }),
    })
    expect(claimRes.status, await claimRes.clone().text()).toBe(200)

    const clockScope = { workspaceId: nurseActor.workspaceId, epoch: nurseActor.epoch, scenarioRunId: nurseActor.scenarioRunId }
    const startMs = Date.parse(runtime.commands.businessClock.now(clockScope))
    runtime.commands.businessClock.advanceTo(clockScope, new Date(startMs + 1000).toISOString())

    // 随访护士收到 longitudinal 失效事件；住院医生虽对患者有病区只读/写权，但非随访读权岗位，被跳过直接收到 clock 屏障事件
    expect(await readFrame(nurseReader)).toMatchObject({
      type: 'invalidate',
      event: { family: 'longitudinal', subjectId: workItemId },
    })
    expect(await readFrame(inpatientReader)).toMatchObject({
      type: 'invalidate',
      event: { family: 'clock' },
    })

    await nurseReader.cancel()
    await inpatientReader.cancel()
  })

  it('filters unauthorized rows before reading Patient FHIR resources or parsing rows in workItemStore.listForActor', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w4-24a-store-filter-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const nowMs = Date.parse('2026-06-01T02:00:00.000Z')
    const nowIso = new Date(nowMs).toISOString()
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'w4-24a-store-auth-secret-at-least-32-chars',
      cursorSecret: 'w4-24a-store-cursor-secret-at-least-32-chars',
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword: DEFAULT_DEMO_PASSWORD,
      migrationMode: 'apply',
      now: () => new Date(nowMs),
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      trustedOrigins: ['http://localhost'],
    })
    cleanups.push(() => runtime.close())

    const nurseCookie = await signIn(runtime.app, 'followup@demo.clinmesh.local', DEFAULT_DEMO_PASSWORD)
    const nurseActor = (await runtime.moduleHost.ports.resolve(IDENTITY_PORT).resolveSessionContext(new Headers({
      cookie: nurseCookie,
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-followup-nurse',
    }))).actor

    const allowedPatientId = randomUUID()
    const deniedPatientId = randomUUID()
    runtime.fhir.forModule('identity').create(nurseActor, {
      resourceType: 'Patient',
      id: allowedPatientId,
      active: true,
      birthDate: '1975-01-01',
      name: [{ text: '合成允许患者' }],
    })
    runtime.fhir.forModule('identity').create(nurseActor, {
      resourceType: 'Patient',
      id: deniedPatientId,
      active: true,
      birthDate: '1976-02-02',
      name: [{ text: '合成无权患者' }],
    })

    const validCardJson = JSON.stringify({
      protocolId: 'coronary-cad-followup',
      protocolVersion: '1.0.0',
      protocolTitleZh: '冠心病随访方案',
      timepointId: 't-plus-7',
      timepointLabelZh: '第 7 天',
      offsetDays: 7,
      windowBeforeDays: 1,
      windowAfterDays: 3,
      mandatoryInPerson: false,
      goals: ['规律服药'],
      generationMode: 'deterministic-structured-card',
      collectionItems: [
        {
          id: 'chest-pain',
          kind: 'symptom-question',
          conceptCode: '29857009',
          labelZh: '近期是否有胸痛或胸闷加重',
          required: true,
        },
      ],
      educationNodes: [],
    })

    const insertStmt = runtime.database.driver.prepare(`
      INSERT INTO care_work_item (
        workspace_id, epoch, work_item_id, patient_id, organization_id,
        care_plan_id, care_plan_version, timepoint_id, stable_key,
        kind, tier, status, assigned_role_id, due_at, followup_card_json,
        revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, NULL, NULL, 't-plus-7', ?, 'symptom-check', 'routine', 'pending-contact', NULL, ?, ?, 1, ?, ?)
    `)
    insertStmt.run(
      nurseActor.workspaceId, nurseActor.epoch, 'wi-allowed', allowedPatientId,
      nurseActor.organizationId!, 'stable-allowed', nowIso, validCardJson, nowIso, nowIso,
    )
    // 无权行写入不合 schema 的空对象 JSON：若 listForActor 在访问裁决前就解析行或读 Patient，测试会直接失败
    insertStmt.run(
      nurseActor.workspaceId, nurseActor.epoch, 'wi-denied', deniedPatientId,
      nurseActor.organizationId!, 'stable-denied', nowIso, '{}', nowIso, nowIso,
    )

    const fhir = runtime.fhir.forModule('longitudinal-care')
    const tryReadSpy = vi.spyOn(fhir, 'tryRead')
    const readBatchSpy = vi.spyOn(fhir, 'readBatch')
    const readRefsSpy = vi.spyOn(fhir, 'readReferencesBatch')
    const stubAccess = {
      evaluateSubjectAccess: (_actor, subject) => ({
        canRead: subject.patientId === allowedPatientId,
        canWrite: false,
        canClaim: false,
        handoffReadonly: false,
        source: subject.patientId === allowedPatientId ? 'unit-pool' : 'denied',
      }),
    } as AccessJudgmentPort

    const store = workItemStore(runtime.database, fhir, stubAccess, () => undefined)
    const result = store.listForActor(nurseActor, {})
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({
      workItemId: 'wi-allowed',
      patientId: allowedPatientId,
      patientName: '合成允许患者',
    })
    // 确认对无权患者从未发起任何 FHIR Patient 读取
    expect(tryReadSpy.mock.calls.some(call => call[2] === deniedPatientId)).toBe(false)
    expect(readBatchSpy.mock.calls.some(call => call[2].includes(deniedPatientId))).toBe(false)
    expect(readRefsSpy.mock.calls.some(call => call[1].some(ref => ref.id === deniedPatientId))).toBe(false)
  })

  it('publishes access-filtered longitudinal SSE invalidation when patient readFollowup only emits CareOutreachAttempt effects', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w4-24a-outreach-sse-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const nowMs = Date.parse('2026-06-01T02:00:00.000Z')
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'w4-24a-outreach-auth-secret-at-least-32-chars',
      cursorSecret: 'w4-24a-outreach-cursor-secret-at-least-32-chars',
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword: DEFAULT_DEMO_PASSWORD,
      migrationMode: 'apply',
      now: () => new Date(nowMs),
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      trustedOrigins: ['http://localhost'],
    })
    cleanups.push(() => runtime.close())

    const doctorCookie = await signIn(runtime.app, 'doctor@demo.clinmesh.local', DEFAULT_DEMO_PASSWORD)
    const nurseCookie = await signIn(runtime.app, 'followup@demo.clinmesh.local', DEFAULT_DEMO_PASSWORD)
    const registrarCookie = await signIn(runtime.app, 'registrar@demo.clinmesh.local', DEFAULT_DEMO_PASSWORD)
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
    const birthDate = '1968-03-15'
    runtime.fhir.forModule('identity').create(doctorActor, {
      resourceType: 'Patient',
      id: patientId,
      active: true,
      birthDate,
      name: [{ text: '合成患者已读测试' }],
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
                goals: ['规律服药'],
                reason: '院后随访计划',
                unitPool: true,
              }],
            },
          }],
        }],
      },
    })
    expect(edited.status, await edited.clone().text()).toBe(200)
    const editedBody = editClinicalChangesetResponseSchema.parse(await edited.json())
    const groupId = editedBody.data.changeset.groups.find(g => g.status === 'draft')!.groupId
    const preview = await postDoctor('/api/his/v1/clinical-changesets/actions/preview-sign', {
      input: { ...source, expectedRev: editedBody.data.changeset.rev, selectedGroupIds: [groupId] },
    })
    expect(preview.status, await preview.clone().text()).toBe(200)
    const { payloadDigest, expectedVersions } = previewClinicalChangesetSignResponseSchema.parse(await preview.json())
    expect((await postDoctor('/api/his/v1/clinical-changesets/actions/sign', {
      input: {
        ...source,
        expectedRev: editedBody.data.changeset.rev,
        selectedGroupIds: [groupId],
        previewDigest: payloadDigest,
        expectedVersions,
      },
    })).status).toBe(200)

    const clockCtx = { workspaceId: doctorActor.workspaceId, epoch: doctorActor.epoch, scenarioRunId: doctorActor.scenarioRunId }
    const startMs = Date.parse(runtime.commands.businessClock.now(clockCtx))
    runtime.commands.businessClock.advanceTo(clockCtx, new Date(startMs + 8 * 86_400_000).toISOString())
    await runtime.commands.businessClock.waitForDueWork(clockCtx)

    const listRes = await runtime.app.request(`/api/his/v1/longitudinal/work-items?patientId=${patientId}`, { headers: nurseHeaders })
    expect(listRes.status).toBe(200)
    const item = workItemListOutput.parse(await listRes.json()).workItems[0]!

    const postNurse = (path: string, body: unknown) => runtime.app.request(path, {
      method: 'POST',
      headers: { ...nurseHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify(body),
    })
    const claimed = workItemMutationOutput.parse(await (await postNurse(`/api/his/v1/longitudinal/work-items/${item.workItemId}/claim`, {
      input: { expectedRevision: item.revision },
    })).json()).data.workItem
    const issued = issueEntryResponseSchema.parse(await (await postNurse('/api/his/v1/identity/patient-channel/entries', {
      input: { scopeKind: 'followup', scopeId: item.workItemId },
    })).json())
    const contactRes = await postNurse(`/api/his/v1/longitudinal/work-items/${item.workItemId}/record-contact`, {
      input: {
        expectedRevision: claimed.revision,
        connected: true,
        notified: true,
        entryDelivered: true,
        deliveryChannel: 'manual-phone',
        deliveryBasis: '电话交付随访入口',
        outcome: 'entry-delivered',
      },
    })
    expect(contactRes.status, await contactRes.clone().text()).toBe(200)

    // 患者兑换并同意后，先打开两个 SSE 订阅（随访护士有权限；挂号员无权限），再由患者 GET /api/patient-channel/followup 触发 readFollowup（仅发射 CareOutreachAttempt/... 效果）
    const exchangeRes = await runtime.app.request('/api/patient-channel/exchange', {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ entryToken: issued.entryToken, birthDate }),
    })
    expect(exchangeRes.status, await exchangeRes.clone().text()).toBe(200)
    const patientCookie = exchangeRes.headers.get('set-cookie')!.split(';', 1)[0]!
    const patientPageId = exchangeRes.headers.get('x-patient-page')!
    const patientHeaders = { cookie: patientCookie, 'x-patient-page': patientPageId }
    expect((await runtime.app.request('/api/patient-channel/followup/consent', {
      method: 'POST',
      headers: { ...patientHeaders, origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ agree: true }),
    })).status).toBe(200)

    const eventsAbort = new AbortController()
    cleanups.push(async () => { eventsAbort.abort() })
    const nurseEventsRes = await runtime.app.request('/api/his/v1/workspace/events', {
      headers: nurseHeaders,
      signal: eventsAbort.signal,
    })
    const registrarEventsRes = await runtime.app.request('/api/his/v1/workspace/events', {
      headers: { cookie: registrarCookie, [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-registrar' },
      signal: eventsAbort.signal,
    })
    const openReader = (res: Response) => {
      const reader = res.body!.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      return {
        reader,
        async readFrame() {
          while (!buffer.includes('\n')) {
            const chunk = await reader.read()
            if (chunk.done) throw new Error('workspace events stream ended unexpectedly')
            buffer += decoder.decode(chunk.value, { stream: true })
          }
          const idx = buffer.indexOf('\n')
          const line = buffer.slice(0, idx)
          buffer = buffer.slice(idx + 1)
          return workspaceEventFrameSchema.parse(JSON.parse(line))
        },
      }
    }
    const nurseStream = openReader(nurseEventsRes)
    const registrarStream = openReader(registrarEventsRes)
    expect((await nurseStream.readFrame()).type).toBe('ready')
    expect((await registrarStream.readFrame()).type).toBe('ready')

    const readRes = await runtime.app.request('/api/patient-channel/followup', { headers: patientHeaders })
    expect(readRes.status, await readRes.clone().text()).toBe(200)

    // 随访护士必须收到归属父工作项的 longitudinal 失效事件，不能落入 5 秒心跳
    const nurseFrame = await nurseStream.readFrame()
    expect(nurseFrame).toMatchObject({
      type: 'invalidate',
      event: { family: 'longitudinal', subjectId: item.workItemId },
    })

    // 无权限岗位（挂号员）被访问控制过滤，收到的是后续无关事件而非该工作项失效
    const registrarFramePromise = registrarStream.readFrame()
    runtime.commands.businessClock.advanceTo(clockCtx, new Date(startMs + 8 * 86_400_000 + 60_000).toISOString())
    const registrarFrame = await registrarFramePromise
    expect(registrarFrame).toMatchObject({
      type: 'invalidate',
      event: { family: 'clock' },
    })

    await nurseStream.reader.cancel()
    await registrarStream.reader.cancel()
  })
})
