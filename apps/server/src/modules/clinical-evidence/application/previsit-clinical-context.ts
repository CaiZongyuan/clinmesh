import type { DiseasePackDeclaration } from '@clinmesh/contracts/disease-pack'
import type { ActorContext, FhirRepository, RepositoryContext } from '../../../kernel/index.ts'
import type {
  DiseasePackDeclarationReadPort,
  ExternalEvidenceSourcePort,
  OutpatientSubjectResolverPort,
  PrevisitClinicalContextPort,
  PrevisitClinicalContextSnapshot,
  PrevisitMatchedPackContext,
  PrevisitPackQuestionHint,
} from '../ports.ts'

export interface PrevisitClinicalContextAdapterDeps {
  readonly packDeclarations: DiseasePackDeclarationReadPort
  readonly fhir: FhirRepository
  readonly externalEvidenceSource: () => ExternalEvidenceSourcePort
  readonly outpatientResolver: () => OutpatientSubjectResolverPort | undefined
  readonly resolveDepartmentCode: (
    scope: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    departmentId: string,
  ) => string | undefined
}

interface ParsedFhirCodeable {
  readonly text?: string | undefined
  readonly coding?: ReadonlyArray<{
    readonly code?: string | undefined
    readonly display?: string | undefined
  }> | undefined
}

function readCodeableTextsAndCodes(codeable: ParsedFhirCodeable | undefined): {
  readonly texts: string[]
  readonly codes: string[]
} {
  if (!codeable) return { texts: [], codes: [] }
  const texts: string[] = []
  const codes: string[] = []
  if (typeof codeable.text === 'string' && codeable.text.trim().length > 0) {
    texts.push(codeable.text.trim())
  }
  for (const coding of codeable.coding ?? []) {
    if (typeof coding.display === 'string' && coding.display.trim().length > 0) {
      texts.push(coding.display.trim())
    }
    if (typeof coding.code === 'string' && coding.code.trim().length > 0) {
      codes.push(coding.code.trim())
    }
  }
  return { texts, codes }
}

function latestRowsByResourceId<T extends { readonly resource_id: string; readonly version_id: number; readonly deleted?: number }>(
  rows: readonly T[],
): T[] {
  const latest = new Map<string, T>()
  for (const row of rows) {
    const prev = latest.get(row.resource_id)
    if (!prev || row.version_id >= prev.version_id) {
      latest.set(row.resource_id, row)
    }
  }
  return [...latest.values()].filter(row => row.deleted !== 1)
}

function inferQuestionCategory(
  conceptCode: string,
  promptZh: string,
): PrevisitPackQuestionHint['category'] {
  const lowered = conceptCode.toLowerCase()
  if (/bleed|hemorrh|syncope|chest-pain|red-flag|hypoglyc|fluid-overload/.test(lowered) || /出血|黑便|呕血|晕厥|低血糖|呼吸困难/.test(promptZh)) {
    return 'red-flag'
  }
  if (/med|drug|statin|insulin|antithrom|dose/.test(lowered) || /用药|服药|吃药/.test(promptZh)) {
    return 'medication'
  }
  if (/smok|family|risk|xanthoma|ldl|creatinine|lipid|13457-7|2160-0/.test(lowered) || /吸烟|家族|血脂|胆固醇|肌酐/.test(promptZh)) {
    return 'risk'
  }
  if (/symptom|discomfort|pain|r07/.test(lowered) || /不舒服|不适|胸闷|胸痛|疼痛/.test(promptZh)) {
    return 'symptom'
  }
  return 'history'
}

