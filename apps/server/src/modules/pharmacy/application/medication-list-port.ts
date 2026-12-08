import {
  medicationListQueryInputSchema,
  medicationListQueryResultSchema,
  type MedicationListItem,
  type MedicationListPort,
  type MedicationListQueryInput,
  type MedicationListQueryResult,
} from '@clinmesh/contracts/narrow-ports'
import {
  canonicalJsonHash,
  type FhirRepository,
  type RepositoryContext,
} from '../../../kernel/index.ts'
import type { PharmacyRepository } from '../infra/pharmacy-repository.ts'

function safeString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

export interface InternalMedicationListProviderOptions {
  readonly fhir: FhirRepository
  readonly repository?: Pick<PharmacyRepository, 'listWithdrawnPrescriptionMedicationRequestIds'> | undefined
  readonly now?: (() => Date) | undefined
}

function extractMedicationReferenceId(resource: Record<string, unknown>): string | undefined {
  const medication = typeof resource.medication === 'object' && resource.medication !== null
    ? resource.medication as { reference?: { reference?: unknown } }
    : undefined
  const ref = safeString(medication?.reference?.reference)
  if (ref === undefined) return undefined
  if (ref.startsWith('Medication/')) {
    const id = ref.slice('Medication/'.length).trim()
    return id.length > 0 ? id : undefined
  }
  return undefined
}

function mapFhirMedicationRequestToItem(
  resource: Record<string, unknown>,
  withdrawnIds: ReadonlySet<string>,
  referencedMedications: ReadonlyMap<string, Record<string, unknown>>,
): MedicationListItem | undefined {
  const id = safeString(resource.id)
  if (id === undefined) return undefined
  const rawStatus = safeString(resource.status)
  if (rawStatus === 'draft') return undefined
  let status: MedicationListItem['status']
  if (withdrawnIds.has(id)) {
    status = 'cancelled'
  } else if (rawStatus === 'ended') {
    status = 'completed'
  } else if (
    rawStatus === 'active'
    || rawStatus === 'on-hold'
    || rawStatus === 'completed'
    || rawStatus === 'stopped'
    || rawStatus === 'cancelled'
    || rawStatus === 'entered-in-error'
  ) {
    status = rawStatus
  } else {
    return undefined
  }

  const medication = typeof resource.medication === 'object' && resource.medication !== null
    ? resource.medication as {
        concept?: { text?: unknown; coding?: Array<{ code?: unknown; display?: unknown }> }
        reference?: { reference?: unknown; display?: unknown }
      }
    : undefined
  const legacyConcept = typeof resource.medicationCodeableConcept === 'object' && resource.medicationCodeableConcept !== null
    ? resource.medicationCodeableConcept as { text?: unknown; coding?: Array<{ code?: unknown; display?: unknown }> }
    : undefined

  const referencedMedId = extractMedicationReferenceId(resource)
  const referencedMed = referencedMedId === undefined ? undefined : referencedMedications.get(referencedMedId)
  const referencedCodeObj = typeof referencedMed?.code === 'object' && referencedMed.code !== null
    ? referencedMed.code as { text?: unknown; coding?: Array<{ code?: unknown; display?: unknown }> }
    : undefined

  const conceptCoding = medication?.concept?.coding?.[0]
  const referencedCoding = referencedCodeObj?.coding?.[0]
  const legacyCoding = legacyConcept?.coding?.[0]

  const medicationCode =
    safeString(conceptCoding?.code)
    ?? safeString(referencedCoding?.code)
    ?? safeString(legacyCoding?.code)
    ?? referencedMedId
    ?? id
  const medicationDisplay =
    safeString(conceptCoding?.display)
    ?? safeString(medication?.concept?.text)
    ?? safeString(referencedCoding?.display)
    ?? safeString(referencedCodeObj?.text)
    ?? safeString(medication?.reference?.display)
    ?? safeString(legacyCoding?.display)
    ?? safeString(legacyConcept?.text)
    ?? medicationCode
  const authoredOn = safeString(resource.authoredOn)
  const dosageInstruction = Array.isArray(resource.dosageInstruction)
    ? resource.dosageInstruction[0] as { text?: unknown } | undefined
    : undefined
  const doseText = safeString(dosageInstruction?.text)

  return {
    medicationOrderId: id,
    sourceSystem: 'clinmesh-pharmacy',
    sourceOrigin: 'internal-pharmacy',
    medicationCode,
    medicationDisplay,
    ...(doseText === undefined ? {} : { doseText }),
    status,
    ...(authoredOn === undefined ? {} : { authoredOn }),
  }
}

/**
 * Built-in `internal` provider for `medication-list` owned by `pharmacy`.
 * Reads FHIR R5 `MedicationRequest` records scoped to the patient and excludes
 * withdrawn prescriptions using `pharmacy`'s own repository.
 */
export function createInternalMedicationListProvider(
  options: InternalMedicationListProviderOptions,
): MedicationListPort {
  const now = options.now ?? (() => new Date())

  return {
    portKey: 'medication-list',
    provider: 'internal',
    async queryActiveMedications(rawInput: MedicationListQueryInput): Promise<MedicationListQueryResult> {
      const input = medicationListQueryInputSchema.parse(rawInput)
      if (input.asOf !== undefined) {
        return medicationListQueryResultSchema.parse({
          status: 'unknown',
          provider: 'internal',
          errorCode: 'invalid-response',
          retryable: false,
          reason: '内置 medication-list 提供方仅支持实时在用药物快照查询，不支持指定历史 asOf 时间点回溯',
        })
      }
      const scope: Pick<RepositoryContext, 'workspaceId' | 'epoch'> = {
        workspaceId: input.workspaceId,
        epoch: input.epoch,
      }
      const withdrawnIds = options.repository?.listWithdrawnPrescriptionMedicationRequestIds(scope) ?? new Set<string>()
      const resources = options.fhir.searchAll(
        scope,
        'MedicationRequest',
        new URLSearchParams({
          patient: `Patient/${input.patientId}`,
        }),
      )

      const referencedMedicationIds: string[] = []
      for (const entry of resources) {
        const medId = extractMedicationReferenceId(entry as Record<string, unknown>)
        if (medId !== undefined) referencedMedicationIds.push(medId)
      }
      const referencedMedications = referencedMedicationIds.length === 0
        ? new Map<string, Record<string, unknown>>()
        : new Map(
            [...options.fhir.readBatch(scope, 'Medication', referencedMedicationIds).entries()].map(
              ([medId, med]) => [medId, med as Record<string, unknown>],
            ),
          )

      const includeStopped = input.includeStopped === true
      const medications: MedicationListItem[] = []
      for (const entry of resources) {
        const mapped = mapFhirMedicationRequestToItem(
          entry as Record<string, unknown>,
          withdrawnIds,
          referencedMedications,
        )
        if (mapped === undefined) continue
        if (
          !includeStopped
          && (
            mapped.status === 'completed'
            || mapped.status === 'stopped'
            || mapped.status === 'cancelled'
            || mapped.status === 'entered-in-error'
          )
        ) {
          continue
        }
        medications.push(mapped)
      }

      const nowIso = now().toISOString()
      const snapshotHash = canonicalJsonHash({
        patientId: input.patientId,
        medications,
      })

      return medicationListQueryResultSchema.parse({
        status: 'ready',
        provider: 'internal',
        retrievedAt: nowIso,
        sourceSystem: 'clinmesh-pharmacy',
        data: {
          patientId: input.patientId,
          medications,
          snapshotHash,
          authoritativeAsOf: nowIso,
        },
      })
    },
  }
}
