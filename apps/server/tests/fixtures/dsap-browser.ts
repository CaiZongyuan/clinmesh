import assert from 'node:assert/strict'
import { diseasePackRuntimeBundleSchema, diseasePackToggleResponseSchema } from '@clinmesh/contracts/disease-pack'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import {
  billingCaseSchema,
  commandResponseSchema,
  doctorCaseDetailSchema,
  examinationRequestDraftResponseSchema,
  issueExaminationRequestResponseSchema,
  paymentPreviewResponseSchema,
  paymentResponseSchema,
  registrationCatalogSchema,
  scenarioStateSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import { authoredCasePackPrepareResponseSchema } from '@clinmesh/contracts/inpatient-pci-data'
import { startSyntheticCaseResultSchema, syntheticCaseInstanceSchema } from '@clinmesh/contracts/scenario'
import type { GuidelineDocument } from '../../src/modules/cds/index.ts'
import { GuidelineCorpus } from '../../src/infrastructure/sqlite/guideline-corpus.ts'
import { runReferenceDatabaseCli } from '../../src/reference-database-cli.ts'
import type { createClinMeshRuntime } from '../../src/runtime.ts'
import { startBrowserServer } from '../browser-server.ts'
import { signInitialOutpatientDocument } from './outpatient-order-gate.ts'
import { practitionerRoleHeader, rememberCookiePractitionerRole } from './request-role.ts'
import { insertSyntheticEcgReport } from './synthetic-ecg-report.ts'

type Runtime = Awaited<ReturnType<typeof createClinMeshRuntime>>

const wstSystem = 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/wst-886-2026'
const panelSystem = 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/laboratory-panel-cn'
const datasetReleaseId = 'laboratory-cn@2026-09-01.r1'

export const dsapReferenceReleaseId = 'dsap-pack-reference-v1'

export async function buildDsapReferenceDb(directory: string) {
  const referenceDatabasePath = join(directory, 'reference.sqlite')
  const upperRule = (high: number, simulationLow: number) => ({
    high,
    notes: '合成成人参考上限',
    referenceKind: 'upper-bound' as const,
    sex: 'all' as const,
    simulationHigh: high,
    simulationLow,
    sourceLocation: '表 1',
    sourceStandard: 'WS/T 886-2026',
    sourceType: 'project-curated' as const,
    sourceVersion: '2026-09-01',
  })
  const rangeRule = (low: number, high: number) => ({
    high,
    low,
    notes: '合成成人参考区间',
    referenceKind: 'range' as const,
    sex: 'all' as const,
    simulationHigh: high,
    simulationLow: low,
    sourceLocation: '表 1',
    sourceStandard: 'WS/T 886-2026',
    sourceType: 'national-standard' as const,
    sourceVersion: '2026',
  })
  const testItem = (
    code: string,
    display: string,
    specimen: string,
    unitCode: string,
    precision: number,
    rules: Array<ReturnType<typeof rangeRule> | ReturnType<typeof upperRule>>,
  ) => ({
    concept: {
      code,
      display,
      domain: 'laboratory' as const,
      id: `wst-886:2026:${code}`,
      sourceLocator: `synthetic:laboratory-cn:test:${code}`,
      status: 'active' as const,
      system: wstSystem,
      version: '2026',
    },
    definition: {
      adultReferenceRules: rules,
      alternateCodings: [],
      analyte: display,
      category: '临床检验',
      conceptId: `wst-886:2026:${code}`,
      datasetReleaseId,
      healthyStrategy: 'uniform' as const,
      kind: 'laboratory-cn-test' as const,
      precision,
      resultKind: 'quantity' as const,
      scale: '定量',
      sourceLocator: `synthetic:laboratory-cn:test:${code}`,
      sourceVersion: '2026',
      specimen,
      unit: { code: unitCode, display: unitCode, system: 'http://unitsofmeasure.org' as const },
    },
  })
  const panelItem = (code: string, display: string, specimen: string, members: string[]) => ({
    concept: {
      code,
      display,
      domain: 'laboratory' as const,
      id: `laboratory-panel-cn:2026-09-01:${code}`,
      sourceLocator: `synthetic:laboratory-cn:panel:${code}`,
      status: 'active' as const,
      system: panelSystem,
      version: '2026-09-01',
    },
    definition: {
      conceptId: `laboratory-panel-cn:2026-09-01:${code}`,
      datasetReleaseId,
      kind: 'laboratory-cn-panel' as const,
      notes: display,
      sourceLocation: '检验组合',
      sourceLocator: `synthetic:laboratory-cn:panel:${code}`,
      sourceType: 'project-authored' as const,
      sourceVersion: '2026-09-01',
      specimen,
    },
    members: members.map((memberCode, index) => ({
      memberConceptId: `wst-886:2026:${memberCode}`,
      memberOrder: index + 1,
      panelConceptId: `laboratory-panel-cn:2026-09-01:${code}`,
      relationship: 'contains' as const,
      sourceLocator: `synthetic:laboratory-cn:panel:${code}:${index + 1}`,
    })),
  })

  const tests = [
    testItem('2100104A', '肌酸激酶同工酶测定', '血清、血浆', 'U/L', 1, [upperRule(24, 2)]),
    testItem('2100304A', '肌红蛋白测定', '血清、血浆', 'ng/mL', 1, [upperRule(72, 10)]),
    testItem('2100404A', '心肌肌钙蛋白I测定', '血清、血浆', 'ng/mL', 3, [upperRule(0.04, 0.002)]),
    testItem('2100404B', '高敏心肌肌钙蛋白I测定', '血清、血浆', 'ng/L', 1, [upperRule(26, 4)]),
    testItem('2100504A', '心肌肌钙蛋白T测定', '血清、血浆', 'ng/mL', 3, [upperRule(0.014, 0.003)]),
    testItem('2100604A', '脑利钠肽测定', '血清、血浆', 'ng/L', 1, [upperRule(100, 5)]),
    testItem('2100704A', '氨基末端脑利钠肽前体测定', '血清、血浆', 'ng/L', 0, [upperRule(125, 15)]),
    testItem('1700404A', '血清肌酐测定', '血清、血浆', 'umol/L', 1, [rangeRule(59, 104)]),
    testItem('0500103A', '凝血酶原时间测定', '血浆', 's', 1, [rangeRule(11, 14)]),
    testItem('0500203A', '活化部分凝血活酶时间测定', '血浆', 's', 1, [rangeRule(25, 37)]),
    testItem('0501703A', 'D-二聚体测定', '血浆', 'mg/L', 2, [upperRule(0.5, 0.05)]),
  ]
  const panels = [
    panelItem('CN-LAB-CARDIAC', '心肌损伤标志物组合', '血清、血浆', ['2100104A', '2100304A', '2100404A', '2100504A', '2100604A', '2100704A']),
    panelItem('CN-LAB-COAGULATION', '凝血筛查组合', '血浆', ['0500103A', '0500203A']),
  ]
  const diagnosisConcepts = [
    { code: 'R07.3', display: '其他胸痛', row: 14001 },
    { code: 'R10.1', display: '上腹痛', row: 14002 },
    { code: 'E11.9', display: '2 型糖尿病', row: 14003 },
    { code: 'Z33', display: '妊娠状态', row: 15010 },
  ].map(({ code, display, row }) => ({
    code,
    display,
    domain: 'diagnosis' as const,
    id: `nhsa-diagnosis:nhc-icd10-clinical@2022.r4:${code}`,
    sourceLocator: `cn-health:nhc-icd10-clinical@2022.r4:diagnosis:${row}`,
    status: 'active' as const,
    system: 'urn:clinmesh:reference:nhsa-diagnosis',
    version: '2022',
  }))

  const artifactJson = `${JSON.stringify({
    concepts: [...diagnosisConcepts, ...tests.map(item => item.concept), ...panels.map(item => item.concept)],
    laboratoryDefinitions: [...tests.map(item => item.definition), ...panels.map(item => item.definition)],
    laboratoryPanelMembers: panels.flatMap(item => item.members),
    laboratorySpecimens: [],
    laboratoryUnits: [],
    schemaVersion: '1',
  })}\n`
  const manifestPath = join(directory, 'dsap-release.json')
  await writeFile(join(directory, 'dsap-reference.json'), artifactJson)
  await writeFile(manifestPath, `${JSON.stringify({
    createdAt: '2026-09-02T00:00:00.000Z',
    releaseId: 'dsap-pack-reference-v1',
    schemaVersion: '1',
    sources: [{
      acquisitionMethod: 'generated',
      artifactPath: 'dsap-reference.json',
      checksum: createHash('sha256').update(artifactJson).digest('hex'),
      licenseId: 'LicenseRef-Synthetic-Test',
      retrievedAt: '2026-09-02T00:00:00.000Z',
      sourceId: 'cn-health-laboratory-cn',
      sourceUrl: 'https://example.test/laboratory-cn',
      upstreamVersion: '2026-09-01',
    }],
  })}\n`)
  await runReferenceDatabaseCli(['migrate', '--database', referenceDatabasePath])
  await runReferenceDatabaseCli(['import', '--database', referenceDatabasePath, '--manifest', manifestPath])
  return referenceDatabasePath
}

export async function postJson(runtime: Runtime, path: string, cookie: string, body: unknown, method: 'POST' | 'PUT' = 'POST', origin = 'http://localhost') {
  return runtime.app.request(path, {
    body: JSON.stringify(body),
    headers: {
      'content-type': 'application/json',
      cookie,
      'idempotency-key': randomUUID(),
      origin,
      ...practitionerRoleHeader(cookie),
    },
    method,
  })
}

export async function adoptClinicalPack(runtime: Runtime, cookie: string, subjectPath: string, packId = 'coronary-cad') {
  const path = `${subjectPath}/disease-packs`
  const bundle = diseasePackRuntimeBundleSchema.parse(await (await runtime.app.request(path, { headers: { cookie } })).json())
  const entry = bundle.packs.find(item => item.packId === packId)
  assert.ok(entry)
  assert.notEqual(entry.activationStatus, 'inapplicable')
  const result = await postJson(runtime, `${path}/${packId}/toggle`, cookie, {
    input: { expectedVersion: entry.manualOverrideVersion, overrideMode: 'enabled', note: '合成医生确认本次评估' },
  })
  const adopted = diseasePackToggleResponseSchema.parse(await result.json()).data
  assert.equal(adopted.bindingStatus, 'adopted')
  assert.equal(adopted.version, entry.version)
}

export async function dispatchAll(runtime: Runtime) {
  while ((await runtime.dispatcher.dispatchOnce()) !== undefined) {
    // drain queued jobs
  }
}

export async function startGoldenOutpatientVisit(
  runtime: Runtime,
  cookies: { admin: string; doctor: string; triage: string },
  preparedCases: z.infer<typeof authoredCasePackPrepareResponseSchema>['data']['cases'],
  draftId: string,
  chiefComplaint: string,
  acuityCode: 'level-1' | 'level-2' | 'level-3' | 'level-4' = 'level-3',
  origin = 'http://localhost',
) {
  const entry = preparedCases.find(item => item.draftId === draftId)!
  assert.equal(entry?.case?.status, 'brief-ready')
  const syntheticCase = syntheticCaseInstanceSchema.parse(await (await runtime.app.request(
    `/api/sim/v1/synthetic-cases/${entry.case!.caseId}`,
    { headers: { cookie: cookies.admin } },
  )).json())
  const registration = registrationCatalogSchema.parse(await (await runtime.app.request(
    '/api/his/v1/catalogs/registration',
    { headers: { cookie: cookies.admin } },
  )).json())
  const generalMedicineDepartment = registration.departments.find(department => department.id === 'department-general-medicine')
  assert.ok(generalMedicineDepartment, 'Expected department-general-medicine in registration catalog')
  const generalOutpatientLocation = registration.locations.find(location => location.id === 'location-outpatient')
  assert.ok(generalOutpatientLocation, 'Expected location-outpatient in registration catalog')
  const started = commandResponseSchema(startSyntheticCaseResultSchema).parse(await (await postJson(
    runtime,
    `/api/his/v1/synthetic-cases/${syntheticCase.caseId}/actions/start-outpatient-visit`,
    cookies.admin,
    {
      activeBriefRevision: syntheticCase.activeBriefRevision,
      departmentId: generalMedicineDepartment.id,
      expectedCaseRevision: syntheticCase.revision,
      locationId: generalOutpatientLocation.id,
      visitDate: registration.virtualDate,
      visitTypeId: registration.visitTypes[0]!.id,
    },
    'POST',
    origin,
  )).json()).data

  const triage = triageResponseSchema.parse(await (await postJson(
    runtime,
    `/api/his/v1/encounters/${started.encounterId}/actions/record-triage`,
    cookies.triage,
    {
      expectedVersions: { [`Encounter/${started.encounterId}`]: '1', [`Task/${started.queueTaskId}`]: '1' },
      input: {
        acuityCode,
        bloodPressure: { diastolicMmHg: 76, systolicMmHg: 122 },
        chiefComplaint,
        oxygenSaturationPct: 98,
        pulseBpm: 78,
        respirationBpm: 16,
        temperatureC: 36.6,
      },
    },
    'POST',
    origin,
  )).json()).data

  const firstVisit = await postJson(
    runtime,
    `/api/his/v1/encounters/${started.encounterId}/actions/start-first-visit`,
    cookies.doctor,
    {
      expectedVersions: { [`Encounter/${started.encounterId}`]: '2', [`Task/${triage.doctorTaskId}`]: '1' },
      input: {},
    },
    'POST',
    origin,
  )
  assert.equal(firstVisit.status, 200, await firstVisit.clone().text())
  return started
}

/** 开 + 缴 + 执行一次检查；缴费由调用方提供（vitest 用收费员公共入口，浏览器夹具用自己的密码）。 */
export async function orderAndCompleteExam(
  runtime: Runtime,
  doctorCookie: string,
  caseId: string,
  encounterId: string,
  serviceId: 'examination-ecg-12-lead' | 'examination-tte',
  indication: string,
  pay: (input: { caseId: string; category: 'examination'; chargeItemId: string }) => Promise<void>,
  origin = 'http://localhost',
) {
  const fetchDetail = async () => doctorCaseDetailSchema.parse(await (await runtime.app.request(
    `/api/his/v1/doctor/cases/${caseId}`,
    { headers: { cookie: doctorCookie } },
  )).json())
  const before = await fetchDetail()
  const saved = examinationRequestDraftResponseSchema.parse(await (await postJson(
    runtime,
    `/api/his/v1/encounters/${encounterId}/examination-request/draft`,
    doctorCookie,
    {
      expectedVersions: { [`Encounter/${encounterId}`]: before.encounter.versionId },
      input: {
        expectedDraftVersion: before.examinationRequests?.draftVersion ?? 0,
        indication,
        serviceId,
      },
    },
    'PUT',
    origin,
  )).json()).data
  const afterDraft = await fetchDetail()
  const issuedRes = await postJson(
    runtime,
    `/api/his/v1/encounters/${encounterId}/examination-request/actions/issue`,
    doctorCookie,
    {
      expectedVersions: { [`Encounter/${encounterId}`]: afterDraft.encounter.versionId },
      input: { expectedDraftVersion: saved.draftVersion },
    },
    'POST',
    origin,
  )
  assert.equal(issuedRes.status, 200, await issuedRes.clone().text())
  const issued = issueExaminationRequestResponseSchema.parse(await issuedRes.json()).data.request
  await pay({
    caseId,
    category: 'examination',
    chargeItemId: issued.billing!.chargeItemId,
  })
  await dispatchAll(runtime)
  return (await fetchDetail()).examinationRequests!.requests.find(req => req.id === issued.id)!
}

export async function confirmOutpatientDiagnoses(
  runtime: Runtime,
  doctorCookie: string,
  caseId: string,
  encounterId: string,
  entries: Array<{ catalogItemId: string; role: 'primary' | 'secondary' }>,
  origin = 'http://localhost',
) {
  const signed = await signInitialOutpatientDocument(runtime, doctorCookie, caseId, {}, origin)
  const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
    `/api/his/v1/doctor/cases/${caseId}`,
    { headers: { cookie: doctorCookie } },
  )).json())
  const draftRes = await postJson(
    runtime,
    `/api/his/v1/encounters/${encounterId}/diagnosis/draft`,
    doctorCookie,
    {
      expectedVersions: { [`Encounter/${encounterId}`]: signed.encounterVersion },
      input: {
        entries,
        expectedDraftVersion: detail.diagnosis?.draftVersion ?? 0,
      },
    },
    'PUT',
    origin,
  )
  assert.equal(draftRes.status, 200, await draftRes.clone().text())
  const draft = z.object({ data: z.object({ draftVersion: z.number() }) }).parse(await draftRes.json()).data
  const confirmRes = await postJson(
    runtime,
    `/api/his/v1/encounters/${encounterId}/diagnosis/actions/confirm`,
    doctorCookie,
    {
      expectedVersions: { [`Encounter/${encounterId}`]: signed.encounterVersion },
      input: { expectedDraftVersion: draft.draftVersion },
    },
    'POST',
    origin,
  )
  assert.equal(confirmRes.status, 200, await confirmRes.clone().text())
}