function projectPackContext(
  declaration: DiseasePackDeclaration,
  isTriggered: boolean,
): PrevisitMatchedPackContext {
  const questionHints: PrevisitPackQuestionHint[] = declaration.preVisitQuestions.map(question => ({
    itemId: question.id,
    promptZh: question.promptZh,
    category: inferQuestionCategory(question.conceptCode, question.promptZh),
    priority: isTriggered ? 'high' : 'normal',
  }))

  const ruleOutChecklist: string[] = []
  for (const safety of declaration.safetyDeclarations) {
    if (safety.rationaleZh.trim().length > 0) {
      ruleOutChecklist.push(safety.rationaleZh.trim())
    }
  }

  return {
    packId: declaration.manifest.id,
    displayNameZh: declaration.manifest.titleZh,
    questionHints,
    ruleOutChecklist,
  }
}

function parseJsonSafe(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

function isInactiveOrRefutedCondition(resource: Record<string, unknown>): boolean {
  const clinicalStatus = resource.clinicalStatus as ParsedFhirCodeable | undefined
  const verificationStatus = resource.verificationStatus as ParsedFhirCodeable | undefined
  const clinicalCodes = readCodeableTextsAndCodes(clinicalStatus).codes
  const verificationCodes = readCodeableTextsAndCodes(verificationStatus).codes
  if (verificationCodes.includes('entered-in-error') || verificationCodes.includes('refuted')) return true
  if (clinicalCodes.includes('inactive') || clinicalCodes.includes('resolved')) return true
  return false
}

export function createPrevisitClinicalContextAdapter(
  deps: PrevisitClinicalContextAdapterDeps,
): PrevisitClinicalContextPort {
  return {
    resolveContext(input: {
      readonly context: ActorContext
      readonly patientId: string
      readonly departmentId: string
      readonly departmentCode?: string | undefined
      readonly chiefComplaintText?: string | undefined
    }): PrevisitClinicalContextSnapshot {
      const scope = { workspaceId: input.context.workspaceId, epoch: input.context.epoch }
      const departmentCode = input.departmentCode ?? deps.resolveDepartmentCode(scope, input.departmentId)

      const conditionSet = new Set<string>()
      const conditionCodes = new Set<string>()
      const medicationSet = new Set<string>()
      const allergySet = new Set<string>()

      // 1. Read local active FHIR Conditions
      for (const row of latestRowsByResourceId(deps.fhir.listActivePatientFhirHistoryRows(scope, 'Condition', input.patientId))) {
        const resource = parseJsonSafe(row.content_json)
        if (!resource || isInactiveOrRefutedCondition(resource)) continue
        const { texts, codes } = readCodeableTextsAndCodes(resource.code as ParsedFhirCodeable | undefined)
        for (const text of texts) conditionSet.add(text)
        for (const code of codes) conditionCodes.add(code)
      }

      // 2. Read local active FHIR MedicationRequest / MedicationStatement
      for (const resourceType of ['MedicationRequest', 'MedicationStatement'] as const) {
        for (const row of latestRowsByResourceId(deps.fhir.listActivePatientFhirHistoryRows(scope, resourceType, input.patientId))) {
          const resource = parseJsonSafe(row.content_json)
          if (!resource) continue
          const status = typeof resource.status === 'string' ? resource.status : ''
          if (['cancelled', 'entered-in-error', 'stopped'].includes(status)) continue
          const medication = resource.medication as { readonly concept?: ParsedFhirCodeable | undefined } | undefined
          const codeable = medication?.concept ?? (resource.medicationCodeableConcept as ParsedFhirCodeable | undefined)
          for (const text of readCodeableTextsAndCodes(codeable).texts) {
            medicationSet.add(text)
          }
        }
      }

      // 3. Read local active FHIR AllergyIntolerance
      for (const row of latestRowsByResourceId(deps.fhir.listPatientAllergyHistoryRows(scope, input.patientId))) {
        const resource = parseJsonSafe(row.content_json)
        if (!resource) continue
        const verificationCodes = readCodeableTextsAndCodes(resource.verificationStatus as ParsedFhirCodeable | undefined).codes
        if (verificationCodes.includes('entered-in-error') || verificationCodes.includes('refuted')) continue
        for (const text of readCodeableTextsAndCodes(resource.code as ParsedFhirCodeable | undefined).texts) {
          allergySet.add(text)
        }
      }

      // 4. Read visible prior history from ExternalEvidenceSourcePort (strictly excludes Case Truth)
      try {
        const externalEvidence = deps.externalEvidenceSource().queryPatientEvidence({
          context: scope,
          scope: 'all',
          subject: { kind: 'patient', id: input.patientId, patientId: input.patientId },
        })
        if (externalEvidence.status === 'ready') {
          for (const entry of externalEvidence.visibleHistoryRecords) {
            const title = entry.title.trim()
            if (entry.resourceType === 'Condition' && title.length > 0) {
              conditionSet.add(title)
              for (const code of readCodeableTextsAndCodes(entry.clinical?.code).codes) {
                conditionCodes.add(code)
              }
            } else if ((entry.resourceType === 'MedicationRequest' || entry.resourceType === 'MedicationStatement') && title.length > 0) {
              medicationSet.add(title)
            } else if (entry.resourceType === 'AllergyIntolerance' && title.length > 0) {
              allergySet.add(title)
            }
          }
        }
      } catch {
        // Degrade safely when external evidence query is unavailable in isolated slices
      }

      // 5. Data-driven disease-pack matching (ZERO hardcoded pack IDs)
      const declScope = departmentCode
        ? ({ kind: 'department', departmentCode } as const)
        : ({ kind: 'hospital' } as const)

      let enabledDeclarations = deps.packDeclarations.listEnabledDeclarations(scope, declScope)
      if (enabledDeclarations.length === 0 && declScope.kind === 'department') {
        enabledDeclarations = deps.packDeclarations.listEnabledDeclarations(scope, { kind: 'hospital' })
      }

      const triggeredPackIds = new Set<string>()
      const conceptCodes = [...conditionCodes]
      const complaint = input.chiefComplaintText?.trim()
      if (conceptCodes.length > 0 || (complaint && complaint.length > 0)) {
        try {
          const candidates = deps.packDeclarations.findTriggerCandidates({
            context: scope,
            scope: declScope,
            ...(conceptCodes.length > 0 ? { conceptCodes } : {}),
            ...(complaint ? { chiefComplaintText: complaint } : {}),
          })
          for (const candidate of candidates) {
            if (candidate.evaluation.status !== 'inapplicable') {
              triggeredPackIds.add(candidate.packId)
            }
          }
        } catch {
          // Safe degradation if trigger candidate index unavailable
        }
      }

      const matchedPacks: PrevisitMatchedPackContext[] = []
      const sortedDeclarations = [...enabledDeclarations].sort((left, right) => {
        const leftTriggered = triggeredPackIds.has(left.manifest.id) ? 0 : 1
        const rightTriggered = triggeredPackIds.has(right.manifest.id) ? 0 : 1
        return leftTriggered - rightTriggered || left.manifest.id.localeCompare(right.manifest.id)
      })

      for (const declaration of sortedDeclarations) {
        const isTriggered = triggeredPackIds.has(declaration.manifest.id)
        const deptMatched = !departmentCode
          || declaration.manifest.applicability.departmentCodes.length === 0
          || declaration.manifest.applicability.departmentCodes.includes(departmentCode)
        if (!isTriggered && (!deptMatched || declaration.preVisitQuestions.length === 0)) continue
        matchedPacks.push(projectPackContext(declaration, isTriggered))
      }

      const encounters = deps.outpatientResolver()?.listPatientOutpatientEncounters(scope, input.patientId) ?? []
      const priorVisitCount = Math.max(0, encounters.length - 1)

      return {
        matchedPacks,
        visiblePriorConditions: [...conditionSet],
        visiblePriorMedications: [...medicationSet],
        visibleAllergies: [...allergySet],
        priorVisitCount,
      }
    },
  }
}
