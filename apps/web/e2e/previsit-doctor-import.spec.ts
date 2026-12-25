import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import {
  PRACTITIONER_ROLE_HEADER,
  doctorQueueSchema,
  registrationCatalogSchema,
  sessionContextSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import { documentReceiptSchema } from '@clinmesh/contracts/patient-channel'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { previsitSummarySchema } from '@clinmesh/contracts/previsit-summary'
import { previsitTaskViewSchema } from '@clinmesh/contracts/previsit-task'
import { startSyntheticCaseResultSchema, type ScenarioProviderCapabilities } from '@clinmesh/contracts/scenario'
import { z } from 'zod'
import type { PrevisitMultiStepProvider, PrevisitMultiStepStepInput, PrevisitMultiStepStepResult } from '../../server/src/kernel/index.ts'
import {
  sourceArtifactHash,
  type ScenarioGenerationProvider,
  type SourcePatientCorpus,
} from '../../server/src/modules/case-simulation/index.ts'
import { CLINICAL_EVIDENCE_PORT } from '../../server/src/modules/clinical-evidence/ports.ts'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { persona, signIn } from '../../server/tests/fixtures/consultation.ts'
import { practitionerRoleHeader } from '../../server/tests/fixtures/request-role.ts'
import { test, expect } from './fixtures.ts'
import { loginStaffPage } from './outpatient-longitudinal-journey.journey.ts'
import { signChangesetInWorkspace, stubOutpatientQualityChatPayload } from './outpatient-order-gate.fixture.ts'
import { closeQueue, expectConsultationStarted, openQueue } from './queue-overlay.fixture.ts'

// Valid 4x4 synthetic JPEG bytes generated with jpeg-js (no external image or PHI)
const MINIMAL_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRQBAwQEBQQFCQUFCRQNCw0UFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFP/AABEIAAQABAMBEQACEQEDEQH/xAGiAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgsQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+gEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoLEQACAQIEBAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T19vf4+fr/2gAMAwEAAhEDEQA/APKPj58Vde+DXjZNJ8JznTNOuoGunt/OmdVZbia3ULl/lUR28QwOOPeu915QxmJw1a9T2co2blOL9+lTrS0hKEV79SVlGKSVklofV1sNChToTp6KpCM7JRUYuavJRSSsnK8ra2cmo2goxj//2Q==',
  'base64',
)
const MEDICATION_BOX_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRQBAwQEBQQFCQUFCRQNCw0UFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFP/AABEIAAQABAMBEQACEQEDEQH/xAGiAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgsQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+gEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoLEQACAQIEBAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T19vf4+fr/2gAMAwEAAhEDEQA/AIND+JfiP4a+H9IttB1E2lpqlnFqklv5abI5ZFCuEwAcHZuJYsxZmJYk114HhfLs6jUr14Jcs5RSUKVlFO6XvU5OyvZa7JIvN5PL84xuV0W3Tw81CF5SbUXCFRJtvVRc3GPaCindpt//2Q==',
  'base64',
)

interface SyntheticPatientSpec {
  readonly name: string
  readonly gender: 'male' | 'female'
  readonly birthDate: string
  readonly chiefComplaint: string
}

class QueuedSyntheaProvider implements ScenarioGenerationProvider {
  readonly #queue: SyntheticPatientSpec[] = []
  #seq = 0

  enqueue(spec: SyntheticPatientSpec): void {
    this.#queue.push(spec)
  }

  async capabilities(): Promise<ScenarioProviderCapabilities> {
    return {
      available: true,
      maxPopulation: 10,
      modules: [],
      providerId: 'synthea',
      providerName: 'Synthea',
    }
  }

  async generate(): Promise<SourcePatientCorpus> {
    const spec = this.#queue.shift()
    if (!spec) throw new Error('QueuedSyntheaProvider queue is empty')
    this.#seq += 1
    const patientId = `p-${this.#seq}`
    const encounterId = `ie-${this.#seq}`
    const conditionId = `ic-${this.#seq}`
    const raw = {
      entry: [{
        fullUrl: 'urn:uuid:patient',
        resource: {
          address: [{ text: '合成市城东区块合成路1号' }],
          birthDate: spec.birthDate,
          gender: spec.gender,
          id: patientId,
          name: [{ text: spec.name }],
          resourceType: 'Patient',
        },
      }, {
        fullUrl: 'urn:uuid:index-encounter',
        resource: {
          id: encounterId,
          period: { end: '2026-06-01T10:30:00+08:00', start: '2026-06-01T10:00:00+08:00' },
          reasonCode: [{ text: spec.chiefComplaint }],
          resourceType: 'Encounter',
          status: 'finished',
          subject: { reference: 'urn:uuid:patient' },
        },
      }, {
        fullUrl: 'urn:uuid:index-condition',
        resource: {
          code: { coding: [{ code: '60862001', display: '耳鸣', system: 'http://snomed.info/sct' }] },
          encounter: { reference: 'urn:uuid:index-encounter' },
          id: conditionId,
          recordedDate: '2026-06-01T10:20:00+08:00',
          resourceType: 'Condition',
          subject: { reference: 'urn:uuid:patient' },
        },
      }],
      resourceType: 'Bundle',
      type: 'collection',
    }
    return {
      kind: 'synthea-r4',
      sources: [{ format: 'fhir-r4-bundle', hash: sourceArtifactHash(raw), patientId, raw }],
    }
  }
}