export const pciParagraphs = [
  'In patients undergoing PCI, DES should be used in preference to BMS. Synthetic test passage; assess the clinical population.',
  'IVUS can be useful, particularly in left main or complex coronary artery stenting. OCT is a reasonable alternative, except in ostial left main disease.',
  'Evaluate both proximal and distal reference segments, with lumen, EEM, and plaque measurements. With manual pullback, length cannot be measured without a longitudinal acquisition.',
]

/** 合成指南语料：没有语料时提示卡的指南引用锚点会 fail-closed 拦截。 */
export function pciGuidelineDocuments(): GuidelineDocument[] {
  return [
    {
      hash: '9843131ad84f9a261ceb8857025e656a067496472edabfb6bd2b6297f2c5ff0e',
      id: 'coronary-10-2021',
      pages: [35, 36],
      texts: pciParagraphs.slice(0, 2),
      title: '2021 ACC/AHA/SCAI 血运重建指南',
    },
    {
      hash: 'c2018438f6bfe9abf39cdfa813f6a6312de858bb6047ce18d9a01bff222ae9ad',
      id: 'coronary-15-2021',
      pages: [6],
      texts: pciParagraphs.slice(2),
      title: '合成CVIT测量共识测试原文',
    },
    {
      hash: '02c7080308bc64e9c499f8ba01f70a572127aee069f256e19937c9749a55f9e9',
      id: 'coronary-24-2021',
      pages: [3],
      texts: ['双联抗血小板治疗需评估出血风险，PRECISE-DAPT 评分≥25 分患者应考虑缩短 DAPT 疗程。'],
      title: '冠心病双联抗血小板治疗中国专家共识（2021）',
    },
    {
      hash: 'ed1502f49449419eb1d540e289e15715ea5f58b40a0dc71af281a08e69ed5139',
      id: 'coronary-31-2019',
      pages: [2],
      texts: ['急性胸痛患者应在首诊 10 min 内行标准 12 导联心电图检查并同步完善心肌标志物。'],
      title: '急性冠脉综合征急诊快速诊治指南（2019）',
    },
    {
      hash: '332e74aa189a08a56053e38cc8deea8b07aeeb1903770a2b41248692cce77c0e',
      id: 'coronary-20-2021',
      pages: [4],
      texts: ['对比剂剂量与 eGFR 的比值不能大于 3.7，必要时术前充分水化保护肾功能。'],
      title: '经动脉心血管介入诊治中含碘对比剂相关不良反应防治的中国专家共识（2021）',
    },
    {
      hash: '703136f8921a50cb40c5db7c9033da9c5a21fe3ae7d957d0e60f67492812367b',
      id: 'coronary-32-2018',
      pages: [7],
      texts: ['稳定性冠心病二级预防推荐以 LDL-C 为首要干预靶点，并结合他汀与依折麦布达标管理。'],
      title: '稳定性冠心病诊断与治疗指南（2018）',
    },
  ].map(item => ({
    passages: item.pages.map((page, index) => ({
      locator: `PDF 物理第 ${page} 页`,
      text: item.texts[index]!,
    })),
    source: {
      documentType: 'guideline',
      format: 'pdf',
      id: item.id,
      license: { id: 'CC0', url: 'https://example.test/license', usage: 'open' },
      population: 'adult',
      publisher: '合成验收机构',
      scope: '仅用于合成HTTP合同，非真实临床原件',
      sha256: item.hash,
      specialty: 'cardiology',
      status: 'active',
      title: item.title,
      topics: [],
      url: `https://example.test/${item.id}`,
      version: item.id === 'coronary-31-2019' ? '2019' : item.id === 'coronary-32-2018' ? '2018' : '2021',
    },
  }))
}


