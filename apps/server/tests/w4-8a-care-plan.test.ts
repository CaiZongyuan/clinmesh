import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { adoptClinicalChangesetResponseSchema, editClinicalChangesetResponseSchema, previewClinicalChangesetSignResponseSchema,
  proposeClinicalChangesetResponseSchema, signClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { bindInProcessDelegatedSessionRequest } from '../src/kernel/index.ts'
import { createAgentScopeResolverFromPorts, createProductionHisToolsBundle } from '../src/modules/agent-runtime/index.ts'
import { CARE_TEAM_WRITE_PORT, IDENTITY_PORT } from '../src/modules/identity/ports.ts'
import { OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT } from '../src/modules/outpatient/ports.ts'
import { DISEASE_PACK_DECLARATION_READ_PORT, PACK_BINDING_PLAN_IMPACT_PORT } from '../src/modules/clinical-evidence/ports.ts'
import { PLAN_ACTION_PORT } from '../src/modules/longitudinal-care/ports.ts'
import { createPresetSmokeRuntime, presetSmokeDoctor, presetSmokeLogin } from './fixtures/preset-smoke.ts'
import { createFollowupNurseAccountFixture } from './fixtures/followup-nurse.ts'

it.each(['p-01', 'p-02', 'specialist-lite'] as const)('W4-8a %s 仅未安装计划模块可返回 not-installed', async preset => {
  const harness = await createPresetSmokeRuntime(preset)
  try {
    const { runtime } = harness
    const actor = (await presetSmokeLogin(runtime, harness.adminEmail)).context.actor
    expect(Boolean(runtime.moduleHost.ports.tryResolve(PLAN_ACTION_PORT))).toBe(preset !== 'p-01')
    expect(runtime.resolvePort(PACK_BINDING_PLAN_IMPACT_PORT).listCompletePlans(actor, { patientId: randomUUID(), packId: 'coronary-cad' }))
      .toEqual({ status: preset === 'p-01' ? 'not-installed' : 'complete', plans: [] })
  } finally { await harness.close() }
})

it('P-03 无就诊患者由助手提议、医生编辑并指定另一名主诊，签批后按计划责任读取', async () => {
  const harness = await createPresetSmokeRuntime('p-03')
  try {
    const { runtime } = harness
    const admin = await presetSmokeLogin(runtime, harness.adminEmail)
    const doctor = await presetSmokeDoctor(runtime, admin, true)
    const nurse = await createFollowupNurseAccountFixture(runtime, { adminCookie: admin.cookie,
      adminPractitionerRoleId: admin.context.actor.practitionerRoleId, departmentId: 'dept-w313' })
    const nurseHeaders = { ...doctor.headers, cookie: nurse.cookie, 'x-clinmesh-practitioner-role': nurse.practitionerRoleId }
    const attending = await presetSmokeDoctor(runtime, admin, false, false)
    const actor = (await runtime.resolvePort(IDENTITY_PORT).resolveSessionContext(new Headers(doctor.headers))).actor
    const patientId = randomUUID()
    runtime.fhir.forModule('identity').create(actor, { resourceType: 'Patient', id: patientId, active: true, name: [{ text: '合成计划患者' }] })
    const source = { subjectKind: 'patient' as const, subjectId: patientId }
    runtime.commands.runInTransaction(() => runtime.resolvePort(CARE_TEAM_WRITE_PORT).recordBackupDoctorTakeover(actor, {
      ...source, patientId, organizationId: actor.organizationId!, practitionerRoleId: actor.practitionerRoleId!,
    }))
    const pack = { packId: 'coronary-cad', packVersion: '2026-12-11.r1' }
    const patientPacks = `/api/his/v1/patients/${patientId}/disease-pack-bindings`
    const confirm = await doctor.post(`${patientPacks}/confirm`, { input: { packId: pack.packId,
      responsibility: { kind: 'patient', id: patientId }, expectedRevision: 0, reason: '长期随访',
      evidence: [{ kind: 'clinician-assessment', note: '合成评估' }] } })
    expect(confirm.status, await confirm.clone().text()).toBe(200)
    const adopt = await doctor.post(`/api/his/v1/patients/${patientId}/disease-pack-bindings/adopt`, {
      input: { ...source, ...pack, expectedRevision: 0, reason: '长期随访' },
    })
    expect(adopt.status, await adopt.clone().text()).toBe(200)
    const protocol = runtime.resolvePort(DISEASE_PACK_DECLARATION_READ_PORT).getDeclaration(pack.packId, pack.packVersion)!.followUpProtocols[0]!
    const value = { patientId, actions: [{ ...pack, kind: 'activate', bindingRevision: 1, decisionId: 'followup.main', protocol,
      goals: ['合成目标'], reason: '长期随访', attendingRoleId: attending.context.actor.practitionerRoleId, nurseRoleId: nurse.practitionerRoleId }] }
    const identity = runtime.resolvePort(IDENTITY_PORT)
    const binding = await identity.resolveDelegatedSessionBinding!(new Headers(doctor.headers))
    const endpoint = '/api/his/v1/clinical-changesets/actions/'
    const delegated = (action: string, input: object) => {
      const request = new Request(`http://localhost${endpoint}${action}`, { method: 'POST',
        headers: { origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID() }, body: JSON.stringify({ input }) })
      bindInProcessDelegatedSessionRequest(request.headers, { ...doctor.context.actor, actorId: 'actor-clinician-assistant', delegatingActorId: actor.actorId,
        delegatedSessionId: binding.authSessionId, practitionerId: actor.practitionerId!, practitionerRoleId: actor.practitionerRoleId!,
        organizationId: actor.organizationId!, locationId: actor.locationId! })
      return runtime.app.fetch(request)
    }
    const proposed = await delegated('propose', { ...source, turnId: randomUUID(), expectedRev: 0,
      proposals: [{ groupKind: 'longitudinal-action', entries: [{ fieldPath: 'longitudinal.actions', operation: 'set', value }] }] })
    expect(proposed.status, await proposed.clone().text()).toBe(200)
    const proposal = proposeClinicalChangesetResponseSchema.parse(await proposed.json()).data.changeset
    const suggestion = proposal.groups[0]!
    expect.soft(suggestion.payload).toEqual({})
    expect(suggestion.agentDrafts).toMatchObject([{ value }])
    expect((await doctor.post(`${endpoint}preview-sign`, { input: { ...source, expectedRev: proposal.rev,
      selectedGroupIds: [suggestion.groupId] } })).status).toBe(409)
    const hasWork = runtime.resolvePort(OUTPATIENT_REPORT_CLOSURE_EXTENSION_PORT).hasOpenWork!
    expect.soft(hasWork(actor)).toBe(true)
    const adoption = await doctor.post(`${endpoint}adopt`, { input: { ...source, expectedRev: proposal.rev,
      scope: 'entry', groupId: suggestion.groupId, draftId: suggestion.agentDrafts[0]!.draftId } })
    expect(adoption.status, await adoption.clone().text()).toBe(200)
    const adopted = adoptClinicalChangesetResponseSchema.parse(await adoption.json()).data
    expect(adopted.adoptedEntries).toMatchObject([{ mode: 'explicit-adopt', adoptedByActorId: actor.actorId }])
    expect(adopted.changeset.groups[0]).toMatchObject({ payload: value, agentDrafts: [] })
    const discard = await doctor.post(`${endpoint}edit`, { input: { ...source, expectedRev: adopted.changeset.rev,
      edits: [{ action: 'discard-group', groupKind: 'longitudinal-action', groupId: proposal.groups[0]!.groupId }] } })
    expect(discard.status, await discard.clone().text()).toBe(200)
    const cleared = editClinicalChangesetResponseSchema.parse(await discard.json()).data.changeset
    expect(hasWork(actor)).toBe(false)
    const tailored = structuredClone(protocol)
    const condition = { kind: 'fact' as const, itemCodes: ['13457-7'], unit: 'mmol/L', presence: 'present' as const, requireEligible: true }
    tailored.exitConditions[0]!.condition = { ...condition, maxValue: 1.8 }
    tailored.referralConditions[0]!.condition = { ...condition, minValue: 2.5 }
    value.actions[0]!.protocol = tailored
    const invalid = structuredClone(value)
    invalid.actions[0]!.protocol.referralConditions[0]!.condition = { ...condition, itemCodes: ['unknown'] }
    expect((await doctor.post(`${endpoint}edit`, { input: { ...source, expectedRev: cleared.rev, edits: [{ groupKind: 'longitudinal-action',
      operations: [{ kind: 'set', fieldPath: 'longitudinal.actions', value: invalid }] }] } })).status).toBe(409)
    value.actions[0]!.goals = ['医生个体目标']
    const proposedAgain = await delegated('propose', { ...source, turnId: randomUUID(), expectedRev: cleared.rev,
      proposals: [{ groupKind: 'longitudinal-action', entries: [{ fieldPath: 'longitudinal.actions', operation: 'set', value }] }] })
    const retry = proposeClinicalChangesetResponseSchema.parse(await proposedAgain.json()).data.changeset
    expect.soft(retry.groups.find(group => group.status === 'draft')?.agentDrafts).toMatchObject([{ kind: 'suggestion' }])
    const edited = await doctor.post(`${endpoint}edit`, { input: { ...source, expectedRev: retry.rev, edits: [{ groupKind: 'longitudinal-action',
      operations: [{ kind: 'set', fieldPath: 'longitudinal.actions', value }] }] } })
    expect(edited.status, await edited.clone().text()).toBe(200)
    const changeset = editClinicalChangesetResponseSchema.parse(await edited.json()).data.changeset
    expect(changeset.groups.find(group => group.status === 'draft')?.lockedFieldPaths).toEqual(['longitudinal.actions'])
    const selection = { ...source, expectedRev: changeset.rev, selectedGroupIds: [changeset.groups.find(group => group.status === 'draft')!.groupId] }
    const preview = await doctor.post(`${endpoint}preview-sign`, { input: selection })
    expect(preview.status, await preview.clone().text()).toBe(200)
    const { payloadDigest, expectedVersions } = previewClinicalChangesetSignResponseSchema.parse(await preview.json())
    const readPatientChangeset = async () => (await (await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=patient&subjectId=${patientId}`, { headers: doctor.headers },
    )).json()) as { changeset: { lastPreview: { payloadDigest: string; degraded: boolean } | null } | null }
    expect((await readPatientChangeset()).changeset?.lastPreview).toMatchObject({ payloadDigest, degraded: false })
    let elapsed = 0
    const timer = vi.spyOn(performance, 'now').mockImplementation(() => elapsed += 10000)
    const refreshed = await Promise.resolve(doctor.post(`${endpoint}preview-sign`, { input: selection })).finally(() => timer.mockRestore())
    const degraded = previewClinicalChangesetSignResponseSchema.parse(await refreshed.json())
    expect(degraded).toMatchObject({ degraded: true, requiresSummaryConfirmation: true, groups: [{ status: 'degraded' }] })
    expect(degraded.payloadDigest).not.toBe(payloadDigest)
    expect((await readPatientChangeset()).changeset?.lastPreview).toMatchObject({ payloadDigest: degraded.payloadDigest, degraded: true })
    expect((await doctor.post(`${endpoint}sign`, { input: { ...selection, previewDigest: payloadDigest, expectedVersions } })).status).toBe(409)
    const input = { ...selection, previewDigest: degraded.payloadDigest, expectedVersions }
    expect((await delegated('sign', input)).status).toBe(403)
    const switched = { ...doctor.headers, 'x-clinmesh-practitioner-role': doctor.context.availableRoles.find(role => role.code === 'administrator')!.id }
    for (const headers of [switched, nurseHeaders]) {
      const denied = await runtime.app.request(`${endpoint}sign`, { method: 'POST', headers: { ...headers, 'idempotency-key': randomUUID() },
        body: JSON.stringify({ input }) })
      expect(denied.status, await denied.clone().text()).toBe(403)
    }
    expect((await attending.post(`${endpoint}sign`, { input })).status).toBe(403)
    const db = runtime.database.driver
    expect(db.prepare(`UPDATE care_team_assignment SET status='ended',ended_at=assigned_at
      WHERE subject_kind='patient' AND subject_id=? AND status='active'`).run(patientId).changes).toBe(1)
    expect((await doctor.post(`${endpoint}sign`, { input })).status).toBe(403)
    runtime.commands.runInTransaction(() => runtime.resolvePort(CARE_TEAM_WRITE_PORT).recordBackupDoctorTakeover(actor, {
      ...source, patientId, organizationId: actor.organizationId!, practitionerRoleId: actor.practitionerRoleId!,
    }))
    const unavailable = vi.spyOn(runtime.resolvePort(DISEASE_PACK_DECLARATION_READ_PORT), 'getDeclaration').mockReturnValue(undefined)
    expect((await readPatientChangeset()).changeset?.lastPreview).toBeNull()
    const missing = await doctor.post(`${endpoint}sign`, { input })
    expect(missing.status, await missing.clone().text()).toBe(404)
    unavailable.mockRestore()
    expect((await readPatientChangeset()).changeset?.lastPreview).toMatchObject({ payloadDigest: degraded.payloadDigest, degraded: true })
    expect(db.prepare('SELECT plan_id FROM care_plan').all()).toEqual([])
    const signed = await doctor.post(`${endpoint}sign`, { input })
    expect(signed.status, await signed.clone().text()).toBe(200)
    const response = signClinicalChangesetResponseSchema.parse(await signed.json())
    const repeated = await doctor.post(`${endpoint}edit`, { input: { ...source, expectedRev: changeset.rev + 1,
      edits: [{ groupKind: 'longitudinal-action', operations: [{ kind: 'set', fieldPath: 'longitudinal.actions', value }] }] } })
    expect(repeated.status, await repeated.clone().text()).toBe(409)
    const url = `/api/his/v1/longitudinal/care-plans/${response.effects.find(item => item.reference.startsWith('CarePlan/'))!.reference.split('/')[1]}`
    expect((await runtime.app.request(url, { headers: doctor.headers })).status).toBe(403)
    expect((await runtime.app.request(url, { headers: nurseHeaders })).status).toBe(200)
    expect(await (await runtime.app.request(url, { headers: attending.headers })).json()).toMatchObject({ plan: {
      originEncounterId: null, goals: ['医生个体目标'], patientId, attendingRoleId: attending.context.actor.practitionerRoleId, protocol: tailored,
    } })
    const planId = url.split('/').at(-1)!
    expect(hasWork(actor)).toBe(true)
    const hidden = await runtime.app.request(`${patientPacks}/${pack.packId}/exit-impact`, { headers: doctor.headers })
    expect(hidden.status).toBe(403)
    expect(await hidden.text()).not.toContain(planId)
    const owner = attending.context.actor
    const session = await identity.resolveDelegatedSessionBinding!(new Headers(attending.headers))
    let boundPatient = patientId
    const tools = createProductionHisToolsBundle({
      scopeResolver: createAgentScopeResolverFromPorts({ fhir: runtime.fhir, commands: runtime.commands }),
      getSessionScope: () => undefined,
      getDelegatedSessionContext: () => ({ ...owner, actorId: 'actor-clinician-assistant', delegatingActorId: owner.actorId,
        delegatedSessionId: session.authSessionId, practitionerId: owner.practitionerId!, practitionerRoleId: owner.practitionerRoleId!,
        organizationId: owner.organizationId!, locationId: owner.locationId!, origin: 'http://localhost', caseId: null, encounterId: null, patientId: boundPatient }),
      getDispatcher: () => ({ dispatch: async request => runtime.app.fetch(request) }), onMutationCommitted: async () => undefined,
    })
    await expect(tools.executeHisOperation(1, 'longitudinal.care-plan.read', { planId })).resolves.toMatchObject({ plan: { patientId } })
    await expect(tools.executeHisOperation(1, 'longitudinal.care-plan.list', { patientId })).resolves.toMatchObject({ plans: [{ planId }] })
    await expect(tools.executeHisOperation(1, 'longitudinal.action.apply', {})).rejects.toThrow('OPERATION_IDENTITY_NOT_ALLOWED')
    boundPatient = randomUUID()
    await expect(tools.executeHisOperation(1, 'longitudinal.care-plan.read', { planId })).rejects.toThrow('AGENT_SCOPE_CONFLICT')
    const bindingPath = `/api/his/v1/patients/${patientId}/disease-pack-bindings/subjects/care-plan/${planId}`
    expect(await (await runtime.app.request(bindingPath, { headers: attending.headers })).json()).toMatchObject({
      items: [{ ...pack, decisionChoices: { 'followup.main': { declarationId: protocol.id } } }],
    })
  } finally { await harness.close() }
})