interface HttpSession {
  readonly cookie: string
  readonly practitionerRoleId: string
}

async function signInHttp(origin: string, email: string, password: string): Promise<HttpSession> {
  const res = await fetch(`${origin}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ email, password }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  const cookie = res.headers.get('set-cookie')!.split(';', 1)[0]!
  const ctxRes = await fetch(`${origin}/api/auth/context`, { headers: { cookie } })
  const ctx = sessionContextSchema.parse(await ctxRes.json())
  return { cookie, practitionerRoleId: ctx.actor.practitionerRoleId ?? '' }
}

let seedOffset = 0

async function startPrevisitServer(
  webRoot: string,
  syntheaProvider: QueuedSyntheaProvider,
  previsitMultiStepProvider: PrevisitMultiStepProvider,
) {
  return startBrowserServer(webRoot, {
    extraEnabledModules: ['clinical-proposal'],
    trustedOrigins: ['http://localhost'],
    patientPersonaModel: 'synthetic-persona',
    syntheaProvider,
    chatCompletionsProvider: {
      completeJson: async (input) => {
        const quality = stubOutpatientQualityChatPayload(input)
        if (quality !== undefined) return { model: input.model, content: JSON.stringify(quality) }
        if (input.schemaName === 'patient_persona') {
          return { model: input.model, content: JSON.stringify(persona) }
        }
        throw new Error(`Unexpected synthetic schema: ${input.schemaName}`)
      },
    },
    previsitMultiStepProvider,
  })
}

async function createConsultationPatientWithEntry(
  app: Awaited<ReturnType<typeof startBrowserServer>>,
  syntheaProvider: QueuedSyntheaProvider,
  spec: SyntheticPatientSpec,
) {
  const { runtime, origin, password } = app
  seedOffset += 1
  const adminContext = {
    actorId: 'actor-administrator',
    epoch: 'epoch-1',
    locationId: 'location-administrator',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-administrator',
    practitionerRoleId: 'practitioner-role-administrator',
    roleCode: 'administrator' as const,
    scenarioRunId: 'scenario-run-1',
    workspaceId: 'workspace-demo',
  }

  syntheaProvider.enqueue(spec)
  await runtime.scenarioData.enqueueGeneration({
    context: adminContext,
    idempotencyKey: randomUUID(),
    request: {
      moduleMode: 'all',
      modules: [],
      name: spec.name,
      population: { age: { maximum: 65, minimum: 18 }, count: 1, gender: 'any' },
      providerId: 'synthea',
      seeds: { clinical: 7331 + seedOffset, population: 4242 + seedOffset },
      timeRange: { end: '2026-08-01', start: '2020-01-01' },
      timeZone: 'Asia/Shanghai',
    },
  })
  const generated = await runtime.scenarioData.processNextGenerationJob()
  expect(generated?.caseIds.length).toBe(1)
  const syntheticCaseId = generated!.caseIds[0]!
  await runtime.patientPersona.enqueue({
    caseId: syntheticCaseId,
    context: adminContext,
    idempotencyKey: randomUUID(),
  })
  const personaJob = await runtime.patientPersona.processNext()
  expect(personaJob?.status).toBe('succeeded')

  const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password, origin)
  const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', password, origin)
  const doctor = await signInHttp(origin, 'doctor@demo.clinmesh.local', password)

  const catalog = registrationCatalogSchema.parse(
    await (await runtime.app.request('/api/his/v1/catalogs/registration', {
      headers: { cookie: registrarCookie },
    })).json(),
  )
  const startedRes = await runtime.app.request(
    `/api/his/v1/synthetic-cases/${encodeURIComponent(syntheticCaseId)}/actions/start-outpatient-visit`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: registrarCookie,
        'idempotency-key': randomUUID(),
        origin,
        ...practitionerRoleHeader(registrarCookie),
      },
      body: JSON.stringify({
        activeBriefRevision: 1,
        departmentId: 'department-general-medicine',
        expectedCaseRevision: 2,
        locationId: 'location-outpatient',
        visitDate: catalog.virtualDate,
        visitTypeId: 'visit-general',
      }),
    },
  )
  expect(startedRes.status, await startedRes.clone().text()).toBe(200)
  const started = z.object({ data: startSyntheticCaseResultSchema }).parse(await startedRes.json()).data

  const triageRes = await runtime.app.request(`/api/his/v1/encounters/${started.encounterId}/actions/record-triage`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: triageCookie,
      'idempotency-key': randomUUID(),
      origin,
      ...practitionerRoleHeader(triageCookie),
    },
    body: JSON.stringify({
      expectedVersions: {
        [`Encounter/${started.encounterId}`]: '1',
        [`Task/${started.queueTaskId}`]: '1',
      },
      input: {
        acuityCode: 'level-3',
        bloodPressure: { diastolicMmHg: 76, systolicMmHg: 120 },
        chiefComplaint: spec.chiefComplaint,
        oxygenSaturationPct: 99,
        pulseBpm: 74,
        respirationBpm: 16,
        temperatureC: 36.6,
      },
    }),
  })
  expect(triageRes.status, await triageRes.clone().text()).toBe(200)
  triageResponseSchema.parse(await triageRes.json())

  const registrarRoleHeader = practitionerRoleHeader(registrarCookie)
  const entryRes = await fetch(`${origin}/api/his/v1/identity/patient-channel/entries`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin,
      cookie: registrarCookie,
      'idempotency-key': randomUUID(),
      ...(registrarRoleHeader[PRACTITIONER_ROLE_HEADER]
        ? { [PRACTITIONER_ROLE_HEADER]: registrarRoleHeader[PRACTITIONER_ROLE_HEADER] }
        : {}),
    },
    body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: started.registrationId } }),
  })
  expect(entryRes.status, await entryRes.clone().text()).toBe(200)
  const { entryToken, data: { sessionId } } = issueEntryResponseSchema.parse(await entryRes.json())

  const exchangeRes = await fetch(`${origin}/api/patient-channel/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ entryToken }),
  })
  expect(exchangeRes.status, await exchangeRes.clone().text()).toBe(200)
  const patientCookie = exchangeRes.headers.get('set-cookie')!.split(';', 1)[0]!
  const patientHeaders = {
    'content-type': 'application/json',
    origin,
    cookie: patientCookie,
    'x-patient-page': sessionId,
  }

  return {
    doctor,
    caseId: started.outpatientCaseId,
    registrationId: started.registrationId,
    encounterId: started.encounterId,
    patientHeaders,
    sessionId,
  }
}