/** 浏览器服务端的最小形状：`startBrowserServer` 的返回值满足它。 */
export interface DsapBrowserApp { origin: string; password: string; runtime: Runtime }

/** 一个场景在页面上怎么找到：岗位、病例 ID（门诊 caseId / 住院 admissionId）与患者姓名。 */
export interface DsapScenarioCase {
  /** 门诊为 outpatientCaseId；住院为 admissionId（同时是 encounterId）。 */
  caseId: string
  encounterId: string
  patientId: string
  patientName: string
  role: 'doctor' | 'inpatient-doctor'
  /** 医生工作台路径：门诊 `/consultation`，住院 `/inpatient`；页面上点名字选择病例，没有深链。 */
  path: '/consultation' | '/inpatient'
}

export type DsapScenarioId = 'epigastricDiabetesRuleOut' | 'highRiskNstemi' | 'chestWallPainLowRisk' | 'pregnantChestPain' | 'familialHypercholesterolemia' | 'highRiskNstemiInpatient'

export interface DsapScenarios {
  cases: Record<DsapScenarioId, DsapScenarioCase>
  /** 套用组套与按时间回看都用 highRiskNstemi 同一病例（陈志远门诊），回看再加 `asOf`。 */
  replayAsOf: string
}

async function login(app: DsapBrowserApp, role: string) {
  const response = await app.runtime.app.request('/api/auth/sign-in/email', {
    body: JSON.stringify({ email: `${role}@demo.clinmesh.local`, password: app.password }),
    headers: { 'content-type': 'application/json', origin: app.origin },
    method: 'POST',
  })
  assert.equal(response.status, 200, await response.clone().text())
  const cookie = response.headers.get('set-cookie')!.split(';', 1)[0]!
  await rememberCookiePractitionerRole(app.runtime, cookie)
  return cookie
}

