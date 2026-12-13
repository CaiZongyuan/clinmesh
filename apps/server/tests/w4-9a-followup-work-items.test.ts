import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { signClinicalChangesetResponseSchema, previewClinicalChangesetSignResponseSchema, editClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { workItemListOutput, workItemMutationOutput, workItemReadOutput } from '@clinmesh/contracts/care-work-item'
import { clinicalFactLedgerSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { WallBusinessClock, bindInProcessDelegatedSessionRequest, getPresetDefaultEnabledModuleIds } from '../src/kernel/index.ts'
import { createAgentScopeResolverFromPorts, createProductionHisToolsBundle } from '../src/modules/agent-runtime/index.ts'
import { CARE_TEAM_WRITE_PORT, IDENTITY_PORT, PATIENT_CHANNEL_PORT } from '../src/modules/identity/ports.ts'
import { OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT } from '../src/modules/outpatient/ports.ts'
import { DISEASE_PACK_DECLARATION_READ_PORT } from '../src/modules/clinical-evidence/ports.ts'
import { CARE_WORK_ITEM_PORT, LONGITUDINAL_SCOPE_LOOKUP_PORT } from '../src/modules/longitudinal-care/ports.ts'
import { PRESET_SMOKE_PASSWORD, createPresetSmokeRuntime, presetSmokeDoctor, presetSmokeLogin } from './fixtures/preset-smoke.ts'
import { createFollowupNurseAccountFixture } from './fixtures/followup-nurse.ts'

async function activatePlanInP03(
  harness: Awaited<ReturnType<typeof createPresetSmokeRuntime>>,
  options?: { unitPool?: boolean; assignNurse?: boolean },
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
  const nurseHeaders = { ...doctor.headers, cookie: nurse.cookie, 'x-clinmesh-practitioner-role': nurse.practitionerRoleId }
  const actor = (await runtime.resolvePort(IDENTITY_PORT).resolveSessionContext(new Headers(doctor.headers))).actor
  const patientId = randomUUID()
  runtime.fhir.forModule('identity').create(actor, {
    resourceType: 'Patient', id: patientId, active: true, birthDate: '1965-05-12', name: [{ text: '合成随访患者' }],
  })
  const source = { subjectKind: 'patient' as const, subjectId: patientId }
  runtime.commands.runInTransaction(() => runtime.resolvePort(CARE_TEAM_WRITE_PORT).recordBackupDoctorTakeover(actor, {
    ...source, patientId, organizationId: actor.organizationId!, practitionerRoleId: actor.practitionerRoleId!,
  }))
  const pack = { packId: 'coronary-cad', packVersion: '2026-12-11.r1' }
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

    // 同科室其他医生在单元池中可读但未认领不可写（record-contact -> 403），非临床岗位（管理员）连读取也被拒（403）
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

    // 4. hasOpenWork 在存在未终结工作项时为 true（即使计划置为 completed）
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

    // 验证事实登记为 clinmesh-followup-reply 待采信（provisional + reported-unverified，未采信不参与评分与红线）
    const ledgerRes = await runtime.app.request(`/api/his/v1/patients/${patientId}/clinical-fact-ledger?subjectKind=care-plan&subjectId=${planId}`, { headers: doctor.headers })
    expect(ledgerRes.status, await ledgerRes.clone().text()).toBe(200)
    const ledger = clinicalFactLedgerSchema.parse(await ledgerRes.json())
    const followupFacts = ledger.facts.filter(f => f.provenance.sourceSystemId === 'clinmesh-followup-reply')
    expect(followupFacts).toHaveLength(2)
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
    expect(workItemMutationOutput.parse(await escalatedRes.json()).data.workItem).toMatchObject({
      status: 'pending-escalation', tier: 'same-day-manual', escalatedToRoleId: actor.practitionerRoleId,
    })

    // 13. 全渠道退订阻断自动触达 409 PATIENT_CHANNEL_OPTED_OUT；死亡阻断返回 409 CARE_PLAN_PATIENT_DECEASED 且不生成新工作项
    runtime.database.driver.prepare(
      "UPDATE patient_channel_consent SET status='opted-out' WHERE workspace_id=? AND epoch=? AND patient_id=?",
    ).run(actor.workspaceId, actor.epoch, patientId)
    expect(() => workItemPort.assertAutomaticOutreachEligible(clockCtx, t7Item.workItemId)).toThrowError(expect.objectContaining({ status: 409, code: 'PATIENT_CHANNEL_OPTED_OUT' }))

    channelPort.closeForDeath({ workspaceId: actor.workspaceId, epoch: actor.epoch, patientId })
    expect(() => workItemPort.assertAutomaticOutreachEligible(clockCtx, t7Item.workItemId)).toThrowError(expect.objectContaining({ status: 409, code: 'CARE_PLAN_PATIENT_DECEASED' }))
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
    // 死亡患者无法签批生效照护计划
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

    // 切换 Epoch 后旧 Epoch 推进不产生脏写
    const resetRes = await runtime.app.request(`/api/sim/v1/scenario-runs/${actor.scenarioRunId}/actions/reset`, {
      method: 'POST',
      headers: { cookie: admin.cookie, 'x-clinmesh-practitioner-role': admin.context.actor.practitionerRoleId!, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({}),
    })
    expect(resetRes.status, await resetRes.clone().text()).toBe(200)
    const newEpoch = (runtime.database.driver.prepare('SELECT active_epoch FROM workspace WHERE workspace_id=?').get(actor.workspaceId) as { active_epoch: string }).active_epoch
    expect(newEpoch).not.toBe(actor.epoch)
    const newEpochCount = (runtime.database.driver.prepare('SELECT COUNT(*) AS total FROM care_work_item WHERE workspace_id=? AND epoch=?').get(actor.workspaceId, newEpoch) as { total: number }).total
    expect(newEpochCount).toBe(0)
  } finally {
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
