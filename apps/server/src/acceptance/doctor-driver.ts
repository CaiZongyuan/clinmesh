import type { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { clinicalPromptBundleSchema } from '@clinmesh/contracts/clinical-prompt-cards'
import { diseasePackRuntimeBundleSchema, type diseasePackOrderSetSchema } from '@clinmesh/contracts/disease-pack'
import {
  clinicalCatalogSchema, clinicalDocumentDraftResponseSchema, createPatientResponseSchema,
  doctorCaseDetailSchema, doctorQueueSchema, PRACTITIONER_ROLE_HEADER, registrationResponseSchema,
  sessionContextSchema, startVisitResponseSchema, triageResponseSchema,
} from '@clinmesh/contracts/his'
import { authoredCasePackPrepareResponseSchema } from '@clinmesh/contracts/inpatient-pci-data'
import { visitFactsSchema } from '@clinmesh/contracts/visit-facts'
import { AGENT_RUNTIME_PORT } from '../modules/agent-runtime/ports.ts'
import { CLINICAL_EVIDENCE_PORT } from '../modules/clinical-evidence/ports.ts'
import type { ClinMeshSliceRuntime } from '../runtime.ts'
import type { CaseDiffItem } from './comparator.ts'

export const chestComplaint = '最近走快了会胸闷，歇一会儿就好。'

export function resolvesOutpatientInvestigation(
  sets: readonly z.infer<typeof diseasePackOrderSetSchema>[],
  candidate: { id: string; label: string },
) {
  return sets.some(set => set.scopes.includes('outpatient') && !set.unlockCondition
    && set.items.some(item => item.scopes?.includes('outpatient') && !item.unlockCondition
      && candidate.id === `orderSets/${set.id}/${item.key}` && candidate.label === item.titleZh))
}

function staffClient(runtime: ClinMeshSliceRuntime, cookie: string, roleId?: string) {
  const headers = { cookie, origin: 'http://localhost', 'content-type': 'application/json',
    ...(roleId && { [PRACTITIONER_ROLE_HEADER]: roleId }) }
  return async (path: string, body?: object, method = body ? 'POST' : 'GET'): Promise<unknown> => {
    const response = await runtime.app.request(path, {
      method, headers: { ...headers, 'idempotency-key': randomUUID() },
      ...(body && { body: JSON.stringify(body) }),
    })
    if (!response.ok) throw new Error(`医生验收 ${method} ${path}（HTTP ${response.status}）`)
    return response.json()
  }
}

export async function registerGeneral(runtime: ClinMeshSliceRuntime, cookie: string, visitDate: string, roleId?: string) {
  const post = staffClient(runtime, cookie, roleId)
  const { patient } = createPatientResponseSchema.parse(await post('/api/his/v1/patients', { input: {
    birthDate: '1965-05-10', gender: 'male', identifier: `SYN-DR-${randomUUID()}`, name: '合成诊疗建议验收患者',
  }, expectedVersions: {} })).data
  return registrationResponseSchema.parse(await post('/api/his/v1/registrations/actions/register', { input: {
    patientId: patient.id, departmentId: 'department-general-medicine', locationId: 'location-outpatient',
    visitDate, visitTypeId: 'visit-general',
  }, expectedVersions: { [`Patient/${patient.id}`]: patient.versionId } })).data
}

export async function driveDoctor(runtime: ClinMeshSliceRuntime, id: string, password: string,
  registered?: Awaited<ReturnType<typeof registerGeneral>>) {
  async function login(role: 'doctor' | 'triage') {
    const response = await runtime.app.request('/api/auth/sign-in/email', {
      method: 'POST', headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ email: role + '@demo.clinmesh.local', password }),
    })
    if (!response.ok) throw new Error('验收岗位登录失败 ' + role)
    const cookie = response.headers.get('set-cookie')?.split(';')[0] ?? ''
    const { actor } = sessionContextSchema.parse(await staffClient(runtime, cookie)('/api/auth/context'))
    return { request: staffClient(runtime, cookie, actor.practitionerRoleId), actor }
  }

  const { request, actor } = await login('doctor')
  let encounterId: string | undefined
  if (registered) {
    encounterId = registered.encounterId
    const triage = await login('triage')
    triageResponseSchema.parse(await triage.request(`/api/his/v1/encounters/${encounterId}/actions/record-triage`, {
      expectedVersions: { [`Encounter/${encounterId}`]: '1', [`Task/${registered.queueTaskId}`]: '1' },
      input: { acuityCode: 'level-3', bloodPressure: { diastolicMmHg: 76, systolicMmHg: 128 },
        chiefComplaint: '待医生面询', oxygenSaturationPct: 98, pulseBpm: 88, respirationBpm: 18, temperatureC: 36.8 },
    }))
  } else {
    const { data } = authoredCasePackPrepareResponseSchema.parse(await request('/api/sim/v1/synthetic-cases/golden-pack/prepare', {
      input: { expectedEpoch: actor.epoch, journey: 'coronary-outpatient', selection: {
        draftId: 'chest-a', version: '2026-12-15.r1', runId: randomUUID(),
        previsitMode: 'human', participation: 'human', handoff: 'automatic',
      } },
    }))
    encounterId = data.handoff?.encounterId ?? undefined
  }
  const queue = doctorQueueSchema.parse(await request('/api/his/v1/doctor/queue?view=waiting'))
  const visit = queue.items.find(item => item.encounterId === encounterId)
  if (!visit || !encounterId) throw new Error('未找到本次候诊记录')
  const { caseId } = visit
  const encounter = '/api/his/v1/encounters/' + encounterId
  const path = '/api/his/v1/doctor/cases/' + caseId
  const read = async () => doctorCaseDetailSchema.parse(await request(path))
  const idle = () => runtime.resolvePort(AGENT_RUNTIME_PORT).ambientTrigger?.waitForIdle(actor, caseId)
  startVisitResponseSchema.parse(await request(encounter + '/actions/start-first-visit', {
    expectedVersions: { ['Encounter/' + encounterId]: visit.encounterVersion, ['Task/' + visit.taskId]: visit.taskVersion }, input: {},
  }))
  await idle()
  if (id === 'DR-02') {
    const current = await read()
    if (!current.consultation) throw new Error('缺少本次诊间对话')
    await request(encounter + '/actions/ask-consultation-question', {
      expectedVersions: { ['Encounter/' + encounterId]: current.encounter.versionId, ['Task/' + current.taskId]: current.taskVersion },
      input: { message: '能说说活动时的感受吗？', expectedConsultationVersion: current.consultation.version },
    })
    await idle()
    const pending = (await read()).consultation
    if (!pending) throw new Error('缺少待答问题')
    await request('/api/his/v1/doctor/consultation-participation', { input: {
      caseId, encounterId, mode: 'face-to-face', confirmed: true, expectedConsultationVersion: pending.version,
      answer: { doctorTurnId: pending.turns.at(-1)?.id, message: chestComplaint },
    } })
    await idle()
  } else if (id === 'DR-03') {
    clinicalDocumentDraftResponseSchema.parse(await request(encounter + '/clinical-document/draft', {
      expectedVersions: { ['Encounter/' + encounterId]: (await read()).encounter.versionId },
      input: { expectedDraftVersion: 0, document: {
        chiefComplaint: chestComplaint, assessment: '', disposition: '', followUp: '', historyOfPresentIllness: '', physicalExamination: '',
      } },
    }, 'PUT'))
    await idle()
  }

  const visitFacts = visitFactsSchema.parse(await request('/api/clinical-evidence/cases/' + caseId + '/visit-facts'))
  const { packs } = diseasePackRuntimeBundleSchema.parse(await request('/api/his/v1/outpatient/cases/' + caseId + '/disease-packs'))
  const readAdvice = async () => clinicalPromptBundleSchema.parse(await request(path + '/clinical-prompts?timing=encounter-open'))
  let snapshot = await readAdvice()
  while (snapshot.adviceRun?.status === 'running') {
    await new Promise(resolve => setTimeout(resolve, 500))
    snapshot = await readAdvice()
  }
  const { adviceRun, adviceHistory } = snapshot
  const advice = adviceHistory?.[0]
  const diffs: CaseDiffItem[] = []
  function fail(path: string, message: string) { diffs.push({ rule: 'EXPECT', path, message }) }
  if (adviceRun?.status !== 'completed' || !advice?.general || advice.guidance.generationMode !== 'llm'
    || advice.factVersion !== visitFacts.version) fail('adviceRun', '本次事实版本没有成功生成通用建议')
  if (id === 'DR-02' && !visitFacts.facts.some(fact => fact.concept === 'symptom.chest-discomfort'
    && fact.subject === 'self' && fact.status === 'present' && fact.sources.some(s => s.kind === 'patient' && s.sessionId === caseId))) {
    fail('visitFacts', '诊中回答未形成可回查的本次胸闷事实')
  }
  const registry = runtime.resolvePort(CLINICAL_EVIDENCE_PORT).diseasePacks.registry
  const specialist = packs.find(p => registry.getEffective(p.packId, p.version).pack.manifest.applicability
    ?.specialtyClinicCodes.includes('CLINIC-CARD-CAD'))
  if (id === 'DR-01' && (!specialist || advice?.packId || advice?.candidates?.length || advice?.suggestedPack?.packId !== specialist.packId
    || !packs.some(p => p.packId === advice.suggestedPack?.packId && p.version === advice.suggestedPack.packVersion
      && p.status === 'active' && !p.exited && !p.reviewReason && p.activationStatus !== 'inapplicable'))) {
    fail('packs', '普通号应只有通用层，并提示可启用专病包')
  }
  if (id === 'DR-04') {
    const entry = packs.find(p => p.packId === advice?.packId && p.version === advice.packVersion)
    if (!entry || entry.packId !== specialist?.packId || advice?.packSource !== 'specialist-visit'
      || entry.bindingSource !== 'specialist-visit' || !advice.candidates?.length) {
      fail('advice', '冠心病专病号未自动启用对应包或缺少专病建议')
    } else {
      const { pack } = registry.getEffective(entry.packId, entry.version)
      const { diagnoses } = clinicalCatalogSchema.parse(await request('/api/his/v1/catalogs/clinical'))
      const prefixes = pack.manifest.applicability?.autoActivateOn.confirmedDiagnosisCodePrefixes ?? []
      for (const c of advice.candidates) {
        const resolves = c.kind === 'management'
          ? pack.ruleOutChecklist?.some(r => c.id === 'ruleOutChecklist/' + r.id && c.label === r.actionHintZh)
          : c.kind === 'investigation'
            ? resolvesOutpatientInvestigation(pack.orderSets ?? [], c)
            : prefixes.some(prefix => diagnoses.some(d => d.code.startsWith(prefix)
              && c.id === `manifest/applicability/autoActivateOn/confirmedDiagnosisCodePrefixes/${prefix}/${d.code}`))
        if (!resolves || c.source !== `${entry.packId}@${entry.version}#${c.id}`) fail(c.source, '专病建议出处无法解析')
      }
    }
  }
  return { adviceRun, advice, visitFacts, diffs, packs: packs.map(({ packId, version, bindingStatus, bindingSource }) =>
    ({ packId, version, bindingStatus, bindingSource })) }
}
