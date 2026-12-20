import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { signClinicalChangesetResponseSchema, previewClinicalChangesetSignResponseSchema, editClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { workItemListOutput, workItemMutationOutput, workItemReadOutput } from '@clinmesh/contracts/care-work-item'
import { clinicalFactLedgerSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { channelConsentSchema } from '@clinmesh/contracts/patient-channel'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { WallBusinessClock, bindInProcessDelegatedSessionRequest, getPresetDefaultEnabledModuleIds } from '../src/kernel/index.ts'
import { createAgentScopeResolverFromPorts, createProductionHisToolsBundle } from '../src/modules/agent-runtime/index.ts'
import { CARE_TEAM_WRITE_PORT, IDENTITY_PORT, PATIENT_CHANNEL_PORT } from '../src/modules/identity/ports.ts'
import { OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT } from '../src/modules/outpatient/ports.ts'
import { DISEASE_PACK_DECLARATION_READ_PORT } from '../src/modules/clinical-evidence/ports.ts'
import { CARE_WORK_ITEM_PORT, LONGITUDINAL_SCOPE_LOOKUP_PORT, PLAN_ACTION_PORT } from '../src/modules/longitudinal-care/ports.ts'
import { PRESET_SMOKE_PASSWORD, createPresetSmokeRuntime, presetSmokeDoctor, presetSmokeLogin } from './fixtures/preset-smoke.ts'
import { createFollowupNurseAccountFixture } from './fixtures/followup-nurse.ts'

async function activatePlanInP03(
  harness: Awaited<ReturnType<typeof createPresetSmokeRuntime>>,
  options?: {
    unitPool?: boolean
    assignNurse?: boolean
    pack?: { packId: string; packVersion: string }
    gender?: 'male' | 'female'
    birthDate?: string
    seedCatalog?: boolean
  },
) {
  const { runtime } = harness
  const admin = await presetSmokeLogin(runtime, harness.adminEmail)
  const doctor = await presetSmokeDoctor(runtime, admin, true, options?.seedCatalog ?? true)
  const otherDoctor = await presetSmokeDoctor(runtime, admin, false, false)
  const nurse = await createFollowupNurseAccountFixture(runtime, {
    adminCookie: admin.cookie,
    adminPractitionerRoleId: admin.context.actor.practitionerRoleId,
    departmentId: 'dept-w313',
    suffix: randomUUID().slice(0, 8),
  })
  const nurseHeaders = { ...doctor.headers, cookie: nurse.cookie, 'x-clinmesh-practitioner-role': nurse.practitionerRoleId }
  const actor = (await runtime.resolvePort(IDENTITY_PORT).resolveSessionContext(new Headers(doctor.headers))).actor
  const patientId = randomUUID()
  runtime.fhir.forModule('identity').create(actor, {
    resourceType: 'Patient', id: patientId, active: true,
    ...(options?.birthDate === undefined ? { birthDate: '1965-05-12' } : options.birthDate ? { birthDate: options.birthDate } : {}),
    ...(options?.gender ? { gender: options.gender } : {}),
    name: [{ text: '合成随访患者' }],
  })
  const source = { subjectKind: 'patient' as const, subjectId: patientId }
  runtime.commands.runInTransaction(() => runtime.resolvePort(CARE_TEAM_WRITE_PORT).recordBackupDoctorTakeover(actor, {
    ...source, patientId, organizationId: actor.organizationId!, practitionerRoleId: actor.practitionerRoleId!,
  }))
  const pack = options?.pack ?? { packId: 'coronary-cad', packVersion: '2026-12-11.r1' }
  const patientPacks = `/api/his/v1/patients/${patientId}/disease-pack-bindings`
  expect((await doctor.post(`${patientPacks}/confirm`, {
    input: { packId: pack.packId, responsibility: { kind: 'patient', id: patientId }, expectedRevision: 0, reason: '长期随访', evidence: [{ kind: 'clinician-assessment', note: '合成评估' }] },
  })).status).toBe(200)
  expect((await doctor.post(`${patientPacks}/adopt`, {
    input: { ...source, ...pack, expectedRevision: 0, reason: '长期随访' },
  })).status).toBe(200)
  const protocol = runtime.resolvePort(DISEASE_PACK_DECLARATION_READ_PORT).getDeclaration(pack.packId, pack.packVersion)!.followUpProtocols[0]!
  const value = {
    patientId,
    actions: [{
      ...pack, kind: 'activate' as const, bindingRevision: 1, decisionId: 'followup.main', protocol,
      goals: ['LDL-C < 1.8 mmol/L'], reason: '冠心病二级预防随访',
      ...(options?.assignNurse ? { nurseRoleId: nurse.practitionerRoleId } : {}),
      ...(options?.unitPool !== false ? { unitPool: true } : {}),
    }],
  }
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
  const planId = signData.effects.find(e => e.reference.startsWith('CarePlan/'))!.reference.split('/')[1]!
  return { admin, doctor, otherDoctor, nurse, nurseHeaders, actor, patientId, planId, protocol }
}

it('P-01 关闭 longitudinal-care 时随访工作项接口返回 503 MODULE_DISABLED', async () => {
  const harness = await createPresetSmokeRuntime('p-01')
  try {
    const admin = await presetSmokeLogin(harness.runtime, harness.adminEmail)
    const response = await harness.runtime.app.request('/api/his/v1/longitudinal/work-items', {
      headers: { cookie: admin.cookie, 'x-clinmesh-practitioner-role': admin.context.actor.practitionerRoleId! },
    })
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: { code: 'MODULE_DISABLED' } })
  } finally {
    await harness.close()
  }
})

