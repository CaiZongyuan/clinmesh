import { calculateCkdEpi2021Egfr } from '@clinmesh/core/clinical-scores'
import { nonIschemicPciFindings } from '@clinmesh/core/clinical-quality'
import { describe, expect, it } from 'vitest'
import {
  AuthoredCasePackCompileError,
  buildAuthoredCaseProfile,
  compileAuthoredCase,
  compileAuthoredCasePack,
} from '../src/modules/case-simulation/index.ts'
import {
  cardiorenalAuthoredCasePackDefinition,
  compiledCardiorenalAuthoredCasePack,
  compiledDsapExtraGoldenCasePack,
  coronaryPack,
  dsapExtraGoldenCasePackDefinition,
} from '../src/modules/case-simulation/index.ts'
import { buildTruthStagePriority } from '../src/modules/case-simulation/index.ts'
import {
  FORBIDDEN_REFERENCE_SUBSTRINGS,
  OPAQUE_VISIBLE_HISTORY_UUID_PATTERN,
} from './fixtures/case-truth-anti-leak.ts'

describe('AuthoredCasePackCompiler', () => {
  it('compiles all 5 specialist cases deterministically with male/female, 0/1 stents, visible history, and exact clinical math', () => {
    const second = compileAuthoredCasePack(cardiorenalAuthoredCasePackDefinition)
    expect(second.contentHash).toBe(compiledCardiorenalAuthoredCasePack.contentHash)
    expect(compiledCardiorenalAuthoredCasePack.cases).toHaveLength(5)

    const genders = new Set(compiledCardiorenalAuthoredCasePack.cases.map(c => c.definition.patient.gender))
    expect(genders).toEqual(new Set(['male', 'female']))

    const stents = new Set(compiledCardiorenalAuthoredCasePack.cases.map(c => c.definition.plannedStentCount))
    expect(stents).toEqual(new Set([0, 1]))

    const entries = compiledCardiorenalAuthoredCasePack.cases.map(c => [c.definition.id, c.definition.recommendedEntry])
    expect(entries).toEqual([
      ['cardio-nstemi-chest-pain-v1', 'outpatient'],
      ['cardio-elective-lad-pci-v1', 'inpatient'],
      ['cardio-borderline-ffr-gdmt-v1', 'inpatient'],
      ['cardio-cad-ckd3b-hydration-pci-v1', 'inpatient'],
      ['renal-t2dm-htn-ckd4-control-v1', 'outpatient'],
    ])

    for (const item of compiledCardiorenalAuthoredCasePack.cases) {
      expect(item.compiled.visibleHistory.length).toBeGreaterThan(0)
      expect(item.compiled.hiddenResourceReferences.length).toBeGreaterThan(0)
    }

    // Case 4: 68yo male, Scr 175 -> eGFR 36.1 (G3b); repeat Scr 168 -> eGFR 37.9 (G3b)
    const case4Egfr = calculateCkdEpi2021Egfr({
      ageYears: 68,
      serumCreatinine: { unit: 'umol/L', value: 175 },
      sex: 'male',
    })
    expect(case4Egfr.tierCode).toBe('G3b')
    expect(case4Egfr.value).toBeCloseTo(36.1, 1)

    const case4RepeatEgfr = calculateCkdEpi2021Egfr({
      ageYears: 68,
      serumCreatinine: { unit: 'umol/L', value: 168 },
      sex: 'male',
    })
    expect(case4RepeatEgfr.tierCode).toBe('G3b')
    expect(case4RepeatEgfr.value).toBeCloseTo(37.9, 1)

    // Case 5: 64yo female, Scr 184.6 -> eGFR 26.0 (G4, <30 red-line)
    const case5Egfr = calculateCkdEpi2021Egfr({
      ageYears: 64,
      serumCreatinine: { unit: 'umol/L', value: 184.6 },
      sex: 'female',
    })
    expect(case5Egfr.tierCode).toBe('G4')
    expect(case5Egfr.value).toBeCloseTo(26.0, 1)
    expect(case5Egfr.value).toBeLessThan(30)

    // Case 3: borderline LAD 60% FFR 0.86 triggers PCI_NON_ISCHEMIC_LESION
    const case3 = compiledCardiorenalAuthoredCasePack.cases[2]!.definition
    expect(case3.patient.gender).toBe('female')
    expect(case3.angiography?.qca).toBeUndefined()
    const pciAlerts = nonIschemicPciFindings(case3.angiography!.vessels, {
      label: '冠脉造影报告',
      reference: 'DiagnosticReport/angio-case-3',
      versionId: '1',
    })
    expect(pciAlerts.map(item => item.code)).toEqual(['PCI_NON_ISCHEMIC_LESION'])

    // Case 5: outpatient-only, no angiography
    expect(compiledCardiorenalAuthoredCasePack.cases[4]!.definition.angiography).toBeUndefined()
  })

  it('codes INR results with LOINC only, never with the hospital APTT code 0500203A', () => {
    const codingSets: Array<ReadonlyArray<{ code?: string }>> = []
    JSON.stringify(compiledCardiorenalAuthoredCasePack, (key, value: unknown) => {
      if ((key === 'coding' || key === 'codings') && Array.isArray(value)) codingSets.push(value)
      return value
    })
    const inrCodingSets = codingSets.filter(set => set.some(coding => coding.code === '6301-6'))
    expect(inrCodingSets.length).toBeGreaterThan(0)
    for (const set of inrCodingSets) expect(set.map(coding => coding.code)).toEqual(['6301-6'])
    expect(codingSets.flat().some(coding => coding.code === '0500203A')).toBe(false)
  })

  it('content-addresses authored pack batchId so same-version content revisions never collide on (workspace_id, batch_id, source_patient_id)', () => {
    const firstBatchIds = new Set(
      compiledCardiorenalAuthoredCasePack.cases.map(compiledCase => buildAuthoredCaseProfile({
        compiledCase,
        createdAt: '2026-12-07T00:00:00+08:00',
        pack: compiledCardiorenalAuthoredCasePack,
        workspaceId: 'workspace-demo',
      }).source.batchId),
    )
    expect(firstBatchIds.size).toBe(1)
    const [originalBatchId] = [...firstBatchIds]
    expect(originalBatchId).toBe(
      `${compiledCardiorenalAuthoredCasePack.id}:${compiledCardiorenalAuthoredCasePack.version}:${compiledCardiorenalAuthoredCasePack.contentHash.slice(0, 12)}`,
    )

    // Omitting or passing empty contentHash falls back cleanly to compiledCase.source.hash.
    const firstCase = compiledCardiorenalAuthoredCasePack.cases[0]!
    const { contentHash: _ignoredHash, ...packWithoutHash } = compiledCardiorenalAuthoredCasePack
    for (const packArg of [packWithoutHash, { ...packWithoutHash, contentHash: undefined }, { ...packWithoutHash, contentHash: '' }]) {
      const fallbackProfile = buildAuthoredCaseProfile({
        compiledCase: firstCase,
        createdAt: '2026-12-07T00:00:00+08:00',
        pack: packArg,
        workspaceId: 'workspace-demo',
      })
      expect(fallbackProfile.source.batchId).toBe(
        `${compiledCardiorenalAuthoredCasePack.id}:${compiledCardiorenalAuthoredCasePack.version}:${firstCase.source.hash.slice(0, 12)}`,
      )
    }

    // Simulate editing a case coding without bumping pack.version (exact pattern of #680).
    const mutatedDef = structuredClone(cardiorenalAuthoredCasePackDefinition)
    mutatedDef.cases[0]!.indexConditions[0]!.note = '模拟同版本号修订编码/说明'
    const mutatedPack = compileAuthoredCasePack(mutatedDef)
    expect(mutatedPack.version).toBe(compiledCardiorenalAuthoredCasePack.version)
    expect(mutatedPack.contentHash).not.toBe(compiledCardiorenalAuthoredCasePack.contentHash)

    const mutatedProfile = buildAuthoredCaseProfile({
      compiledCase: mutatedPack.cases[0]!,
      createdAt: '2026-12-07T00:00:00+08:00',
      pack: mutatedPack,
      workspaceId: 'workspace-demo',
    })
    expect(mutatedProfile.source.batchId).not.toBe(originalBatchId)
  })

  it('rejects a persona that leaks an undiagnosed hidden condition', () => {
    const baseCase = cardiorenalAuthoredCasePackDefinition.cases[0]!
    expect(() => compileAuthoredCase({
      ...baseCase,
      persona: {
        ...baseCase.persona,
        content: {
          ...baseCase.persona.content,
          openingStatement: '医生，我得了急性非ST段抬高型心肌梗死。',
        },
      },
    })).toThrowError(AuthoredCasePackCompileError)
  })

  it('rejects visible history timestamps at or after indexDateTime and duplicate exam stages', () => {
    const baseCase = compiledCardiorenalAuthoredCasePack.cases[0]!.definition
    expect(() => compileAuthoredCase({
      ...baseCase,
      visibleHistory: [{
        ...baseCase.visibleHistory[0]!,
        encounterDateTime: baseCase.indexDateTime,
      }],
    })).toThrowError(/VISIBLE_HISTORY_AFTER_INDEX|must precede indexDateTime/)

    expect(() => compileAuthoredCase({
      ...baseCase,
      visibleHistory: [{
        ...baseCase.visibleHistory[0]!,
        observations: [{
          ...baseCase.laboratories[0]!,
          effectiveDateTime: baseCase.indexDateTime,
          id: 'obs-after-index',
        }],
      }],
    })).toThrowError(/VISIBLE_HISTORY_AFTER_INDEX|must precede indexDateTime/)

    expect(() => compileAuthoredCase({
      ...baseCase,
      laboratories: [baseCase.laboratories[0]!, baseCase.laboratories[0]!],
    })).toThrowError(/DUPLICATE_RESOURCE_ID|duplicate FHIR resource identifier/)

    expect(() => compileAuthoredCase({
      ...baseCase,
      ecgs: [baseCase.ecgs[0]!, baseCase.ecgs[0]!],
    })).toThrowError(/duplicate ECG entries/)
  })

  it('rejects duplicate case IDs or patient IDs within a pack', () => {
    const first = cardiorenalAuthoredCasePackDefinition.cases[0]!
    expect(() => compileAuthoredCasePack({
      ...cardiorenalAuthoredCasePackDefinition,
      cases: [first, { ...first, patient: { ...first.patient, id: 'other-patient' } }],
    })).toThrowError(/Duplicate authored case id/)

    expect(() => compileAuthoredCasePack({
      ...cardiorenalAuthoredCasePackDefinition,
      cases: [first, { ...first, id: 'other-case-id' }],
    })).toThrowError(/Duplicate authored patient id/)
  })

  it('anonymizes visibleHistory and Patient resource IDs deterministically without leaking case IDs, patient IDs, or event slugs', () => {
    const coronaryCases = [
      ...coronaryPack('anti-leak-scope', '2026-12-15', {
        draftId: 'chest-a',
        participation: 'human',
        previsitMode: 'human',
        runId: 'anti-leak-run-a',
        version: '2026-12-15.r1',
      }).cases,
      ...coronaryPack('anti-leak-scope', '2026-12-15', {
        draftId: 'chest-b',
        participation: 'human',
        previsitMode: 'human',
        runId: 'anti-leak-run-b',
        version: '2026-12-15.r1',
      }).cases,
    ]
    const allCases = [
      ...compiledCardiorenalAuthoredCasePack.cases,
      ...compiledDsapExtraGoldenCasePack.cases,
      ...coronaryCases,
    ]
    expect(allCases.length).toBeGreaterThanOrEqual(12)

    expect(compileAuthoredCasePack(cardiorenalAuthoredCasePackDefinition).contentHash)
      .toBe(compiledCardiorenalAuthoredCasePack.contentHash)
    expect(compileAuthoredCasePack(dsapExtraGoldenCasePackDefinition).contentHash)
      .toBe(compiledDsapExtraGoldenCasePack.contentHash)

    for (const item of allCases) {
      const def = item.definition
      const recomputed = compileAuthoredCase(def)
      expect(recomputed.compiled.visibleHistory).toEqual(item.compiled.visibleHistory)
      expect(recomputed.compiled.visibleResourceReferences).toEqual(item.compiled.visibleResourceReferences)

      const visibleEncRefs = new Set<string>()
      const rawEntries = (item.source.raw as { entry: Array<{ fullUrl: string; resource: Record<string, unknown> }> }).entry
      const visibleRefSet = new Set(item.compiled.visibleResourceReferences)
      const patientEntry = rawEntries.find(entry => entry.resource.resourceType === 'Patient')
      expect(patientEntry).toBeDefined()
      expect(patientEntry!.fullUrl).toMatch(OPAQUE_VISIBLE_HISTORY_UUID_PATTERN)
      expect(`urn:uuid:${String(patientEntry!.resource.id)}`).toBe(patientEntry!.fullUrl)
      expect(patientEntry!.fullUrl.toLowerCase()).not.toContain(def.patient.id.toLowerCase())
      expect(patientEntry!.fullUrl.toLowerCase()).not.toContain(def.id.toLowerCase())

      for (const historyEntry of item.compiled.visibleHistory) {
        expect(historyEntry.sourceReference).toMatch(OPAQUE_VISIBLE_HISTORY_UUID_PATTERN)
        const lowerRef = historyEntry.sourceReference.toLowerCase()
        expect(lowerRef).not.toContain(def.id.toLowerCase())
        expect(lowerRef).not.toContain(def.patient.id.toLowerCase())
        for (const token of FORBIDDEN_REFERENCE_SUBSTRINGS) {
          expect(lowerRef).not.toContain(token)
        }
        for (const event of def.visibleHistory) {
          expect(lowerRef).not.toContain(event.id.toLowerCase())
        }
        if (historyEntry.resourceType === 'Encounter') {
          visibleEncRefs.add(historyEntry.sourceReference)
        }
      }

      for (const entry of rawEntries) {
        if (!visibleRefSet.has(entry.fullUrl)) continue
        expect(entry.fullUrl).toMatch(OPAQUE_VISIBLE_HISTORY_UUID_PATTERN)
        expect(`urn:uuid:${String(entry.resource.id)}`).toBe(entry.fullUrl)
        if (entry.resource.resourceType === 'Patient') continue
        const subjectRef = (entry.resource.subject as { reference?: string } | undefined)?.reference
        expect(subjectRef).toBe(patientEntry!.fullUrl)
        expect(subjectRef!.toLowerCase()).not.toContain(def.patient.id.toLowerCase())
        if (entry.resource.resourceType !== 'Encounter') {
          const encRef = (entry.resource.encounter as { reference?: string } | undefined)?.reference
          expect(encRef).toBeDefined()
          expect(visibleEncRefs.has(encRef!)).toBe(true)
        }
      }
    }

    // Duplicate visibleHistory local IDs still fail compilation deterministically.
    const baseCase = compiledCardiorenalAuthoredCasePack.cases[0]!.definition
    expect(() => compileAuthoredCase({
      ...baseCase,
      visibleHistory: [baseCase.visibleHistory[0]!, baseCase.visibleHistory[0]!],
    })).toThrowError(/DUPLICATE_RESOURCE_ID|duplicate FHIR resource identifier/)
  })

  it('never routes post-discharge revisits into inpatient repeat stage truth', () => {
    expect(buildTruthStagePriority({ isInpatient: false, isRepeat: false, isRevisit: true })).toEqual(['follow-up', undefined])
    expect(buildTruthStagePriority({ isInpatient: false, isRepeat: true, isRevisit: true })).toEqual(['follow-up', undefined])
    expect(buildTruthStagePriority({ isInpatient: true, isRepeat: true, isRevisit: false })).toEqual(['repeat', 'inpatient', 'initial', undefined])
    expect(buildTruthStagePriority({ isInpatient: false, isRepeat: true, isRevisit: false })).toEqual(['repeat', 'initial', undefined])
  })
})
