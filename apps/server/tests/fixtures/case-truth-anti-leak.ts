import { expect } from 'vitest'

export const OPAQUE_VISIBLE_HISTORY_UUID_PATTERN =
  /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export const FORBIDDEN_SPOILER_TOKENS = [
  'cardio-nstemi-chest-pain-v1',
  'cardio-elective-lad-pci-v1',
  'cardio-borderline-ffr-gdmt-v1',
  'cardio-cad-ckd3b-hydration-pci-v1',
  'renal-t2dm-htn-ckd4-control-v1',
  'fh-premature-cad-clue-v1',
  'trap-low-risk-chest-wall-pain-v1',
  'trap-epigastric-t2dm-ruleout-v1',
  'trap-external-creatinine-v1',
  'trap-pregnant-chest-pain-v1',
  'authored-cardio-nstemi-01',
  'authored-cardio-elective-lad-02',
  'authored-cardio-borderline-ffr-03',
  'authored-cardio-cad-ckd3b-04',
  'authored-renal-t2dm-ckd4-05',
  'authored-dsap-fh-07',
  'authored-dsap-chest-wall-06',
  'authored-dsap-epigastric-08',
  'authored-dsap-ext-cr-09',
  'authored-dsap-pregnant-10',
  'coronary-golden-chest-a',
  'coronary-golden-chest-b',
  'cardio-nstemi',
  'nstemi-chest-pain',
  'elective-lad-pci',
  'fh-premature-cad',
  'trap-',
  '-ruleout-',
  'borderline-ffr',
  'gdmt',
  'hydration-pci',
  'ckd4',
  'ckd3b',
  'external-creatinine',
  'pregnant-chest-pain',
  '-history-enc-',
  '-history-cond-',
  '-history-obs-',
  '-history-med-',
] as const

export const FORBIDDEN_REFERENCE_SUBSTRINGS = [
  ...FORBIDDEN_SPOILER_TOKENS,
  'nstemi',
  'ruleout',
  'chest-a',
  'chest-b',
] as const

function collectReferenceStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') return out
  if (Array.isArray(value)) {
    for (const item of value) collectReferenceStrings(item, out)
    return out
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, fieldValue] of Object.entries(value as Record<string, unknown>)) {
      if (
        (
          key === 'entryId'
          || key === 'factId'
          || key === 'fullUrl'
          || key === 'recordId'
          || key === 'reference'
          || key === 'sourceReference'
        )
        && typeof fieldValue === 'string'
      ) {
        out.push(fieldValue)
      } else if (key === 'matchedFactIds' && Array.isArray(fieldValue)) {
        for (const id of fieldValue) if (typeof id === 'string') out.push(id)
      } else {
        collectReferenceStrings(fieldValue, out)
      }
    }
  }
  return out
}

export function assertNoSpoilerLeak(label: string, payload: unknown): void {
  const serialized = JSON.stringify(payload).toLowerCase()
  for (const token of FORBIDDEN_SPOILER_TOKENS) {
    expect(serialized, `${label} leaked spoiler token "${token}"`).not.toContain(token)
  }
  for (const ref of collectReferenceStrings(payload)) {
    const lowerRef = ref.toLowerCase()
    for (const token of FORBIDDEN_REFERENCE_SUBSTRINGS) {
      expect(lowerRef, `${label} reference "${ref}" leaked spoiler token "${token}"`).not.toContain(token)
    }
  }
}
