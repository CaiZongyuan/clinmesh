import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  doctorCaseDetailSchema,
  sessionContextSchema,
  triageQueueSchema,
} from '@clinmesh/contracts/his'
import { insurancePlans } from '@clinmesh/contracts/insurance'
import { authoredCasePackPrepareResponseSchema } from '@clinmesh/contracts/inpatient-pci-data'
import { syntheticCaseRegistrationListSchema } from '@clinmesh/contracts/scenario'
import {
  createSyntheticPatientProfiles,
} from '../src/modules/case-simulation/index.ts'
import { coronaryGoldenCases } from '../src/modules/case-simulation/domain/coronary-golden-cases.ts'
import {
  defaultHospitalPackDir,
  loadHospitalPackFromDir,
} from '../src/modules/hospital-catalog/index.ts'
import { syntheticAccounts } from '../src/modules/identity/index.ts'
import { pciDataPackage, pciSelectionEvidencePackage } from '../src/modules/inpatient/index.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { signIn } from './fixtures/imaging-scenario.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const FORBIDDEN_LABEL_PATTERN = /合成|仿真/

function stripAllowedHospitalNames(text: string): string {
  return text
    .replaceAll('ClinMesh 临床仿真医院', '')
    .replaceAll('安康市临床仿真医院', '')
    .replaceAll('语音合成', '')
}

function expectNoSyntheticLabel(value: string, label: string): void {
  expect(stripAllowedHospitalNames(value), label).not.toMatch(FORBIDDEN_LABEL_PATTERN)
}

