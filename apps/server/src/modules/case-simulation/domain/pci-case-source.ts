import { canonicalJsonHash } from './canonical-json.ts'
import type { SourcePatientArtifact } from './case-source-types.ts'
import { pciDataPackage } from '../../inpatient/index.ts'

export const PCI_CASE_SOURCE_PACKAGE = {
  id: 'clinmesh-inpatient-pci-case-source',
  version: '2026-11-02.r1',
} as const

export class PciCaseSourceError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 403 | 409,
  ) {
    super(message)
    this.name = 'PciCaseSourceError'
  }
}

/** 固定作者底稿只成为隔离的 R4 来源；本院诊疗事实仍由 HIS 命令形成。 */
export function buildFixedPciCaseSource(): SourcePatientArtifact {
  const draft = pciDataPackage.caseDraft
  const time = '2026-06-01T08:00:00+08:00'
  const patientReference = 'urn:uuid:pci-patient'
  const encounterReference = 'urn:uuid:pci-index-encounter'
  const raw = {
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      {
        fullUrl: patientReference,
        resource: {
          resourceType: 'Patient',
          id: 'pci-patient',
          birthDate: draft.birthDate,
          gender: draft.gender,
          name: [{ text: draft.name }],
        },
      },
      {
        fullUrl: encounterReference,
        resource: {
          resourceType: 'Encounter',
          id: 'pci-index-encounter',
          status: 'finished',
          subject: { reference: patientReference },
          period: { start: time, end: time },
          reasonCode: [{ text: draft.chiefComplaint }],
        },
      },
      {
        fullUrl: 'urn:uuid:pci-source-condition',
        resource: {
          resourceType: 'Condition',
          id: 'pci-source-condition',
          subject: { reference: patientReference },
          encounter: { reference: encounterReference },
          recordedDate: time,
          code: { coding: [{ ...pciDataPackage.diagnosis }] },
          note: [{ text: draft.history }],
        },
      },
      ...draft.baselineObservations.map((item, index) => ({
        fullUrl: `urn:uuid:pci-observation-${index}`,
        resource: {
          resourceType: 'Observation',
          id: `pci-observation-${index}`,
          status: 'final',
          code: { coding: [{ ...item.coding }] },
          subject: { reference: patientReference },
          encounter: { reference: encounterReference },
          effectiveDateTime: time,
          valueQuantity: {
            value: item.value,
            system: 'http://unitsofmeasure.org',
            code: item.unit,
            unit: item.unit,
          },
        },
      })),
      ...([
        ['lesion-length', 'LAD 中段', 12],
        ['proximal-reference-diameter', 'LAD 近端参考段', 3],
        ['distal-reference-diameter', 'LAD 远端参考段', 3],
      ] as const).map(([kind, site, value]) => ({
        fullUrl: `urn:uuid:pci-angiography-${kind}`,
        resource: {
          resourceType: 'Observation',
          id: `pci-angiography-${kind}`,
          status: 'final',
          code: { coding: [{ system: 'urn:clinmesh:synthetic:coronary-angiography', code: kind }] },
          subject: { reference: patientReference },
          encounter: { reference: encounterReference },
          effectiveDateTime: time,
          bodySite: { text: site },
          valueQuantity: { value, unit: 'mm', system: 'http://unitsofmeasure.org', code: 'mm' },
          method: { text: '定量冠脉造影（合成）' },
        },
      })),
    ],
  }
  return {
    format: 'fhir-r4-bundle' as const,
    hash: canonicalJsonHash(raw),
    patientId: 'pci-patient',
    raw,
  }
}