it('W4-9a P-03 全链路：时钟快进幂等生成、重启重放、安全约束、人工交付计时、面对面禁自动完成与红旗确定性分档', async () => {
  let wallMs = Date.parse('2026-06-01T02:00:00.000Z') // 10:00 Asia/Shanghai
  const harness = await createPresetSmokeRuntime('p-03', { now: () => new Date(wallMs) })
  try {
    const { runtime } = harness
    const { admin, doctor, otherDoctor, nurse, nurseHeaders, actor, patientId, planId } = await activatePlanInP03(harness, { unitPool: true })
    const clockCtx = { workspaceId: actor.workspaceId, epoch: actor.epoch, scenarioRunId: actor.scenarioRunId }
    const advanceWallTo = async (iso: string) => {
      wallMs = Date.parse(iso)
      if (runtime.businessClock instanceof WallBusinessClock) {
        runtime.businessClock.triggerTick(clockCtx)
      } else {
        runtime.businessClock.advanceTo(clockCtx, iso)
      }
      await runtime.businessClock.waitForDueWork(clockCtx)
    }
    const startMs = Date.parse(runtime.businessClock.now(clockCtx))

    // 1. 快进跨过首个时点 T+7（10:00 Asia/Shanghai = 02:00Z）
    const t7Iso = new Date(startMs + 8 * 86_400_000).toISOString()
    await advanceWallTo(t7Iso)

    // 2. 医生与随访护士（经单元池）可读，无关医生 403
    const listRes = await runtime.app.request(`/api/his/v1/longitudinal/work-items?patientId=${patientId}`, { headers: doctor.headers })
    expect(listRes.status, await listRes.clone().text()).toBe(200)
    const listed = workItemListOutput.parse(await listRes.json())
    expect(listed.workItems).toHaveLength(1)
    const t7Item = listed.workItems[0]!
    expect(t7Item).toMatchObject({
      patientId,
      carePlanId: planId,
      timepointId: 't-plus-7',
      status: 'pending-contact',
      tier: 'routine',
      deliveredAt: null,
      replyDeadlineAt: null,
    })
    expect(t7Item.followupCard.generationMode).toBe('deterministic-structured-card')
    expect(t7Item.followupCard.collectionItems.length).toBeGreaterThan(0)

    const readOk = await runtime.app.request(`/api/his/v1/longitudinal/work-items/${t7Item.workItemId}`, { headers: doctor.headers })
    expect(readOk.status).toBe(200)
    expect(workItemReadOutput.parse(await readOk.json()).workItem.workItemId).toBe(t7Item.workItemId)

    const nurseListRes = await runtime.app.request(`/api/his/v1/longitudinal/work-items?patientId=${patientId}`, { headers: nurseHeaders })
    expect(nurseListRes.status).toBe(200)
    expect(workItemListOutput.parse(await nurseListRes.json()).workItems.map(i => i.workItemId)).toEqual([t7Item.workItemId])

    // 同科室其他医生在单元池中可读但无个人写权，claim 与 record-contact 均返回 403；非临床岗位（管理员）连读取也被拒（403）
    const otherClaimForbidden = await runtime.app.request(`/api/his/v1/longitudinal/work-items/${t7Item.workItemId}/claim`, {
      method: 'POST',
      headers: { ...otherDoctor.headers, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { expectedRevision: 1 } }),
    })
    expect(otherClaimForbidden.status, await otherClaimForbidden.clone().text()).toBe(403)

    const otherWriteForbidden = await runtime.app.request(`/api/his/v1/longitudinal/work-items/${t7Item.workItemId}/record-contact`, {
      method: 'POST',
      headers: { ...otherDoctor.headers, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { expectedRevision: 1, connected: false, notified: false, entryDelivered: false, outcome: 'unreachable' } }),
    })
    expect(otherWriteForbidden.status).toBe(403)
    const adminReadForbidden = await runtime.app.request(`/api/his/v1/longitudinal/work-items/${t7Item.workItemId}`, {
      headers: { cookie: admin.cookie, 'x-clinmesh-practitioner-role': admin.context.actor.practitionerRoleId! },
    })
    expect(adminReadForbidden.status).toBe(403)

    // 3. 再次快进跨过 T+14 与 T+30（含面对面随访 t-plus-30），不重复生成 T+7
    const t31Iso = new Date(startMs + 31 * 86_400_000).toISOString()
    await advanceWallTo(t31Iso)
    const afterT31 = workItemListOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items?patientId=${patientId}`, { headers: doctor.headers },
    )).json())
    expect(afterT31.workItems.map(i => i.timepointId)).toEqual(['t-plus-7', 't-plus-14', 't-plus-30'])
    const t30Item = afterT31.workItems.find(i => i.timepointId === 't-plus-30')!
    expect(t30Item.kind).toBe('in-person-followup')

    // 4. hasOpenWork 隔离验证：将 care_plan 置为 completed 后仍因未终结工作项返回 true（待后续验证全结案后恢复 false）
    const hasWork = runtime.resolvePort(OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT).hasOpenWork!
    expect(hasWork(actor)).toBe(true)

    // 5. 自动触达安全判定：未同意、安静时段外、安静时段内未接端口、全渠道退订
    const workItemPort = runtime.resolvePort(CARE_WORK_ITEM_PORT)
    const channelPort = runtime.resolvePort(PATIENT_CHANNEL_PORT)
    expect(() => workItemPort.assertAutomaticOutreachEligible(clockCtx, t7Item.workItemId)).toThrowError(expect.objectContaining({ status: 409, code: 'CARE_PLAN_CONSENT_REQUIRED' }))

    channelPort.changeConsent({ workspaceId: actor.workspaceId, epoch: actor.epoch, patientId }, { status: 'consented', basis: 'synthetic-consent', expectedVersion: 0 })
    // 推进至北京夜间 22:00（14:00Z）-> 安静时段阻断
    const quietNight = new Date(Date.parse(t31Iso.slice(0, 10) + 'T14:00:00.000Z') + 86_400_000).toISOString()
    await advanceWallTo(quietNight)
    expect(() => workItemPort.assertAutomaticOutreachEligible(clockCtx, t7Item.workItemId)).toThrowError(expect.objectContaining({ status: 409, code: 'WORK_ITEM_QUIET_HOURS' }))

    // 推进至北京白天 10:00（02:00Z）-> 同意且安静时段内，未接外部端口返回 manual-pending-contact
    const daytime = new Date(Date.parse(quietNight) + 12 * 3600_000).toISOString()
    await advanceWallTo(daytime)
    expect(workItemPort.assertAutomaticOutreachEligible(clockCtx, t7Item.workItemId)).toMatchObject({ mode: 'manual-pending-contact', canAutoDispatch: false })

    // 6. 受权智能体只读工具可读当前患者工作项，跨患者 AGENT_SCOPE_CONFLICT，拒绝代调写命令
    const identity = runtime.resolvePort(IDENTITY_PORT)
    const session = await identity.resolveDelegatedSessionBinding!(new Headers(doctor.headers))
    let boundPatient = patientId
    const tools = createProductionHisToolsBundle({
      scopeResolver: createAgentScopeResolverFromPorts({
        fhir: runtime.fhir,
        commands: runtime.commands,
        getLongitudinal: () => runtime.resolvePort(LONGITUDINAL_SCOPE_LOOKUP_PORT),
      }),
      getSessionScope: () => undefined,
      getDelegatedSessionContext: () => ({
        ...doctor.context.actor, actorId: 'actor-clinician-assistant', delegatingActorId: actor.actorId,
        delegatedSessionId: session.authSessionId, practitionerId: actor.practitionerId!, practitionerRoleId: actor.practitionerRoleId!,
        organizationId: actor.organizationId!, locationId: actor.locationId!, origin: 'http://localhost', caseId: null, encounterId: null, patientId: boundPatient,
      }),
      getDispatcher: () => ({ dispatch: async request => runtime.app.fetch(request) }),
      onMutationCommitted: async () => undefined,
    })
    await expect(tools.executeHisOperation(1, 'longitudinal.work-item.list', { patientId })).resolves.toMatchObject({ workItems: expect.arrayContaining([expect.objectContaining({ workItemId: t7Item.workItemId })]) })
    await expect(tools.executeHisOperation(1, 'longitudinal.work-item.read', { workItemId: t7Item.workItemId })).resolves.toMatchObject({ workItem: { workItemId: t7Item.workItemId } })
    await expect(tools.executeHisOperation(1, 'longitudinal.work-item.claim', { workItemId: t7Item.workItemId, expectedRevision: 1 })).rejects.toThrow('OPERATION_IDENTITY_NOT_ALLOWED')
    boundPatient = randomUUID()
    await expect(tools.executeHisOperation(1, 'longitudinal.work-item.read', { workItemId: t7Item.workItemId })).rejects.toThrow('AGENT_SCOPE_CONFLICT')

    // 拒绝委托智能体直接 HTTP 调用 claim
    const delegatedReq = new Request(`http://localhost/api/his/v1/longitudinal/work-items/${t7Item.workItemId}/claim`, {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { expectedRevision: 1 } }),
    })
    bindInProcessDelegatedSessionRequest(delegatedReq.headers, {
      ...doctor.context.actor, actorId: 'actor-clinician-assistant', delegatingActorId: actor.actorId,
      delegatedSessionId: session.authSessionId, practitionerId: actor.practitionerId!, practitionerRoleId: actor.practitionerRoleId!,
      organizationId: actor.organizationId!, locationId: actor.locationId!,
    })
    expect((await runtime.app.fetch(delegatedReq)).status).toBe(403)

    // 越权岗位（管理员）拒绝 claim
    const adminClaim = await runtime.app.request(`/api/his/v1/longitudinal/work-items/${t7Item.workItemId}/claim`, {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json', cookie: admin.cookie, 'x-clinmesh-practitioner-role': admin.context.actor.practitionerRoleId!, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { expectedRevision: 1 } }),
    })
    expect(adminClaim.status).toBe(403)

    // 7. 随访护士本人认领工作项 -> 写入 CareTeam followup-claim
    const postNurse = (path: string, body: unknown, key = randomUUID()) => runtime.app.request(path, {
      method: 'POST',
      headers: { ...nurseHeaders, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify(body),
    })
    const claimRes = await postNurse(`/api/his/v1/longitudinal/work-items/${t7Item.workItemId}/claim`, { input: { expectedRevision: 1 } })
    expect(claimRes.status, await claimRes.clone().text()).toBe(200)
    const claimed = workItemMutationOutput.parse(await claimRes.json()).data.workItem
    expect(claimed).toMatchObject({ claimedByRoleId: nurse.practitionerRoleId, status: 'pending-contact', revision: 2 })

    const teamRow = runtime.database.driver.prepare(
      "SELECT team_role, source_kind FROM care_team_assignment WHERE subject_kind = 'care-plan' AND subject_id = ? AND practitioner_role_id = ? AND status = 'active'",
    ).get(planId, nurse.practitionerRoleId)
    expect(teamRow).toEqual({ team_role: 'followup-nurse', source_kind: 'followup-claim' })

    // 8. 登记未接通 -> 保持 pending-contact 且 deliveredAt/replyDeadlineAt 仍为空
    const unreachableRes = await postNurse(`/api/his/v1/longitudinal/work-items/${t7Item.workItemId}/record-contact`, {
      input: { expectedRevision: 2, connected: false, notified: false, entryDelivered: false, outcome: 'unreachable', phoneVerificationSummary: '拨打两次未接通' },
    })
    expect(unreachableRes.status, await unreachableRes.clone().text()).toBe(200)
    const afterUnreachable = workItemMutationOutput.parse(await unreachableRes.json()).data.workItem
    expect(afterUnreachable).toMatchObject({ status: 'pending-contact', deliveredAt: null, replyDeadlineAt: null, revision: 3 })

    // 9. 签发随访入口后首次实际通知并交付入口 -> 写入 deliveredAt 与 replyDeadlineAt，重放与再次登记均不续期
    const issueEntryRes = await postNurse('/api/his/v1/identity/patient-channel/entries', {
      input: { scopeKind: 'followup', scopeId: t7Item.workItemId },
    })
    expect(issueEntryRes.status, await issueEntryRes.clone().text()).toBe(200)
    const deliverKey = randomUUID()
    const deliverRes = await postNurse(`/api/his/v1/longitudinal/work-items/${t7Item.workItemId}/record-contact`, {
      input: {
        expectedRevision: 3, connected: true, notified: true, entryDelivered: true,
        deliveryChannel: 'manual-phone', deliveryBasis: '电话核实本人并发送随访入口',
        phoneVerificationSummary: '已告知第 7 天随访内容', outcome: 'entry-delivered',
      },
    }, deliverKey)
    expect(deliverRes.status, await deliverRes.clone().text()).toBe(200)
    const delivered = workItemMutationOutput.parse(await deliverRes.json()).data.workItem
    expect(delivered.status).toBe('awaiting-patient')
    expect(delivered.deliveredAt).toBe(daytime)
    expect(delivered.replyDeadlineAt).toBe(new Date(Date.parse(daytime) + 2 * 86_400_000).toISOString())

    // 推进 6 小时后重放同幂等键 -> 返回原回执不续期
    const later = new Date(Date.parse(daytime) + 6 * 3600_000).toISOString()
    await advanceWallTo(later)
    const replayed = workItemMutationOutput.parse(await (await postNurse(`/api/his/v1/longitudinal/work-items/${t7Item.workItemId}/record-contact`, {
      input: {
        expectedRevision: 3, connected: true, notified: true, entryDelivered: true,
        deliveryChannel: 'manual-phone', deliveryBasis: '电话核实本人并发送随访入口',
        phoneVerificationSummary: '已告知第 7 天随访内容', outcome: 'entry-delivered',
      },
    }, deliverKey)).json()).data.workItem
    expect(replayed.replyDeadlineAt).toBe(delivered.replyDeadlineAt)

    // 再发一次新联系记录（再次交付）-> 仍不覆盖首次交付时间与回复截止
    const secondDeliver = workItemMutationOutput.parse(await (await postNurse(`/api/his/v1/longitudinal/work-items/${t7Item.workItemId}/record-contact`, {
      input: {
        expectedRevision: delivered.revision, connected: true, notified: true, entryDelivered: true,
        deliveryChannel: 'manual-phone', deliveryBasis: '再次提醒患者填写', outcome: 'entry-delivered',
      },
    })).json()).data.workItem
    expect(secondDeliver.deliveredAt).toBe(delivered.deliveredAt)
    expect(secondDeliver.replyDeadlineAt).toBe(delivered.replyDeadlineAt)

    // 10. 进程内患者回复：夜间安静时段命中红旗仍立即产出就医指引并升级给护士与责任医生，并登记 clinmesh-followup-reply 待采信事实
    const nightReplyTime = new Date(Date.parse(later.slice(0, 10) + 'T15:30:00.000Z') + 86_400_000).toISOString() // 23:30 Asia/Shanghai
    await advanceWallTo(nightReplyTime)

    const replyResult = workItemPort.recordPatientReply(clockCtx, {
      workItemId: t7Item.workItemId,
      replyId: randomUUID(),
      sourceReference: `FollowUpReply/${t7Item.workItemId}/r1`,
      sourceVersion: '1',
      items: [
        { collectionItemId: 't7-chest-pain', presence: 'present', rawAnswerText: '今晚持续胸痛半小时未缓解' },
        { collectionItemId: 't7-major-bleeding', presence: 'absent', rawAnswerText: '没有黑便或呕血' },
      ],
    }, randomUUID())
    expect(replyResult.triageResult.severity).toBe('urgent-red-flag')
    expect(replyResult.triageResult.urgentBypassQuietHours).toBe(true)
    expect(replyResult.triageResult.medicalGuidanceZh).toContain('急诊')
    expect(replyResult.workItem).toMatchObject({
      tier: 'urgent-red-flag',
      status: 'pending-escalation',
      escalatedToRoleId: actor.practitionerRoleId,
    })
    expect(replyResult.reportedFactIds).toHaveLength(2)

    // 二次常规回复单调不降级：保持 pending-escalation、urgent-red-flag 及历史命中规则与就医指引
    const routineFollowupReply = workItemPort.recordPatientReply(clockCtx, {
      workItemId: t7Item.workItemId,
      replyId: randomUUID(),
      sourceReference: `FollowUpReply/${t7Item.workItemId}/r2`,
      sourceVersion: '2',
      items: [
        { collectionItemId: 't7-chest-pain', presence: 'absent', rawAnswerText: '目前胸痛略有缓解' },
        { collectionItemId: 't7-major-bleeding', presence: 'absent', rawAnswerText: '无黑便呕血' },
      ],
    }, randomUUID())
    expect(routineFollowupReply.workItem).toMatchObject({
      tier: 'urgent-red-flag',
      status: 'pending-escalation',
      escalatedToRoleId: actor.practitionerRoleId,
    })
    expect(routineFollowupReply.triageResult.severity).toBe('urgent-red-flag')
    expect(routineFollowupReply.triageResult.urgentBypassQuietHours).toBe(true)
    expect(routineFollowupReply.triageResult.matchedRuleIds).toEqual(expect.arrayContaining(replyResult.triageResult.matchedRuleIds))
    expect(routineFollowupReply.triageResult.medicalGuidanceZh).toContain('急诊')
    expect(routineFollowupReply.workItem.triageResult?.severity).toBe('urgent-red-flag')
    expect(routineFollowupReply.workItem.triageResult?.medicalGuidanceZh).toContain('急诊')

    // 验证事实登记为 clinmesh-followup-reply 待采信（provisional + reported-unverified，未采信不参与评分与红线）
    const ledgerRes = await runtime.app.request(`/api/his/v1/patients/${patientId}/clinical-fact-ledger?subjectKind=care-plan&subjectId=${planId}`, { headers: doctor.headers })
    expect(ledgerRes.status, await ledgerRes.clone().text()).toBe(200)
    const ledger = clinicalFactLedgerSchema.parse(await ledgerRes.json())
    const followupFacts = ledger.facts.filter(f => f.provenance.sourceSystemId === 'clinmesh-followup-reply')
    expect(followupFacts).toHaveLength(4)
    expect(followupFacts.every(f => f.verificationStatus === 'provisional' && f.qualityFlags.includes('reported-unverified'))).toBe(true)

    // 随访护士不得签批临床计划/医嘱（403）
    const nurseSignDenied = await postNurse('/api/his/v1/clinical-changesets/actions/sign', {
      input: { subjectKind: 'patient', subjectId: patientId, expectedRev: 1, selectedGroupIds: [randomUUID()], previewDigest: '0'.repeat(64), expectedVersions: {} },
    })
    expect(nurseSignDenied.status).toBe(403)

    // 11. 面对面工作项（T+30）认领后尝试自动完成返回 422 WORK_ITEM_IN_PERSON_REQUIRED，人工结案成功
    const t30Claim = workItemMutationOutput.parse(await (await postNurse(`/api/his/v1/longitudinal/work-items/${t30Item.workItemId}/claim`, {
      input: { expectedRevision: t30Item.revision },
    })).json()).data.workItem
    const autoCompleteRejected = await postNurse(`/api/his/v1/longitudinal/work-items/${t30Item.workItemId}/resolve`, {
      input: { expectedRevision: t30Claim.revision, mode: 'auto-complete' },
    })
    expect(autoCompleteRejected.status, await autoCompleteRejected.clone().text()).toBe(422)
    expect(await autoCompleteRejected.json()).toMatchObject({ error: { code: 'WORK_ITEM_IN_PERSON_REQUIRED' } })

    const manualResolved = await postNurse(`/api/his/v1/longitudinal/work-items/${t30Item.workItemId}/resolve`, {
      input: { expectedRevision: t30Claim.revision, mode: 'manual', resolutionKind: 'in-person-completed', resolutionNote: '患者已到门诊完成 30 天面对面复诊核销' },
    })
    expect(manualResolved.status, await manualResolved.clone().text()).toBe(200)
    expect(workItemMutationOutput.parse(await manualResolved.json()).data.workItem).toMatchObject({
      status: 'resolved', resolutionKind: 'in-person-completed', resolvedByRoleId: nurse.practitionerRoleId,
    })

    // 12. 人工升级工作项（T+14）给责任医生；同时验证非红旗回复分档（same-day-manual）
    const t14Item = afterT31.workItems.find(i => i.timepointId === 't-plus-14')!
    const t14Reply = workItemPort.recordPatientReply(clockCtx, {
      workItemId: t14Item.workItemId,
      replyId: randomUUID(),
      sourceReference: `FollowUpReply/${t14Item.workItemId}/r1`,
      sourceVersion: '1',
      items: [
        { collectionItemId: 't14-minor-bleeding', presence: 'present', rawAnswerText: '刷牙时牙龈有轻微渗血' },
      ],
    }, randomUUID())
    expect(t14Reply.triageResult.severity).toBe('same-day-manual')
    expect(t14Reply.triageResult.urgentBypassQuietHours).toBe(false)
    expect(t14Reply.workItem).toMatchObject({ tier: 'same-day-manual', status: 'pending-escalation' })

    const t14Claim = workItemMutationOutput.parse(await (await postNurse(`/api/his/v1/longitudinal/work-items/${t14Item.workItemId}/claim`, {
      input: { expectedRevision: t14Reply.workItem.revision },
    })).json()).data.workItem
    const escalatedRes = await postNurse(`/api/his/v1/longitudinal/work-items/${t14Item.workItemId}/escalate`, {
      input: { expectedRevision: t14Claim.revision, reason: '患者电话反映牙龈轻微出血并询问是否停药' },
    })
    expect(escalatedRes.status, await escalatedRes.clone().text()).toBe(200)
    expect(workItemMutationOutput.parse(await escalatedRes.clone().json()).data.workItem).toMatchObject({
      status: 'pending-escalation', tier: 'same-day-manual', escalatedToRoleId: actor.practitionerRoleId,
    })

    // 人工升级后（pending-escalation + same-day-manual）再收到常规回复不会降级
    const t14RoutineAfterEscalate = workItemPort.recordPatientReply(clockCtx, {
      workItemId: t14Item.workItemId,
      replyId: randomUUID(),
      sourceReference: `FollowUpReply/${t14Item.workItemId}/r2`,
      sourceVersion: '2',
      items: [
        { collectionItemId: 't14-minor-bleeding', presence: 'absent', rawAnswerText: '目前牙龈已无渗血' },
      ],
    }, randomUUID())
    expect(t14RoutineAfterEscalate.workItem).toMatchObject({
      tier: 'same-day-manual',
      status: 'pending-escalation',
      escalatedToRoleId: actor.practitionerRoleId,
    })
    expect(t14RoutineAfterEscalate.triageResult.severity).toBe('same-day-manual')

    // 13. 经公开患者通道接口完成全渠道退订（不直接改库）-> 阻断自动触达 409 PATIENT_CHANNEL_OPTED_OUT；死亡阻断返回 409 CARE_PLAN_PATIENT_DECEASED
    const entryIssueRes = await runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
      method: 'POST',
      headers: { ...doctor.headers, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { scopeKind: 'followup', scopeId: t7Item.workItemId } }),
    })
    expect(entryIssueRes.status, await entryIssueRes.clone().text()).toBe(200)
    const { entryToken } = issueEntryResponseSchema.parse(await entryIssueRes.json())
    expect(entryToken).toBeDefined()
    const exchangeRes = await runtime.app.request('/api/patient-channel/exchange', {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ entryToken: entryToken!, birthDate: '1965-05-12' }),
    })
    expect(exchangeRes.status, await exchangeRes.clone().text()).toBe(200)
    const patientCookie = exchangeRes.headers.get('set-cookie')!.split(';', 1)[0]!
    const optOutRes = await runtime.app.request('/api/patient-channel/consent/opt-out', {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json', cookie: patientCookie },
      body: JSON.stringify({}),
    })
    expect(optOutRes.status, await optOutRes.clone().text()).toBe(200)
    expect(channelConsentSchema.parse(await optOutRes.json())).toEqual({ status: 'opted-out' })
    expect(() => workItemPort.assertAutomaticOutreachEligible(clockCtx, t7Item.workItemId)).toThrowError(expect.objectContaining({ status: 409, code: 'PATIENT_CHANNEL_OPTED_OUT' }))

    channelPort.closeForDeath({ workspaceId: actor.workspaceId, epoch: actor.epoch, patientId })
    expect(() => workItemPort.assertAutomaticOutreachEligible(clockCtx, t7Item.workItemId)).toThrowError(expect.objectContaining({ status: 409, code: 'CARE_PLAN_PATIENT_DECEASED' }))

    // 14. hasOpenWork 真正隔离验证：将 care_plan 置为 completed，剩余未终结工作项使 hasOpenWork 为 true；全部结案后变为 false
    runtime.database.driver.prepare(
      "UPDATE care_plan SET status = 'completed', termination_reason = '已完成随访周期' WHERE workspace_id = ? AND epoch = ? AND plan_id = ?",
    ).run(actor.workspaceId, actor.epoch, planId)
    expect(hasWork(actor)).toBe(true)

    const resolveT7 = await postNurse(`/api/his/v1/longitudinal/work-items/${t7Item.workItemId}/resolve`, {
      input: { expectedRevision: routineFollowupReply.workItem.revision, mode: 'manual', resolutionKind: 'manual-resolved', resolutionNote: '急诊处置后随访结案' },
    })
    expect(resolveT7.status, await resolveT7.clone().text()).toBe(200)
    const resolveT14Key = randomUUID()
    const resolveT14Body = { input: { expectedRevision: t14RoutineAfterEscalate.workItem.revision, mode: 'manual', resolutionKind: 'manual-resolved', resolutionNote: '已由医生电话核实结案' } }
    const resolveT14 = await postNurse(`/api/his/v1/longitudinal/work-items/${t14Item.workItemId}/resolve`, resolveT14Body, resolveT14Key)
    expect(resolveT14.status, await resolveT14.clone().text()).toBe(200)
    expect(hasWork(actor)).toBe(false)

    // 15. 终态原处置人回执重放豁免：关闭计划照护团队后，原结案护士仍可凭原幂等键恢复 resolve 回执
    runtime.commands.runInTransaction(() => runtime.resolvePort(CARE_TEAM_WRITE_PORT).closeLongitudinalSubject(actor, {
      subjectKind: 'care-plan', subjectId: planId,
    }))
    const terminalReplay = await postNurse(`/api/his/v1/longitudinal/work-items/${t14Item.workItemId}/resolve`, resolveT14Body, resolveT14Key)
    expect(terminalReplay.status, await terminalReplay.clone().text()).toBe(200)
  } finally {
    await harness.close()
  }
})

