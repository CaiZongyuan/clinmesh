import { createHash, randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apiErrorSchema } from '@clinmesh/contracts/his'
import { afterEach, describe, expect, it } from 'vitest'
import { GuidelinePdfStore } from '../src/infrastructure/guidelines/guideline-pdf-store.ts'
import { GuidelineCorpus } from '../src/infrastructure/sqlite/guideline-corpus.ts'
import { AuditQuery } from '../src/kernel/index.ts'
import {
  attachGuidelinePdfAvailability,
  extractGuidelinePageNumber,
  readGuidelineTopicSource,
} from '../src/modules/cds/application/guideline-topic-service.ts'
import type { CdsDiseasePackRegistryPort } from '../src/modules/cds/ports.ts'
import { syntheticGuidelinePdf } from './fixtures/synthetic-guideline-pdf.ts'
import {
  createClinMeshRuntimeWithTestRoleClient as createClinMeshRuntime,
} from './fixtures/request-role.ts'
import {
  QueuePersonaProvider,
  StubSyntheaProvider,
  commandHeaders,
  createTriagedCase,
  signIn,
} from './fixtures/outpatient-workflow-http-helpers.ts'

const ORIGIN = 'http://localhost'
const PASSWORD = 'Test-guideline-pdf-1109-Aa1!'

const roots: string[] = []
const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) {
    await runtime.close()
  }
  for (const root of roots.splice(0)) {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch { /* ignore transient Windows handle release */ }
  }
})

