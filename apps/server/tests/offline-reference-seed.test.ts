import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { PUBLIC_CONCEPT_VOCABULARY } from '@clinmesh/core/concept-vocabulary'
import { referenceArtifactSchema, referenceImportManifestSchema } from '@clinmesh/contracts/reference-data'
import { offlineOutpatientCase } from '../../../scripts/ci/offline-outpatient-case.ts'
import { runOfflineOutpatientSmoke } from '../../../scripts/ci/offline-outpatient-smoke.ts'
import { checkGuidelineAnchorFingerprintManifest } from '../src/guideline-anchor-fingerprints-cli.ts'
import { DiseasePackRegistry, guidelineAnchorFingerprintManifestSchema, resolveServerPackageAsset } from '../src/modules/clinical-evidence/index.ts'
import { examinationServiceBaseline } from '../src/modules/diagnostics/index.ts'
import { defaultHospitalPacksRootDir, loadHospitalPackFromDir } from '../src/modules/hospital-catalog/index.ts'
import { BUILTIN_REFERENCE_SEED_MANIFEST_PATH, GUIDELINE_ANCHOR_FINGERPRINT_MANIFEST_PATH } from '../src/runtime-asset-paths.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'

const manifestPath = resolveServerPackageAsset(BUILTIN_REFERENCE_SEED_MANIFEST_PATH)

