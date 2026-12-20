import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  editClinicalChangesetResponseSchema,
  previewClinicalChangesetSignResponseSchema,
  signClinicalChangesetResponseSchema,
} from '@clinmesh/contracts/clinical-proposal'
import { clinicalFactLedgerSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import { planReadOutput } from '@clinmesh/contracts/care-plan'
import {
  workItemListOutput,
  workItemMutationOutput,
  workItemOutreachListOutput,
  workItemReadOutput,
} from '@clinmesh/contracts/care-work-item'
import {
  channelConsentSchema,
  patientFollowupHandoffResponseSchema,
  patientFollowupReplyResponseSchema,
  patientFollowupSchema,
  patientFollowupWithdrawPlanResponseSchema,
  patientSessionSchema,
} from '@clinmesh/contracts/patient-channel'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { capabilityMatrixResponseSchema } from '@clinmesh/contracts/runtime-assembly'
import { WallBusinessClock, getPresetDefaultEnabledModuleIds } from '../src/kernel/index.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { createAgentScopeResolverFromPorts, createProductionHisToolsBundle } from '../src/modules/agent-runtime/index.ts'
import { DISEASE_PACK_DECLARATION_READ_PORT } from '../src/modules/clinical-evidence/ports.ts'
import { CARE_TEAM_WRITE_PORT, IDENTITY_PORT, PATIENT_CHANNEL_PORT } from '../src/modules/identity/ports.ts'
import { CARE_WORK_ITEM_PORT, LONGITUDINAL_SCOPE_LOOKUP_PORT } from '../src/modules/longitudinal-care/ports.ts'
import { createFollowupNurseAccountFixture } from './fixtures/followup-nurse.ts'
import { PRESET_SMOKE_PASSWORD, createPresetSmokeRuntime, presetSmokeDoctor, presetSmokeLogin } from './fixtures/preset-smoke.ts'

const ORIGIN = 'http://localhost'

async function setupFollowupPlan(
  harness: Awaited<ReturnType<typeof createPresetSmokeRuntime>>,
  options?: { birthDate?: string; gender?: 'male' | 'female'; secondPlan?: boolean },
) {
  const { runtime } = harness
  const admin = await presetSmokeLogin(runtime, harness.adminEmail)
  const doctor = await presetSmokeDoctor(runtime, admin, true)
  const otherDoctor = await presetSmokeDoctor(runtime, admin, false, false)
  const nurse = await createFollowupNurseAccountFixture(runtime, {
    adminCookie: admin.cookie,
    adminPractitionerRoleId: admin.context.actor.practitionerRoleId,
    departmentId: 'dept-w313',
  })
  const nurseHeaders = {
    ...doctor.headers,
    cookie: nurse.cookie,
    'x-clinmesh-practitioner-role': nurse.practitionerRoleId,
  }
  const actor = (await runtime.resolvePort(IDENTITY_PORT).resolveSessionContext(new Headers(doctor.headers))).actor
  const patientId = randomUUID()
  const birthDate = options?.birthDate ?? '1965-05-12'
  runtime.fhir.forModule('identity').create(actor, {
    resourceType: 'Patient',
    id: patientId,
    active: true,
    birthDate,
    ...(options?.gender ? { gender: options.gender } : {}),
    name: [{ text: '合成随访患者' }],
  })
  const source = { subjectKind: 'patient' as const, subjectId: patientId }
  runtime.commands.runInTransaction(() => runtime.resolvePort(CARE_TEAM_WRITE_PORT).recordBackupDoctorTakeover(actor, {
    ...source,
    patientId,
    organizationId: actor.organizationId!,
    practitionerRoleId: actor.practitionerRoleId!,
  }))

  const packsToActivate = options?.secondPlan
    ? [
        { packId: 'coronary-cad', packVersion: '2026-12-11.r1', decisionId: 'followup.main', goals: ['LDL-C < 1.8 mmol/L'] },
        { packId: 't2dm-renal-care', packVersion: '2026-12-11.r1', decisionId: 'followup.t2dm', goals: ['HbA1c < 7.0%'] },
      ]
    : [
        { packId: 'coronary-cad', packVersion: '2026-12-11.r1', decisionId: 'followup.main', goals: ['LDL-C < 1.8 mmol/L'] },
      ]

  const actions = []
  for (const spec of packsToActivate) {
    const patientPacks = `/api/his/v1/patients/${patientId}/disease-pack-bindings`
    expect((await doctor.post(`${patientPacks}/confirm`, {
      input: {
        packId: spec.packId,
        responsibility: { kind: 'patient', id: patientId },
        expectedRevision: 0,
        reason: '长期随访',
        evidence: [{ kind: 'clinician-assessment', note: '合成评估' }],
      },
    })).status).toBe(200)
    expect((await doctor.post(`${patientPacks}/adopt`, {
      input: { ...source, packId: spec.packId, packVersion: spec.packVersion, expectedRevision: 0, reason: '长期随访' },
    })).status).toBe(200)
    const protocol = runtime.resolvePort(DISEASE_PACK_DECLARATION_READ_PORT).getDeclaration(spec.packId, spec.packVersion)!.followUpProtocols[0]!
    actions.push({
      packId: spec.packId,
      packVersion: spec.packVersion,
      kind: 'activate' as const,
      bindingRevision: 1,
      decisionId: spec.decisionId,
      protocol,
      goals: spec.goals,
      reason: '院后随访计划',
      nurseRoleId: nurse.practitionerRoleId,
      unitPool: true,
    })
  }
  const value = { patientId, actions }
  const endpoint = '/api/his/v1/clinical-changesets/actions/'
  const edited = await doctor.post(`${endpoint}edit`, {
    input: { ...source, expectedRev: 0, edits: [{ groupKind: 'longitudinal-action', operations: [{ kind: 'set', fieldPath: 'longitudinal.actions', value }] }] },
  })
  expect(edited.status, await edited.clone().text()).toBe(200)
  const changeset = editClinicalChangesetResponseSchema.parse(await edited.json()).data.changeset
  const groupId = changeset.groups.find(g => g.status === 'draft')!.groupId
  const preview = await doctor.post(`${endpoint}preview-sign`, {
    input: { ...source, expectedRev: changeset.rev, selectedGroupIds: [groupId] },
  })
  expect(preview.status, await preview.clone().text()).toBe(200)
  const { payloadDigest, expectedVersions } = previewClinicalChangesetSignResponseSchema.parse(await preview.json())
  const signed = await doctor.post(`${endpoint}sign`, {
    input: { ...source, expectedRev: changeset.rev, selectedGroupIds: [groupId], previewDigest: payloadDigest, expectedVersions },
  })
  expect(signed.status, await signed.clone().text()).toBe(200)
  const signData = signClinicalChangesetResponseSchema.parse(await signed.json())
  const planIds = signData.effects.filter(e => e.reference.startsWith('CarePlan/')).map(e => e.reference.split('/')[1]!)

  return {
    admin,
    doctor,
    otherDoctor,
    nurse,
    nurseHeaders,
    actor,
    patientId,
    birthDate,
    planId: planIds[0]!,
    secondPlanId: planIds[1],
  }
}

it('W4-13a 护士/医生签发与换领 7 天随访入口、record-contact 校验有效入口并同事务写 care_outreach_attempt、外发查询与能力矩阵人工触达', async () => {
  let wallMs = Date.parse('2026-06-01T02:00:00.000Z')
  const harness = await createPresetSmokeRuntime('p-03', { now: () => new Date(wallMs) })
  try {
    const { runtime } = harness
    const { admin, doctor, otherDoctor, nurse, nurseHeaders, actor, patientId, birthDate } = await setupFollowupPlan(harness)
    const clockCtx = { workspaceId: actor.workspaceId, epoch: actor.epoch, scenarioRunId: actor.scenarioRunId }
    const advanceTo = async (iso: string) => {
      wallMs = Date.parse(iso)
      if (runtime.businessClock instanceof WallBusinessClock) runtime.businessClock.triggerTick(clockCtx)
      else runtime.businessClock.advanceTo(clockCtx, iso)
      await runtime.businessClock.waitForDueWork(clockCtx)
    }

    // 能力矩阵如实标明 patient-channel 未接通知端口时采用人工触达
    const capsRes = await runtime.app.request('/api/assembly/v1/capabilities', { headers: doctor.headers })
    expect(capsRes.status).toBe(200)
    const caps = capabilityMatrixResponseSchema.parse(await capsRes.json())
    const patientChannelCap = caps.items.find(i => i.portKey === 'patient-channel')
    expect(patientChannelCap).toMatchObject({
      provider: 'unconnected',
      readOnly: true,
      outreachMode: 'manual-contact',
    })
    expect(patientChannelCap?.sourceLabelZh).toContain('人工触达')

    // 推进至 T+7 生成随访工作项
    const t7Iso = new Date(wallMs + 8 * 86_400_000).toISOString()
    await advanceTo(t7Iso)
    const listed = workItemListOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items?patientId=${patientId}`, { headers: nurseHeaders },
    )).json())
    expect(listed.workItems).toHaveLength(1)
    const workItem = listed.workItems[0]!

    const postAs = (headers: Record<string, string>, path: string, body: unknown, key = randomUUID()) => runtime.app.request(path, {
      method: 'POST',
      headers: { ...headers, origin: ORIGIN, 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify(body),
    })

    // 1. 尚未签发有效随访入口时，record-contact 标记 entryDelivered=true 被拒绝且不启动回复计时
    const deliverWithoutEntry = await postAs(nurseHeaders, `/api/his/v1/longitudinal/work-items/${workItem.workItemId}/record-contact`, {
      input: {
        expectedRevision: workItem.revision,
        connected: true,
        notified: true,
        entryDelivered: true,
        deliveryChannel: 'manual-phone',
        deliveryBasis: '电话通知并交付随访链接',
        outcome: 'entry-delivered',
      },
    })
    expect(deliverWithoutEntry.status).toBe(409)

    // 未接通联系不需要已有入口，同事务写入 care_outreach_attempt(unreachable) 且不启窗
    const unreachableRes = await postAs(nurseHeaders, `/api/his/v1/longitudinal/work-items/${workItem.workItemId}/record-contact`, {
      input: {
        expectedRevision: workItem.revision,
        connected: false,
        notified: false,
        entryDelivered: false,
        phoneVerificationSummary: '首次电话无人接听',
        outcome: 'unreachable',
      },
    })
    expect(unreachableRes.status, await unreachableRes.clone().text()).toBe(200)
    const afterUnreachable = workItemMutationOutput.parse(await unreachableRes.json()).data.workItem
    expect(afterUnreachable.deliveredAt).toBeNull()
    expect(afterUnreachable.replyDeadlineAt).toBeNull()

    // 2. 无关医生不可签发；随访护士与责任医生可签发 7 天一次性入口，返回 /p/followup#<token>
    const otherIssue = await postAs(otherDoctor.headers, '/api/his/v1/identity/patient-channel/entries', {
      input: { scopeKind: 'followup', scopeId: workItem.workItemId },
    })
    expect(otherIssue.status).toBe(403)

    const issueKey1 = randomUUID()
    const issueRes1 = await postAs(nurseHeaders, '/api/his/v1/identity/patient-channel/entries', {
      input: { scopeKind: 'followup', scopeId: workItem.workItemId },
    }, issueKey1)
    expect(issueRes1.status, await issueRes1.clone().text()).toBe(200)
    const issued1 = issueEntryResponseSchema.parse(await issueRes1.json())
    expect(issued1.entryToken).toBeTruthy()
    expect(issued1.entryPath).toBe(`/p/followup#${issued1.entryToken}`)
    expect(Date.parse(issued1.data.expiresAt) - Date.parse(t7Iso)).toBe(7 * 86_400_000)

    // 同幂等键重放不返回明文令牌或 entryPath
    const issueReplay = await postAs(nurseHeaders, '/api/his/v1/identity/patient-channel/entries', {
      input: { scopeKind: 'followup', scopeId: workItem.workItemId },
    }, issueKey1)
    expect(issueReplay.status).toBe(200)
    const replayBody = await issueReplay.json()
    expect(replayBody).not.toHaveProperty('entryToken')
    expect(replayBody).not.toHaveProperty('entryPath')

    // 责任医生换领新入口 -> 旧入口立即作废
    const issueRes2 = await postAs(doctor.headers, '/api/his/v1/identity/patient-channel/entries', {
      input: { scopeKind: 'followup', scopeId: workItem.workItemId },
    })
    expect(issueRes2.status, await issueRes2.clone().text()).toBe(200)
    const issued2 = issueEntryResponseSchema.parse(await issueRes2.json())
    expect(issued2.entryToken).not.toBe(issued1.entryToken)
    expect(issued2.entryPath).toBe(`/p/followup#${issued2.entryToken}`)

    const oldExchange = await runtime.app.request('/api/patient-channel/exchange', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ entryToken: issued1.entryToken, birthDate }),
    })
    expect(oldExchange.status).toBe(401)

    // 3. 已有有效随访入口后，护士登记实际交付 -> 同事务写 care_outreach_attempt(delivered) 并启窗，重放不续期
    const deliverKey = randomUUID()
    const deliverRes = await postAs(nurseHeaders, `/api/his/v1/longitudinal/work-items/${workItem.workItemId}/record-contact`, {
      input: {
        expectedRevision: afterUnreachable.revision,
        connected: true,
        notified: true,
        entryDelivered: true,
        deliveryChannel: 'manual-phone',
        deliveryBasis: '电话核实本人并发送随访入口',
        phoneVerificationSummary: '已告知第 7 天随访',
        outcome: 'entry-delivered',
      },
    }, deliverKey)
    expect(deliverRes.status, await deliverRes.clone().text()).toBe(200)
    const delivered = workItemMutationOutput.parse(await deliverRes.json()).data.workItem
    expect(delivered.status).toBe('awaiting-patient')
    expect(delivered.deliveredAt).toBe(t7Iso)
    expect(delivered.replyDeadlineAt).toBe(new Date(Date.parse(t7Iso) + 2 * 86_400_000).toISOString())

    // 4. 按工作项查询外发与原始问答记录：护士与责任医生可读，无关人员 403，绝不返回明文入口令牌
    const outreachRes = await runtime.app.request(
      `/api/his/v1/longitudinal/work-items/${workItem.workItemId}/outreach-attempts`,
      { headers: nurseHeaders },
    )
    expect(outreachRes.status, await outreachRes.clone().text()).toBe(200)
    const outreachRaw = await outreachRes.text()
    expect(outreachRaw).not.toContain(issued1.entryToken!)
    expect(outreachRaw).not.toContain(issued2.entryToken!)
    const outreach = workItemOutreachListOutput.parse(JSON.parse(outreachRaw))
    expect(outreach.workItemId).toBe(workItem.workItemId)
    expect(outreach.attempts).toHaveLength(2)
    expect(outreach.attempts[0]).toMatchObject({
      outreachKind: 'phone-call',
      channel: 'manual-phone',
      triggerSource: 'manual-contact',
      status: 'unreachable',
      callConnected: false,
      deliveredAt: null,
    })
    expect(outreach.attempts[1]).toMatchObject({
      outreachKind: 'phone-call',
      channel: 'manual-phone',
      triggerSource: 'manual-contact',
      status: 'delivered',
      callConnected: true,
      deliveredAt: t7Iso,
      deliveredByRoleId: nurse.practitionerRoleId,
      patientChannelSessionId: issued2.data.sessionId,
    })

    // 管理员无权查询（403）
    const adminOutreachForbidden = await runtime.app.request(
      `/api/his/v1/longitudinal/work-items/${workItem.workItemId}/outreach-attempts`,
      { headers: { cookie: admin.cookie, 'x-clinmesh-practitioner-role': admin.context.actor.practitionerRoleId! } },
    )
    expect(adminOutreachForbidden.status).toBe(403)

    // 智能体作用域守卫：绑定同患者可读，跨患者 AGENT_SCOPE_CONFLICT
    const identity = runtime.resolvePort(IDENTITY_PORT)
    const delegated = await identity.resolveDelegatedSessionBinding!(new Headers(doctor.headers))
    let boundPatient = patientId
    const tools = createProductionHisToolsBundle({
      scopeResolver: createAgentScopeResolverFromPorts({
        fhir: runtime.fhir,
        commands: runtime.commands,
        getLongitudinal: () => runtime.resolvePort(LONGITUDINAL_SCOPE_LOOKUP_PORT),
      }),
      getSessionScope: () => undefined,
      getDelegatedSessionContext: () => ({
        ...doctor.context.actor,
        actorId: 'actor-clinician-assistant',
        delegatingActorId: actor.actorId,
        delegatedSessionId: delegated.authSessionId,
        practitionerId: actor.practitionerId!,
        practitionerRoleId: actor.practitionerRoleId!,
        organizationId: actor.organizationId!,
        locationId: actor.locationId!,
        origin: ORIGIN,
        caseId: null,
        encounterId: null,
        patientId: boundPatient,
      }),
      getDispatcher: () => ({ dispatch: async request => runtime.app.fetch(request) }),
      onMutationCommitted: async () => undefined,
    })
    await expect(tools.executeHisOperation(1, 'longitudinal.work-item.outreach.list', { workItemId: workItem.workItemId }))
      .resolves.toMatchObject({ workItemId: workItem.workItemId, attempts: expect.arrayContaining([expect.objectContaining({ status: 'delivered' })]) })
    boundPatient = randomUUID()
    await expect(tools.executeHisOperation(1, 'longitudinal.work-item.outreach.list', { workItemId: workItem.workItemId }))
      .rejects.toThrow('AGENT_SCOPE_CONFLICT')

    // 4.5 已交接只读随访护士（可读但不可写/不可签发）不可签发/作废患者入口（403）；二次交付时入口已过期必须拒绝（409）
    const nurse2 = await createFollowupNurseAccountFixture(runtime, {
      adminCookie: admin.cookie,
      adminPractitionerRoleId: admin.context.actor.practitionerRoleId,
      departmentId: 'dept-w313',
      email: `followup-nurse-2-${randomUUID().slice(0, 8)}@demo.clinmesh.local`,
    })
    const nurse2Headers = {
      ...doctor.headers,
      cookie: nurse2.cookie,
      'x-clinmesh-practitioner-role': nurse2.practitionerRoleId,
    }
    runtime.commands.runInTransaction(() => {
      runtime.resolvePort(CARE_TEAM_WRITE_PORT).recordFollowupNurse(actor, {
        subjectKind: 'care-plan',
        subjectId: workItem.carePlanId!,
        patientId,
        organizationId: 'dept-w313',
        practitionerRoleId: nurse2.practitionerRoleId,
        sourceKind: 'followup-claim',
        sourceReference: `CareWorkItem/${workItem.workItemId}`,
      })
      runtime.database.driver.prepare(`
        UPDATE care_team_assignment
        SET status = 'handed-off-readonly', ended_at = ?, readonly_until = ?
        WHERE workspace_id = ? AND epoch = ? AND subject_kind = 'care-plan' AND subject_id = ?
          AND team_role = 'followup-nurse' AND practitioner_role_id = ? AND status = 'active'
      `).run(
        new Date(wallMs).toISOString(),
        new Date(wallMs + 3 * 86_400_000).toISOString(),
        actor.workspaceId,
        actor.epoch,
        workItem.carePlanId!,
        nurse.practitionerRoleId,
      )
    })
    // 确认原随访护士处于交接只读态：可读工作项（200），但签发/作废随访入口被拒绝（403）
    const handedOffNurseRead = await runtime.app.request(
      `/api/his/v1/longitudinal/work-items/${workItem.workItemId}`, { headers: nurseHeaders },
    )
    expect(handedOffNurseRead.status).toBe(200)
    const handedOffNurseIssue = await postAs(nurseHeaders, '/api/his/v1/identity/patient-channel/entries', {
      input: { scopeKind: 'followup', scopeId: workItem.workItemId },
    })
    expect(handedOffNurseIssue.status).toBe(403)
    const activeNurse2Issue = await postAs(nurse2Headers, '/api/his/v1/identity/patient-channel/entries', {
      input: { scopeKind: 'followup', scopeId: workItem.workItemId },
    })
    expect(activeNurse2Issue.status).toBe(200)

    // 快进 8 天令当前入口过期后，未换领入口再次登记 entryDelivered=true 必须被 409 拒绝
    await advanceTo(new Date(wallMs + 8 * 86_400_000).toISOString())
    const redeliverExpired = await postAs(nurse2Headers, `/api/his/v1/longitudinal/work-items/${workItem.workItemId}/record-contact`, {
      input: {
        expectedRevision: delivered.revision,
        connected: true,
        notified: true,
        entryDelivered: true,
        deliveryChannel: 'manual-phone',
        deliveryBasis: '入口过期后未换领再次交付',
        outcome: 'entry-delivered',
      },
    })
    expect(redeliverExpired.status).toBe(409)

    // 5. 患者死亡关闭后拒绝签发新随访入口
    runtime.resolvePort(PATIENT_CHANNEL_PORT).closeForDeath({
      workspaceId: actor.workspaceId,
      epoch: actor.epoch,
      patientId,
    })
    const deceasedIssue = await postAs(nurse2Headers, '/api/his/v1/identity/patient-channel/entries', {
      input: { scopeKind: 'followup', scopeId: workItem.workItemId },
    })
    expect(deceasedIssue.status).toBe(403)
  } finally {
    await harness.close()
  }
})