it('W4-9a sandbox × full-hospital：重放、重启恢复与死亡患者不生成工作项、切换 Epoch 隔离', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clinmesh-w4-9a-full-'))
  const dbPath = join(dir, 'full.sqlite')
  const demoPassword = PRESET_SMOKE_PASSWORD
  const fullHospitalAssembly = {
    preset: 'full-hospital' as const,
    worldMode: 'sandbox' as const,
    capabilityScope: 'full-hospital' as const,
    enabledModules: getPresetDefaultEnabledModuleIds({ preset: 'full-hospital' }),
  }
  let runtime = await createClinMeshRuntime({
    databasePath: dbPath,
    demoPassword,
    migrationMode: 'apply',
    authBaseUrl: 'http://localhost',
    authSecret: 'w4-9a-auth-secret-at-least-thirty-two-characters',
    cursorSecret: 'w4-9a-cursor-secret-at-least-thirty-two-characters',
    trustedOrigins: ['http://localhost'],
    skipStartupExamVerification: true,
    dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
    assembly: fullHospitalAssembly,
  })
  try {
    const admin = await presetSmokeLogin(runtime, 'admin@demo.clinmesh.local')
    const doctorRes = await runtime.app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      body: JSON.stringify({ email: 'doctor@demo.clinmesh.local', password: demoPassword }),
    })
    expect(doctorRes.status).toBe(200)
    const doctorCookie = doctorRes.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
    const doctorSession = await runtime.moduleHost.ports.resolve(IDENTITY_PORT).resolveSessionContext(new Headers({ cookie: doctorCookie }))
    const actor = doctorSession.actor
    const doctorHeaders = { cookie: doctorCookie, 'x-clinmesh-practitioner-role': actor.practitionerRoleId!, origin: 'http://localhost', 'content-type': 'application/json' }

    // 两位患者：一位正常，一位标记死亡
    const alivePatientId = randomUUID()
    const deceasedPatientId = randomUUID()
    for (const [id, deceased] of [[alivePatientId, false], [deceasedPatientId, true]] as const) {
      runtime.fhir.forModule('identity').create(actor, {
        resourceType: 'Patient', id, active: true, birthDate: '1960-01-01', name: [{ text: deceased ? '已死亡合成患者' : '在世合成患者' }],
        ...(deceased ? { deceasedBoolean: true } : {}),
      })
      runtime.commands.runInTransaction(() => runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT).recordBackupDoctorTakeover(actor, {
        subjectKind: 'patient', subjectId: id, patientId: id, organizationId: actor.organizationId!, practitionerRoleId: actor.practitionerRoleId!,
      }))
    }

    const pack = { packId: 'coronary-cad', packVersion: '2026-12-11.r1' }
    const protocol = runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT).getDeclaration(pack.packId, pack.packVersion)!.followUpProtocols[0]!
    // 死亡患者无法制订/签批生效照护计划（真实 edit 请求校验 409 CARE_PLAN_PATIENT_DECEASED）
    for (const id of [alivePatientId, deceasedPatientId]) {
      const base = `/api/his/v1/patients/${id}/disease-pack-bindings`
      await runtime.app.request(`${base}/confirm`, {
        method: 'POST', headers: { ...doctorHeaders, 'idempotency-key': randomUUID() },
        body: JSON.stringify({ input: { packId: pack.packId, responsibility: { kind: 'patient', id }, expectedRevision: 0, reason: '随访', evidence: [{ kind: 'clinician-assessment', note: '合成' }] } }),
      })
      await runtime.app.request(`${base}/adopt`, {
        method: 'POST', headers: { ...doctorHeaders, 'idempotency-key': randomUUID() },
        body: JSON.stringify({ input: { subjectKind: 'patient', subjectId: id, ...pack, expectedRevision: 0, reason: '随访' } }),
      })
    }

    const deceasedSource = { subjectKind: 'patient' as const, subjectId: deceasedPatientId }
    const deceasedDraftValue = { patientId: deceasedPatientId, actions: [{ ...pack, kind: 'activate' as const, bindingRevision: 1, decisionId: 'followup.main', protocol, goals: ['控制血脂'], reason: '随访', unitPool: true }] }
    const deceasedEditRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST', headers: { ...doctorHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { ...deceasedSource, expectedRev: 0, edits: [{ groupKind: 'longitudinal-action', operations: [{ kind: 'set', fieldPath: 'longitudinal.actions', value: deceasedDraftValue }] }] } }),
    })
    expect(deceasedEditRes.status, await deceasedEditRes.clone().text()).toBe(409)
    expect(await deceasedEditRes.json()).toMatchObject({ error: { code: 'CARE_PLAN_PATIENT_DECEASED' } })

    // 另一名在世患者先生成草稿并预演，再标记死亡 -> preview-sign 与 sign 真实请求均返回 409 CARE_PLAN_PATIENT_DECEASED
    const lateDeceasedPatientId = randomUUID()
    runtime.fhir.forModule('identity').create(actor, {
      resourceType: 'Patient', id: lateDeceasedPatientId, active: true, birthDate: '1962-03-03', name: [{ text: '预演后死亡患者' }],
    })
    runtime.commands.runInTransaction(() => runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT).recordBackupDoctorTakeover(actor, {
      subjectKind: 'patient', subjectId: lateDeceasedPatientId, patientId: lateDeceasedPatientId, organizationId: actor.organizationId!, practitionerRoleId: actor.practitionerRoleId!,
    }))
    const lateBase = `/api/his/v1/patients/${lateDeceasedPatientId}/disease-pack-bindings`
    expect((await runtime.app.request(`${lateBase}/confirm`, {
      method: 'POST', headers: { ...doctorHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { packId: pack.packId, responsibility: { kind: 'patient', id: lateDeceasedPatientId }, expectedRevision: 0, reason: '随访', evidence: [{ kind: 'clinician-assessment', note: '合成' }] } }),
    })).status).toBe(200)
    expect((await runtime.app.request(`${lateBase}/adopt`, {
      method: 'POST', headers: { ...doctorHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { subjectKind: 'patient', subjectId: lateDeceasedPatientId, ...pack, expectedRevision: 0, reason: '随访' } }),
    })).status).toBe(200)
    const lateSource = { subjectKind: 'patient' as const, subjectId: lateDeceasedPatientId }
    const lateValue = { patientId: lateDeceasedPatientId, actions: [{ ...pack, kind: 'activate' as const, bindingRevision: 1, decisionId: 'followup.main', protocol, goals: ['控制血脂'], reason: '随访' }] }
    const lateEd = editClinicalChangesetResponseSchema.parse(await (await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST', headers: { ...doctorHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { ...lateSource, expectedRev: 0, edits: [{ groupKind: 'longitudinal-action', operations: [{ kind: 'set', fieldPath: 'longitudinal.actions', value: lateValue }] }] } }),
    })).json()).data.changeset
    const lateGroupId = lateEd.groups[0]!.groupId
    const latePv = previewClinicalChangesetSignResponseSchema.parse(await (await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST', headers: { ...doctorHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { ...lateSource, expectedRev: lateEd.rev, selectedGroupIds: [lateGroupId] } }),
    })).json())
    const latePatientRes = runtime.fhir.forModule('identity').read(actor, 'Patient', lateDeceasedPatientId)
    runtime.fhir.forModule('identity').update(actor, { ...latePatientRes, deceasedBoolean: true }, latePatientRes.meta!.versionId!)
    const latePreviewAfterDeath = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST', headers: { ...doctorHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { ...lateSource, expectedRev: lateEd.rev, selectedGroupIds: [lateGroupId] } }),
    })
    expect(latePreviewAfterDeath.status, await latePreviewAfterDeath.clone().text()).toBe(409)
    expect(await latePreviewAfterDeath.json()).toMatchObject({ error: { code: 'CARE_PLAN_PATIENT_DECEASED' } })
    const lateSignAfterDeath = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST', headers: { ...doctorHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { ...lateSource, expectedRev: lateEd.rev, selectedGroupIds: [lateGroupId], previewDigest: latePv.payloadDigest, expectedVersions: latePv.expectedVersions } }),
    })
    expect(lateSignAfterDeath.status, await lateSignAfterDeath.clone().text()).toBe(409)
    expect(await lateSignAfterDeath.json()).toMatchObject({ error: { code: 'CARE_PLAN_PATIENT_DECEASED' } })

    // 另一位在世患者用于验证切换 Epoch 后旧世代仍有未到期时点时触发旧世代扫描也不产生脏写
    const epochGuardPatientId = randomUUID()
    runtime.fhir.forModule('identity').create(actor, {
      resourceType: 'Patient', id: epochGuardPatientId, active: true, birthDate: '1963-04-04', name: [{ text: '切世代守卫患者' }],
    })
    runtime.commands.runInTransaction(() => runtime.moduleHost.ports.resolve(CARE_TEAM_WRITE_PORT).recordBackupDoctorTakeover(actor, {
      subjectKind: 'patient', subjectId: epochGuardPatientId, patientId: epochGuardPatientId, organizationId: actor.organizationId!, practitionerRoleId: actor.practitionerRoleId!,
    }))
    const guardBase = `/api/his/v1/patients/${epochGuardPatientId}/disease-pack-bindings`
    expect((await runtime.app.request(`${guardBase}/confirm`, {
      method: 'POST', headers: { ...doctorHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { packId: pack.packId, responsibility: { kind: 'patient', id: epochGuardPatientId }, expectedRevision: 0, reason: '随访', evidence: [{ kind: 'clinician-assessment', note: '合成' }] } }),
    })).status).toBe(200)
    expect((await runtime.app.request(`${guardBase}/adopt`, {
      method: 'POST', headers: { ...doctorHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { subjectKind: 'patient', subjectId: epochGuardPatientId, ...pack, expectedRevision: 0, reason: '随访' } }),
    })).status).toBe(200)
    const guardSource = { subjectKind: 'patient' as const, subjectId: epochGuardPatientId }
    const guardValue = { patientId: epochGuardPatientId, actions: [{ ...pack, kind: 'activate' as const, bindingRevision: 1, decisionId: 'followup.main', protocol, goals: ['控制血脂'], reason: '随访' }] }
    const guardEd = editClinicalChangesetResponseSchema.parse(await (await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST', headers: { ...doctorHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { ...guardSource, expectedRev: 0, edits: [{ groupKind: 'longitudinal-action', operations: [{ kind: 'set', fieldPath: 'longitudinal.actions', value: guardValue }] }] } }),
    })).json()).data.changeset
    const guardGroupId = guardEd.groups[0]!.groupId
    const guardPv = previewClinicalChangesetSignResponseSchema.parse(await (await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST', headers: { ...doctorHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { ...guardSource, expectedRev: guardEd.rev, selectedGroupIds: [guardGroupId] } }),
    })).json())
    expect((await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST', headers: { ...doctorHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { ...guardSource, expectedRev: guardEd.rev, selectedGroupIds: [guardGroupId], previewDigest: guardPv.payloadDigest, expectedVersions: guardPv.expectedVersions } }),
    })).status).toBe(200)

    // 为在世患者签批生效计划
    const source = { subjectKind: 'patient' as const, subjectId: alivePatientId }
    const value = { patientId: alivePatientId, actions: [{ ...pack, kind: 'activate' as const, bindingRevision: 1, decisionId: 'followup.main', protocol, goals: ['控制血脂'], reason: '随访', unitPool: true }] }
    const ed = editClinicalChangesetResponseSchema.parse(await (await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST', headers: { ...doctorHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { ...source, expectedRev: 0, edits: [{ groupKind: 'longitudinal-action', operations: [{ kind: 'set', fieldPath: 'longitudinal.actions', value }] }] } }),
    })).json()).data.changeset
    const groupId = ed.groups[0]!.groupId
    const pv = previewClinicalChangesetSignResponseSchema.parse(await (await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST', headers: { ...doctorHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { ...source, expectedRev: ed.rev, selectedGroupIds: [groupId] } }),
    })).json())
    const sg = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST', headers: { ...doctorHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { ...source, expectedRev: ed.rev, selectedGroupIds: [groupId], previewDigest: pv.payloadDigest, expectedVersions: pv.expectedVersions } }),
    })
    expect(sg.status, await sg.clone().text()).toBe(200)

    const clockCtx = { workspaceId: actor.workspaceId, epoch: actor.epoch, scenarioRunId: actor.scenarioRunId }
    const t8 = new Date(Date.parse(runtime.businessClock.now(clockCtx)) + 8 * 86_400_000).toISOString()
    runtime.businessClock.advanceTo(clockCtx, t8)
    await runtime.businessClock.waitForDueWork(clockCtx)

    const beforeRestart = workItemListOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items?patientId=${alivePatientId}`, { headers: doctorHeaders },
    )).json()).workItems
    expect(beforeRestart).toHaveLength(1)

    // 关闭并重启同一数据库 -> 再次推进不重复生成 T+7
    await runtime.close()
    runtime = await createClinMeshRuntime({
      databasePath: dbPath,
      demoPassword,
      migrationMode: 'verify',
      authBaseUrl: 'http://localhost',
      authSecret: 'w4-9a-auth-secret-at-least-thirty-two-characters',
      cursorSecret: 'w4-9a-cursor-secret-at-least-thirty-two-characters',
      trustedOrigins: ['http://localhost'],
      skipStartupExamVerification: true,
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
      assembly: fullHospitalAssembly,
    })
    const t8Plus1h = new Date(Date.parse(t8) + 3600_000).toISOString()
    runtime.businessClock.advanceTo(clockCtx, t8Plus1h)
    await runtime.businessClock.waitForDueWork(clockCtx)
    const afterRestartCount = (runtime.database.driver.prepare(
      'SELECT COUNT(*) AS total FROM care_work_item WHERE workspace_id=? AND epoch=? AND patient_id=?',
    ).get(actor.workspaceId, actor.epoch, alivePatientId) as { total: number }).total
    expect(afterRestartCount).toBe(1)

    // 将在世患者标记为死亡后快进到 T+14 -> 拒绝生成新工作项
    const alivePatient = runtime.fhir.forModule('identity').read(actor, 'Patient', alivePatientId)
    runtime.fhir.forModule('identity').update(actor, { ...alivePatient, deceasedBoolean: true }, alivePatient.meta!.versionId!)
    const t15 = new Date(Date.parse(t8) + 7 * 86_400_000).toISOString()
    runtime.businessClock.advanceTo(clockCtx, t15)
    await runtime.businessClock.waitForDueWork(clockCtx)
    const afterDeceasedCount = (runtime.database.driver.prepare(
      'SELECT COUNT(*) AS total FROM care_work_item WHERE workspace_id=? AND epoch=? AND patient_id=?',
    ).get(actor.workspaceId, actor.epoch, alivePatientId) as { total: number }).total
    expect(afterDeceasedCount).toBe(1)

    // 切换 Epoch 后主动触发旧世代扫描（此时 epochGuardPatientId 尚有 T+30 未生成），验证旧世代与新世代均无脏写
    const oldEpochCountBeforeReset = (runtime.database.driver.prepare(
      'SELECT COUNT(*) AS total FROM care_work_item WHERE workspace_id=? AND epoch=?',
    ).get(actor.workspaceId, actor.epoch) as { total: number }).total
    const resetRes = await runtime.app.request(`/api/sim/v1/scenario-runs/${actor.scenarioRunId}/actions/reset`, {
      method: 'POST',
      headers: { cookie: admin.cookie, 'x-clinmesh-practitioner-role': admin.context.actor.practitionerRoleId!, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({}),
    })
    expect(resetRes.status, await resetRes.clone().text()).toBe(200)
    const newEpoch = (runtime.database.driver.prepare('SELECT active_epoch FROM workspace WHERE workspace_id=?').get(actor.workspaceId) as { active_epoch: string }).active_epoch
    expect(newEpoch).not.toBe(actor.epoch)

    // 在旧 Epoch 上推进超过 T+30 并等待到期扫描完成 -> 旧世代不应新增工作项，新世代亦为 0
    const t45 = new Date(Date.parse(t15) + 30 * 86_400_000).toISOString()
    try {
      runtime.businessClock.advanceTo(clockCtx, t45)
    } catch {
      // 若时钟自身按活动世代拒绝旧 Epoch 推进，亦符合隔离预期；随后仍显式等待扫描队列
    }
    await runtime.businessClock.waitForDueWork(clockCtx)
    const oldEpochCountAfterReset = (runtime.database.driver.prepare(
      'SELECT COUNT(*) AS total FROM care_work_item WHERE workspace_id=? AND epoch=?',
    ).get(actor.workspaceId, actor.epoch) as { total: number }).total
    expect(oldEpochCountAfterReset).toBe(oldEpochCountBeforeReset)
    const newEpochCount = (runtime.database.driver.prepare('SELECT COUNT(*) AS total FROM care_work_item WHERE workspace_id=? AND epoch=?').get(actor.workspaceId, newEpoch) as { total: number }).total
    expect(newEpochCount).toBe(0)
  } finally {
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('W4-9a 安全回归：无权医生不可跨患者探测死亡状态；T2DM derived-input eGFR<30 触发红旗；beforeReplay 复核主体读权', async () => {
  let wallMs = Date.parse('2026-06-01T02:00:00.000Z') // 10:00 Asia/Shanghai
  const harness = await createPresetSmokeRuntime('p-03', { now: () => new Date(wallMs) })
  try {
    const { runtime } = harness
    const { doctor, otherDoctor, nurse, nurseHeaders, actor, patientId, planId, protocol } = await activatePlanInP03(harness, {
      unitPool: false,
      assignNurse: true,
      pack: { packId: 't2dm-renal-care', packVersion: '2026-12-11.r1' },
      gender: 'male',
      birthDate: '1956-05-12',
    })
    const clockCtx = { workspaceId: actor.workspaceId, epoch: actor.epoch, scenarioRunId: actor.scenarioRunId }
    const advanceWallTo = async (iso: string) => {
      wallMs = Date.parse(iso)
      if (runtime.businessClock instanceof WallBusinessClock) {
        runtime.businessClock.triggerTick(clockCtx)
      } else {
        runtime.businessClock.advanceTo(clockCtx, iso)
      }
      await runtime.businessClock.waitForDueWork(clockCtx)
    }

    // 1. P0：无权医生探测死亡患者应返回 403 ROLE_NOT_ALLOWED（不得泄露 409 CARE_PLAN_PATIENT_DECEASED），有权医生返回 409 CARE_PLAN_PATIENT_DECEASED
    const deceasedPatientId = randomUUID()
    runtime.fhir.forModule('identity').create(actor, {
      resourceType: 'Patient', id: deceasedPatientId, active: true, birthDate: '1958-08-08', gender: 'male',
      deceasedBoolean: true, name: [{ text: '合成死亡探测患者' }],
    })
    runtime.commands.runInTransaction(() => runtime.resolvePort(CARE_TEAM_WRITE_PORT).recordBackupDoctorTakeover(actor, {
      subjectKind: 'patient', subjectId: deceasedPatientId, patientId: deceasedPatientId,
      organizationId: actor.organizationId!, practitionerRoleId: actor.practitionerRoleId!,
    }))
    const deceasedDraft = {
      patientId: deceasedPatientId,
      actions: [{
        packId: 't2dm-renal-care', packVersion: '2026-12-11.r1', kind: 'activate' as const,
        bindingRevision: 1, decisionId: 'followup.main', protocol, goals: ['监测肾功能'], reason: '随访',
      }],
    }
    const unauthorizedProbe = await otherDoctor.post('/api/his/v1/clinical-changesets/actions/edit', {
      input: {
        subjectKind: 'patient', subjectId: deceasedPatientId, expectedRev: 0,
        edits: [{ groupKind: 'longitudinal-action', operations: [{ kind: 'set', fieldPath: 'longitudinal.actions', value: deceasedDraft }] }],
      },
    })
    expect(unauthorizedProbe.status, await unauthorizedProbe.clone().text()).toBe(403)
    expect(await unauthorizedProbe.json()).toMatchObject({ error: { code: 'ROLE_NOT_ALLOWED' } })

    // 直接通过 PLAN_ACTION_PORT.validate 探测死亡患者，也必须先鉴权返回 403 ROLE_NOT_ALLOWED 而非泄露 409 CARE_PLAN_PATIENT_DECEASED
    const otherActor = (await runtime.resolvePort(IDENTITY_PORT).resolveSessionContext(new Headers(otherDoctor.headers))).actor
    const planActionsPort = runtime.resolvePort(PLAN_ACTION_PORT)
    expect(() => planActionsPort.validate(otherActor, { subjectKind: 'patient', subjectId: deceasedPatientId }, deceasedDraft))
      .toThrowError(expect.objectContaining({ status: 403, code: 'ROLE_NOT_ALLOWED' }))

    const authorizedDeceased = await doctor.post('/api/his/v1/clinical-changesets/actions/edit', {
      input: {
        subjectKind: 'patient', subjectId: deceasedPatientId, expectedRev: 0,
        edits: [{ groupKind: 'longitudinal-action', operations: [{ kind: 'set', fieldPath: 'longitudinal.actions', value: deceasedDraft }] }],
      },
    })
    expect(authorizedDeceased.status, await authorizedDeceased.clone().text()).toBe(409)
    expect(await authorizedDeceased.json()).toMatchObject({ error: { code: 'CARE_PLAN_PATIENT_DECEASED' } })

    // 2. P1：T2DM 随访 T+14 derived-input 判定：unknown/not-asked 不触发，高肌酐 260 umol/L（eGFR < 30）触发 t2dm-fu-egfr-below-30 urgent-red-flag
    const startMs = Date.parse(runtime.businessClock.now(clockCtx))
    await advanceWallTo(new Date(startMs + 15 * 86_400_000).toISOString())
    const items = workItemListOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items?patientId=${patientId}`, { headers: doctor.headers },
    )).json()).workItems
    const t14 = items.find(item => item.timepointId === 't-plus-14')!
    expect(t14).toBeDefined()

    const workItemPort = runtime.resolvePort(CARE_WORK_ITEM_PORT)
    const unknownReply = workItemPort.recordPatientReply(clockCtx, {
      workItemId: t14.workItemId,
      replyId: randomUUID(),
      sourceReference: `FollowUpReply/${t14.workItemId}/r-unknown`,
      sourceVersion: '1',
      items: [
        { collectionItemId: 't14-serum-creatinine', presence: 'unknown', rawAnswerText: '尚未拿到化验单' },
      ],
    }, randomUUID())
    expect(unknownReply.triageResult.severity).toBe('routine')
    expect(unknownReply.triageResult.matchedRuleIds).toEqual([])

    const highCreatinineReply = workItemPort.recordPatientReply(clockCtx, {
      workItemId: t14.workItemId,
      replyId: randomUUID(),
      sourceReference: `FollowUpReply/${t14.workItemId}/r-egfr`,
      sourceVersion: '2',
      items: [
        { collectionItemId: 't14-serum-creatinine', presence: 'present', numericValue: 260, rawAnswerText: '血肌酐 260 umol/L' },
      ],
    }, randomUUID())
    expect(highCreatinineReply.triageResult.severity).toBe('urgent-red-flag')
    expect(highCreatinineReply.triageResult.matchedRuleIds).toContain('t2dm-fu-egfr-below-30')
    expect(highCreatinineReply.triageResult.urgentBypassQuietHours).toBe(true)
    expect(highCreatinineReply.triageResult.medicalGuidanceZh).toContain('急诊')
    expect(highCreatinineReply.workItem).toMatchObject({ tier: 'urgent-red-flag', status: 'pending-escalation' })

    // 3. P2：beforeReplay 复核主体读权——非终态工作项在随访护士被移出照护团队后，重放原幂等键返回 403
    const t7 = items.find(item => item.timepointId === 't-plus-7')!
    const postNurse = (path: string, body: unknown, key: string) => runtime.app.request(path, {
      method: 'POST',
      headers: { ...nurseHeaders, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify(body),
    })
    const claimKey = randomUUID()
    const claimBody = { input: { expectedRevision: t7.revision } }
    expect((await postNurse(`/api/his/v1/longitudinal/work-items/${t7.workItemId}/claim`, claimBody, claimKey)).status).toBe(200)
    const contactKey = randomUUID()
    const contactBody = { input: { expectedRevision: t7.revision + 1, connected: false, notified: false, entryDelivered: false, outcome: 'unreachable' } }
    expect((await postNurse(`/api/his/v1/longitudinal/work-items/${t7.workItemId}/record-contact`, contactBody, contactKey)).status).toBe(200)
    const escalateKey = randomUUID()
    const escalateBody = { input: { expectedRevision: t7.revision + 2, reason: '需责任医生核查' } }
    expect((await postNurse(`/api/his/v1/longitudinal/work-items/${t7.workItemId}/escalate`, escalateBody, escalateKey)).status).toBe(200)

    // 关闭该计划的照护团队授权（工作项仍非终态）-> 护士重放 claim/record-contact/escalate 均应 403
    runtime.commands.runInTransaction(() => runtime.resolvePort(CARE_TEAM_WRITE_PORT).closeLongitudinalSubject(actor, {
      subjectKind: 'care-plan', subjectId: planId,
    }))
    expect((await postNurse(`/api/his/v1/longitudinal/work-items/${t7.workItemId}/claim`, claimBody, claimKey)).status).toBe(403)
    expect((await postNurse(`/api/his/v1/longitudinal/work-items/${t7.workItemId}/record-contact`, contactBody, contactKey)).status).toBe(403)
    expect((await postNurse(`/api/his/v1/longitudinal/work-items/${t7.workItemId}/escalate`, escalateBody, escalateKey)).status).toBe(403)
    expect(nurse.practitionerRoleId).toBeTruthy()
  } finally {
    await harness.close()
  }
})