function sha256(bytes: Uint8Array | Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function bootWithGuidelinePdf(options?: {
  tamperPdf?: boolean
  omitPdf?: boolean
  useReleaseManifest?: boolean
}) {
  const dir = mkdtempSync(join(tmpdir(), 'clinmesh-1109-'))
  roots.push(dir)
  const pdfBytes = syntheticGuidelinePdf([
    ['Page 1 synthetic guideline cover'],
    ['Page 2 synthetic guideline intro'],
    ['Page 3 ACS recommendation: early aspirin therapy Class I Level A'],
  ])
  const pdfHash = sha256(pdfBytes)
  const pediatricPdfBytes = syntheticGuidelinePdf([
    ['Page 1 synthetic pediatric guideline only'],
  ])
  const pediatricPdfHash = sha256(pediatricPdfBytes)
  const textContent = 'Plain text guideline source without PDF binary'
  const textHash = sha256(textContent)

  const guidelineDbPath = join(dir, 'clinmesh-guidelines.sqlite')
  const pdfRoot = join(dir, 'guidelines')
  mkdirSync(join(pdfRoot, 'cache'), { recursive: true })
  writeFileSync(join(pdfRoot, 'cache', `${pediatricPdfHash}.pdf`), Buffer.from(pediatricPdfBytes))

  if (!options?.omitPdf) {
    if (options?.useReleaseManifest) {
      const releaseDir = join(pdfRoot, 'b'.repeat(64))
      mkdirSync(join(releaseDir, 'originals'), { recursive: true })
      const originalBytes = options?.tamperPdf
        ? Buffer.concat([Buffer.from(pdfBytes), Buffer.from('\n%tampered')])
        : Buffer.from(pdfBytes)
      writeFileSync(join(releaseDir, 'originals', 'acs-2024.pdf'), originalBytes)
      writeFileSync(join(releaseDir, 'manifest.json'), JSON.stringify({
        schemaVersion: 1,
        packageId: 'synthetic-pkg',
        releaseId: '2026.1',
        sources: [{
          source: { id: 'synthetic-acs-pdf', format: 'pdf', sha256: pdfHash },
          original: { path: 'originals/acs-2024.pdf', sha256: pdfHash, sizeBytes: pdfBytes.byteLength },
        }],
      }))
    } else {
      const writtenBytes = options?.tamperPdf
        ? Buffer.concat([Buffer.from(pdfBytes), Buffer.from('\n%tampered')])
        : Buffer.from(pdfBytes)
      writeFileSync(join(pdfRoot, 'cache', `${pdfHash}.pdf`), writtenBytes)
    }
  }

  const corpus = new GuidelineCorpus({ databasePath: guidelineDbPath })
  try {
    corpus.importDocuments([
      {
        source: {
          id: 'synthetic-acs-pdf',
          title: '合成急性冠脉综合征临床指南',
          publisher: '合成医学会',
          documentType: 'guideline',
          version: '2026',
          url: 'https://example.org/guidelines/synthetic-acs-2026.pdf',
          scope: '成人急性冠脉综合征',
          format: 'pdf',
          sha256: pdfHash,
          status: 'active',
          population: 'adult',
          specialty: 'cardiology',
          license: { id: 'CC0-1.0', url: 'https://example.org/license', usage: 'open' },
          topics: [{ terms: ['急性冠脉综合征', 'ACS'], diagnosisQueries: ['急性冠脉综合征'] }],
        },
        passages: [{
          locator: 'PDF 物理第 3 页；提取文本第 1–2 行',
          text: '建议无禁忌证的急性冠脉综合征患者尽早接受阿司匹林抗血小板治疗（I 类推荐，A 级证据）。',
        }],
      },
      {
        source: {
          id: 'synthetic-pediatric-pdf',
          title: '合成儿科专属指南',
          publisher: '合成儿科学会',
          documentType: 'guideline',
          version: '2026',
          url: 'https://example.org/guidelines/synthetic-pediatric-2026.pdf',
          scope: '儿童专属指南',
          format: 'pdf',
          sha256: pediatricPdfHash,
          status: 'active',
          population: 'pediatric',
          specialty: 'pediatrics',
          license: { id: 'CC0-1.0', url: 'https://example.org/license', usage: 'open' },
          topics: [{ terms: ['儿科'], diagnosisQueries: ['儿科'] }],
        },
        passages: [{
          locator: 'PDF 物理第 1 页；提取文本第 1–1 行',
          text: '仅适用于 18 岁以下儿童患者。',
        }],
      },
      {
        source: {
          id: 'synthetic-text-only',
          title: '纯文本参考规范',
          publisher: '合成医学会',
          documentType: 'guideline',
          version: '2026',
          url: 'https://example.org/guidelines/synthetic-text-2026.txt',
          scope: '成人门诊',
          format: 'text',
          sha256: textHash,
          status: 'active',
          population: 'adult',
          specialty: 'cardiology',
          license: { id: 'CC0-1.0', url: 'https://example.org/license', usage: 'open' },
          topics: [{ terms: ['胸痛'], diagnosisQueries: ['胸痛'] }],
        },
        passages: [{
          locator: '原文第 1–2 行',
          text: '胸痛患者应及时完成心电图评估。',
        }],
      },
    ])
  } finally {
    corpus.close()
  }

  const runtime = await createClinMeshRuntime({
    databasePath: join(dir, 'main.sqlite'),
    guidelineDatabasePath: guidelineDbPath,
    guidelinePdfRoots: [pdfRoot],
    migrationMode: 'apply',
    authBaseUrl: ORIGIN,
    trustedOrigins: [ORIGIN],
    demoPassword: PASSWORD,
    authSecret: 'test-auth-secret-1109-with-at-least-32-chars',
    cursorSecret: 'test-cursor-secret-1109-with-at-least-32-chars',
    chatCompletionsProvider: new QueuePersonaProvider(),
    consultationModel: 'fake-dialogue-model',
    investigationModel: 'fake-investigation-model',
    patientPersonaModel: 'fake-persona-model',
    syntheaProvider: new StubSyntheaProvider(),
  })
  runtimes.push(runtime)
  return { dir, guidelineDbPath, pdfBytes, pdfHash, pdfRoot, runtime }
}

async function createStartedDoctorCase(runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>) {
  const triaged = await createTriagedCase(runtime, PASSWORD)
  const startRes = await runtime.app.request(
    `/api/his/v1/encounters/${triaged.registration.encounterId}/actions/start-first-visit`,
    {
      method: 'POST',
      headers: commandHeaders(triaged.doctorCookie),
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${triaged.registration.encounterId}`]: '2',
          [`Task/${triaged.triage.doctorTaskId}`]: '1',
        },
        input: {},
      }),
    },
  )
  expect(startRes.status).toBe(200)
  return triaged
}

describe('GET /api/his/v1/doctor/cases/:caseId/guideline-sources/:sourceId/pdf', { timeout: 30_000 }, () => {
  it('serves verified PDF bytes with no-store/nosniff headers and audit record for the responsible outpatient doctor', async () => {
    const { pdfBytes, runtime } = await bootWithGuidelinePdf()
    const { caseId, doctorCookie } = await createStartedDoctorCase(runtime)

    const response = await runtime.app.request(
      `/api/his/v1/doctor/cases/${caseId}/guideline-sources/synthetic-acs-pdf/pdf`,
      { headers: { cookie: doctorCookie } },
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/pdf')
    expect(response.headers.get('content-disposition')).toBe('inline')
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')

    const body = new Uint8Array(await response.arrayBuffer())
    expect(Buffer.from(body.subarray(0, 5)).toString('ascii')).toBe('%PDF-')
    expect(Buffer.compare(Buffer.from(body), Buffer.from(pdfBytes))).toBe(0)

    const auditEvents = new AuditQuery(runtime.database).list({
      epoch: 'epoch-1',
      workspaceId: 'workspace-demo',
    })
    const pdfAudit = auditEvents.find(event => event.operation === 'doctor.case.guideline-source.pdf.read')
    expect(pdfAudit).toBeDefined()
    expect(pdfAudit?.outcome).toBe('success')
    expect(JSON.stringify(pdfAudit)).not.toContain('%PDF-')
  })

  it('serves verified PDF bytes from an unpacked Guideline Release manifest layout', async () => {
    const { pdfBytes, runtime } = await bootWithGuidelinePdf({ useReleaseManifest: true })
    const { caseId, doctorCookie } = await createStartedDoctorCase(runtime)

    const response = await runtime.app.request(
      `/api/his/v1/doctor/cases/${caseId}/guideline-sources/synthetic-acs-pdf/pdf`,
      { headers: { cookie: doctorCookie } },
    )
    expect(response.status).toBe(200)
    const body = new Uint8Array(await response.arrayBuffer())
    expect(Buffer.compare(Buffer.from(body), Buffer.from(pdfBytes))).toBe(0)
  })

  it('rejects non-responsible staff roles and agent bearer tokens with 403 ROLE_NOT_ALLOWED', async () => {
    const { runtime } = await bootWithGuidelinePdf()
    const { caseId, registrarCookie } = await createStartedDoctorCase(runtime)

    // Non-doctor role (registrar)
    const registrarRes = await runtime.app.request(
      `/api/his/v1/doctor/cases/${caseId}/guideline-sources/synthetic-acs-pdf/pdf`,
      { headers: { cookie: registrarCookie } },
    )
    expect(registrarRes.status).toBe(403)
    expect(apiErrorSchema.parse(await registrarRes.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // Agent bearer token (even with doctor.case.guideline-topics.read grant)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', PASSWORD)
    const adminHeaders = new Headers({
      cookie: adminCookie,
      origin: ORIGIN,
      'x-clinmesh-practitioner-role': 'practitioner-role-administrator',
    })
    const agentClient = await runtime.identity.createAgentClient(
      adminHeaders,
      { name: `pdf-guard-agent-${randomUUID().slice(0, 8)}` },
      randomUUID(),
    )
    const grant = await runtime.identity.createAgentGrant(
      adminHeaders,
      {
        agentClientId: agentClient.agentClientId,
        operationIds: ['doctor.case.guideline-topics.read'],
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        purpose: 'assist',
        ttlSeconds: 3600,
      },
      randomUUID(),
    )
    const agentRes = await runtime.app.request(
      `/api/his/v1/doctor/cases/${caseId}/guideline-sources/synthetic-acs-pdf/pdf`,
      { headers: { authorization: `Bearer ${grant.token}` } },
    )
    expect(agentRes.status).toBe(403)
    expect(apiErrorSchema.parse(await agentRes.json()).error.code).toBe('ROLE_NOT_ALLOWED')
  })

  it('fails closed with 404 without leaking local paths on tampered SHA-256, missing PDF, text-only source, or traversal', async () => {
    const { dir, runtime } = await bootWithGuidelinePdf({ tamperPdf: true })
    const { caseId, doctorCookie } = await createStartedDoctorCase(runtime)

    for (const sourceId of [
      'synthetic-acs-pdf', // SHA-256 tampered
      'synthetic-text-only', // text format, not PDF
      'nonexistent-source', // missing from corpus
      '..%2Fmain.sqlite', // encoded path traversal
    ]) {
      const response = await runtime.app.request(
        `/api/his/v1/doctor/cases/${caseId}/guideline-sources/${sourceId}/pdf`,
        { headers: { cookie: doctorCookie } },
      )
      expect(response.status, sourceId).toBe(404)
      const bodyText = await response.text()
      expect(bodyText, sourceId).not.toContain(dir)
      expect(bodyText, sourceId).not.toContain('clinmesh-1109-')
    }
  })

  it('enforces patient population isolation by rejecting pediatric-only PDFs for adult outpatient cases with 404', async () => {
    const { dir, runtime } = await bootWithGuidelinePdf()
    const { caseId, doctorCookie } = await createStartedDoctorCase(runtime)

    // Adult outpatient case cannot download a pediatric-only guideline PDF
    const pediatricRes = await runtime.app.request(
      `/api/his/v1/doctor/cases/${caseId}/guideline-sources/synthetic-pediatric-pdf/pdf`,
      { headers: { cookie: doctorCookie } },
    )
    expect(pediatricRes.status).toBe(404)
    const bodyText = await pediatricRes.text()
    expect(bodyText).not.toContain(dir)
  })

  it('rejects symlinked and hard-linked PDFs, avoids candidate shadowing, and accurately populates pdfAvailable and pageNumber', async () => {
    const { dir, guidelineDbPath, pdfBytes, pdfHash, pdfRoot } = await bootWithGuidelinePdf({ omitPdf: true })
    const outsidePath = join(dir, 'outside.pdf')
    writeFileSync(outsidePath, pdfBytes)
    const symlinkTarget = join(pdfRoot, 'cache', `${pdfHash}.pdf`)

    let symlinkCreated = false
    try {
      symlinkSync(outsidePath, symlinkTarget)
      symlinkCreated = true
    } catch {
      // Windows environments without Developer Mode / SeCreateSymbolicLinkPrivilege skip OS symlink creation
    }

    const store = new GuidelinePdfStore({ roots: [pdfRoot] })
    if (symlinkCreated) {
      expect(await store.hasPdf('synthetic-acs-pdf', pdfHash)).toBe(false)
      expect(await store.readPdf('synthetic-acs-pdf', pdfHash)).toBeUndefined()
      rmSync(symlinkTarget, { force: true })
    }

    // Hard-linked file (nlink > 1) must be rejected
    let hardlinkCreated = false
    try {
      linkSync(outsidePath, symlinkTarget)
      hardlinkCreated = true
    } catch {
      // Cross-device or restricted FS
    }
    if (hardlinkCreated) {
      expect(await store.hasPdf('synthetic-acs-pdf', pdfHash)).toBe(false)
      expect(await store.readPdf('synthetic-acs-pdf', pdfHash)).toBeUndefined()
      rmSync(symlinkTarget, { force: true })
    }

    // Corrupted earlier candidate (<root>/<sha256>.pdf) must NOT shadow a valid later candidate (<root>/cache/<sha256>.pdf)
    writeFileSync(join(pdfRoot, `${pdfHash}.pdf`), Buffer.from('%PDF-1.7\ncorrupted'))
    writeFileSync(symlinkTarget, pdfBytes)
    expect(await store.hasPdf('synthetic-acs-pdf', pdfHash)).toBe(true)
    const recovered = await store.readPdf('synthetic-acs-pdf', pdfHash)
    expect(recovered).toBeDefined()
    expect(Buffer.compare(Buffer.from(recovered!), Buffer.from(pdfBytes))).toBe(0)
    rmSync(join(pdfRoot, `${pdfHash}.pdf`), { force: true })
    rmSync(symlinkTarget, { force: true })

    // Missing PDF -> pdfAvailable=false, pageNumber=3 extracted from locator
    const corpus = new GuidelineCorpus({ databasePath: guidelineDbPath, readOnly: true })
    try {
      const mockRegistry: CdsDiseasePackRegistryPort = {
        listEffective: () => [{
          pack: {
            manifest: { id: 'test-pack', version: '1.0.0', titleZh: '测试专病包', formatVersion: 2 },
            guidelineTopics: [{
              id: 'synthetic-acs-topic',
              specialty: 'cardiology',
              titleEn: 'Synthetic ACS Topic',
              titleZh: '合成 ACS 专题',
              version: '2026',
              navigation: '合成导航',
              limitations: ['仅作测试用途'],
              conclusionKinds: ['diagnosis', 'investigation', 'medication'],
              generationRule: 'synthetic-rule',
              matchTerms: ['ACS'],
              references: [{
                sourceId: 'synthetic-acs-pdf',
                title: '合成急性冠脉综合征临床指南',
                version: '2026',
                sha256: pdfHash,
                page: 3,
                fragments: ['阿司匹林抗血小板治疗'],
              }],
            }],
          },
        } as unknown as ReturnType<CdsDiseasePackRegistryPort['listEffective']>[number]],
      }

      const sourceRead = readGuidelineTopicSource('synthetic-acs-topic', corpus, {
        population: 'adult',
        registry: mockRegistry,
      })
      expect(sourceRead.sourceStatus).toBe('available')
      expect(sourceRead.guidelines).toHaveLength(1)
      expect(sourceRead.guidelines[0]?.pdfAvailable).toBe(false)
      expect(sourceRead.guidelines[0]?.pageNumber).toBe(3)
      expect(sourceRead.guidelines[0]?.sourceId).toBe('synthetic-acs-pdf')

      const baseBundle = {
        encounterId: 'enc-1',
        evaluatedAt: '2026-12-24T08:00:00+08:00',
        items: [{
          degradedReason: null,
          guidelines: sourceRead.guidelines,
          limitations: ['仅作测试用途'],
          missingPatientInputs: [],
          missingSources: [],
          navigation: '合成导航',
          patientIndicators: [],
          population: 'adult' as const,
          status: 'available' as const,
          topic: {
            fingerprint: 'a'.repeat(64),
            id: 'synthetic-acs-topic',
            specialty: 'cardiology',
            titleEn: 'Synthetic ACS Topic',
            titleZh: '合成 ACS 专题',
            version: '2026',
          },
        }],
      }

      const withoutPdf = await attachGuidelinePdfAvailability(baseBundle, store)
      expect(withoutPdf.items[0]?.guidelines[0]?.pdfAvailable).toBe(false)

      // Write valid PDF -> pdfAvailable=true
      writeFileSync(symlinkTarget, pdfBytes)
      const withPdf = await attachGuidelinePdfAvailability(baseBundle, store)
      expect(withPdf.items[0]?.guidelines[0]?.pdfAvailable).toBe(true)
      expect(withPdf.items[0]?.guidelines[0]?.pageNumber).toBe(3)
      expect(extractGuidelinePageNumber('PDF 物理第 012 页；提取文本')).toBe(12)
      expect(extractGuidelinePageNumber('无页码定位', 7)).toBe(7)
    } finally {
      corpus.close()
    }
  })
})