// Prefixes and regex character classes select families of concepts. Only whole-code alternatives name catalog entries.
function literalCodesInPattern(pattern: string): string[] {
  if (!pattern.startsWith('^') || !pattern.endsWith('$')) return []
  return pattern.slice(1, -1).replace(/^\(\?:([^()]*)\)$/, '$1').split('|')
    .map(part => part.replaceAll('\\.', '.'))
    .filter(part => /^[a-z0-9][a-z0-9.-]*$/i.test(part))
}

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
  const manifest = referenceImportManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')))
  const [source] = manifest.sources
  expect(source).toBeDefined()
  const payload = readFileSync(new URL(source!.artifactPath, pathToFileURL(manifestPath)))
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
  for (const [alias, standard, loinc] of [['1500904A', '1100301A', '4548-4'], ['1700303A', '2000404A', '13457-7']]) {
    expect(artifact.concepts.some(concept => concept.code === alias)).toBe(false)
    const concept = artifact.concepts.find(item => item.code === standard)
    expect(artifact.laboratoryDefinitions.find(item => item.conceptId === concept?.id)).toMatchObject({
      kind: 'laboratory-cn-test',
      alternateCodings: expect.arrayContaining([
        expect.objectContaining({ code: alias, system: 'urn:clinmesh:cn-local' }),
        expect.objectContaining({ code: loinc, system: 'http://loinc.org' }),
      ]),
    })
  }

  const { diagnosis, laboratory, medication } = offlineOutpatientCase
  const requiredDiagnoses = new Set([diagnosis.code])
  // FT4 is part of the thyroid baseline even when the current official packs do not order it.
  const requiredLaboratories = new Set([laboratory.referenceCode, '1201004A'])
  const requiredServices = new Set(examinationServiceBaseline.map(item => item.code))
  const requiredMedications = new Set([medication.referenceCode])
  const requiredClinicalCodes = new Set<string>()

  const hospitalPacksRoot = defaultHospitalPacksRootDir()
  const hospitalPacks = readdirSync(hospitalPacksRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => loadHospitalPackFromDir(join(hospitalPacksRoot, entry.name)))
  expect(hospitalPacks.length).toBeGreaterThan(0)
  const procedureCodes = new Set<string>()
  const medicationConceptCodes = new Set<string>()
  for (const { catalog, standardMedications } of hospitalPacks) {
    for (const item of catalog.diagnoses) requiredDiagnoses.add(item.code)
    for (const item of catalog.services) requiredServices.add(item.nationalServiceCode)
    for (const item of catalog.baselineMedications) {
      requiredMedications.add(item.referenceProductCode)
      medicationConceptCodes.add(item.drugConcept.code)
      for (const code of item.workflow.allowedDiagnosisCodes) requiredDiagnoses.add(code)
    }
    for (const item of standardMedications) medicationConceptCodes.add(item.drugConcept.code)
    for (const item of catalog.standardMedications.definitions) {
      if (item.product !== undefined) requiredMedications.add(item.product.code)
    }
    for (const item of Object.values(catalog.standardMedications.pciOverrides)) requiredMedications.add(item.product.code)
    for (const item of catalog.inpatientSurgery.procedures) procedureCodes.add(item.code)
  }

  const packs = new DiseasePackRegistry().listEffective().map(({ pack }) => pack)
  expect(packs.map(pack => pack.manifest.id).toSorted()).toEqual([
    'coronary-cad', 'familial-hypercholesterolemia', 't2dm-renal-care',
  ])
  const vocabularies = [PUBLIC_CONCEPT_VOCABULARY, ...packs.flatMap(pack => pack.conceptVocabulary ?? [])]
  const vocabularyNodes = vocabularies.flatMap(vocabulary => vocabulary.nodes)
  const vocabularyCodes = new Set(vocabularyNodes.map(node => node.code))
  // Encounter context is synthesized by the fact ledger. It has no catalog definition.
  const factCodes = new Set(['inpatient-encounter-context', 'outpatient-encounter-context',
    ...packs.flatMap(pack => pack.questionnaireItems?.map(item => item.code) ?? []),
  ])
  for (const pack of packs) {
    for (const protocol of pack.followUpProtocols ?? []) {
      for (const item of protocol.candidateTimepoints.flatMap(point => point.collectionItems)) {
        if (item.kind === 'symptom-question' || item.kind === 'medication-adherence') factCodes.add(item.conceptCode)
      }
      for (const derived of protocol.derivedInputs) factCodes.add(derived.outputConceptCode)
    }
    for (const declaration of pack.safetyDeclarations ?? []) {
      if (declaration.kind === 'numeric-target') factCodes.add(declaration.conceptCode)
    }
  }
  for (const vocabulary of vocabularies) {
    for (const node of vocabulary.nodes) {
      if (node.domain === 'procedure') for (const synonym of node.synonyms) factCodes.add(synonym)
    }
  }
  for (const vocabulary of vocabularies) {
    for (const mapping of vocabulary.mappings) {
      // Only non-catalog fact aliases are already covered by their owning vocabulary.
      if (['http://loinc.org', 'urn:clinmesh:phenotype'].includes(mapping.sourceSystem)
        && vocabularyCodes.has(mapping.targetConceptCode)) factCodes.add(mapping.sourceCode)
    }
  }

  function collect(value: unknown): void {
    if (Array.isArray(value)) {
      value.forEach(collect)
      return
    }
    if (value === null || typeof value !== 'object') return
    const category = 'category' in value ? value.category : undefined
    const orderKind = 'orderKind' in value ? value.orderKind : undefined
    const categoryCodes = category === 'diagnosis' ? requiredDiagnoses
      : category === 'laboratory' ? requiredLaboratories
      : category === 'examination' ? requiredServices
      : requiredClinicalCodes
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === 'string') {
        if (key === 'code' && category !== undefined) categoryCodes.add(item)
        if (key === 'itemCode' || key === 'conceptCode') categoryCodes.add(item)
        if (key === 'referenceCode') requiredLaboratories.add(item)
        if (key === 'examCode' || key === 'serviceId') requiredServices.add(item)
        if (key === 'medicationKey') requiredMedications.add(`CM-NHSA-PRODUCT-${item.toUpperCase()}`)
        if (key === 'itemCodePattern') {
          const orderCodes = orderKind === 'examination' || orderKind === 'imaging' ? requiredServices : categoryCodes
          for (const code of literalCodesInPattern(item)) orderCodes.add(code)
        }
      }
      if (Array.isArray(item)) {
        const sink = ['itemCodes', 'alternateItemCodes', 'conceptCodes'].includes(key) ? categoryCodes
          : key === 'targetConditionCodes' ? requiredDiagnoses
          : ['associatedConceptCodes', 'requiredItemCodes', 'requiredTestCodes', 'relevantItemCodes',
            'questionnaireItemCodes', 'applicableProcedureCodes', 'expectedUnnecessaryOrderCodes'].includes(key)
            ? requiredClinicalCodes : undefined
        if (sink !== undefined) {
          for (const entry of item) {
            if (typeof entry === 'string') for (const code of entry.split('|')) sink.add(code)
          }
        }
      }
      collect(item)
    }
  }
  for (const pack of packs) {
    collect(pack)
    for (const { sourceCode, targetConceptCode } of pack.conceptVocabulary?.mappings ?? []) {
      requiredClinicalCodes.add(sourceCode)
      requiredClinicalCodes.add(targetConceptCode)
    }
  }
  const clinicalCodes = new Set([
    ...diagnosisCodes, ...laboratoryCodes, ...serviceCodes, ...drugCodes,
    ...procedureCodes, ...factCodes, ...vocabularyCodes, ...medicationConceptCodes,
  ])
  const diagnosisConceptCodes = new Set(vocabularyNodes.filter(node => node.domain === 'diagnosis').map(node => node.code))
  const laboratoryConceptCodes = new Set(vocabularyNodes.filter(node => node.domain === 'laboratory').map(node => node.code))
  expect([...requiredClinicalCodes].filter(code => !clinicalCodes.has(code))).toEqual([])
  expect([...requiredLaboratories].filter(code => !laboratoryCodes.has(code) && !laboratoryConceptCodes.has(code))).toEqual([])
  expect([...requiredDiagnoses].filter(code => !diagnosisCodes.has(code) && !diagnosisConceptCodes.has(code))).toEqual([])
  expect([...requiredServices].filter(code => !serviceCodes.has(code))).toEqual([])
  expect([...requiredMedications].filter(code => !drugCodes.has(code))).toEqual([])
})

it('matches every checked-in fingerprint to the official artifacts and the locked sources', () => {
  expect(checkGuidelineAnchorFingerprintManifest()).toBeGreaterThan(0)
})

it('identifies the owning claim and mismatched fingerprint field with a regeneration command', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-fingerprint-check-'))
  try {
    const path = join(directory, 'fingerprints.json')
    const manifest = guidelineAnchorFingerprintManifestSchema.parse(JSON.parse(readFileSync(
      resolveServerPackageAsset(GUIDELINE_ANCHOR_FINGERPRINT_MANIFEST_PATH), 'utf8',
    )))
    const fingerprint = manifest.anchors.find(item => item.sourceId === 'coronary-20-2021')
    expect(fingerprint).toBeDefined()
    fingerprint!.packContentHash = '0'.repeat(64)
    await writeFile(path, JSON.stringify(manifest))
    expect(() => checkGuidelineAnchorFingerprintManifest(path)).toThrow(
      /coronary-cad .*主张 coronary-claim-contrast-egfr-limit.*packContentHash[\s\S]+guidelines:anchors --database/,
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