it('W4-9a P1 单位换算与出处：mg/dL 肌酐归一到 umol/L 触发低 eGFR 红旗并保留原始值与单位，不兼容单位返回 422', async () => {
  let wallMs = Date.parse('2026-06-01T02:00:00.000Z')
  const harness = await createPresetSmokeRuntime('p-03', { now: () => new Date(wallMs) })
  try {
    const { runtime } = harness
    const { doctor, actor, patientId, planId } = await activatePlanInP03(harness, {
      unitPool: false,
      assignNurse: true,
      pack: { packId: 't2dm-renal-care', packVersion: '2026-12-11.r1' },
      gender: 'male',
      birthDate: '1956-05-12',
    })
    const clockCtx = { workspaceId: actor.workspaceId, epoch: actor.epoch, scenarioRunId: actor.scenarioRunId }
    const startMs = Date.parse(runtime.businessClock.now(clockCtx))
    wallMs = startMs + 15 * 86_400_000
    if (runtime.businessClock instanceof WallBusinessClock) {
      runtime.businessClock.triggerTick(clockCtx)
    } else {
      runtime.businessClock.advanceTo(clockCtx, new Date(wallMs).toISOString())
    }
    await runtime.businessClock.waitForDueWork(clockCtx)

    const items = workItemListOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items?patientId=${patientId}`, { headers: doctor.headers },
    )).json()).workItems
    const t7 = items.find(item => item.timepointId === 't-plus-7')!
    const t14 = items.find(item => item.timepointId === 't-plus-14')!
    expect(t7).toBeDefined()
    expect(t14).toBeDefined()

    const workItemPort = runtime.resolvePort(CARE_WORK_ITEM_PORT)

    // 1. 不兼容单位被拒绝（422 WORK_ITEM_INVALID_UNIT），且不产生事实登记或推进版本号
    expect(() => workItemPort.recordPatientReply(clockCtx, {
      workItemId: t14.workItemId,
      replyId: randomUUID(),
      sourceReference: `FollowUpReply/${t14.workItemId}/r-bad-unit`,
      sourceVersion: '1',
      items: [
        { collectionItemId: 't14-serum-creatinine', presence: 'present', numericValue: 3, unit: 'kg', rawAnswerText: '血肌酐 3 kg' },
      ],
    }, randomUUID())).toThrowError(expect.objectContaining({ status: 422, code: 'WORK_ITEM_INVALID_UNIT' }))

    expect(() => workItemPort.recordPatientReply(clockCtx, {
      workItemId: t14.workItemId,
      replyId: randomUUID(),
      sourceReference: `FollowUpReply/${t14.workItemId}/r-bad-bp-unit`,
      sourceVersion: '1',
      items: [
        { collectionItemId: 't14-systolic-bp', presence: 'present', numericValue: 130, unit: 'mg/dL', rawAnswerText: '收缩压 130 mg/dL' },
      ],
    }, randomUUID())).toThrowError(expect.objectContaining({ status: 422, code: 'WORK_ITEM_INVALID_UNIT' }))

    expect(() => workItemPort.recordPatientReply(clockCtx, {
      workItemId: t7.workItemId,
      replyId: randomUUID(),
      sourceReference: `FollowUpReply/${t7.workItemId}/r-unit-on-unitless`,
      sourceVersion: '1',
      items: [
        { collectionItemId: 't7-hypoglycemia-check', presence: 'present', unit: 'mg/dL', rawAnswerText: '有低血糖症状' },
      ],
    }, randomUUID())).toThrowError(expect.objectContaining({ status: 422, code: 'WORK_ITEM_INVALID_UNIT' }))

    const reportedCountBefore = (runtime.database.driver.prepare(
      'SELECT COUNT(*) AS total FROM clinical_reported_fact WHERE workspace_id = ? AND epoch = ? AND patient_id = ?',
    ).get(actor.workspaceId, actor.epoch, patientId) as { total: number }).total
    expect(reportedCountBefore).toBe(0)

    const t14AfterReject = workItemReadOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items/${t14.workItemId}`, { headers: doctor.headers },
    )).json()).workItem
    expect(t14AfterReject.revision).toBe(t14.revision)

    // 2. 3 mg/dL 血肌酐按 UCUM/LOINC 2160-0 换算为 265.2 umol/L -> 触发 eGFR < 30 urgent-red-flag，并保留原始值与单位出处
    const convertedReply = workItemPort.recordPatientReply(clockCtx, {
      workItemId: t14.workItemId,
      replyId: randomUUID(),
      sourceReference: `FollowUpReply/${t14.workItemId}/r-mgdl`,
      sourceVersion: '1',
      items: [
        { collectionItemId: 't14-serum-creatinine', presence: 'present', numericValue: 3, unit: 'mg/dL', rawAnswerText: '外院复查血肌酐 3 mg/dL' },
      ],
    }, randomUUID())
    expect(convertedReply.triageResult.severity).toBe('urgent-red-flag')
    expect(convertedReply.triageResult.matchedRuleIds).toContain('t2dm-fu-egfr-below-30')
    expect(convertedReply.triageResult.urgentBypassQuietHours).toBe(true)
    expect(convertedReply.triageResult.medicalGuidanceZh).toContain('急诊')
    expect(convertedReply.workItem).toMatchObject({ tier: 'urgent-red-flag', status: 'pending-escalation' })
    expect(convertedReply.workItem.replyPayload?.items[0]).toMatchObject({
      collectionItemId: 't14-serum-creatinine',
      numericValue: 265.2,
      unit: 'umol/L',
      originalNumericValue: 3,
      originalUnit: 'mg/dL',
      rawAnswerText: '外院复查血肌酐 3 mg/dL',
    })
    expect(convertedReply.reportedFactIds).toHaveLength(1)

    // 事实登记表保留原始值（3）与原始单位（mg/dL）出处
    const reportedRow = runtime.database.driver.prepare(
      'SELECT value_json FROM clinical_reported_fact WHERE workspace_id = ? AND epoch = ? AND reported_fact_id = ?',
    ).get(actor.workspaceId, actor.epoch, convertedReply.reportedFactIds[0]!) as { value_json: string } | undefined
    expect(reportedRow).toBeDefined()
    expect(JSON.parse(reportedRow!.value_json)).toEqual({
      rawText: '外院复查血肌酐 3 mg/dL',
      normalizedValue: { value: 3, unit: 'mg/dL' },
    })

    // 临床事实账本中该事实保持合理值与单位，不触发 unit-invalid 或 implausible-value
    const ledgerRes = await runtime.app.request(
      `/api/his/v1/patients/${patientId}/clinical-fact-ledger?subjectKind=care-plan&subjectId=${planId}`,
      { headers: doctor.headers },
    )
    expect(ledgerRes.status, await ledgerRes.clone().text()).toBe(200)
    const ledger = clinicalFactLedgerSchema.parse(await ledgerRes.json())
    const scrFact = ledger.facts.find(f => f.factId === convertedReply.reportedFactIds[0])
    expect(scrFact).toBeDefined()
    expect(scrFact!.value).toEqual({
      rawText: '外院复查血肌酐 3 mg/dL',
      normalizedValue: { value: 3, unit: 'mg/dL' },
    })
    expect(scrFact!.qualityFlags).not.toContain('unit-invalid')
    expect(scrFact!.qualityFlags).not.toContain('implausible-value')
  } finally {
    await harness.close()
  }
})