describe('移除产品页面与生成内容中的“合成/仿真”标注 (#1077)', () => {
  it('账户显示名、黄金病例资料、外院原件、分诊记录与检验报告结论均不含“合成/仿真”', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clinmesh-no-syn-labels-'))
    const runtime = await createTestClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'synthetic-auth-key-at-least-32-characters',
      cursorSecret: 'synthetic-cursor-key-at-least-32-characters',
      databasePath: join(root, 'test.sqlite'),
      demoPassword: 'Synthetic-Demo-Password-2026!',
      isDevelopmentMode: true,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    try {
      for (const account of syntheticAccounts) {
        expectNoSyntheticLabel(account.name, `account:${account.roleCode}`)
      }

      const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
      const sessionResponse = await runtime.app.request('/api/auth/context', {
        headers: { cookie: doctorCookie },
      })
      expect(sessionResponse.status).toBe(200)
      const session = sessionContextSchema.parse(await sessionResponse.json())
      expectNoSyntheticLabel(session.user.name, 'session.user.name')
      for (const role of session.availableRoles) {
        expectNoSyntheticLabel(role.practitionerName, `availableRole:${role.code}`)
        expectNoSyntheticLabel(role.locationName ?? '', `availableLocation:${role.code}`)
      }

      const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')
      const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local')
      const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local')
      const scenarioResponse = await runtime.app.request('/api/sim/v1/scenario-runs/current', {
        headers: { cookie: adminCookie },
      })
      const scenario = z.object({ epoch: z.string(), scenarioRunId: z.string() }).parse(await scenarioResponse.json())
      const prepareResponse = await runtime.app.request('/api/sim/v1/synthetic-cases/golden-pack/prepare', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: 'http://localhost',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({
          input: {
            expectedEpoch: scenario.epoch,
            journey: 'coronary-outpatient',
            selection: {
              draftId: 'chest-a',
              handoff: 'manual',
              participation: 'human',
              previsitMode: 'human',
              runId: randomUUID(),
              version: '2026-12-15.r1',
            },
          },
        }),
      })
      expect(prepareResponse.status).toBe(200)
      const prepared = authoredCasePackPrepareResponseSchema.parse(await prepareResponse.json()).data
      const caseId = prepared.cases[0]!.case!.caseId
      expect(caseId).toBeTruthy()

      const goldenCases = coronaryGoldenCases('2026-12-21')
      for (const key of ['chest-a', 'chest-b'] as const) {
        expectNoSyntheticLabel(goldenCases[key].outsideMaterial.institution, `outside:${key}`)
        expectNoSyntheticLabel(goldenCases[key].authoredCase.chiefComplaint, `complaint:${key}`)
        expectNoSyntheticLabel(goldenCases[key].authoredCase.patient.name, `patient:${key}`)
      }

      const candidates = syntheticCaseRegistrationListSchema.parse(await (await runtime.app.request(
        '/api/his/v1/registration/synthetic-cases',
        { headers: { cookie: registrarCookie } },
      )).json())
      const target = candidates.items.find(item => item.caseId === caseId)!
      expectNoSyntheticLabel(target.name, 'registration.candidate.name')

      const catalog = z.object({
        departments: z.array(z.object({ id: z.string(), nameZh: z.string() })),
        locations: z.array(z.object({ id: z.string(), nameZh: z.string() })),
        virtualDate: z.string(),
      }).parse(await (await runtime.app.request('/api/his/v1/catalogs/registration', {
        headers: { cookie: registrarCookie },
      })).json())
      const startResponse = await runtime.app.request(
        `/api/his/v1/synthetic-cases/${caseId}/actions/start-outpatient-visit`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: registrarCookie,
            origin: 'http://localhost',
            'idempotency-key': randomUUID(),
          },
          body: JSON.stringify({
            activeBriefRevision: target.activeBriefRevision,
            departmentId: catalog.departments.find(item => item.id === 'department-cardiology')!.id,
            expectedCaseRevision: target.caseRevision,
            locationId: catalog.locations.find(item => item.id === 'location-outpatient-cardiology-302')!.id,
            visitDate: catalog.virtualDate,
            visitTypeId: 'visit-specialist-cad',
          }),
        },
      )
      expect(startResponse.status).toBe(200)
      const started = z.object({
        data: z.object({ encounterId: z.string(), outpatientCaseId: z.string(), queueTaskId: z.string() }),
      }).parse(await startResponse.json()).data

      const triageQueue = triageQueueSchema.parse(await (await runtime.app.request('/api/his/v1/triage/queue', {
        headers: { cookie: triageCookie },
      })).json())
      const queueItem = triageQueue.items.find(item => item.encounterId === started.encounterId)!
      expect(queueItem).toBeDefined()
      expectNoSyntheticLabel(queueItem.patient.name, 'triageQueue.patient.name')

      const actor = runtime.identity.resolveSystemActor({
        actorId: 'system:simulation-triage',
        epoch: scenario.epoch,
        operation: 'encounter.record-triage',
        resource: 'encounter',
        scenarioRunId: scenario.scenarioRunId,
        systemScope: { requestId: started.encounterId },
        workspaceId: 'workspace-demo',
      })
      runtime.outpatient.recordTriage({
        context: actor,
        encounterId: started.encounterId,
        expectedVersions: {
          [`Encounter/${started.encounterId}`]: '1',
          [`Task/${started.queueTaskId}`]: '1',
        },
        idempotencyKey: `triage-label-check-${randomUUID()}`,
        triage: {
          acuityCode: 'level-3',
          bloodPressure: { diastolicMmHg: 80, systolicMmHg: 122 },
          chiefComplaint: '快走或上坡时胸闷三周',
          oxygenSaturationPct: 98,
          pulseBpm: 76,
          respirationBpm: 18,
          temperatureC: 36.7,
        },
      })
      const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
        `/api/his/v1/doctor/cases/${started.outpatientCaseId}`,
        { headers: { cookie: doctorCookie } },
      )).json())
      expectNoSyntheticLabel(detail.triage?.chiefComplaint ?? '', 'triage.chiefComplaint')

      const inspectDb = new Database(join(root, 'test.sqlite'), { readonly: true })
      try {
        const observationRows = inspectDb.prepare(`
          SELECT content_json FROM fhir_resource WHERE resource_type = 'Observation' AND json_extract(content_json, '$.encounter.reference') = ?
        `).all(`Encounter/${started.encounterId}`) as Array<{ content_json: string }>
        expect(observationRows.length).toBeGreaterThan(0)
        for (const row of observationRows) {
          const obs = JSON.parse(row.content_json) as { performer?: Array<{ display?: string }>; note?: Array<{ text?: string }> }
          for (const performer of obs.performer ?? []) {
            expectNoSyntheticLabel(performer.display ?? '', 'triage.observation.performer')
          }
          for (const note of obs.note ?? []) {
            expectNoSyntheticLabel(note.text ?? '', 'triage.observation.note')
          }
        }

        const services = inspectDb.prepare(`
          SELECT config_json FROM hospital_service_catalog
          WHERE active = 1 AND json_extract(config_json, '$.laboratoryService.doctorOrderable') = 1
        `).all() as Array<{ config_json: string }>
        expect(services.length).toBeGreaterThan(0)
        for (const row of services) {
          const parsed = JSON.parse(row.config_json) as {
            laboratoryService: { nameZh: string; reportDefinition: { conclusionTemplate: string } }
            nationalService: { display: string }
            reportTemplate: string
          }
          expectNoSyntheticLabel(parsed.laboratoryService.nameZh, `lab.nameZh:${parsed.laboratoryService.nameZh}`)
          expectNoSyntheticLabel(parsed.laboratoryService.reportDefinition.conclusionTemplate, `lab.conclusion:${parsed.laboratoryService.nameZh}`)
          expectNoSyntheticLabel(parsed.nationalService.display, `lab.nationalService:${parsed.laboratoryService.nameZh}`)
          expectNoSyntheticLabel(parsed.reportTemplate, `lab.reportTemplate:${parsed.laboratoryService.nameZh}`)
        }
      } finally {
        inspectDb.close()
      }
    } finally {
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('默认患者姓名、医保方案名、PCI 数据包与医院配置包可见条目不含“合成/仿真”', () => {
    const profiles = createSyntheticPatientProfiles({
      batchId: 'batch-1',
      batchName: 'test-batch',
      createdAt: '2026-12-21T00:00:00.000Z',
      authoring: { packageId: 'test', packageVersion: '1', draftId: 'c1' },
      sources: [{
        format: 'fhir-r4-bundle',
        hash: 'a'.repeat(64),
        patientId: 'p-no-name',
        raw: {
          resourceType: 'Bundle',
          type: 'collection',
          entry: [{
            fullUrl: 'urn:uuid:11111111-1111-4111-8111-111111111111',
            resource: {
              resourceType: 'Patient',
              id: 'p-no-name',
              birthDate: '1980-05-01',
              gender: 'female',
            },
          }],
        },
      }],
      workspaceId: 'workspace-demo',
    })
    expect(profiles).toHaveLength(1)
    expectNoSyntheticLabel(profiles[0]!.identity.displayName, 'fallbackPatient.displayName')
    expectNoSyntheticLabel(profiles[0]!.identity.insuranceDisplay, 'fallbackPatient.insuranceDisplay')

    for (const [code, plan] of Object.entries(insurancePlans)) {
      expectNoSyntheticLabel(plan.label, `insurancePlan:${code}`)
    }

    expectNoSyntheticLabel(pciDataPackage.caseDraft.name, 'pci.caseDraft.name')
    expectNoSyntheticLabel(pciDataPackage.caseDraft.history, 'pci.caseDraft.history')
    for (const mat of pciDataPackage.materials) {
      expectNoSyntheticLabel(mat.item.display, `pci.material.display:${mat.item.id}`)
      expectNoSyntheticLabel(mat.hospitalSupplement.specification, `pci.material.spec:${mat.item.id}`)
    }
    for (const lab of pciDataPackage.laboratories) {
      expectNoSyntheticLabel(lab.reportDefinition.conclusionTemplate, `pci.lab.conclusion:${lab.id}`)
      for (const result of lab.reportDefinition.results) {
        expectNoSyntheticLabel(result.referenceRange.text ?? '', `pci.lab.refRange:${lab.id}`)
      }
    }
    expectNoSyntheticLabel(pciSelectionEvidencePackage.limitation, 'pciEvidence.limitation')

    const pack = loadHospitalPackFromDir(defaultHospitalPackDir('cn-renhe-general'))
    expect(pack.raw.hospital.name).toBe('ClinMesh 临床仿真医院')
    const packCatalogSchema = z.object({
      catalog: z.object({
        standardMedications: z.object({
          defaultManufacturer: z.string(),
          defaultRestriction: z.string(),
        }),
        inpatientSurgery: z.object({
          baseMaterials: z.array(z.object({ id: z.string(), display: z.string() })),
        }),
      }),
      policies: z.object({
        drgPaymentParameters: z.object({ note: z.string() }),
        pciDrgPaymentParameters: z.object({ note: z.string() }),
        angiographyDrgPaymentParameters: z.object({ note: z.string() }),
      }),
    })
    const parsedPack = packCatalogSchema.parse(pack.raw)
    expectNoSyntheticLabel(parsedPack.catalog.standardMedications.defaultManufacturer, 'pack.defaultManufacturer')
    expectNoSyntheticLabel(parsedPack.catalog.standardMedications.defaultRestriction, 'pack.defaultRestriction')
    for (const material of parsedPack.catalog.inpatientSurgery.baseMaterials) {
      expectNoSyntheticLabel(material.display, `pack.material:${material.id}`)
    }
    expectNoSyntheticLabel(parsedPack.policies.drgPaymentParameters.note, 'pack.drgNote')
    expectNoSyntheticLabel(parsedPack.policies.pciDrgPaymentParameters.note, 'pack.pciNote')
    expectNoSyntheticLabel(parsedPack.policies.angiographyDrgPaymentParameters.note, 'pack.angioNote')
    for (const [id, insert] of Object.entries(pack.packageInserts)) {
      expectNoSyntheticLabel(insert.dosageAndAdministration ?? '', `insert:${id}`)
    }
  })

  it('已有数据库重启后自动同步账户显示名、科室位置与默认检验目录模板', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clinmesh-restart-sync-labels-'))
    const databasePath = join(root, 'existing.sqlite')
    const baseOptions = {
      authBaseUrl: 'http://localhost',
      authSecret: 'synthetic-auth-key-at-least-32-characters',
      cursorSecret: 'synthetic-cursor-key-at-least-32-characters',
      databasePath,
      demoPassword: 'Synthetic-Demo-Password-2026!',
      isDevelopmentMode: true,
      migrationMode: 'apply' as const,
      trustedOrigins: ['http://localhost'],
    }

    const first = await createClinMeshRuntime(baseOptions)
    await first.close()

    const db = new Database(databasePath)
    try {
      db.prepare('UPDATE user SET name = ? WHERE email = ?').run('合成门诊医生', 'doctor@demo.clinmesh.local')
      db.prepare('UPDATE user SET name = ? WHERE email = ?').run('合成挂号员', 'registrar@demo.clinmesh.local')
      db.prepare(`
        UPDATE fhir_resource
        SET content_json = json_set(content_json, '$.name[0].text', '合成门诊医生')
        WHERE resource_type = 'Practitioner' AND resource_id = 'practitioner-outpatient-doctor'
      `).run()
      db.prepare(`
        UPDATE fhir_resource
        SET content_json = json_set(content_json, '$.name', '合成检验科')
        WHERE resource_type = 'Location' AND resource_id = 'location-laboratory'
      `).run()
      db.prepare(`
        UPDATE hospital_service_catalog
        SET config_json = json_set(
          config_json,
          '$.laboratoryService.publicationPolicyVersion', 'clinmesh-laboratory-defaults-v3',
          '$.laboratoryService.reportDefinition.conclusionTemplate', '本报告为 ClinMesh 合成检验结果，仅用于仿真。',
          '$.nationalService.display', '合成实验室检验服务',
          '$.reportTemplate', '本报告为 ClinMesh 合成检验结果，仅用于仿真。'
        )
        WHERE json_extract(config_json, '$.laboratoryService.doctorOrderable') = 1
      `).run()
    } finally {
      db.close()
    }

    const second = await createClinMeshRuntime(baseOptions)
    try {
      const doctorCookie = await signIn(second, 'doctor@demo.clinmesh.local')
      const sessionResponse = await second.app.request('/api/auth/context', {
        headers: { cookie: doctorCookie },
      })
      expect(sessionResponse.status).toBe(200)
      const session = sessionContextSchema.parse(await sessionResponse.json())
      expect(session.user.name).toBe('门诊医生')
      expect(session.availableRoles.find(role => role.code === 'outpatient-doctor')?.practitionerName).toBe('门诊医生')

      const inspect = new Database(databasePath, { readonly: true })
      try {
        const labLocation = JSON.parse((inspect.prepare(`
          SELECT content_json FROM fhir_resource WHERE resource_type = 'Location' AND resource_id = 'location-laboratory'
        `).get() as { content_json: string }).content_json) as { name: string }
        expect(labLocation.name).toBe('检验科')

        const registrarUser = inspect.prepare('SELECT name FROM user WHERE email = ?').get('registrar@demo.clinmesh.local') as { name: string }
        expect(registrarUser.name).toBe('挂号员')

        const services = inspect.prepare(`
          SELECT config_json FROM hospital_service_catalog
          WHERE active = 1 AND json_extract(config_json, '$.laboratoryService.doctorOrderable') = 1
        `).all() as Array<{ config_json: string }>
        expect(services.length).toBeGreaterThan(0)
        for (const row of services) {
          const parsed = JSON.parse(row.config_json) as {
            laboratoryService: { reportDefinition: { conclusionTemplate: string }; publicationPolicyVersion: string }
            nationalService: { display: string }
            reportTemplate: string
          }
          expectNoSyntheticLabel(parsed.laboratoryService.reportDefinition.conclusionTemplate, 'restarted.conclusionTemplate')
          expectNoSyntheticLabel(parsed.nationalService.display, 'restarted.nationalService.display')
          expectNoSyntheticLabel(parsed.reportTemplate, 'restarted.reportTemplate')
        }
      } finally {
        inspect.close()
      }
    } finally {
      await second.close()
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)
})