async function openAndStart(page: Page, origin: string, password: string, patientName: string) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await loginStaffPage(page, origin, '/consultation', 'doctor@demo.clinmesh.local', password)
  await openQueue(page)
  await page.getByRole('tab', { name: '待诊', exact: true }).click()
  await page.getByRole('button', { name: `选择病例 ${patientName}`, exact: true }).click()
  await page.getByRole('button', { name: '开始首诊', exact: true }).click()
  await expectConsultationStarted(page)
  await closeQueue(page)
}

function makeProvider(handler: (input: PrevisitMultiStepStepInput) => Promise<PrevisitMultiStepStepResult>): PrevisitMultiStepProvider {
  return {
    supportsUsageAccounting: true,
    runStep: handler,
  }
}

test('A03 医生端展示疑似风险原话与时间、拒答与 #1090 已识别资料摘要，且不改变候诊队列顺序', async ({ page, webRoot }) => {
  test.setTimeout(90_000)
  const syntheaProvider = new QueuedSyntheaProvider()
  const app = await startPrevisitServer(
    webRoot,
    syntheaProvider,
    makeProvider(async input => {
      if (input.stepIndex === 1) {
        return {
          text: '',
          stopReason: 'toolUse',
          toolCalls: [
            { id: 'f1', name: 'stage_visit_fact', arguments: { concept: 'symptom.dizziness', status: 'present', time: '两天', quote: '这两天有点头晕' } },
            { id: 'f2', name: 'stage_visit_fact', arguments: { concept: 'allergy.drug', conceptName: '药物过敏', status: 'unknown', unknownReason: 'declined', time: null, quote: '过敏史暂不想回答' } },
            { id: 'r1', name: 'mark_suspected_risk', arguments: { quote: '刚才突然眼前发黑', label: '疑似短暂黑矇风险线索' } },
            { id: 'w1', name: 'finish_intake', arguments: { closure: 'clear', chiefComplaint: '头晕两天', summary: '患者自述近两天头晕。' } },
          ],
        }
      }
      return { text: '好的，已经记录下来，请核对后提交。', stopReason: 'stop', toolCalls: [] }
    }),
  )
  try {
    // 患者 A 先入队（无风险）
    await createConsultationPatientWithEntry(app, syntheaProvider, {
      name: '先到甲',
      gender: 'male',
      birthDate: '1988-01-01',
      chiefComplaint: '常规复查',
    })
    // 患者 B 后入队（含疑似风险）
    const riskVisit = await createConsultationPatientWithEntry(app, syntheaProvider, {
      name: '风险乙',
      gender: 'female',
      birthDate: '1986-03-04',
      chiefComplaint: '头晕两天',
    })

    // 挂载 #1090 资料识别器（区分报告与药盒）
    const evidence = app.runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT)
    let uploadIndex = 0
    evidence.attachDocumentRecognizer?.(ctx => {
      uploadIndex += 1
      if (uploadIndex <= 2) {
        return {
          name: '外院血脂化验单',
          source: '明州市中心医院',
          date: '2026-12-20',
          category: 'report',
          reportKind: 'lab',
          summary: 'LDL-C 升高，建议医生核对原件。',
          reportItems: [{ name: 'LDL-C', value: '4.2', unit: 'mmol/L', reference: '<3.4', flag: '↑', status: 'high' }],
          recognizedAt: new Date(ctx.uploadedAt).toISOString(),
        }
      }
      return {
        name: '阿托伐他汀钙片药盒',
        source: '患者拍摄',
        date: '2026-12-20',
        category: 'medication-box',
        medications: [{ name: '阿托伐他汀钙片', specification: '20mg*7片' }],
        recognizedAt: new Date(ctx.uploadedAt).toISOString(),
      }
    })

    const msgRes = await fetch(`${app.origin}/api/patient-channel/previsit/task`, {
      method: 'POST',
      headers: riskVisit.patientHeaders,
      body: JSON.stringify({ action: 'message', revision: 0, text: '这两天有点头晕，刚才突然眼前发黑，过敏史暂不想回答。' }),
    })
    expect(msgRes.status).toBe(200)
    const view = previsitTaskViewSchema.parse(await msgRes.json())
    // 患者端不露出疑似风险线索标签
    expect(view.latestTurn?.reply).not.toContain('疑似短暂黑矇风险线索')

    // 上传报告、重复报告、药盒并触发识别（原始二进制 + UUID 幂等键）
    const uploadAndRecognize = async (payload: Buffer) => {
      const uploadRes = await fetch(`${app.origin}/api/patient-channel/documents`, {
        method: 'POST',
        headers: {
          'content-type': 'image/jpeg',
          origin: app.origin,
          cookie: riskVisit.patientHeaders.cookie,
          'x-patient-page': riskVisit.patientHeaders['x-patient-page'],
          'idempotency-key': randomUUID(),
        },
        body: Uint8Array.from(payload),
      })
      expect(uploadRes.status, await uploadRes.clone().text()).toBe(200)
      const receipt = documentReceiptSchema.parse(await uploadRes.json())
      const recRes = await fetch(`${app.origin}/api/patient-channel/documents/${receipt.documentId}/recognize`, {
        method: 'POST',
        headers: {
          origin: app.origin,
          cookie: riskVisit.patientHeaders.cookie,
          'x-patient-page': riskVisit.patientHeaders['x-patient-page'],
        },
      })
      expect(recRes.status, await recRes.clone().text()).toBe(200)
    }
    await uploadAndRecognize(MINIMAL_JPEG)
    await uploadAndRecognize(MINIMAL_JPEG)
    await uploadAndRecognize(MEDICATION_BOX_JPEG)

    expect((await fetch(`${app.origin}/api/patient-channel/previsit/task`, {
      method: 'POST',
      headers: riskVisit.patientHeaders,
      body: JSON.stringify({ action: 'submit', revision: view.revision }),
    })).status).toBe(200)

    // 校验候诊队列未被风险线索置顶（先到甲仍在风险乙之前）
    const waitingQueue = doctorQueueSchema.parse(
      await (await fetch(`${app.origin}/api/his/v1/doctor/queue?view=waiting&pageSize=20`, { headers: { cookie: riskVisit.doctor.cookie } })).json(),
    )
    const idxA = waitingQueue.items.findIndex(item => item.patient.name === '先到甲')
    const idxB = waitingQueue.items.findIndex(item => item.patient.name === '风险乙')
    expect(idxA).toBeGreaterThanOrEqual(0)
    expect(idxB).toBeGreaterThan(idxA)

    await openAndStart(page, app.origin, app.password, '风险乙')
    const importDialog = page.getByRole('dialog', { name: '核对并导入诊前自述', exact: true })
    await expect(importDialog).toBeVisible()
    // 拒答项不得编造为阴性过敏史
    await expect(importDialog.locator('[data-import-field="allergyHistory"]')).toHaveCount(0)
    await importDialog.getByRole('button', { name: '暂不导入', exact: true }).click()

    const previsitTrigger = page.getByRole('button', { name: /诊前交接/ })
    await expect(previsitTrigger).toHaveAttribute('aria-expanded', 'false')
    await expect(previsitTrigger).toContainText('疑似风险 1')
    await previsitTrigger.click()

    const region = page.getByRole('region', { name: '诊前交接', exact: true })
    const riskSection = region.locator('[data-handoff-section="suspected-risks"]')
    await expect(riskSection).toBeVisible()
    await expect(riskSection).toContainText('疑似短暂黑矇风险线索')
    await expect(riskSection).toContainText('刚才突然眼前发黑')
    await expect(riskSection).toContainText('仅医生端展示')
    await expect(region).not.toContainText('危险信号')
    await expect(region).toContainText('暂不回答')

    // #1090 资料识别摘要、异常项、重复标注与药盒提示
    await expect(region).toContainText('外院血脂化验单')
    await expect(region).toContainText('LDL-C 升高')
    await expect(region).toContainText('4.2 mmol/L')
    await expect(region).toContainText('疑似重复')
    await expect(region).toContainText('阿托伐他汀钙片 20mg*7片')

    await riskSection.getByRole('button', { name: '查看原话', exact: true }).click()
    const rawDialog = page.getByRole('dialog', { name: '预问诊原话', exact: true })
    await expect(rawDialog.locator('mark')).toHaveText(['刚才突然眼前发黑'])
    await rawDialog.getByRole('button', { name: '关闭', exact: true }).click()
  } finally {
    await app.close()
  }
})

