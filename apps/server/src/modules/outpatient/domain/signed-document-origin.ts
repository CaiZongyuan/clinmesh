import type { ClinicalDocumentContent, ClinicalDocumentOriginSnapshot } from '@clinmesh/contracts/his'

export function signedOriginSnapshot(
  document: ClinicalDocumentContent,
  actorId: string,
  updatedAt: string,
  current?: ClinicalDocumentOriginSnapshot,
  previous?: { content: ClinicalDocumentContent; originSnapshot?: ClinicalDocumentOriginSnapshot | undefined },
): string {
  const fieldOrigins: ClinicalDocumentOriginSnapshot['fieldOrigins'] = {}
  for (const [field, value] of Object.entries(document)) {
    if (!value) continue
    const key = field === 'historyOfPresentIllness' ? 'presentIllness' : field === 'priorMedicalHistory' ? 'pastHistory' : field
    const path = `clinicalNote.${key}`
    const origin = current?.fieldOrigins[path]
    const prior = previous?.originSnapshot?.fieldOrigins[path]
    if (origin && origin.adoptionMode !== 'manual') {
      fieldOrigins[path] = origin
    } else if (prior && previous?.content[field as keyof ClinicalDocumentContent] === value) {
      fieldOrigins[path] = prior
    } else if (prior && (prior.adoptionMode === 'ai-adopted' || prior.adoptionMode === 'ai-edited')) {
      fieldOrigins[path] = { ...prior, adoptionMode: 'ai-edited', updatedAt, actorId }
    } else {
      fieldOrigins[path] = origin ?? { sourceKind: 'doctor-edit', adoptionMode: 'manual', updatedAt, actorId }
    }
  }
  return JSON.stringify({ groupId: current?.groupId, fieldOrigins, omittedDrafts: current?.omittedDrafts ?? [] })
}
