import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { referenceArtifactSchema, referenceImportManifestSchema } from '@clinmesh/contracts/reference-data'
import { offlineOutpatientCase } from '../../../scripts/ci/offline-outpatient-case.ts'
import { runOfflineOutpatientSmoke } from '../../../scripts/ci/offline-outpatient-smoke.ts'
import { checkGuidelineAnchorFingerprintManifest } from '../src/guideline-anchor-fingerprints-cli.ts'
import { DiseasePackRegistry } from '../src/modules/clinical-evidence/index.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'

const manifests = resolve(import.meta.dirname, '../../../data/manifests')

it('runs the CI journey against the sandbox HTTP application with neither offline library installed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-offline-seed-'))
  const password = 'Synthetic-offline-reference-seed!'
  const origin = 'http://localhost'
  try {
    const runtime = await createClinMeshRuntime({
      authBaseUrl: origin,
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'operational.sqlite'),
      demoPassword: password,
      isDevelopmentMode: true,
      migrationMode: 'apply',
      trustedOrigins: [origin],
      autoDispatchIntervalMs: 50,
      activeReferenceReleaseId: 'locked-full-reference',
      guidelineDatabasePath: join(directory, 'absent-guideline.sqlite'),
      dataGovernance: { runtimeDataDir: directory },
    })
    try {
      await runOfflineOutpatientSmoke(origin, password, async (input, init) => runtime.app.request(input, init))
    } finally {
      await runtime.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 45_000)

it('pins the reference payload and covers explicitly orderable codes from official packs and the smoke fixture', () => {
  const manifest = referenceImportManifestSchema.parse(JSON.parse(readFileSync(join(manifests, 'preview-reference-seed.manifest.json'), 'utf8')))
  const [source] = manifest.sources
  expect(source).toBeDefined()
  const payload = readFileSync(join(manifests, source!.artifactPath))
  expect(createHash('sha256').update(payload).digest('hex')).toBe(source!.checksum)
  const artifact = referenceArtifactSchema.parse(JSON.parse(payload.toString()))
  expect(artifact.concepts.length).toBeLessThan(150)
  const diagnosisCodes = new Set(artifact.concepts.filter(concept => concept.domain === 'diagnosis').map(concept => concept.code))
  const laboratoryCodes = new Set(artifact.concepts.filter(concept => concept.domain === 'laboratory').map(concept => concept.code))
  const serviceCodes = new Set(artifact.services.map(service => service.code))
  const drugCodes = new Set(artifact.medicationProducts.map(medication => medication.code))
  for (const definition of artifact.laboratoryDefinitions) {
    expect(artifact.laboratorySpecimens.some(specimen => specimen.conceptId === definition.conceptId)).toBe(true)
    if (definition.kind === 'laboratory-cn-test') {
      for (const coding of definition.alternateCodings) laboratoryCodes.add(coding.code)
      if (definition.unit !== undefined) {
        expect(artifact.laboratoryUnits).toContainEqual(expect.objectContaining({
          conceptId: definition.conceptId, code: definition.unit.code,
        }))
      }
    }
    if (definition.kind === 'laboratory-cn-panel') {
      expect(artifact.laboratoryPanelMembers.some(member => member.panelConceptId === definition.conceptId)).toBe(true)
    }
  }
  const { diagnosis, laboratory, medication } = offlineOutpatientCase
  const requiredDiagnoses = new Set([diagnosis.code, 'E04.100', 'E78.01'])
  const requiredLaboratories = new Set([laboratory.referenceCode, '1200604A', '1201004A'])
  const requiredServices = new Set(['CM-NHC-SERVICE-CBC', 'US-THYROID-NECK'])
  const requiredMedications = new Set([medication.referenceCode, 'XA10BHL343A001010100638'])
  const registry = new DiseasePackRegistry()
  expect(registry.listEffective().map(({ pack }) => pack.manifest.id).toSorted()).toEqual([
    'coronary-cad', 'familial-hypercholesterolemia', 't2dm-renal-care',
  ])
  function collect(value: unknown): void {
    if (Array.isArray(value)) {
      value.forEach(collect)
      return
    }
    if (value === null || typeof value !== 'object') return
    for (const [key, item] of Object.entries(value)) {
      if (value !== null && 'category' in value && value.category === 'laboratory') {
        if (key === 'itemCode' && typeof item === 'string') requiredLaboratories.add(item)
        if (key === 'itemCodes' || key === 'alternateItemCodes') {
          if (Array.isArray(item)) for (const code of item) if (typeof code === 'string') requiredLaboratories.add(code)
        }
      }
      if ((key === 'requiredItemCodes' || key === 'requiredTestCodes') && Array.isArray(item)) {
        for (const group of item) {
          if (typeof group !== 'string') continue
          for (const code of group.split('|')) {
            if (code === '11524-6' || code === 'examination-ecg-12-lead') requiredServices.add(code)
            else requiredLaboratories.add(code)
          }
        }
      }
      if (key === 'referenceCode' && typeof item === 'string') requiredLaboratories.add(item)
      if ((key === 'examCode' || key === 'serviceId') && typeof item === 'string') requiredServices.add(item)
      if (key === 'medicationKey' && typeof item === 'string') requiredMedications.add(`CM-NHSA-PRODUCT-${item.toUpperCase()}`)
      if (key === 'targetConditionCodes' && Array.isArray(item)) {
        for (const code of item) if (typeof code === 'string') requiredDiagnoses.add(code)
      }
      collect(item)
    }
  }
  for (const { pack } of registry.listEffective()) {
    for (const workup of pack.recognitionCard?.suggestedWorkupItems ?? []) {
      for (const code of workup.itemCodes) {
        // 事实词汇别名指向检验项目的结果，实体仍由项目编码表达。
        if (code !== 'fh-genetic-variant') requiredLaboratories.add(code)
      }
    }
    collect(pack)
  }
  expect([...requiredLaboratories].filter(code => !laboratoryCodes.has(code))).toEqual([])
  expect([...requiredDiagnoses].filter(code => !diagnosisCodes.has(code))).toEqual([])
  expect([...requiredServices].filter(code => !serviceCodes.has(code))).toEqual([])
  expect([...requiredMedications].filter(code => !drugCodes.has(code))).toEqual([])
})

it('matches every checked-in fingerprint to the official artifacts and the locked sources', () => {
  expect(checkGuidelineAnchorFingerprintManifest()).toBeGreaterThan(0)
})