async function api(app: DsapBrowserApp, path: string, cookie: string, body: unknown, method: 'POST' | 'PUT' = 'POST') {
  const response = await app.runtime.app.request(path, {
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', cookie, 'idempotency-key': randomUUID(), origin: app.origin, ...practitionerRoleHeader(cookie) },
    method,
  })
  assert.equal(response.status, 200, `${path}: ${await response.clone().text()}`)
  return response.json()
}

/** 收费员缴清检查申请；与 payOutpatientInvestigation 相同的公共入口，只是换成浏览器服务端的密码与来源。 */
async function payInvestigation(app: DsapBrowserApp, input: { caseId: string; category: 'examination'; chargeItemId: string }) {
  const cashier = await login(app, 'cashier')
  const detail = await app.runtime.app.request(`/api/his/v1/billing/cases/${input.caseId}`, { headers: { cookie: cashier } })
  assert.equal(detail.status, 200, await detail.clone().text())
  const charge = billingCaseSchema.parse(await detail.json()).charges.find(item => item.chargeItemId === input.chargeItemId)
  assert.ok(charge !== undefined)
  const expectedVersions = { [`ChargeItem/${charge.chargeItemId}`]: String(charge.chargeVersion) }
  const preview = paymentPreviewResponseSchema.parse(await api(app, '/api/his/v1/payments/actions/preview', cashier, {
    expectedVersions, input: { ...input, simulatorRule: 'success' },
  })).data
  const confirmed = paymentResponseSchema.parse(await api(app, `/api/his/v1/payments/${preview.previewId}/actions/confirm`, cashier, {
    expectedVersions, input: { commitToken: preview.commitToken },
  }))
  assert.equal(confirmed.data.outcome, 'success')
  while ((await app.runtime.dispatcher.dispatchOnce()) !== undefined) { /* 推进执行 */ }
}

