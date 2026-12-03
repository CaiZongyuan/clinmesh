import type { PatientPersonaContent } from '@clinmesh/contracts/scenario'

export type PersonaResource = { id: string; resourceType: string; [key: string]: unknown }

export class PatientPersonaLeakError extends Error {
  readonly code = 'PERSONA_DIAGNOSIS_LEAK'

  constructor() {
    super('The generated Patient Persona reveals a hidden diagnosis')
    this.name = 'PatientPersonaLeakError'
  }
}

export function personaConceptValues(resource: PersonaResource): { codes: string[]; terms: string[] } {
  const concept = typeof resource.code === 'object' && resource.code !== null
    ? resource.code as Record<string, unknown>
    : {}
  const codings = Array.isArray(concept.coding) ? concept.coding : []
  const codes: string[] = []
  const terms: string[] = []
  if (typeof concept.text === 'string') terms.push(concept.text)
  for (const value of codings) {
    if (typeof value !== 'object' || value === null) continue
    const coding = value as Record<string, unknown>
    if (typeof coding.code === 'string') codes.push(coding.code)
    if (typeof coding.display === 'string') terms.push(coding.display)
  }
  return { codes, terms }
}

export function normalized(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase('zh-CN')
    .replaceAll(/[^\p{L}\p{N}]+/gu, '')
    .replaceAll('二型', '2型')
    .replaceAll('一型', '1型')
}

function diagnosisNames(term: string): string[] {
  const name = term.replace(/[(（](?:疾病|疾患|障碍|临床所见|disorder|disease|finding)[)）]/gi, '')
  const diabetes = normalized(name).match(/^([12]型糖尿病)(?:$|引起的)/)?.[1]
  return diabetes === undefined ? [name] : [name, diabetes, '糖尿病']
}

function diagnosisTerms(term: string): string[] {
  return diagnosisNames(term).map(normalized)
}

function normalizedDiagnosisMention(value: string): string {
  // 只忽略病名内部的横向空白；标点和换行保留在具体提及中。
  return value
    .normalize('NFKC')
    .toLocaleLowerCase('zh-CN')
    .replaceAll(/[\p{Zs}\t]+/gu, '')
    .replaceAll('二型', '2型')
    .replaceAll('一型', '1型')
}

export function hiddenDiagnosisTokens(
  hiddenResources: readonly PersonaResource[],
  visibleResources: readonly PersonaResource[],
): string[] {
  const visibleConditions = visibleResources.filter(resource => resource.resourceType === 'Condition')
  const visibleCodes = new Set(visibleConditions.flatMap(resource => personaConceptValues(resource).codes))
  const visibleTerms = new Set(
    visibleConditions.flatMap(resource => personaConceptValues(resource).terms.flatMap(diagnosisTerms)),
  )
  return [...new Set(hiddenResources
    .filter(resource => resource.resourceType === 'Condition')
    .flatMap(resource => {
      const values = personaConceptValues(resource)
      if (values.codes.some(code => visibleCodes.has(code))) return []
      return [...values.codes.map(normalized), ...values.terms.flatMap(diagnosisTerms)]
        .filter(token => !visibleTerms.has(token))
    })
    .filter(value => value.length >= 2))]
}

export function hasHiddenDiagnosisLeak(
  text: string,
  hiddenResources: readonly PersonaResource[],
  visibleResources: readonly PersonaResource[],
): boolean {
  const output = normalized(text)
  const mentionText = normalizedDiagnosisMention(text)
  const knownTerms = new Set(visibleResources
    .filter(resource => resource.resourceType === 'Condition')
    .flatMap(resource => personaConceptValues(resource).terms.flatMap(diagnosisNames).map(normalizedDiagnosisMention))
    .filter(term => term.length >= 2))
  const knownMentions: Array<{ start: number; end: number }> = []
  for (const term of knownTerms) {
    for (let start = mentionText.indexOf(term); start !== -1; start = mentionText.indexOf(term, start + 1)) {
      // 区间映射到全文禁词坐标，避免跨边界的“一／二型”归一化造成偏移。
      const outputStart = normalized(mentionText.slice(0, start)).length
      const outputEnd = normalized(mentionText.slice(0, start + term.length)).length
      if (output.slice(outputStart, outputEnd) === normalized(term)) {
        knownMentions.push({ start: outputStart, end: outputEnd })
      }
    }
  }
  return hiddenDiagnosisTokens(hiddenResources, visibleResources).some(token => {
    for (let start = output.indexOf(token); start !== -1; start = output.indexOf(token, start + 1)) {
      // 只豁免已知病名覆盖的这一次提及；同一段中另外写出的新诊断仍须拦截。
      if (!knownMentions.some(mention => mention.start <= start && mention.end >= start + token.length)) {
        return true
      }
    }
    return false
  })
}

export function personaLeaksDiagnosis(
  content: PatientPersonaContent,
  hiddenResources: readonly PersonaResource[],
  visibleResources: readonly PersonaResource[],
): boolean {
  const fields = [
    content.chiefComplaint,
    content.knownHistorySummary,
    content.medicationMemory,
    content.openingStatement,
    content.symptomExperience,
    ...Object.values(content.persona),
  ]
  return fields.some(field => hasHiddenDiagnosisLeak(field, hiddenResources, visibleResources))
}

export function assertNoDiagnosisLeak(
  content: PatientPersonaContent,
  hiddenResources: readonly PersonaResource[],
  visibleResources: readonly PersonaResource[],
): void {
  if (personaLeaksDiagnosis(content, hiddenResources, visibleResources)) {
    throw new PatientPersonaLeakError()
  }
}