it('W4-9a P2 升级认领权流转：护士认领后手动或红旗升级，被升级责任医生可 claim 接手并处置，无关人员仍被拒且留存审计', async () => {
  let wallMs = Date.parse('2026-06-01T02:00:00.000Z')
  const harness = await createPresetSmokeRuntime('p-03', { now: () => new Date(wallMs) })
  try {
    const { runtime } = harness
    const { admin, doctor, otherDoctor, nurse, nurseHeaders, actor, patientId } = await activatePlanInP03(harness, {
      unitPool: false,
      assignNurse: true,
    })
    const unrelatedNurse = await createFollowupNurseAccountFixture(runtime, {
      adminCookie: admin.cookie,
      adminPractitionerRoleId: admin.context.actor.practitionerRoleId,
      departmentId: 'dept-w313',
      suffix: 'unrelated-esc',
    })
    const unrelatedNurseHeaders = {
      ...doctor.headers,
      cookie: unrelatedNurse.cookie,
      'x-clinmesh-practitioner-role': unrelatedNurse.practitionerRoleId,
    }

    const clockCtx = { workspaceId: actor.workspaceId, epoch: actor.epoch, scenarioRunId: actor.scenarioRunId }
    const startMs = Date.parse(runtime.businessClock.now(clockCtx))
    wallMs = startMs + 15 * 86_400_000
    if (runtime.businessClock instanceof WallBusinessClock) {
      runtime.businessClock.triggerTick(clockCtx)
    } else {
      runtime.businessClock.advanceTo(clockCtx, new Date(wallMs).toISOString())
    }
    await runtime.businessClock.waitForDueWork(clockCtx)

    const items = workItemListOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items?patientId=${patientId}`, { headers: doctor.headers },
    )).json()).workItems
    const t7 = items.find(item => item.timepointId === 't-plus-7')!
    const t14 = items.find(item => item.timepointId === 't-plus-14')!
    expect(t7).toBeDefined()
    expect(t14).toBeDefined()

    const postAs = (headers: Record<string, string>, path: string, body: unknown) => runtime.app.request(path, {
      method: 'POST',
      headers: { ...headers, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify(body),
    })

    // 路径 A：护士认领 T+7 -> 手动升级 -> 无关医生与无关护士 claim 被拒(403) -> 责任医生 claim 成功进入 in-progress 并结案
    const nurseClaimT7 = workItemMutationOutput.parse(await (await postAs(
      nurseHeaders, `/api/his/v1/longitudinal/work-items/${t7.workItemId}/claim`, { input: { expectedRevision: t7.revision } },
    )).json()).data.workItem
    expect(nurseClaimT7.claimedByRoleId).toBe(nurse.practitionerRoleId)

    const manualEscalated = workItemMutationOutput.parse(await (await postAs(
      nurseHeaders, `/api/his/v1/longitudinal/work-items/${t7.workItemId}/escalate`,
      { input: { expectedRevision: nurseClaimT7.revision, reason: '患者电话主诉胸闷加重，升级责任医生处置' } },
    )).json()).data.workItem
    expect(manualEscalated).toMatchObject({
      status: 'pending-escalation',
      escalatedToRoleId: actor.practitionerRoleId,
      assignedRoleId: actor.practitionerRoleId,
      claimedByRoleId: null,
    })

    expect((await postAs(
      otherDoctor.headers, `/api/his/v1/longitudinal/work-items/${t7.workItemId}/claim`,
      { input: { expectedRevision: manualEscalated.revision } },
    )).status).toBe(403)
    expect((await postAs(
      unrelatedNurseHeaders, `/api/his/v1/longitudinal/work-items/${t7.workItemId}/claim`,
      { input: { expectedRevision: manualEscalated.revision } },
    )).status).toBe(403)

    const doctorClaimT7Res = await postAs(
      doctor.headers, `/api/his/v1/longitudinal/work-items/${t7.workItemId}/claim`,
      { input: { expectedRevision: manualEscalated.revision } },
    )
    expect(doctorClaimT7Res.status, await doctorClaimT7Res.clone().text()).toBe(200)
    const doctorClaimedT7 = workItemMutationOutput.parse(await doctorClaimT7Res.json()).data.workItem
    expect(doctorClaimedT7).toMatchObject({
      status: 'in-progress',
      claimedByRoleId: actor.practitionerRoleId,
      assignedRoleId: actor.practitionerRoleId,
    })

    // 医生已接手后，护士再次 claim 返回 409
    expect((await postAs(
      nurseHeaders, `/api/his/v1/longitudinal/work-items/${t7.workItemId}/claim`,
      { input: { expectedRevision: doctorClaimedT7.revision } },
    )).status).toBe(409)

    const doctorResolveT7Res = await postAs(
      doctor.headers, `/api/his/v1/longitudinal/work-items/${t7.workItemId}/resolve`,
      { input: { expectedRevision: doctorClaimedT7.revision, mode: 'manual', resolutionKind: 'manual-resolved', resolutionNote: '责任医生已电话核实并加约门诊复诊' } },
    )
    expect(doctorResolveT7Res.status, await doctorResolveT7Res.clone().text()).toBe(200)
    expect(workItemMutationOutput.parse(await doctorResolveT7Res.json()).data.workItem).toMatchObject({
      status: 'resolved',
      resolvedByRoleId: actor.practitionerRoleId,
    })

    // 路径 B：护士认领 T+14 -> 患者红旗回复自动升级 -> 无关人员被拒 -> 责任医生 claim 成功进入 in-progress 并处置
    const nurseClaimT14 = workItemMutationOutput.parse(await (await postAs(
      nurseHeaders, `/api/his/v1/longitudinal/work-items/${t14.workItemId}/claim`, { input: { expectedRevision: t14.revision } },
    )).json()).data.workItem
    expect(nurseClaimT14.claimedByRoleId).toBe(nurse.practitionerRoleId)

    const workItemPort = runtime.resolvePort(CARE_WORK_ITEM_PORT)
    const redFlagReply = workItemPort.recordPatientReply(clockCtx, {
      workItemId: t14.workItemId,
      replyId: randomUUID(),
      sourceReference: `FollowUpReply/${t14.workItemId}/r-redflag`,
      sourceVersion: '1',
      items: [
        { collectionItemId: 't14-chest-pain', presence: 'present', rawAnswerText: '静息胸痛持续 25 分钟' },
      ],
    }, randomUUID())
    expect(redFlagReply.workItem).toMatchObject({
      tier: 'urgent-red-flag',
      status: 'pending-escalation',
      escalatedToRoleId: actor.practitionerRoleId,
      assignedRoleId: actor.practitionerRoleId,
      claimedByRoleId: null,
    })

    expect((await postAs(
      otherDoctor.headers, `/api/his/v1/longitudinal/work-items/${t14.workItemId}/claim`,
      { input: { expectedRevision: redFlagReply.workItem.revision } },
    )).status).toBe(403)
    expect((await postAs(
      unrelatedNurseHeaders, `/api/his/v1/longitudinal/work-items/${t14.workItemId}/claim`,
      { input: { expectedRevision: redFlagReply.workItem.revision } },
    )).status).toBe(403)

    const doctorClaimT14Res = await postAs(
      doctor.headers, `/api/his/v1/longitudinal/work-items/${t14.workItemId}/claim`,
      { input: { expectedRevision: redFlagReply.workItem.revision } },
    )
    expect(doctorClaimT14Res.status, await doctorClaimT14Res.clone().text()).toBe(200)
    const doctorClaimedT14 = workItemMutationOutput.parse(await doctorClaimT14Res.json()).data.workItem
    expect(doctorClaimedT14).toMatchObject({
      status: 'in-progress',
      claimedByRoleId: actor.practitionerRoleId,
      assignedRoleId: actor.practitionerRoleId,
    })

    const doctorResolveT14Res = await postAs(
      doctor.headers, `/api/his/v1/longitudinal/work-items/${t14.workItemId}/resolve`,
      { input: { expectedRevision: doctorClaimedT14.revision, mode: 'manual', resolutionKind: 'manual-resolved', resolutionNote: '已紧急联系患者赴急诊评估' } },
    )
    expect(doctorResolveT14Res.status, await doctorResolveT14Res.clone().text()).toBe(200)

    // 审计留痕：升级交接与升级认领接手均写入不可篡改审计日志
    const auditOps = (runtime.database.driver.prepare(
      `SELECT operation FROM audit_log
       WHERE workspace_id = ? AND epoch = ?
         AND operation IN ('longitudinal.work-item.claim-handoff', 'longitudinal.work-item.escalation-claimed')
       ORDER BY sequence ASC`,
    ).all(actor.workspaceId, actor.epoch) as Array<{ operation: string }>).map(row => row.operation)
    expect(auditOps.filter(op => op === 'longitudinal.work-item.claim-handoff')).toHaveLength(2)
    expect(auditOps.filter(op => op === 'longitudinal.work-item.escalation-claimed')).toHaveLength(2)
  } finally {
    await harness.close()
  }
})

it('W4-9a 临床安全：部分回复与记不清/未查禁止自动完成，补齐必答后方可自动完成且部分回复红旗仍立即升级', async () => {
  let wallMs = Date.parse('2026-06-01T02:00:00.000Z')
  const harness = await createPresetSmokeRuntime('p-03', { now: () => new Date(wallMs) })
  try {
    const { runtime } = harness
    const { doctor, nurseHeaders, actor, patientId } = await activatePlanInP03(harness, {
      unitPool: false,
      assignNurse: true,
    })
    const clockCtx = { workspaceId: actor.workspaceId, epoch: actor.epoch, scenarioRunId: actor.scenarioRunId }
    const startMs = Date.parse(runtime.businessClock.now(clockCtx))
    wallMs = startMs + 15 * 86_400_000
    if (runtime.businessClock instanceof WallBusinessClock) {
      runtime.businessClock.triggerTick(clockCtx)
    } else {
      runtime.businessClock.advanceTo(clockCtx, new Date(wallMs).toISOString())
    }
    await runtime.businessClock.waitForDueWork(clockCtx)

    const items = workItemListOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items?patientId=${patientId}`, { headers: doctor.headers },
    )).json()).workItems
    const t7 = items.find(item => item.timepointId === 't-plus-7')!
    const t14 = items.find(item => item.timepointId === 't-plus-14')!
    expect(t7).toBeDefined()
    expect(t14).toBeDefined()

    const postNurse = (path: string, body: unknown) => runtime.app.request(path, {
      method: 'POST',
      headers: { ...nurseHeaders, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify(body),
    })

    // 护士认领、签发随访入口并交付 T+7 入口
    const t7Claim = workItemMutationOutput.parse(await (await postNurse(
      `/api/his/v1/longitudinal/work-items/${t7.workItemId}/claim`,
      { input: { expectedRevision: t7.revision } },
    )).json()).data.workItem
    const issueT7EntryRes = await postNurse('/api/his/v1/identity/patient-channel/entries', {
      input: { scopeKind: 'followup', scopeId: t7.workItemId },
    })
    expect(issueT7EntryRes.status, await issueT7EntryRes.clone().text()).toBe(200)
    const t7Delivered = workItemMutationOutput.parse(await (await postNurse(
      `/api/his/v1/longitudinal/work-items/${t7.workItemId}/record-contact`,
      {
        input: {
          expectedRevision: t7Claim.revision,
          connected: true,
          notified: true,
          entryDelivered: true,
          deliveryChannel: 'manual-phone',
          deliveryBasis: '电话核实并发送随访入口',
          outcome: 'entry-delivered',
        },
      },
    )).json()).data.workItem
    expect(t7Delivered.status).toBe('awaiting-patient')

    const workItemPort = runtime.resolvePort(CARE_WORK_ITEM_PORT)

    // 1. 仅回答他汀依从性（未答胸痛、大出血等必答条目）-> 常规分档但保持未完成等待补答，禁止自动完成
    const partialStatin = workItemPort.recordPatientReply(clockCtx, {
      workItemId: t7.workItemId,
      replyId: randomUUID(),
      sourceReference: `FollowUpReply/${t7.workItemId}/r-partial-statin`,
      sourceVersion: '1',
      items: [
        { collectionItemId: 't7-statin-adherence', presence: 'present', adherenceStatus: 'adherent', rawAnswerText: '他汀每天按时服用' },
      ],
    }, randomUUID())
    expect(partialStatin.triageResult.severity).toBe('routine')
    expect(partialStatin.workItem).toMatchObject({ tier: 'routine', status: 'awaiting-patient' })

    const rejectPartialAuto = await postNurse(`/api/his/v1/longitudinal/work-items/${t7.workItemId}/resolve`, {
      input: { expectedRevision: partialStatin.workItem.revision, mode: 'auto-complete' },
    })
    expect(rejectPartialAuto.status, await rejectPartialAuto.clone().text()).toBe(409)
    expect(await rejectPartialAuto.json()).toMatchObject({ error: { code: 'WORK_ITEM_INCOMPLETE_REPLY' } })

    // 2. 补答其余条目但必答安全项（胸痛）填“记不清”(unknown) -> 仍不得自动完成，且保留第一轮他汀答案
    const unknownChestPain = workItemPort.recordPatientReply(clockCtx, {
      workItemId: t7.workItemId,
      replyId: randomUUID(),
      sourceReference: `FollowUpReply/${t7.workItemId}/r-unknown-chest-pain`,
      sourceVersion: '2',
      items: [
        { collectionItemId: 't7-chest-pain', presence: 'unknown', rawAnswerText: '记不清近几天有没有胸痛' },
        { collectionItemId: 't7-major-bleeding', presence: 'absent', rawAnswerText: '没有黑便或呕血' },
        { collectionItemId: 't7-minor-bleeding', presence: 'absent', rawAnswerText: '没有牙龈出血或瘀青' },
        { collectionItemId: 't7-dapt-adherence', presence: 'present', adherenceStatus: 'adherent', rawAnswerText: '双抗按时服药未漏服' },
        { collectionItemId: 't7-dapt-discontinuation-intent', presence: 'absent', rawAnswerText: '没有停药打算' },
      ],
    }, randomUUID())
    expect(unknownChestPain.triageResult.severity).toBe('routine')
    expect(unknownChestPain.workItem).toMatchObject({ tier: 'routine', status: 'awaiting-patient' })
    expect(unknownChestPain.workItem.replyPayload?.items.map(item => item.collectionItemId)).toEqual(
      expect.arrayContaining([
        't7-statin-adherence',
        't7-chest-pain',
        't7-major-bleeding',
        't7-minor-bleeding',
        't7-dapt-adherence',
        't7-dapt-discontinuation-intent',
      ]),
    )

    const rejectUnknownAuto = await postNurse(`/api/his/v1/longitudinal/work-items/${t7.workItemId}/resolve`, {
      input: { expectedRevision: unknownChestPain.workItem.revision, mode: 'auto-complete' },
    })
    expect(rejectUnknownAuto.status, await rejectUnknownAuto.clone().text()).toBe(409)
    expect(await rejectUnknownAuto.json()).toMatchObject({ error: { code: 'WORK_ITEM_INCOMPLETE_REPLY' } })

    // 3. 补齐胸痛为明确阴性（absent）后全部必答条目均有可用答案 -> 允许自动完成，之后拒收后续回复
    const completedReply = workItemPort.recordPatientReply(clockCtx, {
      workItemId: t7.workItemId,
      replyId: randomUUID(),
      sourceReference: `FollowUpReply/${t7.workItemId}/r-complete`,
      sourceVersion: '3',
      items: [
        { collectionItemId: 't7-chest-pain', presence: 'absent', rawAnswerText: '确认无持续胸痛或静息胸闷' },
      ],
    }, randomUUID())
    expect(completedReply.triageResult.severity).toBe('routine')
    expect(completedReply.workItem).toMatchObject({ tier: 'routine', status: 'in-progress' })

    const autoCompletedRes = await postNurse(`/api/his/v1/longitudinal/work-items/${t7.workItemId}/resolve`, {
      input: { expectedRevision: completedReply.workItem.revision, mode: 'auto-complete' },
    })
    expect(autoCompletedRes.status, await autoCompletedRes.clone().text()).toBe(200)
    expect(workItemMutationOutput.parse(await autoCompletedRes.json()).data.workItem).toMatchObject({
      status: 'auto-completed',
      tier: 'routine',
    })

    expect(() => workItemPort.recordPatientReply(clockCtx, {
      workItemId: t7.workItemId,
      replyId: randomUUID(),
      sourceReference: `FollowUpReply/${t7.workItemId}/r-after-terminal`,
      sourceVersion: '4',
      items: [
        { collectionItemId: 't7-chest-pain', presence: 'absent', rawAnswerText: '重复补答' },
      ],
    }, randomUUID())).toThrowError(expect.objectContaining({ status: 409, code: 'WORKFLOW_CONFLICT' }))

    // 4. T+14 先部分回复血压（不自动完成），后续部分回复中仅上报大出血红旗 -> 立即升级为 urgent-red-flag
    const t14Claim = workItemMutationOutput.parse(await (await postNurse(
      `/api/his/v1/longitudinal/work-items/${t14.workItemId}/claim`,
      { input: { expectedRevision: t14.revision } },
    )).json()).data.workItem
    const t14PartialBp = workItemPort.recordPatientReply(clockCtx, {
      workItemId: t14.workItemId,
      replyId: randomUUID(),
      sourceReference: `FollowUpReply/${t14.workItemId}/r-bp-only`,
      sourceVersion: '1',
      items: [
        { collectionItemId: 't14-systolic-bp', presence: 'present', numericValue: 122, unit: 'mmHg', rawAnswerText: '居家收缩压 122 mmHg' },
      ],
    }, randomUUID())
    expect(t14PartialBp.triageResult.severity).toBe('routine')
    expect(t14PartialBp.workItem).toMatchObject({ tier: 'routine', status: 'awaiting-patient' })
    expect(t14Claim.claimedByRoleId).toBeTruthy()

    const rejectT14Auto = await postNurse(`/api/his/v1/longitudinal/work-items/${t14.workItemId}/resolve`, {
      input: { expectedRevision: t14PartialBp.workItem.revision, mode: 'auto-complete' },
    })
    expect(rejectT14Auto.status, await rejectT14Auto.clone().text()).toBe(409)
    expect(await rejectT14Auto.json()).toMatchObject({ error: { code: 'WORK_ITEM_INCOMPLETE_REPLY' } })

    const t14PartialRedFlag = workItemPort.recordPatientReply(clockCtx, {
      workItemId: t14.workItemId,
      replyId: randomUUID(),
      sourceReference: `FollowUpReply/${t14.workItemId}/r-redflag`,
      sourceVersion: '2',
      items: [
        { collectionItemId: 't14-major-bleeding', presence: 'present', rawAnswerText: '今日出现黑便两次' },
      ],
    }, randomUUID())
    expect(t14PartialRedFlag.triageResult.severity).toBe('urgent-red-flag')
    expect(t14PartialRedFlag.triageResult.urgentBypassQuietHours).toBe(true)
    expect(t14PartialRedFlag.triageResult.medicalGuidanceZh).toContain('急诊')
    expect(t14PartialRedFlag.workItem).toMatchObject({
      tier: 'urgent-red-flag',
      status: 'pending-escalation',
      escalatedToRoleId: actor.practitionerRoleId,
    })

    // 5. 糖尿病肾病包 T+14 必查肌酐填“未查”(unknown) 阻断自动完成；补齐正常肌酐并成功派生 eGFR 后可自动完成
    const t2dm = await activatePlanInP03(harness, {
      unitPool: false,
      assignNurse: true,
      pack: { packId: 't2dm-renal-care', packVersion: '2026-12-11.r1' },
      gender: 'male',
      birthDate: '1965-05-12',
      seedCatalog: false,
    })
    wallMs = wallMs + 15 * 86_400_000
    if (runtime.businessClock instanceof WallBusinessClock) {
      runtime.businessClock.triggerTick(clockCtx)
    } else {
      runtime.businessClock.advanceTo(clockCtx, new Date(wallMs).toISOString())
    }
    await runtime.businessClock.waitForDueWork(clockCtx)
    const t2dmItems = workItemListOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items?patientId=${t2dm.patientId}`, { headers: t2dm.doctor.headers },
    )).json()).workItems
    const t2dmT14 = t2dmItems.find(item => item.timepointId === 't-plus-14')!
    expect(t2dmT14).toBeDefined()

    const t2dmPostNurse = (path: string, body: unknown) => runtime.app.request(path, {
      method: 'POST',
      headers: { ...t2dm.nurseHeaders, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify(body),
    })

    const t2dmUncheckedScr = workItemPort.recordPatientReply(clockCtx, {
      workItemId: t2dmT14.workItemId,
      replyId: randomUUID(),
      sourceReference: `FollowUpReply/${t2dmT14.workItemId}/r-unchecked-scr`,
      sourceVersion: '1',
      items: [
        { collectionItemId: 't14-hypoglycemia-check', presence: 'absent', rawAnswerText: '无低血糖发作' },
        { collectionItemId: 't14-serum-creatinine', presence: 'unknown', rawAnswerText: '尚未抽血未查' },
        { collectionItemId: 't14-systolic-bp', presence: 'present', numericValue: 126, unit: 'mmHg', rawAnswerText: '收缩压 126 mmHg' },
        { collectionItemId: 't14-antidiabetic-adherence', presence: 'present', adherenceStatus: 'adherent', rawAnswerText: '按时服用降糖药' },
      ],
    }, randomUUID())
    expect(t2dmUncheckedScr.workItem).toMatchObject({ tier: 'routine', status: 'awaiting-patient' })
    const rejectUncheckedAuto = await t2dmPostNurse(`/api/his/v1/longitudinal/work-items/${t2dmT14.workItemId}/resolve`, {
      input: { expectedRevision: t2dmUncheckedScr.workItem.revision, mode: 'auto-complete' },
    })
    expect(rejectUncheckedAuto.status, await rejectUncheckedAuto.clone().text()).toBe(409)
    expect(await rejectUncheckedAuto.json()).toMatchObject({ error: { code: 'WORK_ITEM_INCOMPLETE_REPLY' } })

    const t2dmCompleteScr = workItemPort.recordPatientReply(clockCtx, {
      workItemId: t2dmT14.workItemId,
      replyId: randomUUID(),
      sourceReference: `FollowUpReply/${t2dmT14.workItemId}/r-normal-scr`,
      sourceVersion: '2',
      items: [
        { collectionItemId: 't14-serum-creatinine', presence: 'present', numericValue: 80, unit: 'umol/L', rawAnswerText: '血肌酐 80 umol/L' },
      ],
    }, randomUUID())
    expect(t2dmCompleteScr.triageResult.severity).toBe('routine')
    expect(t2dmCompleteScr.workItem).toMatchObject({ tier: 'routine', status: 'in-progress' })

    const t2dmAutoOk = await t2dmPostNurse(`/api/his/v1/longitudinal/work-items/${t2dmT14.workItemId}/resolve`, {
      input: { expectedRevision: t2dmCompleteScr.workItem.revision, mode: 'auto-complete' },
    })
    expect(t2dmAutoOk.status, await t2dmAutoOk.clone().text()).toBe(200)
    expect(workItemMutationOutput.parse(await t2dmAutoOk.json()).data.workItem.status).toBe('auto-completed')
  } finally {
    await harness.close()
  }
})

it('W4-9a 临床安全：显式升级目标医生须具备该计划主体写权，否则拒绝且不静默扩大照护团队', async () => {
  let wallMs = Date.parse('2026-06-01T02:00:00.000Z')
  const harness = await createPresetSmokeRuntime('p-03', { now: () => new Date(wallMs) })
  try {
    const { runtime } = harness
    // 场景 A：非单元池计划，同机构在岗医生 otherDoctor 不在照护团队
    const planNoPool = await activatePlanInP03(harness, {
      unitPool: false,
      assignNurse: true,
    })
    // 场景 B：开启单元池计划，同机构在岗医生 otherDoctor 仅有单元池读权、无主体写权
    const planWithPool = await activatePlanInP03(harness, {
      unitPool: true,
      assignNurse: true,
      seedCatalog: false,
    })

    const clockCtx = {
      workspaceId: planNoPool.actor.workspaceId,
      epoch: planNoPool.actor.epoch,
      scenarioRunId: planNoPool.actor.scenarioRunId,
    }
    const startMs = Date.parse(runtime.businessClock.now(clockCtx))
    wallMs = startMs + 8 * 86_400_000
    if (runtime.businessClock instanceof WallBusinessClock) {
      runtime.businessClock.triggerTick(clockCtx)
    } else {
      runtime.businessClock.advanceTo(clockCtx, new Date(wallMs).toISOString())
    }
    await runtime.businessClock.waitForDueWork(clockCtx)

    const postAs = (headers: Record<string, string>, path: string, body: unknown) => runtime.app.request(path, {
      method: 'POST',
      headers: { ...headers, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify(body),
    })

    const noPoolItems = workItemListOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items?patientId=${planNoPool.patientId}`, { headers: planNoPool.doctor.headers },
    )).json()).workItems
    const t7NoPool = noPoolItems.find(item => item.timepointId === 't-plus-7')!
    expect(t7NoPool).toBeDefined()

    const otherDoctorRoleId = planNoPool.otherDoctor.context.actor.practitionerRoleId!
    expect(otherDoctorRoleId).toBeTruthy()
    expect(otherDoctorRoleId).not.toBe(planNoPool.actor.practitionerRoleId)

    // 1. 非单元池：显式升级给同机构非照护团队医生 -> 403 WORK_ITEM_ESCALATION_TARGET_UNAUTHORIZED
    const rejectNoPool = await postAs(
      planNoPool.nurseHeaders,
      `/api/his/v1/longitudinal/work-items/${t7NoPool.workItemId}/escalate`,
      { input: { expectedRevision: t7NoPool.revision, reason: '尝试升级给非照护团队医生', targetRoleId: otherDoctorRoleId } },
    )
    expect(rejectNoPool.status, await rejectNoPool.clone().text()).toBe(403)
    expect(await rejectNoPool.json()).toMatchObject({ error: { code: 'WORK_ITEM_ESCALATION_TARGET_UNAUTHORIZED' } })

    const t7NoPoolAfter = workItemReadOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items/${t7NoPool.workItemId}`, { headers: planNoPool.doctor.headers },
    )).json()).workItem
    expect(t7NoPoolAfter).toMatchObject({
      revision: t7NoPool.revision,
      status: 'pending-contact',
      escalatedToRoleId: null,
    })

    // 确认未静默向 care_team_assignment 写入 otherDoctor
    const unauthorizedTeamRows = runtime.database.driver.prepare(
      `SELECT COUNT(*) AS total FROM care_team_assignment
       WHERE workspace_id = ? AND epoch = ? AND subject_kind = 'care-plan' AND subject_id = ? AND practitioner_role_id = ?`,
    ).get(planNoPool.actor.workspaceId, planNoPool.actor.epoch, planNoPool.planId, otherDoctorRoleId) as { total: number }
    expect(unauthorizedTeamRows.total).toBe(0)

    // 2. 开启单元池：otherDoctor 仅有单元池读权而无主体写权 -> 同样拒绝 403 WORK_ITEM_ESCALATION_TARGET_UNAUTHORIZED
    const poolItems = workItemListOutput.parse(await (await runtime.app.request(
      `/api/his/v1/longitudinal/work-items?patientId=${planWithPool.patientId}`, { headers: planWithPool.doctor.headers },
    )).json()).workItems
    const t7Pool = poolItems.find(item => item.timepointId === 't-plus-7')!
    expect(t7Pool).toBeDefined()

    const poolOtherDoctorRoleId = planWithPool.otherDoctor.context.actor.practitionerRoleId!
    const rejectPool = await postAs(
      planWithPool.nurseHeaders,
      `/api/his/v1/longitudinal/work-items/${t7Pool.workItemId}/escalate`,
      { input: { expectedRevision: t7Pool.revision, reason: '尝试升级给仅具单元池读权的医生', targetRoleId: poolOtherDoctorRoleId } },
    )
    expect(rejectPool.status, await rejectPool.clone().text()).toBe(403)
    expect(await rejectPool.json()).toMatchObject({ error: { code: 'WORK_ITEM_ESCALATION_TARGET_UNAUTHORIZED' } })

    const poolTeamRows = runtime.database.driver.prepare(
      `SELECT COUNT(*) AS total FROM care_team_assignment
       WHERE workspace_id = ? AND epoch = ? AND subject_kind = 'care-plan' AND subject_id = ? AND practitioner_role_id = ?`,
    ).get(planWithPool.actor.workspaceId, planWithPool.actor.epoch, planWithPool.planId, poolOtherDoctorRoleId) as { total: number }
    expect(poolTeamRows.total).toBe(0)

    // 3. 合法授予 otherDoctor 该照护计划的写权（backup-doctor）后，显式升级成功且对方可正常认领并结案
    runtime.commands.runInTransaction(() => runtime.resolvePort(CARE_TEAM_WRITE_PORT).recordBackupDoctorTakeover(planNoPool.actor, {
      subjectKind: 'care-plan',
      subjectId: planNoPool.planId,
      patientId: planNoPool.patientId,
      organizationId: planNoPool.actor.organizationId!,
      practitionerRoleId: otherDoctorRoleId,
      sourceReference: `CarePlan/${planNoPool.planId}`,
    }))
    const escalateOk = await postAs(
      planNoPool.nurseHeaders,
      `/api/his/v1/longitudinal/work-items/${t7NoPool.workItemId}/escalate`,
      { input: { expectedRevision: t7NoPool.revision, reason: '升级给已有该计划写权的备班医生', targetRoleId: otherDoctorRoleId } },
    )
    expect(escalateOk.status, await escalateOk.clone().text()).toBe(200)
    const escalated = workItemMutationOutput.parse(await escalateOk.json()).data.workItem
    expect(escalated).toMatchObject({
      status: 'pending-escalation',
      escalatedToRoleId: otherDoctorRoleId,
      assignedRoleId: otherDoctorRoleId,
    })

    const backupClaim = await postAs(
      planNoPool.otherDoctor.headers,
      `/api/his/v1/longitudinal/work-items/${t7NoPool.workItemId}/claim`,
      { input: { expectedRevision: escalated.revision } },
    )
    expect(backupClaim.status, await backupClaim.clone().text()).toBe(200)
    const claimedByBackup = workItemMutationOutput.parse(await backupClaim.json()).data.workItem
    expect(claimedByBackup).toMatchObject({
      status: 'in-progress',
      claimedByRoleId: otherDoctorRoleId,
    })
  } finally {
    await harness.close()
  }
})