test('A07 并发抢先接诊保留未整理原话并与第 1 轮结构化事实共存，交接后追加补充独立区分', async ({ page, webRoot }) => {
  test.setTimeout(90_000)
  let secondStarted!: () => void
  const secondReady = new Promise<void>(resolve => { secondStarted = resolve })
  let releaseSecond!: () => void
  const secondGate = new Promise<void>(resolve => { releaseSecond = resolve })
  let inflightTurn2: Promise<Response> | undefined

  const syntheaProvider = new QueuedSyntheaProvider()
  const app = await startPrevisitServer(
    webRoot,
    syntheaProvider,
    makeProvider(async input => {
      const payload = input.messages[0]?.role === 'user' ? JSON.parse(input.messages[0].content) : {}
      const text = String(payload.text ?? '')
      if (text.includes('左耳耳鸣')) {
        if (input.stepIndex === 1) {
          return {
            text: '',
            stopReason: 'toolUse',
            toolCalls: [
              { id: 't1', name: 'stage_visit_fact', arguments: { concept: 'symptom.tinnitus', conceptName: '耳鸣', status: 'present', time: '三天', quote: '左耳耳鸣三天' } },
              { id: 't2', name: 'ask_free_text', arguments: { topic: 'symptom.tinnitus.onset', chiefComplaint: '左耳耳鸣三天', summary: '患者自述左耳耳鸣三天。' } },
            ],
          }
        }
        return { text: '好的，请问是突然出现的吗？', stopReason: 'stop', toolCalls: [] }
      }
      secondStarted()
      await secondGate
      return {
        text: '迟到响应不应写入。',
        stopReason: 'stop',
        toolCalls: [],
      }
    }),
  )
  try {
    const visit = await createConsultationPatientWithEntry(app, syntheaProvider, {
      name: '并发丙',
      gender: 'male',
      birthDate: '1984-06-15',
      chiefComplaint: '左耳耳鸣三天',
    })

    const t1Res = await fetch(`${app.origin}/api/patient-channel/previsit/task`, {
      method: 'POST',
      headers: visit.patientHeaders,
      body: JSON.stringify({ action: 'message', revision: 0, text: '左耳耳鸣三天了' }),
    })
    expect(t1Res.status).toBe(200)
    const t1 = previsitTaskViewSchema.parse(await t1Res.json())

    // 启动第 2 轮并停在模型闸门
    const pendingText = '刚想起来昨天还熬夜了'
    inflightTurn2 = fetch(`${app.origin}/api/patient-channel/previsit/task`, {
      method: 'POST',
      headers: visit.patientHeaders,
      body: JSON.stringify({ action: 'message', revision: t1.revision, text: pendingText }),
    })
    await secondReady

    // 医生抢先接诊
    await openAndStart(page, app.origin, app.password, '并发丙')
    const importDialog = page.getByRole('dialog', { name: '核对并导入诊前自述', exact: true })
    await expect(importDialog).toBeVisible()
    await expect(importDialog).toContainText('接诊自动交出')
    await importDialog.getByRole('button', { name: '暂不导入', exact: true }).click()

    // 放行晚到的第 2 轮 -> 必须被拒绝
    releaseSecond()
    const lateRes = await inflightTurn2
    expect(lateRes.status).toBe(409)

    const previsitTrigger = page.getByRole('button', { name: /诊前交接/ })
    await expect(previsitTrigger).toHaveAttribute('aria-expanded', 'false')
    await expect(previsitTrigger).toContainText('未整理 1')
    await previsitTrigger.click()

    const region = page.getByRole('region', { name: '诊前交接', exact: true })
    await expect(region).toContainText('接诊时交出')
    await expect(region).toContainText('患者未核对')
    await expect(region).toContainText('左耳耳鸣三天')
    const unorgSection = region.locator('[data-handoff-section="unorganized-messages"]')
    await expect(unorgSection).toContainText(pendingText)

    // 交接后提交家属文字追加陈述
    const suppRes = await fetch(`${app.origin}/api/patient-channel/previsit/task`, {
      method: 'POST',
      headers: { ...visit.patientHeaders, 'idempotency-key': 'supp-e2e-1' },
      body: JSON.stringify({
        action: 'supplement',
        author: 'family',
        source: 'patient-text',
        text: '家属补充：昨晚几乎没睡',
      }),
    })
    expect(suppRes.status, await suppRes.clone().text()).toBe(200)

    const suppSection = region.locator('[data-handoff-section="post-handoff-supplements"]')
    await expect(suppSection).toContainText('交接后追加陈述', { timeout: 10_000 })
    await expect(suppSection).toContainText('家属补充')
    await expect(suppSection).toContainText('文字输入')
    await expect(suppSection).toContainText('昨晚几乎没睡')
    // 确认服务端 handoff 未被污染
    const summary = previsitSummarySchema.parse(
      await (await fetch(`${app.origin}/api/his/v1/doctor/cases/${visit.caseId}/previsit`, {
        headers: { cookie: visit.doctor.cookie },
      })).json(),
    )
    expect(summary.supplements).toHaveLength(1)
    expect(summary.handoff?.unorganizedMessages?.some(item => item.text === pendingText)).toBe(true)
  } finally {
    releaseSecond()
    void inflightTurn2?.catch(() => undefined)
    await app.close()
  }
})