it('W4-13a 患者端随访全链路：出生日期锁定/兑换、越域 403、AI 同意、常规与红旗回复（待采信/重放/回滚）、转人工与两级退订', async () => {
  let wallMs = Date.parse('2026-06-01T02:00:00.000Z')
  const harness = await createPresetSmokeRuntime('p-03', { now: () => new Date(wallMs) })
  try {
    const { runtime } = harness
    const { doctor, nurse, nurseHeaders, actor, patientId, birthDate, planId, secondPlanId } = await setupFollowupPlan(harness, { secondPlan: true })
    expect(secondPlanId).toBeTruthy()
    const clockCtx = { workspaceId: actor.workspaceId, epoch: actor.epoch, scenarioRunId: actor.scenarioRunId }
    const advanceTo = async (iso: string) => {
      wallMs = Date.parse(iso)
      if (runtime.businessClock instanceof WallBusinessClock) runtime.businessClock.triggerTick(clockCtx)
      else runtime.businessClock.advanceTo(clockCtx, iso)
      await runtime.businessClock.waitForDueWork(clockCtx)
    }

    // 推进至 T+15 生成两个计划的多条工作项（coronary-cad: T+7, T+14；diabetes-t2dm: 首时点）
    await advanceTo(new Date(wallMs + 15 * 86_400_000).toISOString())
    const allItems = workItemListOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items?patientId=${patientId}`, { headers: nurseHeaders },
    )).json()).workItems
    const cadItems = allItems.filter(i => i.carePlanId === planId)
    const t2dmItems = allItems.filter(i => i.carePlanId === secondPlanId)
    expect(cadItems.length).toBeGreaterThanOrEqual(2)
    expect(t2dmItems.length).toBeGreaterThanOrEqual(1)
    const cadT7 = cadItems.find(i => i.timepointId === 't-plus-7')!
    const cadT14 = cadItems.find(i => i.timepointId === 't-plus-14')!
    const t2dmFirst = t2dmItems[0]!

    const postAs = (headers: Record<string, string>, path: string, body: unknown, key = randomUUID()) => runtime.app.request(path, {
      method: 'POST',
      headers: { ...headers, origin: ORIGIN, 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify(body),
    })

    const issueAndExchange = async (workItemId: string) => {
      const issued = issueEntryResponseSchema.parse(await (await postAs(nurseHeaders, '/api/his/v1/identity/patient-channel/entries', {
        input: { scopeKind: 'followup', scopeId: workItemId },
      })).json())
      const exchangeRes = await runtime.app.request('/api/patient-channel/exchange', {
        method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ entryToken: issued.entryToken, birthDate }),
      })
      expect(exchangeRes.status, await exchangeRes.clone().text()).toBe(200)
      const setCookie = exchangeRes.headers.get('set-cookie') ?? ''
      expect(setCookie).toContain('Path=/api/patient-channel')
      expect(setCookie).toContain('HttpOnly')
      expect(setCookie).toContain('SameSite=Strict')
      const pageId = exchangeRes.headers.get('x-patient-page') ?? ''
      expect(pageId).toBe(issued.data.sessionId)
      const session = patientSessionSchema.parse(await exchangeRes.json())
      expect(session).toMatchObject({ scopeKind: 'followup', scopeId: workItemId, verified: true })
      const cookie = setCookie.split(';')[0]!
      return {
        entryToken: issued.entryToken!,
        cookie,
        pageId,
        headers: { cookie, 'x-patient-page': pageId },
      }
    }

    // 1. 出生日期连续失败锁定验证（在 t2dmFirst 的独立工作项上测试前 1 次失败，避免锁住主测试工作项）
    const lockTestIssued = issueEntryResponseSchema.parse(await (await postAs(nurseHeaders, '/api/his/v1/identity/patient-channel/entries', {
      input: { scopeKind: 'followup', scopeId: cadT14.workItemId },
    })).json())
    const wrongDob = await runtime.app.request('/api/patient-channel/exchange', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ entryToken: lockTestIssued.entryToken, birthDate: '1999-12-31' }),
    })
    expect(wrongDob.status).toBe(401)
    expect(await wrongDob.json()).toMatchObject({ error: { code: 'PATIENT_CHANNEL_VERIFICATION_FAILED' } })

    // 2. 签发并登记 cadT7 交付，随后兑换患者会话
    const sessionT7 = await issueAndExchange(cadT7.workItemId)
    expect((await postAs(nurseHeaders, `/api/his/v1/longitudinal/work-items/${cadT7.workItemId}/record-contact`, {
      input: {
        expectedRevision: cadT7.revision,
        connected: true,
        notified: true,
        entryDelivered: true,
        deliveryChannel: 'manual-phone',
        deliveryBasis: '电话交付第 7 天随访链接',
        outcome: 'entry-delivered',
      },
    })).status).toBe(200)

    // 越域检查：用 followup Cookie 访问 /results 返回 403 PATIENT_CHANNEL_SCOPE_DENIED；错误 X-Patient-Page 返回 403
    const crossScopeRes = await runtime.app.request('/api/patient-channel/results', { headers: sessionT7.headers })
    expect(crossScopeRes.status).toBe(403)
    expect(await crossScopeRes.json()).toMatchObject({ error: { code: 'PATIENT_CHANNEL_SCOPE_DENIED' } })

    const badPageRes = await runtime.app.request('/api/patient-channel/followup', {
      headers: { cookie: sessionT7.cookie, 'x-patient-page': randomUUID() },
    })
    expect(badPageRes.status).toBe(403)
    expect(await badPageRes.json()).toMatchObject({ error: { code: 'PATIENT_CHANNEL_SCOPE_DENIED' } })

    // 3. 未同意前：GET 返回院后随访说明（如实标明规则收集与人工复核）与 pending 状态（不展开问答卡），直接 POST /reply 被拦截 409 CARE_PLAN_CONSENT_REQUIRED
    const beforeConsentRes = await runtime.app.request('/api/patient-channel/followup', { headers: sessionT7.headers })
    expect(beforeConsentRes.status, await beforeConsentRes.clone().text()).toBe(200)
    const beforeConsent = patientFollowupSchema.parse(await beforeConsentRes.json())
    expect(beforeConsent.consentStatus).toBe('pending')
    expect(beforeConsent.aiDisclosure.assistantName).toBe('ClinMesh 院后随访登记')
    expect(beforeConsent.aiDisclosure.assistantName).not.toContain('AI')
    expect(beforeConsent.aiDisclosure.summary).toContain('规则')
    expect(beforeConsent.aiDisclosure.summary).toContain('人工复核')
    expect(beforeConsent.card).toBeNull()
    expect(beforeConsent.canSubmitReply).toBe(false)

    const replyBeforeConsent = await runtime.app.request('/api/patient-channel/followup/reply', {
      method: 'POST',
      headers: { ...sessionT7.headers, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        items: [{ collectionItemId: 't7-chest-pain', answerKind: 'option', presence: 'absent', rawAnswerText: '没有胸痛' }],
      }),
    })
    expect(replyBeforeConsent.status).toBe(409)
    expect(await replyBeforeConsent.json()).toMatchObject({ error: { code: 'CARE_PLAN_CONSENT_REQUIRED' } })

    // 4. 患者点击同意 -> 持久写入 patient_channel_consent 与 FHIR Consent，再读 GET 渲染目标与随访卡
    const consentRes = await runtime.app.request('/api/patient-channel/followup/consent', {
      method: 'POST',
      headers: { ...sessionT7.headers, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ agree: true }),
    })
    expect(consentRes.status, await consentRes.clone().text()).toBe(200)
    expect(channelConsentSchema.parse(await consentRes.json())).toEqual({ status: 'consented' })

    const fhirConsent = runtime.fhir.forModule('identity').read(actor, 'Consent', patientId)
    expect(fhirConsent).toMatchObject({ resourceType: 'Consent', status: 'active', decision: 'permit' })

    const afterConsent = patientFollowupSchema.parse(await (await runtime.app.request(
      '/api/patient-channel/followup', { headers: sessionT7.headers },
    )).json())
    expect(afterConsent.consentStatus).toBe('consented')
    expect(afterConsent.goals).toEqual(['LDL-C < 1.8 mmol/L'])
    expect(afterConsent.card).not.toBeNull()
    expect(afterConsent.canSubmitReply).toBe(true)
    expect(afterConsent.card?.collectionItems.find(c => c.id === 't7-dapt-discontinuation-intent')?.choiceMode).toBe('discontinuation-intent')
    expect(afterConsent.card?.collectionItems.find(c => c.id === 't7-dapt-adherence')?.choiceMode).toBe('medication-adherence')

    // 已读回执走 commands.execute 写入 care_outreach_attempt(read) 与审计日志，重复读取不重复生成回执
    const readAuditCount1 = (runtime.database.driver.prepare(
      "SELECT COUNT(*) AS total FROM audit_log WHERE workspace_id=? AND epoch=? AND actor_id='system:patient-channel' AND operation='longitudinal.followup.read'",
    ).get(actor.workspaceId, actor.epoch) as { total: number }).total
    const readReceiptCount1 = (runtime.database.driver.prepare(
      "SELECT COUNT(*) AS total FROM command_receipt WHERE workspace_id=? AND epoch=? AND operation='longitudinal.followup.read'",
    ).get(actor.workspaceId, actor.epoch) as { total: number }).total
    expect(readAuditCount1).toBe(1)
    expect(readReceiptCount1).toBe(1)
    const outreachAfterRead = workItemOutreachListOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items/${cadT7.workItemId}/outreach-attempts`, { headers: nurseHeaders },
    )).json())
    expect(outreachAfterRead.attempts.some(a => a.status === 'read' && a.readAt !== null)).toBe(true)
    expect((await runtime.app.request('/api/patient-channel/followup', { headers: sessionT7.headers })).status).toBe(200)
    const readReceiptCount2 = (runtime.database.driver.prepare(
      "SELECT COUNT(*) AS total FROM command_receipt WHERE workspace_id=? AND epoch=? AND operation='longitudinal.followup.read'",
    ).get(actor.workspaceId, actor.epoch) as { total: number }).total
    expect(readReceiptCount2).toBe(1)

    // 边界校验：空白字符串与重复 collectionItemId 在入口 Schema 层被 400 拦截（绝不触发未捕获 500）
    const blankHandoffReason = await runtime.app.request('/api/patient-channel/followup/handoff', {
      method: 'POST',
      headers: { ...sessionT7.headers, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ idempotencyKey: randomUUID(), reason: '   ' }),
    })
    expect(blankHandoffReason.status).toBe(400)

    const blankWithdrawReason = await runtime.app.request('/api/patient-channel/followup/withdraw-plan', {
      method: 'POST',
      headers: { ...sessionT7.headers, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ confirmed: true, idempotencyKey: randomUUID(), reason: '   ' }),
    })
    expect(blankWithdrawReason.status).toBe(400)

    const blankRawAnswer = await runtime.app.request('/api/patient-channel/followup/reply', {
      method: 'POST',
      headers: { ...sessionT7.headers, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        items: [{ collectionItemId: 't7-chest-pain', answerKind: 'option', presence: 'absent', rawAnswerText: '   ' }],
      }),
    })
    expect(blankRawAnswer.status).toBe(400)

    const duplicateItemReply = await runtime.app.request('/api/patient-channel/followup/reply', {
      method: 'POST',
      headers: { ...sessionT7.headers, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        items: [
          { collectionItemId: 't7-chest-pain', answerKind: 'option', presence: 'present', rawAnswerText: '有胸痛' },
          { collectionItemId: 't7-chest-pain', answerKind: 'option', presence: 'absent', rawAnswerText: '没有胸痛' },
          { collectionItemId: 't7-major-bleeding', answerKind: 'option', presence: 'absent', rawAnswerText: '没有' },
          { collectionItemId: 't7-minor-bleeding', answerKind: 'option', presence: 'absent', rawAnswerText: '没有' },
          { collectionItemId: 't7-dapt-adherence', answerKind: 'option', presence: 'present', adherenceStatus: 'adherent', rawAnswerText: '按医嘱规律服药' },
          { collectionItemId: 't7-dapt-discontinuation-intent', answerKind: 'option', presence: 'absent', rawAnswerText: '没有停药想法' },
          { collectionItemId: 't7-statin-adherence', answerKind: 'option', presence: 'present', adherenceStatus: 'adherent', rawAnswerText: '按医嘱规律服药' },
        ],
      }),
    })
    expect(duplicateItemReply.status).toBe(400)

    // 5. 提交失败回滚：全量必填项 + 非法 collectionItemId -> 返回 409 并完整回滚事实、工作项与外发记录
    const allRequiredItems = [
      { collectionItemId: 't7-chest-pain', answerKind: 'option' as const, presence: 'present' as const, rawAnswerText: '有持续胸痛' },
      { collectionItemId: 't7-major-bleeding', answerKind: 'option' as const, presence: 'absent' as const, rawAnswerText: '没有黑便或呕血' },
      { collectionItemId: 't7-minor-bleeding', answerKind: 'option' as const, presence: 'absent' as const, rawAnswerText: '无轻微出血' },
      { collectionItemId: 't7-dapt-adherence', answerKind: 'option' as const, presence: 'present' as const, adherenceStatus: 'adherent' as const, rawAnswerText: '按医嘱规律服药' },
      { collectionItemId: 't7-dapt-discontinuation-intent', answerKind: 'option' as const, presence: 'absent' as const, rawAnswerText: '没有停药想法' },
      { collectionItemId: 't7-statin-adherence', answerKind: 'unknown' as const, presence: 'unknown' as const, unknownReason: 'cant-remember' as const, rawAnswerText: '记不清' },
    ]
    const badReply = await runtime.app.request('/api/patient-channel/followup/reply', {
      method: 'POST',
      headers: { ...sessionT7.headers, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        items: [
          ...allRequiredItems,
          { collectionItemId: 'non-existent-item', answerKind: 'option', presence: 'absent', rawAnswerText: '无效条目' },
        ],
      }),
    })
    expect(badReply.status).toBe(409)
    const afterBadOutreach = workItemOutreachListOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items/${cadT7.workItemId}/outreach-attempts`, { headers: nurseHeaders },
    )).json())
    expect(afterBadOutreach.attempts.filter(a => a.triggerSource === 'patient-channel-reply')).toHaveLength(0)
    const factsAfterRollback = (runtime.database.driver.prepare(
      "SELECT COUNT(*) AS total FROM clinical_reported_fact WHERE workspace_id=? AND epoch=? AND patient_id=? AND source_system_id='clinmesh-followup-reply'",
    ).get(actor.workspaceId, actor.epoch, patientId) as { total: number }).total
    expect(factsAfterRollback).toBe(0)

    // 6. 红旗回复 + “记不清” unknown 项 + 同幂等键重放（模拟响应丢失）
    const replyKey = randomUUID()
    const redFlagBody = {
      idempotencyKey: replyKey,
      items: allRequiredItems,
    }
    const replyRes1 = await runtime.app.request('/api/patient-channel/followup/reply', {
      method: 'POST',
      headers: { ...sessionT7.headers, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify(redFlagBody),
    })
    expect(replyRes1.status, await replyRes1.clone().text()).toBe(200)
    const replyData1 = patientFollowupReplyResponseSchema.parse(await replyRes1.json())
    expect(replyData1.triageSeverity).toBe('urgent-red-flag')
    expect(replyData1.medicalGuidance).toContain('急诊')
    expect(replyData1.escalated).toBe(true)

    // 同幂等键重放 -> 原样返回同一 attemptId，绝不重复落盘
    const replyRes2 = await runtime.app.request('/api/patient-channel/followup/reply', {
      method: 'POST',
      headers: { ...sessionT7.headers, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify(redFlagBody),
    })
    expect(replyRes2.status).toBe(200)
    expect(patientFollowupReplyResponseSchema.parse(await replyRes2.json())).toEqual(replyData1)

    // 换新幂等键重复提交常规回复 -> 必须 409 WORKFLOW_CONFLICT 拒绝，不得覆写红旗分档或降级 pending-escalation
    const duplicateKeyReply = await runtime.app.request('/api/patient-channel/followup/reply', {
      method: 'POST',
      headers: { ...sessionT7.headers, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        items: allRequiredItems.map(item => item.collectionItemId === 't7-chest-pain'
          ? { ...item, presence: 'absent', rawAnswerText: '没有胸痛' }
          : item),
      }),
    })
    expect(duplicateKeyReply.status).toBe(409)
    expect(await duplicateKeyReply.json()).toMatchObject({ error: { code: 'WORKFLOW_CONFLICT' } })
    const cadT7AfterDuplicate = workItemReadOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items/${cadT7.workItemId}`, { headers: nurseHeaders },
    )).json()).workItem
    expect(cadT7AfterDuplicate.tier).toBe('urgent-red-flag')
    expect(cadT7AfterDuplicate.status).toBe('pending-escalation')
    expect(cadT7AfterDuplicate.triageResult?.severity).toBe('urgent-red-flag')

    // 核验待采信事实（clinmesh-followup-reply，含 unknown 不入评分与红线）及 care_outreach_attempt 原始问答
    const ledger = clinicalFactLedgerSchema.parse(await (await runtime.app.request(
      `/api/his/v1/patients/${patientId}/clinical-fact-ledger?subjectKind=care-plan&subjectId=${planId}`, { headers: doctor.headers },
    )).json())
    const followupFacts = ledger.facts.filter(f => f.provenance.sourceSystemId === 'clinmesh-followup-reply')
    expect(followupFacts).toHaveLength(6)
    expect(followupFacts.every(f => f.verificationStatus === 'provisional' && f.qualityFlags.includes('reported-unverified'))).toBe(true)
    const unknownFact = followupFacts.find(f => f.presence === 'unknown')
    expect(unknownFact?.value.normalizedValue).toBeNull()

    const t7Outreach = workItemOutreachListOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items/${cadT7.workItemId}/outreach-attempts`, { headers: nurseHeaders },
    )).json())
    const replyAttempts = t7Outreach.attempts.filter(a => a.triggerSource === 'patient-channel-reply')
    expect(replyAttempts).toHaveLength(1)
    expect(replyAttempts[0]!.qaPayload?.items).toHaveLength(6)

    // 7. 常规回复（含单位换算校验 422 WORK_ITEM_INVALID_UNIT 与 UCUM 别名归一化）+ 护士先认领后患者转人工的认领权流转（在 cadT14 上演示）
    const nurseClaimT14Res = await postAs(nurseHeaders, `/api/his/v1/longitudinal/work-items/${cadT14.workItemId}/claim`, {
      input: { expectedRevision: cadT14.revision },
    })
    expect(nurseClaimT14Res.status, await nurseClaimT14Res.clone().text()).toBe(200)
    const cadT14Claimed = workItemMutationOutput.parse(await nurseClaimT14Res.json()).data.workItem
    expect(cadT14Claimed.claimedByRoleId).toBe(nurse.practitionerRoleId)

    const sessionT14 = await issueAndExchange(cadT14.workItemId)
    const handoffKey = randomUUID()
    const handoffRes = await runtime.app.request('/api/patient-channel/followup/handoff', {
      method: 'POST',
      headers: { ...sessionT14.headers, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ idempotencyKey: handoffKey, reason: '想电话咨询用药细节' }),
    })
    expect(handoffRes.status, await handoffRes.clone().text()).toBe(200)
    const handoffData = patientFollowupHandoffResponseSchema.parse(await handoffRes.json())
    expect(handoffData).toMatchObject({ workItemId: cadT14.workItemId, status: 'pending-escalation', handedOff: true })

    const t14AfterHandoff = workItemReadOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items/${cadT14.workItemId}`, { headers: nurseHeaders },
    )).json()).workItem
    expect(t14AfterHandoff.status).toBe('pending-escalation')
    expect(t14AfterHandoff.tier).toBe('same-day-manual')
    expect(t14AfterHandoff.assignedRoleId).toBe(actor.practitionerRoleId)
    expect(t14AfterHandoff.escalatedToRoleId).toBe(actor.practitionerRoleId)
    expect(t14AfterHandoff.claimedByRoleId).toBeNull()
    expect(t14AfterHandoff.claimedAt).toBeNull()

    const handoffAudit = runtime.database.driver.prepare(
      "SELECT COUNT(*) AS total FROM audit_log WHERE workspace_id=? AND epoch=? AND operation='longitudinal.work-item.claim-handoff'",
    ).get(actor.workspaceId, actor.epoch) as { total: number }
    expect(handoffAudit.total).toBeGreaterThanOrEqual(1)

    // 不兼容单位（血压卡片声明 mmHg，提交 kg）必须返回 422 WORK_ITEM_INVALID_UNIT 且不落盘回复或事实
    const invalidUnitReplyRes = await runtime.app.request('/api/patient-channel/followup/reply', {
      method: 'POST',
      headers: { ...sessionT14.headers, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        items: [
          { collectionItemId: 't14-chest-pain', answerKind: 'option', presence: 'absent', rawAnswerText: '没有' },
          { collectionItemId: 't14-major-bleeding', answerKind: 'option', presence: 'absent', rawAnswerText: '没有' },
          { collectionItemId: 't14-minor-bleeding', answerKind: 'option', presence: 'absent', rawAnswerText: '没有' },
          { collectionItemId: 't14-systolic-bp', answerKind: 'measurement', presence: 'present', numericValue: 122, unit: 'kg', rawAnswerText: '122 kg' },
          { collectionItemId: 't14-diastolic-bp', answerKind: 'measurement', presence: 'present', numericValue: 76, unit: 'mmHg', rawAnswerText: '76 mmHg' },
          { collectionItemId: 't14-dapt-adherence', answerKind: 'option', presence: 'present', adherenceStatus: 'adherent', rawAnswerText: '按医嘱规律服药' },
          { collectionItemId: 't14-dapt-discontinuation-intent', answerKind: 'option', presence: 'absent', rawAnswerText: '没有停药或减量想法' },
        ],
      }),
    })
    expect(invalidUnitReplyRes.status).toBe(422)
    expect(await invalidUnitReplyRes.json()).toMatchObject({
      error: {
        code: 'WORK_ITEM_INVALID_UNIT',
        message: expect.stringContaining('不兼容'),
      },
    })
    const t14AfterInvalidUnit = workItemReadOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items/${cadT14.workItemId}`, { headers: nurseHeaders },
    )).json()).workItem
    expect(t14AfterInvalidUnit.repliedAt).toBeNull()

    // 先转人工再提交可换算/兼容单位（mm[Hg] -> mmHg）的常规随访回复 -> 必须保持 pending-escalation 与 same-day-manual，不得降级为 in-progress
    const t14RoutineReplyRes = await runtime.app.request('/api/patient-channel/followup/reply', {
      method: 'POST',
      headers: { ...sessionT14.headers, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        items: [
          { collectionItemId: 't14-chest-pain', answerKind: 'option', presence: 'absent', rawAnswerText: '没有' },
          { collectionItemId: 't14-major-bleeding', answerKind: 'option', presence: 'absent', rawAnswerText: '没有' },
          { collectionItemId: 't14-minor-bleeding', answerKind: 'option', presence: 'absent', rawAnswerText: '没有' },
          { collectionItemId: 't14-systolic-bp', answerKind: 'measurement', presence: 'present', numericValue: 122, unit: 'mm[Hg]', rawAnswerText: '122 mm[Hg]' },
          { collectionItemId: 't14-diastolic-bp', answerKind: 'measurement', presence: 'present', numericValue: 76, unit: 'mmHg', rawAnswerText: '76 mmHg' },
          { collectionItemId: 't14-dapt-adherence', answerKind: 'option', presence: 'present', adherenceStatus: 'adherent', rawAnswerText: '按医嘱规律服药' },
          { collectionItemId: 't14-dapt-discontinuation-intent', answerKind: 'option', presence: 'absent', rawAnswerText: '没有停药或减量想法' },
        ],
      }),
    })
    expect(t14RoutineReplyRes.status, await t14RoutineReplyRes.clone().text()).toBe(200)
    expect(patientFollowupReplyResponseSchema.parse(await t14RoutineReplyRes.json())).toMatchObject({
      triageSeverity: 'routine',
      escalated: true,
    })
    const t14AfterReply = workItemReadOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items/${cadT14.workItemId}`, { headers: nurseHeaders },
    )).json()).workItem
    expect(t14AfterReply.status).toBe('pending-escalation')
    expect(t14AfterReply.tier).toBe('same-day-manual')
    expect(t14AfterReply.replyPayload?.items.find(i => i.collectionItemId === 't14-systolic-bp')).toMatchObject({
      numericValue: 122,
      unit: 'mmHg',
      originalNumericValue: 122,
      originalUnit: 'mm[Hg]',
    })
    const t14OutreachAfterReply = workItemOutreachListOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items/${cadT14.workItemId}/outreach-attempts`, { headers: nurseHeaders },
    )).json())
    const t14ReplyAttempt = t14OutreachAfterReply.attempts.find(a => a.triggerSource === 'patient-channel-reply')
    expect(t14ReplyAttempt?.qaPayload?.items.find(i => i.collectionItemId === 't14-systolic-bp')).toMatchObject({
      numericValue: 122,
      unit: 'mmHg',
      originalNumericValue: 122,
      originalUnit: 'mm[Hg]',
    })

    // 升级目标责任医生接管认领转人工工作项 -> 状态转为 in-progress 且归属责任医生
    const doctorClaimT14Res = await postAs(doctor.headers, `/api/his/v1/longitudinal/work-items/${cadT14.workItemId}/claim`, {
      input: { expectedRevision: t14AfterReply.revision },
    })
    expect(doctorClaimT14Res.status, await doctorClaimT14Res.clone().text()).toBe(200)
    const t14ClaimedByDoctor = workItemMutationOutput.parse(await doctorClaimT14Res.json()).data.workItem
    expect(t14ClaimedByDoctor.status).toBe('in-progress')
    expect(t14ClaimedByDoctor.claimedByRoleId).toBe(actor.practitionerRoleId)

    // 提前向 cadT14 写入一条 sent 态（未交付）外发记录，验证退出本计划时待投递外发被取消
    expect((await postAs(nurseHeaders, `/api/his/v1/longitudinal/work-items/${cadT14.workItemId}/record-contact`, {
      input: {
        expectedRevision: t14ClaimedByDoctor.revision,
        connected: true,
        notified: true,
        entryDelivered: false,
        outcome: 'notified-not-delivered',
      },
    })).status).toBe(200)

    // 8. 两级退订 ①：仅退出本专病随访（coronary-cad）-> 同事务 revoked + FHIR CarePlan + 关闭变更与照护团队 + 取消未完工作项与待投递，不影响第二计划与全渠道同意
    const withdrawRes = await runtime.app.request('/api/patient-channel/followup/withdraw-plan', {
      method: 'POST',
      headers: { ...sessionT14.headers, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ confirmed: true, idempotencyKey: randomUUID(), reason: '暂不参与冠心病随访' }),
    })
    expect(withdrawRes.status, await withdrawRes.clone().text()).toBe(200)
    const withdrawData = patientFollowupWithdrawPlanResponseSchema.parse(await withdrawRes.json())
    expect(withdrawData.planId).toBe(planId)
    expect(withdrawData.planStatus).toBe('revoked')
    expect(withdrawData.cancelledWorkItemIds).toEqual(expect.arrayContaining([cadT7.workItemId, cadT14.workItemId]))
    expect(withdrawData.cancelledOutreachAttemptIds.length).toBeGreaterThanOrEqual(1)

    // 验证 care_plan 与 FHIR CarePlan 已 revoked，变更已关闭，照护团队责任已结束
    const planRow = runtime.database.driver.prepare(
      'SELECT status, termination_reason FROM care_plan WHERE workspace_id=? AND epoch=? AND plan_id=?',
    ).get(actor.workspaceId, actor.epoch, planId)
    expect(planRow).toEqual({ status: 'revoked', termination_reason: '暂不参与冠心病随访' })
    expect(runtime.fhir.forModule('longitudinal-care').read(actor, 'CarePlan', planId)).toMatchObject({ status: 'revoked' })

    const openPlanChangeset = runtime.database.driver.prepare(
      "SELECT COUNT(*) AS total FROM clinical_changeset WHERE workspace_id=? AND epoch=? AND subject_kind='care-plan' AND subject_id=? AND status='open'",
    ).get(actor.workspaceId, actor.epoch, planId) as { total: number }
    expect(openPlanChangeset.total).toBe(0)

    const activePlanTeam = runtime.database.driver.prepare(
      "SELECT COUNT(*) AS total FROM care_team_assignment WHERE workspace_id=? AND epoch=? AND subject_kind='care-plan' AND subject_id=? AND status='active'",
    ).get(actor.workspaceId, actor.epoch, planId) as { total: number }
    expect(activePlanTeam.total).toBe(0)

    // 撤回计划后，该计划不可再签发新随访入口
    const issueAfterWithdraw = await postAs(nurseHeaders, '/api/his/v1/identity/patient-channel/entries', {
      input: { scopeKind: 'followup', scopeId: cadT7.workItemId },
    })
    expect(issueAfterWithdraw.status).toBe(403)

    // 第二计划（diabetes-t2dm）与全渠道同意均不受影响！
    const secondPlanRead = planReadOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/care-plans/${secondPlanId}`, { headers: doctor.headers },
    )).json())
    expect(secondPlanRead.plan.status).toBe('active')
    expect(runtime.resolvePort(PATIENT_CHANNEL_PORT).consentState({ workspaceId: actor.workspaceId, epoch: actor.epoch, patientId }).status).toBe('consented')

    // 9. 两级退订 ②：关闭本院全部自动随访通知（经 #898 POST /api/patient-channel/consent/opt-out）-> 保留第二计划但阻断自动外发 409 PATIENT_CHANNEL_OPTED_OUT
    const sessionT2dm = await issueAndExchange(t2dmFirst.workItemId)
    const optOutRes = await runtime.app.request('/api/patient-channel/consent/opt-out', {
      method: 'POST',
      headers: { cookie: sessionT2dm.cookie, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(optOutRes.status, await optOutRes.clone().text()).toBe(200)
    expect(channelConsentSchema.parse(await optOutRes.json())).toEqual({ status: 'opted-out' })

    const secondPlanAfterOptOut = planReadOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/care-plans/${secondPlanId}`, { headers: doctor.headers },
    )).json())
    expect(secondPlanAfterOptOut.plan.status).toBe('active')
    expect(() => runtime.resolvePort(CARE_WORK_ITEM_PORT).assertAutomaticOutreachEligible(clockCtx, t2dmFirst.workItemId))
      .toThrowError(expect.objectContaining({ status: 409, code: 'PATIENT_CHANNEL_OPTED_OUT' }))

    // 10. 审计与无明文凭证核验
    const auditOps = (runtime.database.driver.prepare(
      "SELECT DISTINCT operation FROM audit_log WHERE workspace_id=? AND epoch=? AND actor_id='system:patient-channel'",
    ).all(actor.workspaceId, actor.epoch) as Array<{ operation: string }>).map(r => r.operation)
    expect(auditOps).toEqual(expect.arrayContaining([
      'identity.patient-channel.change-consent',
      'longitudinal.followup.read',
      'longitudinal.followup.reply',
      'longitudinal.followup.handoff',
      'longitudinal.followup.withdraw-plan',
      'identity.patient-channel.opt-out',
    ]))
    const rawAuditAndAttempts = JSON.stringify([
      runtime.database.driver.prepare('SELECT * FROM audit_log WHERE workspace_id=? AND epoch=?').all(actor.workspaceId, actor.epoch),
      runtime.database.driver.prepare('SELECT * FROM care_outreach_attempt WHERE workspace_id=? AND epoch=?').all(actor.workspaceId, actor.epoch),
      runtime.database.driver.prepare('SELECT * FROM command_receipt WHERE workspace_id=? AND epoch=?').all(actor.workspaceId, actor.epoch),
    ])
    for (const secret of [sessionT7.entryToken, sessionT7.cookie, sessionT14.entryToken, sessionT14.cookie]) {
      expect(rawAuditAndAttempts).not.toContain(secret)
    }
  } finally {
    await harness.close()
  }
})

it('W4-13a sandbox × full-hospital：7 天过期、5 次出生日期失败锁定且换领不解锁、常规回复确定性分档', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clinmesh-w4-13a-full-'))
  const runtime = await createClinMeshRuntime({
    databasePath: join(dir, 'full.sqlite'),
    demoPassword: PRESET_SMOKE_PASSWORD,
    migrationMode: 'apply',
    authBaseUrl: ORIGIN,
    authSecret: 'w4-13a-auth-secret-at-least-thirty-two-characters',
    cursorSecret: 'w4-13a-cursor-secret-at-least-thirty-two-characters',
    trustedOrigins: [ORIGIN],
    skipStartupExamVerification: true,
    dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
    assembly: {
      preset: 'full-hospital',
      worldMode: 'sandbox',
      capabilityScope: 'full-hospital',
      enabledModules: getPresetDefaultEnabledModuleIds({ preset: 'full-hospital' }),
    },
  })
  try {
    const admin = await presetSmokeLogin(runtime, 'admin@demo.clinmesh.local')
    const doctorSignIn = await runtime.app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'doctor@demo.clinmesh.local', password: PRESET_SMOKE_PASSWORD }),
    })
    expect(doctorSignIn.status).toBe(200)
    const doctorCookie = doctorSignIn.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
    const doctorActor = (await runtime.moduleHost.ports.resolve(IDENTITY_PORT).resolveSessionContext(new Headers({ cookie: doctorCookie }))).actor
    const doctorHeaders = { cookie: doctorCookie, 'x-clinmesh-practitioner-role': doctorActor.practitionerRoleId!, origin: ORIGIN, 'content-type': 'application/json' }
    const nurse = await createFollowupNurseAccountFixture(runtime, {
      adminCookie: admin.cookie,
      adminPractitionerRoleId: admin.context.actor.practitionerRoleId!,
      departmentId: doctorActor.organizationId!,
    })
    const nurseHeaders = { cookie: nurse.cookie, 'x-clinmesh-practitioner-role': nurse.practitionerRoleId, origin: ORIGIN, 'content-type': 'application/json' }
    const post = (headers: Record<string, string>, path: string, body: unknown) => runtime.app.request(path, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': randomUUID() },
      body: JSON.stringify(body),
    })

    const patientId = randomUUID()
    const birthDate = '1970-03-21'
    runtime.fhir.forModule('identity').create(doctorActor, {
      resourceType: 'Patient', id: patientId, active: true, birthDate, name: [{ text: '全院随访患者' }],
    })
    const source = { subjectKind: 'patient' as const, subjectId: patientId }
    runtime.commands.runInTransaction(() => runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT).recordBackupDoctorTakeover(doctorActor, {
      ...source, patientId, organizationId: doctorActor.organizationId!, practitionerRoleId: doctorActor.practitionerRoleId!,
    }))
    const pack = { packId: 'coronary-cad', packVersion: '2026-12-11.r1' }
    const base = `/api/his/v1/patients/${patientId}/disease-pack-bindings`
    expect((await post(doctorHeaders, `${base}/confirm`, {
      input: { packId: pack.packId, responsibility: { kind: 'patient', id: patientId }, expectedRevision: 0, reason: '随访', evidence: [{ kind: 'clinician-assessment', note: '合成' }] },
    })).status).toBe(200)
    expect((await post(doctorHeaders, `${base}/adopt`, {
      input: { ...source, ...pack, expectedRevision: 0, reason: '随访' },
    })).status).toBe(200)
    const protocol = runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT).getDeclaration(pack.packId, pack.packVersion)!.followUpProtocols[0]!
    const ed = editClinicalChangesetResponseSchema.parse(await (await post(doctorHeaders, '/api/his/v1/clinical-changesets/actions/edit', {
      input: { ...source, expectedRev: 0, edits: [{ groupKind: 'longitudinal-action', operations: [{ kind: 'set', fieldPath: 'longitudinal.actions', value: { patientId, actions: [{ ...pack, kind: 'activate', bindingRevision: 1, decisionId: 'followup.main', protocol, goals: ['LDL-C < 1.8 mmol/L'], reason: '随访', nurseRoleId: nurse.practitionerRoleId, unitPool: true }] } }] }] },
    })).json()).data.changeset
    const groupId = ed.groups[0]!.groupId
    const pv = previewClinicalChangesetSignResponseSchema.parse(await (await post(doctorHeaders, '/api/his/v1/clinical-changesets/actions/preview-sign', {
      input: { ...source, expectedRev: ed.rev, selectedGroupIds: [groupId] },
    })).json())
    expect((await post(doctorHeaders, '/api/his/v1/clinical-changesets/actions/sign', {
      input: { ...source, expectedRev: ed.rev, selectedGroupIds: [groupId], previewDigest: pv.payloadDigest, expectedVersions: pv.expectedVersions },
    })).status).toBe(200)

    const clockCtx = { workspaceId: doctorActor.workspaceId, epoch: doctorActor.epoch, scenarioRunId: doctorActor.scenarioRunId }
    const startMs = Date.parse(runtime.businessClock.now(clockCtx))
    runtime.businessClock.advanceTo(clockCtx, new Date(startMs + 15 * 86_400_000).toISOString())
    await runtime.businessClock.waitForDueWork(clockCtx)

    const items = workItemListOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items?patientId=${patientId}`, { headers: nurseHeaders },
    )).json()).workItems
    const t7 = items.find(i => i.timepointId === 't-plus-7')!
    const t14 = items.find(i => i.timepointId === 't-plus-14')!

    // 1. 连续 5 次出生日期错误后锁定 t14，且换领新入口被拒（不解除锁定）
    const lockIssued = issueEntryResponseSchema.parse(await (await post(nurseHeaders, '/api/his/v1/identity/patient-channel/entries', {
      input: { scopeKind: 'followup', scopeId: t14.workItemId },
    })).json())
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const res = await runtime.app.request('/api/patient-channel/exchange', {
        method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ entryToken: lockIssued.entryToken, birthDate: '1999-01-01' }),
      })
      expect(res.status).toBe(401)
    }
    const lockedReissue = await post(nurseHeaders, '/api/his/v1/identity/patient-channel/entries', {
      input: { scopeKind: 'followup', scopeId: t14.workItemId },
    })
    expect(lockedReissue.status).toBe(401)

    // 2. 7 天过期：签发 t7 后快进 8 天 -> 兑换被拒 401，换领新入口后恢复可用并完成常规回复
    const expiredIssued = issueEntryResponseSchema.parse(await (await post(nurseHeaders, '/api/his/v1/identity/patient-channel/entries', {
      input: { scopeKind: 'followup', scopeId: t7.workItemId },
    })).json())
    runtime.businessClock.advanceTo(clockCtx, new Date(startMs + 23 * 86_400_000).toISOString())
    await runtime.businessClock.waitForDueWork(clockCtx)
    const expiredExchange = await runtime.app.request('/api/patient-channel/exchange', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ entryToken: expiredIssued.entryToken, birthDate }),
    })
    expect(expiredExchange.status).toBe(401)

    const freshIssued = issueEntryResponseSchema.parse(await (await post(nurseHeaders, '/api/his/v1/identity/patient-channel/entries', {
      input: { scopeKind: 'followup', scopeId: t7.workItemId },
    })).json())
    const ex = await runtime.app.request('/api/patient-channel/exchange', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ entryToken: freshIssued.entryToken, birthDate }),
    })
    expect(ex.status).toBe(200)
    const headers = {
      cookie: ex.headers.get('set-cookie')!.split(';')[0]!,
      'x-patient-page': ex.headers.get('x-patient-page')!,
      origin: ORIGIN,
      'content-type': 'application/json',
    }
    expect((await runtime.app.request('/api/patient-channel/followup/consent', {
      method: 'POST', headers, body: JSON.stringify({ agree: true }),
    })).status).toBe(200)

    const routineReply = await runtime.app.request('/api/patient-channel/followup/reply', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        items: [
          { collectionItemId: 't7-chest-pain', answerKind: 'option', presence: 'absent', rawAnswerText: '没有' },
          { collectionItemId: 't7-major-bleeding', answerKind: 'option', presence: 'absent', rawAnswerText: '没有' },
          { collectionItemId: 't7-minor-bleeding', answerKind: 'option', presence: 'absent', rawAnswerText: '没有' },
          { collectionItemId: 't7-dapt-adherence', answerKind: 'option', presence: 'present', adherenceStatus: 'adherent', rawAnswerText: '按医嘱规律服药' },
          { collectionItemId: 't7-dapt-discontinuation-intent', answerKind: 'option', presence: 'absent', rawAnswerText: '没有' },
          { collectionItemId: 't7-statin-adherence', answerKind: 'option', presence: 'present', adherenceStatus: 'adherent', rawAnswerText: '按医嘱规律服药' },
        ],
      }),
    })
    expect(routineReply.status, await routineReply.clone().text()).toBe(200)
    expect(patientFollowupReplyResponseSchema.parse(await routineReply.json())).toMatchObject({
      triageSeverity: 'routine',
      medicalGuidance: null,
      escalated: false,
    })
  } finally {
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('W4-13a 必答项选“记不清/没查过”保持 awaiting-patient 时允许患者补充提交测量值并累积答案，补齐完成后与终态均拒绝重复提交', async () => {
  let wallMs = Date.parse('2026-06-01T02:00:00.000Z')
  const harness = await createPresetSmokeRuntime('p-03', { now: () => new Date(wallMs) })
  try {
    const { runtime } = harness
    const { nurseHeaders, actor, patientId, birthDate, secondPlanId } = await setupFollowupPlan(harness, { gender: 'male', secondPlan: true })
    const clockCtx = { workspaceId: actor.workspaceId, epoch: actor.epoch, scenarioRunId: actor.scenarioRunId }
    const postAs = (headers: Record<string, string>, path: string, body: unknown, key = randomUUID()) => runtime.app.request(path, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': key },
      body: JSON.stringify(body),
    })

    const advanceTo = async (iso: string) => {
      wallMs = Date.parse(iso)
      if (runtime.businessClock instanceof WallBusinessClock) runtime.businessClock.triggerTick(clockCtx)
      else runtime.businessClock.advanceTo(clockCtx, iso)
      await runtime.businessClock.waitForDueWork(clockCtx)
    }

    await advanceTo(new Date(wallMs + 15 * 86_400_000).toISOString())

    const items = workItemListOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items?patientId=${patientId}`, { headers: nurseHeaders },
    )).json()).workItems
    const t2dmT14 = items.find(i => i.carePlanId === secondPlanId && i.timepointId === 't-plus-14')!

    const issued = issueEntryResponseSchema.parse(await (await postAs(nurseHeaders, '/api/his/v1/identity/patient-channel/entries', {
      input: { scopeKind: 'followup', scopeId: t2dmT14.workItemId },
    })).json())
    const exchanged = await runtime.app.request('/api/patient-channel/exchange', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ entryToken: issued.entryToken, birthDate }),
    })
    expect(exchanged.status).toBe(200)
    const sessionHeaders = {
      cookie: exchanged.headers.get('set-cookie')!.split(';')[0]!,
      'x-patient-page': exchanged.headers.get('x-patient-page')!,
      origin: ORIGIN,
      'content-type': 'application/json',
    }

    expect((await runtime.app.request('/api/patient-channel/followup/consent', {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({ agree: true }),
    })).status).toBe(200)

    // 1. 首次提交：血肌酐必答项选“没查过”，其余三项正常 -> 常规分档且保持 awaiting-patient
    const firstReplyRes = await runtime.app.request('/api/patient-channel/followup/reply', {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        items: [
          { collectionItemId: 't14-hypoglycemia-check', answerKind: 'option', presence: 'absent', rawAnswerText: '没有' },
          { collectionItemId: 't14-serum-creatinine', answerKind: 'unknown', presence: 'unknown', unknownReason: 'not-checked', rawAnswerText: '没查过' },
          { collectionItemId: 't14-systolic-bp', answerKind: 'measurement', presence: 'present', numericValue: 126, unit: 'mmHg', rawAnswerText: '126 mmHg' },
          { collectionItemId: 't14-antidiabetic-adherence', answerKind: 'option', presence: 'present', adherenceStatus: 'adherent', rawAnswerText: '按医嘱规律服药' },
        ],
      }),
    })
    expect(firstReplyRes.status, await firstReplyRes.clone().text()).toBe(200)
    expect(patientFollowupReplyResponseSchema.parse(await firstReplyRes.json())).toMatchObject({
      triageSeverity: 'routine',
      escalated: false,
    })

    // 2. 再次读取 H5 随访状态 -> 必须暴露可补充回复状态（canSubmitReply: true）
    const afterUnknown = patientFollowupSchema.parse(await (await runtime.app.request(
      '/api/patient-channel/followup', { headers: sessionHeaders },
    )).json())
    expect(afterUnknown.workItemStatus).toBe('awaiting-patient')
    expect(afterUnknown.canSubmitReply).toBe(true)
    expect(afterUnknown.pendingCollectionItemIds).toEqual(['t14-serum-creatinine'])
    expect(afterUnknown.replySummary?.items.find(i => i.collectionItemId === 't14-serum-creatinine')?.answerText).toBe('没查过')

    // 3. 患者仅补充提交血肌酐测量值 -> 成功累积合并先前 3 项答案，并流转至 in-progress
    const supplementRes = await runtime.app.request('/api/patient-channel/followup/reply', {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        items: [
          { collectionItemId: 't14-serum-creatinine', answerKind: 'measurement', presence: 'present', numericValue: 80, unit: 'umol/L', rawAnswerText: '80 umol/L' },
        ],
      }),
    })
    expect(supplementRes.status, await supplementRes.clone().text()).toBe(200)
    expect(patientFollowupReplyResponseSchema.parse(await supplementRes.json())).toMatchObject({
      triageSeverity: 'routine',
      escalated: false,
    })

    const workItemAfterSupplement = workItemReadOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items/${t2dmT14.workItemId}`, { headers: nurseHeaders },
    )).json()).workItem
    expect(workItemAfterSupplement.status).toBe('in-progress')
    expect(workItemAfterSupplement.replyPayload?.items).toHaveLength(4)
    expect(workItemAfterSupplement.replyPayload?.items.find(i => i.collectionItemId === 't14-systolic-bp')).toMatchObject({
      numericValue: 126,
      unit: 'mmHg',
    })
    expect(workItemAfterSupplement.replyPayload?.items.find(i => i.collectionItemId === 't14-serum-creatinine')).toMatchObject({
      presence: 'present',
      numericValue: 80,
      unit: 'umol/L',
    })

    const afterComplete = patientFollowupSchema.parse(await (await runtime.app.request(
      '/api/patient-channel/followup', { headers: sessionHeaders },
    )).json())
    expect(afterComplete.workItemStatus).toBe('in-progress')
    expect(afterComplete.canSubmitReply).toBe(false)
    expect(afterComplete.pendingCollectionItemIds).toEqual([])
    expect(afterComplete.history.filter(h => h.kind === 'reply')).toHaveLength(2)

    // 4. 补齐完成进入 in-progress 后，再用新幂等键重复提交必须 409 WORKFLOW_CONFLICT 拒绝
    const duplicateAfterComplete = await runtime.app.request('/api/patient-channel/followup/reply', {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        items: [
          { collectionItemId: 't14-serum-creatinine', answerKind: 'measurement', presence: 'present', numericValue: 85, unit: 'umol/L', rawAnswerText: '85 umol/L' },
        ],
      }),
    })
    expect(duplicateAfterComplete.status).toBe(409)
    expect(await duplicateAfterComplete.json()).toMatchObject({ error: { code: 'WORKFLOW_CONFLICT' } })

    // 5. 补齐后允许自动完成进入终态 auto-completed，终态同样拒绝任何后续提交
    const autoCompleteRes = await postAs(nurseHeaders, `/api/his/v1/longitudinal/work-items/${t2dmT14.workItemId}/resolve`, {
      input: { expectedRevision: workItemAfterSupplement.revision, mode: 'auto-complete' },
    })
    expect(autoCompleteRes.status, await autoCompleteRes.clone().text()).toBe(200)
    expect(workItemMutationOutput.parse(await autoCompleteRes.json()).data.workItem.status).toBe('auto-completed')

    const replyAfterTerminal = await runtime.app.request('/api/patient-channel/followup/reply', {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        items: [
          { collectionItemId: 't14-serum-creatinine', answerKind: 'measurement', presence: 'present', numericValue: 82, unit: 'umol/L', rawAnswerText: '82 umol/L' },
        ],
      }),
    })
    expect(replyAfterTerminal.status).toBe(409)
    expect(await replyAfterTerminal.json()).toMatchObject({ error: { code: 'WORKFLOW_CONFLICT' } })
  } finally {
    await harness.close()
  }
})