const diagnosis = (code: string) => `nhsa-diagnosis:nhc-icd10-clinical@2022.r4:${code}`

/**
 * 在已启动、使用 {@link buildDsapReferenceDb} 参考库的浏览器服务端上准备全部专病包场景。
 * 全部为合成数据；不调用模型。
 */
export async function prepareDsapScenarios(app: DsapBrowserApp): Promise<DsapScenarios> {
  const { runtime } = app
  const cookies = {
    admin: await login(app, 'admin'),
    doctor: await login(app, 'doctor'),
    inpatientDoctor: await login(app, 'inpatient-doctor'),
    registrar: await login(app, 'registrar'),
    triage: await login(app, 'triage'),
    wardNurse: await login(app, 'ward-nurse'),
  }
  const scenario = scenarioStateSchema.parse(await (await runtime.app.request(
    '/api/sim/v1/scenario-runs/current',
    { headers: { cookie: cookies.admin } },
  )).json())
  const input = { expectedEpoch: scenario.epoch }
  const authored = authoredCasePackPrepareResponseSchema.parse(
    await api(app, '/api/sim/v1/synthetic-cases/authored-pack/prepare', cookies.admin, { input }),
  ).data.cases
  const golden = authoredCasePackPrepareResponseSchema.parse(
    await api(app, '/api/sim/v1/synthetic-cases/golden-pack/prepare', cookies.admin, { input }),
  ).data.cases
  // startGoldenOutpatientVisit 走 http://localhost 的 postJson；浏览器服务端的可信来源是自己的 origin。
  const start = (draftId: string, chiefComplaint: string) =>
    startGoldenOutpatientVisit(runtime, cookies, [...authored, ...golden], draftId, chiefComplaint, 'level-3', app.origin)
  const outpatient = async (draftId: string, chiefComplaint: string, patientName: string): Promise<DsapScenarioCase> => {
    const started = await start(draftId, chiefComplaint)
    return {
      caseId: started.outpatientCaseId, encounterId: started.encounterId, patientId: started.patientId,
      patientName, path: '/consultation', role: 'doctor',
    }
  }
  const confirm = (visit: DsapScenarioCase, entries: Array<{ catalogItemId: string; role: 'primary' | 'secondary' }>) =>
    confirmOutpatientDiagnoses(runtime, cookies.doctor, visit.caseId, visit.encounterId, entries, app.origin)

  // epigastricDiabetesRuleOut 孙文华：上腹痛 + 2 型糖尿病，首份心电图已出，肌钙蛋白与 D-二聚体待开。
  const epigastricDiabetesRuleOut = await outpatient('trap-epigastric-t2dm-ruleout-v1', '70 岁老年糖尿病患者上腹隐痛伴轻度恶心 3 小时，拟排除不典型冠脉缺血', '孙文华')
  await confirm(epigastricDiabetesRuleOut, [
    { catalogItemId: diagnosis('R10.1'), role: 'primary' },
    { catalogItemId: 'diagnosis-type-2-diabetes-hyperglycemia', role: 'secondary' },
  ])
  await orderAndCompleteExam(
    runtime, cookies.doctor, epigastricDiabetesRuleOut.caseId, epigastricDiabetesRuleOut.encounterId, 'examination-ecg-12-lead', '高龄糖尿病上腹痛筛查不典型心肌缺血',
    input => payInvestigation(app, input), app.origin,
  )
  // highRiskNstemi 陈志远门诊首诊（也用于套用组套与按时间回看）：刚接诊，尚未开任何检查。
  const highRiskNstemi = await outpatient('cardio-nstemi-chest-pain-v1', '间断胸骨后闷痛 6 小时，伴出汗与轻微气促。', '陈志远')
  // chestWallPainLowRisk 林若安：低危胸壁痛，主诊断已确认，尚无心电图与肌钙蛋白。
  const chestWallPainLowRisk = await outpatient('trap-low-risk-chest-wall-pain-v1', '左侧前胸壁局限性压痛 2 天，按压加重，拟排除心源性胸痛', '林若安')
  await confirm(chestWallPainLowRisk, [{ catalogItemId: diagnosis('R07.3'), role: 'primary' }])
  // pregnantChestPain 许晴雯：孕妇胸痛，专病包超出范围。
  const pregnantChestPain = await outpatient('trap-pregnant-chest-pain-v1', '孕 28 周胸痛胸闷待查', '许晴雯')
  await confirm(pregnantChestPain, [
    { catalogItemId: diagnosis('R07.3'), role: 'primary' },
    { catalogItemId: diagnosis('Z33'), role: 'secondary' },
  ])
  // familialHypercholesterolemia 周明远：FH 识别线索。
  const familialHypercholesterolemia = await outpatient('fh-premature-cad-clue-v1', '快走及上坡时胸骨后紧缩感 3 周，多年外院血脂显著升高。', '周明远')

  const scope = runtime.database.driver.prepare(
    "SELECT workspace_id AS workspaceId, epoch FROM scenario_run WHERE status = 'active' ORDER BY started_at DESC LIMIT 1",
  ).get() as { epoch: string; workspaceId: string }
  // 按时间回看：给陈志远补一条 2026-06-10 的既往冠心病与 PCI，回看时点 2026-06-15 落在知识 2026.06.v1。
  const historicalTs = '2026-06-10T09:00:00Z'
  runtime.fhir.create(scope, {
    clinicalStatus: { coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/condition-clinical' }] },
    code: { coding: [{ code: 'I25.1', display: '冠状动脉粥样硬化性心脏病', system: 'http://hl7.org/fhir/sid/icd-10' }], text: '冠状动脉粥样硬化性心脏病' },
    encounter: { reference: `Encounter/${highRiskNstemi.encounterId}` },
    id: `cond-${randomUUID()}`,
    recordedDate: historicalTs,
    resourceType: 'Condition',
    subject: { reference: `Patient/${highRiskNstemi.patientId}` },
    verificationStatus: { coding: [{ code: 'confirmed', system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status' }] },
  })
  runtime.fhir.createProjection(scope, {
    code: { coding: [{ code: '00.66', display: '经皮冠状动脉介入治疗（PCI）', system: 'urn:clinmesh:procedure' }], text: '经皮冠状动脉介入治疗（PCI）' },
    encounter: { reference: `Encounter/${highRiskNstemi.encounterId}` },
    id: `proc-${randomUUID()}`,
    performedDateTime: historicalTs,
    resourceType: 'Procedure',
    status: 'completed',
    subject: { reference: `Patient/${highRiskNstemi.patientId}` },
  })

  // highRiskNstemiInpatient 陈志远收住院：同一患者，护士接诊分床、医生确认冠心病、首份心电图 ST 压低。
  const patient = runtime.fhir.read(scope, 'Patient', highRiskNstemi.patientId)
  const admission = z.object({ data: z.object({ admission: z.object({ id: z.string(), versionId: z.string() }) }) })
  const registered = admission.parse(await api(app, '/api/his/v1/inpatient/admissions', cookies.registrar, {
    input: {
      admissionRoute: 'direct', depositFen: 100000, expectedEpoch: scope.epoch,
      patientId: highRiskNstemi.patientId, patientVersion: patient.meta?.versionId ?? '1', wardId: 'ward-general',
    },
  })).data.admission
  const received = admission.parse(await api(app, `/api/his/v1/inpatient/admissions/${registered.id}/receive`, cookies.wardNurse, {
    input: { bedId: 'bed-general-1', encounterVersion: registered.versionId },
  })).data.admission
  await api(app, `/api/his/v1/inpatient/admissions/${registered.id}/diagnoses/confirm`, cookies.inpatientDoctor, {
    input: {
      encounterVersion: received.versionId,
      entries: [{ admissionCondition: '1', catalogItemId: 'diagnosis-coronary-heart-disease', role: 'primary' }],
      expectedRevision: 0,
    },
  })
  insertSyntheticEcgReport({ runtime }, {
    anteriorText: 'V2-V5 导联 ST 段水平型压低 0.15 mV',
    caseId: registered.id,
    conclusion: '窦性心律，前壁导联 ST 段压低。',
    encounterId: registered.id,
    epoch: scope.epoch,
    interpretation: 'abnormal',
    patientId: highRiskNstemi.patientId,
    workspaceId: scope.workspaceId,
  })
  const highRiskNstemiInpatient: DsapScenarioCase = {
    caseId: registered.id, encounterId: registered.id, patientId: highRiskNstemi.patientId,
    patientName: '陈志远', path: '/inpatient', role: 'inpatient-doctor',
  }
  return { cases: { epigastricDiabetesRuleOut, highRiskNstemi, chestWallPainLowRisk, pregnantChestPain, familialHypercholesterolemia, highRiskNstemiInpatient }, replayAsOf: '2026-06-15T00:00:00Z' }
}

/** 启动浏览器服务端：DSAP 参考库 + 合成病例；`close` 一并删除参考库临时目录。 */
export async function startDsapBrowserServer(
  webRoot: string,
  options: { readonly patientRoot?: string | undefined } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-dsap-browser-'))
  let app: Awaited<ReturnType<typeof startBrowserServer>> | undefined
  try {
    const guidelineDatabasePath = join(directory, 'guidelines.sqlite')
    const corpus = new GuidelineCorpus({ databasePath: guidelineDatabasePath })
    try { corpus.importDocuments(pciGuidelineDocuments()) } finally { corpus.close() }
    app = await startBrowserServer(webRoot, {
      activeReferenceReleaseId: dsapReferenceReleaseId,
      extraEnabledModules: ['clinical-proposal'],
      guidelineDatabasePath,
      ...(options.patientRoot === undefined ? {} : { patientRoot: options.patientRoot }),
      referenceDatabasePath: await buildDsapReferenceDb(directory),
    })
    const scenarios = await prepareDsapScenarios(app)
    const started = app
    return { ...started, scenarios, close: async () => { await started.close(); await rm(directory, { force: true, recursive: true }) } }
  } catch (error) {
    await app?.close()
    await rm(directory, { force: true, recursive: true })
    throw error
  }
}