test('A10 七项白名单首次弹窗一次、保护手改、撤回保留手改、输入不折叠且签署前后状态明确区分', async ({ page, webRoot }) => {
  test.setTimeout(120_000)
  const syntheaProvider = new QueuedSyntheaProvider()
  const app = await startPrevisitServer(
    webRoot,
    syntheaProvider,
    makeProvider(async input => {
      if (input.stepIndex === 1) {
        return {
          text: '',
          stopReason: 'toolUse',
          toolCalls: [
            { id: 'c1', name: 'stage_visit_fact', arguments: { concept: 'symptom.tinnitus', conceptName: '耳鸣', status: 'present', q: { location: '左耳' }, time: '三天', quote: '左耳耳鸣三天' } },
            { id: 'c2', name: 'stage_visit_fact', arguments: { concept: 'history.hypertension', status: 'present', q: { years: 5 }, time: null, quote: '有高血压五年' } },
            { id: 'c3', name: 'stage_visit_fact', arguments: { concept: 'allergy.penicillin', conceptName: '青霉素过敏', status: 'present', time: null, quote: '青霉素过敏' } },
            { id: 'c4', name: 'stage_visit_fact', arguments: { subject: 'mother', concept: 'history.migraine', conceptName: '偏头痛', status: 'present', time: null, quote: '母亲有偏头痛' } },
            { id: 'c5', name: 'stage_visit_fact', arguments: { concept: 'history.menstrual-cycle', conceptName: '月经规律', status: 'present', time: '末次 2026-12-01', quote: '月经规律' } },
            { id: 'c6', name: 'stage_visit_fact', arguments: { concept: 'history.obstetric', conceptName: '孕产史', status: 'present', time: '孕 1 产 1', quote: '孕 1 产 1' } },
            { id: 'c7', name: 'finish_intake', arguments: { closure: 'clear', chiefComplaint: '左耳耳鸣三天', summary: '近 3 天左侧耳鸣，安静环境明显。' } },
          ],
        }
      }
      return { text: '已整理完 7 项信息，请核对后交给医生。', stopReason: 'stop', toolCalls: [] }
    }),
  )
  try {
    const visit = await createConsultationPatientWithEntry(app, syntheaProvider, {
      name: '七项丁',
      gender: 'female',
      birthDate: '1992-07-08',
      chiefComplaint: '耳鸣待查',
    })

    const msgRes = await fetch(`${app.origin}/api/patient-channel/previsit/task`, {
      method: 'POST',
      headers: visit.patientHeaders,
      body: JSON.stringify({
        action: 'message',
        revision: 0,
        text: '我左耳耳鸣三天了，有高血压五年，青霉素过敏，母亲有偏头痛，月经规律，孕 1 产 1。',
      }),
    })
    expect(msgRes.status).toBe(200)
    const view = previsitTaskViewSchema.parse(await msgRes.json())
    expect((await fetch(`${app.origin}/api/patient-channel/previsit/task`, {
      method: 'POST',
      headers: visit.patientHeaders,
      body: JSON.stringify({ action: 'submit', revision: view.revision }),
    })).status).toBe(200)

    await openAndStart(page, app.origin, app.password, '七项丁')

    // 1. 首次自动弹窗含全部 7 项白名单与出处
    const dialog = page.getByRole('dialog', { name: '核对并导入诊前自述', exact: true })
    await expect(dialog).toBeVisible()
    for (const field of [
      'chiefComplaint',
      'historyOfPresentIllness',
      'priorMedicalHistory',
      'allergyHistory',
      'familyHistory',
      'menstrualHistory',
      'obstetricHistory',
    ]) {
      await expect(dialog.locator(`[data-import-field="${field}"]`)).toBeVisible()
    }
    await expect(dialog).toContainText('原话出处')
    await dialog.getByRole('button', { name: '暂不导入', exact: true }).click()
    await expect(dialog).toBeHidden()

    // 2. 刷新页面不重复自动弹窗，顶部参考条默认收起且展开后可见交接内容
    await page.reload()
    const previsitTrigger = page.getByRole('button', { name: /诊前交接/ })
    await expect(previsitTrigger).toHaveAttribute('aria-expanded', 'false')
    await previsitTrigger.click()
    const region = page.getByRole('region', { name: '诊前交接', exact: true })
    await expect(region).toBeVisible()
    await expect(page.getByRole('dialog', { name: '核对并导入诊前自述', exact: true })).toHaveCount(0)

    // 3. 医生先手改过敏史，验证交接小结不自动折叠
    const allergy = page.getByLabel('过敏史', { exact: true })
    const editSaved = page.waitForResponse(r => r.url().endsWith('/clinical-changesets/actions/edit') && r.ok())
    await allergy.fill('医生记录：磺胺类过敏')
    await editSaved
    await expect(region).toHaveAttribute('data-handoff-collapsed', 'false')

    // 4. 手动重开导入窗口 -> 过敏史默认保护未勾选 -> 导入其余 6 项
    await region.getByRole('button', { name: '核对并导入病历', exact: true }).click()
    const reopened = page.getByRole('dialog', { name: '核对并导入诊前自述', exact: true })
    const allergyCard = reopened.locator('[data-import-field="allergyHistory"]')
    await expect(allergyCard).toContainText('已有内容 · 默认保护')
    await expect(allergyCard.getByRole('checkbox')).toHaveAttribute('aria-checked', 'false')
    const importSaved = page.waitForResponse(r => r.url().endsWith('/clinical-changesets/actions/edit') && r.ok())
    await reopened.getByRole('button', { name: /确认导入病历草稿（6 项）/ }).click()
    await importSaved
    await expect(reopened).toBeHidden()

    await expect(page.getByLabel('主诉', { exact: true })).toHaveValue('左耳耳鸣三天')
    await expect(allergy).toHaveValue('医生记录：磺胺类过敏')
    await expect(region).toContainText('患者自述导入（待核对）')
    await expect(page.getByText('患者自述导入（待医生核对）').first()).toBeVisible()

    // 5. 医生修改现病史后撤回导入 -> 未改动项恢复基线，现病史与过敏史保留
    const hpi = page.getByLabel('现病史', { exact: true })
    const hpiSaved = page.waitForResponse(r => r.url().endsWith('/clinical-changesets/actions/edit') && r.ok())
    await hpi.fill('医生补充：近 3 天左耳耳鸣，夜间明显。')
    await hpiSaved
    await expect(region).toHaveAttribute('data-handoff-collapsed', 'false')

    const revertSaved = page.waitForResponse(r => r.url().endsWith('/clinical-changesets/actions/edit') && r.ok())
    await region.getByRole('button', { name: '撤回导入', exact: true }).click()
    const revertRes = await revertSaved
    const revertPayload = (await revertRes.json()).data.changeset.groups
      .find((g: { groupKind: string }) => g.groupKind === 'clinical-note').payload as Record<string, unknown>
    expect(revertPayload).toEqual({
      presentIllness: '医生补充：近 3 天左耳耳鸣，夜间明显。',
      allergyHistory: '医生记录：磺胺类过敏',
    })

    // 既往史恢复为系统默认未记录提示，主诉维持服务端预填基线，手改现病史与过敏史保留
    await expect(page.getByLabel('主诉', { exact: true })).toHaveValue('左耳耳鸣三天')
    await expect(page.getByLabel('既往史', { exact: true })).toHaveValue('系统未记录既往病史。')
    await expect(hpi).toHaveValue('医生补充：近 3 天左耳耳鸣，夜间明显。')
    await expect(allergy).toHaveValue('医生记录：磺胺类过敏')
    await expect(region).toContainText('已保留医生手改')

    // 刷新后验证撤回与手改保留均已持久化至服务端 Changeset
    await page.reload()
    await expect(page.getByLabel('现病史', { exact: true })).toHaveValue('医生补充：近 3 天左耳耳鸣，夜间明显。')
    await expect(page.getByLabel('过敏史', { exact: true })).toHaveValue('医生记录：磺胺类过敏')

    // 6. 重新导入其余 5 项，补齐医生字段并正式签署，核验签署前后状态区分
    const reloadTrigger = page.getByRole('button', { name: /诊前交接/ })
    if ((await reloadTrigger.getAttribute('aria-expanded')) === 'false') {
      await reloadTrigger.click()
    }
    const regionAfterReload = page.getByRole('region', { name: '诊前交接', exact: true })
    await regionAfterReload.getByRole('button', { name: '核对并导入病历', exact: true }).click()
    const thirdOpen = page.getByRole('dialog', { name: '核对并导入诊前自述', exact: true })
    const reimportSaved = page.waitForResponse(r => r.url().endsWith('/clinical-changesets/actions/edit') && r.ok())
    await thirdOpen.getByRole('button', { name: /确认导入病历草稿（5 项）/ }).click()
    await reimportSaved

    const pe = page.getByLabel('体格检查', { exact: true })
    const aux = page.getByLabel('辅助检查', { exact: true })
    const assessment = page.getByLabel('评估', { exact: true })
    const disposition = page.getByLabel('处置', { exact: true })
    const followUp = page.getByLabel('随访', { exact: true })
    await pe.fill('双耳外耳道通畅，鼓膜完整。')
    await aux.fill('暂无本院辅助检查结果。')
    await assessment.fill('左侧耳鸣待查，需完善听力检查。')
    await disposition.fill('开具纯音测听检查。')
    const clinicianSaved = page.waitForResponse(
      r => r.url().endsWith('/clinical-changesets/actions/edit')
        && r.ok()
        && (r.request().postData() ?? '').includes('检查回报后复诊。'),
    )
    await followUp.fill('检查回报后复诊。')
    await followUp.blur()
    await clinicianSaved

    await signChangesetInWorkspace(page, { onlyGroupLabels: ['门诊病历'] })
    await expect(page.locator('[data-clinical-record-verification-status="doctor-verified-signed"]')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByRole('heading', { name: '门诊病历已签署', exact: true })).toBeVisible()
    await expect(page.getByRole('group', { name: '医生签字栏' })).toContainText('电子病历已签章生效（第 1 版）')
    await expect(regionAfterReload).toContainText('医生已核验并签署')
    await expect(page.getByText('患者自述导入（待医生核对）')).toHaveCount(0)
    await expect(regionAfterReload.getByRole('button', { name: '撤回导入', exact: true })).toHaveCount(0)

    // 7. 清空会话记忆后刷新，已签署病历仍不得自动弹窗
    await page.evaluate(() => window.sessionStorage.clear())
    await page.reload()
    const finalTrigger = page.getByRole('button', { name: /诊前交接/ })
    await expect(finalTrigger).toBeVisible()
    if ((await finalTrigger.getAttribute('aria-expanded')) === 'false') {
      await finalTrigger.click()
    }
    await expect(page.getByRole('region', { name: '诊前交接', exact: true })).toBeVisible()
    await expect(page.getByRole('dialog', { name: '核对并导入诊前自述', exact: true })).toHaveCount(0)
  } finally {
    await app.close()
  }
})
