import {
  medicationConclusionGroupPayloadSchema,
  prescriptionSheetGroupPayloadSchema,
} from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalOverrideInput, ClinicalQualityCheck } from '@clinmesh/contracts/clinical-quality'
import {
  confirmNoMedicationResponseSchema,
  dispenseResponseSchema,
  issuePrescriptionResponseSchema,
  issuedPrescriptionSchema,
  noMedicationConclusionSchema,
  prescriptionDraftContentSchema,
  prescriptionDraftResponseSchema,
  prescriptionReviewResponseSchema,
  returnPrescriptionResponseSchema,
  prescriptionWithdrawalSchema,
  noMedicationConclusionWithdrawalSchema,
  withdrawNoMedicationResponseSchema,
  withdrawPrescriptionResponseSchema,
  type ApiConflict,
  type PrescriptionConflictReason,
  type PrescriptionDraftItem,
} from '@clinmesh/contracts/his'
import { medicationRouteSchema } from '@clinmesh/contracts/medication-safety'
import {
  referenceMedicationProductSchema,
  type ReferenceMedicationCatalogItem,
} from '@clinmesh/contracts/reference-data'
import {
  deriveReferenceMedicationRoutes,
  isActiveOutpatientPrescription,
  medicationCombinationConflict,
  medicationIndicationMatches,
  medicationMaxVisitQuantity,
  medicationQuantityAllowed,
  medicationRegimenDoseAllowed,
  medicationRouteAllowed,
  medicationRouteConcept,
  splitOutpatientPrescriptionItems,
} from '@clinmesh/core/medication-safety'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
  FhirRepositoryError,
  provenanceAgents,
  resolveActorKind,
  type ActorContext,
  type CommandEffect,
  type CommandExecutor,
  type CommandResponse,
  type CommandTransaction,
  type FhirRepository,
} from '../../../kernel/index.ts'
import {
  freezeCatalogCoverageJson,
  readConfigInsuranceCoverage,
  type BillingPharmacyPort,
} from '../../billing/ports.ts'
import type { CdsPort } from '../../cds/ports.ts'
import {
  resolveCatalogMedicationRoutes,
  type HospitalCatalogRepository,
} from '../../hospital-catalog/index.ts'
import {
  isOutpatientMedicationConfig,
  issuedMedicationRequestSchema,
  legacyMedicationCatalogConfigSchema,
  medicationPresentationSchema,
  parseCatalogMedicationPresentation,
  patientSummary,
  prescriptionMedicationCatalogConfigSchema,
  recommendationMedicationPresentationSchema,
  type DoctorRecommendationMedicationCatalogItem,
  type MedicationRuleSelection,
  type PharmacyCatalogRow,
} from '../domain/pharmacy-helpers.ts'
import type { PharmacyRepository } from '../infra/pharmacy-repository.ts'
import {
  type PharmacyChangesetExecutionResult,
  type PharmacyContextPort,
  type PharmacyDownstreamReturnExtension,
  type PharmacyLegacyDraftOwnershipGuard,
  type PharmacyOutpatientContextPort,
  type PharmacyWorkflowErrorCode,
} from '../ports.ts'
import { createPharmacyWorkflowError } from './pharmacy-events.ts'

export type OutpatientPrescriptionBillingPort = Pick<
  BillingPharmacyPort,
  'recordOutpatientPrescriptionCharge' | 'prescriptionHasUnsettledFunds'
>

export type OutpatientPrescriptionCdsPort = Pick<
  CdsPort,
  'evaluateOutpatientPrescriptionQuality' | 'enforceClinicalQuality' | 'medicationSafety'
>

export interface OutpatientPrescriptionServiceOptions {
  readonly billing: OutpatientPrescriptionBillingPort
  readonly catalog: HospitalCatalogRepository
  readonly cds: OutpatientPrescriptionCdsPort
  readonly commands: CommandExecutor
  readonly contextPort: PharmacyContextPort
  readonly fhir: FhirRepository
  readonly outpatientContext: PharmacyOutpatientContextPort
  readonly repository: PharmacyRepository
  readonly isLocalPaymentRequired?: (() => boolean) | undefined
}

interface CodedWorkflowLikeError extends Error {
  readonly catalogItemId?: string
  readonly code: PharmacyWorkflowErrorCode
  readonly conflict?: ApiConflict | undefined
  readonly reason?: string | undefined
}

const PHARMACY_WORKFLOW_ERROR_CODES = new Set<string>([
  'CATALOG_CONFLICT',
  'CLINICAL_DOCUMENT_UNSIGNED',
  'DIAGNOSIS_UNCONFIRMED',
  'ROLE_NOT_ALLOWED',
  'WORKFLOW_CONFLICT',
])

function isCodedWorkflowLikeError(error: unknown): error is CodedWorkflowLikeError {
  if (!(error instanceof Error)) return false
  const candidate = error as Partial<CodedWorkflowLikeError>
  return typeof candidate.code === 'string' && PHARMACY_WORKFLOW_ERROR_CODES.has(candidate.code)
}

function normalizeLegacyIssuePrescriptionReplayData(rawData: unknown): unknown {
  if (typeof rawData !== 'object' || rawData === null || Array.isArray(rawData)) return rawData
  const record = rawData as Record<string, unknown>
  if (record.prescriptions === undefined && record.prescription !== undefined) {
    const { prescription, ...rest } = record
    return { ...rest, prescriptions: [prescription] }
  }
  return rawData
}

export class OutpatientPrescriptionService {
  readonly #billing: OutpatientPrescriptionBillingPort
  readonly #catalog: HospitalCatalogRepository
  readonly #cds: OutpatientPrescriptionCdsPort
  readonly #commands: CommandExecutor
  readonly #contextPort: PharmacyContextPort
  readonly #fhir: FhirRepository
  readonly #outpatient: PharmacyOutpatientContextPort
  readonly #repository: PharmacyRepository
  readonly #isLocalPaymentRequired: () => boolean
  #downstreamReturnExtension: PharmacyDownstreamReturnExtension | undefined
  #legacyDraftOwnershipGuard: PharmacyLegacyDraftOwnershipGuard | undefined

  constructor(options: OutpatientPrescriptionServiceOptions) {
    this.#billing = options.billing
    this.#catalog = options.catalog
    this.#cds = options.cds
    this.#commands = options.commands
    this.#contextPort = options.contextPort
    this.#fhir = options.fhir
    this.#outpatient = options.outpatientContext
    this.#repository = options.repository
    this.#isLocalPaymentRequired = options.isLocalPaymentRequired ?? (() => true)
  }

  #workflowError(
    code: PharmacyWorkflowErrorCode,
    message: string,
    conflict?: ApiConflict,
    reason?: string,
    clinicalQuality?: ClinicalQualityCheck,
    catalogItemId?: string,
    details?: Record<string, unknown>,
  ): Error {
    const error = createPharmacyWorkflowError(this.#contextPort, code, message, conflict, reason, clinicalQuality, details)
    if (catalogItemId && Object.isExtensible(error)) Object.defineProperty(error, 'catalogItemId', { value: catalogItemId })
    return error
  }

  setDownstreamReturnExtension(extension: PharmacyDownstreamReturnExtension | undefined): void {
    this.#downstreamReturnExtension = extension
  }

  setLegacyDraftOwnershipGuard(guard: PharmacyLegacyDraftOwnershipGuard | undefined): void {
    this.#legacyDraftOwnershipGuard = guard
  }

  readUncommittedPrescriptionDraft(
    context: ActorContext,
    caseId: string,
  ): PrescriptionDraftItem[] | undefined {
    const state = this.#repository.findPrescriptionDraftState(context, caseId)
    if (state === undefined || state.draft_json === null) return undefined
    const parsed = prescriptionDraftContentSchema.parse(JSON.parse(state.draft_json))
    if (parsed.items.length === 0) return undefined
    return parsed.items.map(item => ({
      catalogItemId: item.catalogItemId,
      courseDays: item.courseDays,
      doseText: item.doseText,
      frequencyCode: item.frequencyCode,
      routeCode: item.routeCode,
      quantity: item.quantity,
      ...(item.instructions === undefined ? {} : { instructions: item.instructions }),
    }))
  }

  #assertLegacyDraftWritable(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    caseId: string,
    operationId: string,
    bypass?: boolean,
  ): void {
    if (bypass === true) return
    this.#legacyDraftOwnershipGuard?.assertLegacyDraftWritable({
      context,
      caseId,
      groupKind: 'prescription-sheet',
      operationId,
    })
  }

  #resolvePractitionerRoleDisplayName(
    context: ActorContext,
    practitionerRoleId: string,
  ): string | undefined {
    let roleResource: Record<string, unknown>
    try {
      roleResource = this.#fhir.read(context, 'PractitionerRole', practitionerRoleId)
    } catch (error) {
      if (error instanceof FhirRepositoryError && error.code === 'NOT_FOUND') return undefined
      throw error
    }
    const pracRef = z.object({
      practitioner: z.object({
        display: z.string().trim().min(1).optional(),
        reference: z.string().optional(),
      }).optional(),
    }).safeParse(roleResource).data?.practitioner
    if (pracRef?.display) return pracRef.display
    const pracId = pracRef?.reference?.startsWith('Practitioner/')
      ? pracRef.reference.slice('Practitioner/'.length)
      : undefined
    if (pracId === undefined) return undefined
    let pracResource: Record<string, unknown>
    try {
      pracResource = this.#fhir.read(context, 'Practitioner', pracId)
    } catch (error) {
      if (error instanceof FhirRepositoryError && error.code === 'NOT_FOUND') return undefined
      throw error
    }
    const name = z.object({
      name: z.array(z.object({
        family: z.string().trim().min(1).optional(),
        given: z.array(z.string().trim().min(1)).optional(),
        text: z.string().trim().min(1).optional(),
      })).optional(),
    }).safeParse(pracResource).data?.name?.[0]
    if (name?.text) return name.text
    const joined = `${name?.family ?? ''}${(name?.given ?? []).join('')}`.trim()
    return joined || undefined
  }

  catalogSlice(
    context: ActorContext,
    rows?: Array<PharmacyCatalogRow & { config_json: string }>,
  ) {
    const sourceRows = rows ?? this.#catalog.listActiveOutpatientMedications(context.workspaceId, context.epoch)
    const summary = (row: PharmacyCatalogRow) => ({
      id: row.item_id,
      nameEn: row.name_en,
      nameZh: row.name_zh,
      priceFen: row.price_fen,
      version: row.version,
    })
    const medications = sourceRows.flatMap(row => {
      const rawConfig = JSON.parse(row.config_json) as unknown
      if (!isOutpatientMedicationConfig(rawConfig)) {
        return []
      }
      const presentation = medicationPresentationSchema.safeParse(rawConfig)
      return [{
        config: legacyMedicationCatalogConfigSchema.parse(rawConfig),
        presentation: presentation.success ? presentation.data : {},
        rawConfig,
        row,
      }]
    })
    const medicationMetadata = (
      dose: string,
      presentation: z.infer<typeof medicationPresentationSchema>,
    ) => ({
      ...(presentation.product?.dosageForm === undefined
        ? {}
        : { dosageForm: presentation.product.dosageForm }),
      ...(presentation.product?.packageDescription === undefined
        ? {}
        : { packageDescription: presentation.product.packageDescription }),
      ...(presentation.packageInsert === undefined ? {} : { packageInsert: presentation.packageInsert }),
      strength: presentation.product?.strength ?? dose,
      ...(presentation.unit === undefined || presentation.unit === null ? {} : { unit: presentation.unit }),
    })
    const prescriptionConclusionSupported = this.prescriptionConclusionSupported(
      context,
      medications.map(({ rawConfig }) => rawConfig),
    )
    if (!prescriptionConclusionSupported) {
      return {
        medications: medications.map(({ config, presentation, row }) => {
          const routes = resolveCatalogMedicationRoutes({ ...config, product: presentation.product }, row.name_zh)
          return {
            ...summary(row),
            ...medicationMetadata(config.dose, presentation),
            ...routes,
            allowedCombinationIds: config.allowedCombinationIds,
            ...(config.safety ? { safety: config.safety } : {}),
            allowedDoseTexts: config.allowedDoseTexts,
            allowedFrequencyCodes: config.allowedFrequencyCodes,
            defaultDoseText: config.dose,
            defaultFrequencyCode: config.frequency,
          }
        }),
        prescriptionConclusionSupported: false as const,
      }
    }
    return {
      medications: medications.map(({ presentation, rawConfig, row }) => {
        const config = prescriptionMedicationCatalogConfigSchema.parse(rawConfig)
        const routes = resolveCatalogMedicationRoutes({ ...config, product: presentation.product }, row.name_zh)
        return {
          ...summary(row),
          ...medicationMetadata(config.dose, presentation),
          ...routes,
          allowedCombinationIds: config.allowedCombinationIds,
          ...(config.safety ? { safety: config.safety } : {}),
          allowedCourseDays: config.allowedCourseDays,
          allowedDoseTexts: config.allowedDoseTexts,
          allowedFrequencyCodes: config.allowedFrequencyCodes,
          allowedQuantities: config.allowedQuantities,
          defaultCourseDays: config.defaultCourseDays,
          defaultDoseText: config.dose,
          defaultFrequencyCode: config.frequency,
          defaultQuantity: config.defaultQuantity,
        }
      }),
      prescriptionConclusionSupported: true as const,
    }
  }

  doctorRecommendationMedications(context: ActorContext): DoctorRecommendationMedicationCatalogItem[] {
    this.#outpatient.assertRole(context, ['outpatient-doctor'])
    const rows = this.#catalog.listActiveOutpatientMedications(context.workspaceId, context.epoch)
    const catalog = this.catalogSlice(context, rows)
    if (!catalog.prescriptionConclusionSupported) return []
    const byId = new Map(rows.map(row => [row.item_id, row]))
    return catalog.medications.flatMap(({ packageInsert: _packageInsert, ...medication }) => {
      const row = byId.get(medication.id)!
      const presentation = recommendationMedicationPresentationSchema.parse(JSON.parse(row.config_json))
      return presentation.availableScopes !== undefined && !presentation.availableScopes.includes('outpatient')
        ? []
        : [{ ...medication, ...presentation }]
    })
  }

  medicationConclusionState(context: ActorContext, caseId: string) {
    const prescriptionDraftState = this.#repository.findPrescriptionDraftState(context, caseId)
    if (prescriptionDraftState === undefined) return undefined
    const prescriptionHistory = this.issuedPrescriptions(context, caseId)
    const activePrescriptions = prescriptionHistory.filter(isActiveOutpatientPrescription)
    const noMedicationHistory = this.noMedicationConclusionHistory(context, caseId)
    const noMedication = noMedicationHistory.find(item => !item.withdrawal)
    return {
      ...(prescriptionDraftState.draft_json === null
        ? {}
        : {
            draft: prescriptionDraftContentSchema.parse(
              JSON.parse(prescriptionDraftState.draft_json),
            ),
          }),
      draftVersion: prescriptionDraftState.version,
      ...(noMedication === undefined ? {} : { noMedication }),
      ...(noMedicationHistory.length ? { noMedicationHistory } : {}),
      ...(activePrescriptions.length > 0 ? { prescriptions: activePrescriptions } : {}),
      ...(prescriptionHistory.length > 0 ? { prescriptionHistory } : {}),
    }
  }

  completedCaseMedicationConclusion(context: ActorContext, caseId: string) {
    const supported = this.prescriptionConclusionSupportedInContext(context)
    const prescriptionHistory = this.issuedPrescriptions(context, caseId).map(prescription => ({
      ...prescription,
      withdrawalSupported: supported
        && (prescription.status === 'signed' || prescription.status === 'paid')
        && !this.prescriptionHasDispensedQuantity(context, prescription.id)
        && (!this.#isLocalPaymentRequired() || !this.#billing.prescriptionHasUnsettledFunds(context, prescription.id)),
    }))
    const activePrescriptions = prescriptionHistory.filter(isActiveOutpatientPrescription)
    const noMedicationHistory = this.noMedicationConclusionHistory(context, caseId)
    const noMedication = noMedicationHistory.find(item => !item.withdrawal)
    if (prescriptionHistory.length === 0 && !noMedicationHistory.length) return undefined
    return {
      ...(noMedication === undefined ? {} : { noMedication }),
      ...(noMedicationHistory.length ? { noMedicationHistory } : {}),
      ...(activePrescriptions.length > 0 ? { prescriptions: activePrescriptions } : {}),
      ...(prescriptionHistory.length > 0 ? { prescriptionHistory } : {}),
    }
  }

  medicationCompletionStatus(context: ActorContext, caseId: string) {
    const prescriptionDraft = this.#repository.findPrescriptionDraftState(context, caseId)
    return {
      hasDraft: prescriptionDraft?.draft_json !== null && prescriptionDraft?.draft_json !== undefined,
      hasIssuedPrescription: this.#repository.hasActivePrescriptionForCase(context, caseId),
      hasNoMedicationConclusion: this.noMedicationConclusion(context, caseId) !== undefined,
      prescriptionConclusionSupported: this.prescriptionConclusionSupportedInContext(context),
    }
  }

  hasNoMedicationConclusion(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, caseId: string): boolean {
    return this.#repository.hasNoMedicationConclusion(context, caseId)
  }

  hasActiveUndispensedPrescription(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, caseId: string): boolean {
    return this.#repository.hasActiveUndispensedPrescription(context, caseId)
  }

  listCasePrescriptionStatuses(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, caseId: string) {
    return this.#repository.listCasePrescriptionStatuses(context, caseId).map(row => ({
      prescriptionId: row.prescription_id,
      category: row.prescription_category,
      status: row.status,
      withdrawn: row.withdrawn,
    }))
  }

  listActiveOutpatientPrescriptionMedications(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): Array<{
    readonly catalogItemId: string
    readonly external: boolean
    readonly quantity: number
    readonly unit?: string | undefined
    readonly displayName: string
  }> {
    const snapshotSchema = z.object({
      display: z.string().optional(),
      genericName: z.string().optional(),
      unit: z.string().optional(),
    }).passthrough()
    return this.#repository.listActiveCasePrescriptionItems(context, caseId).map(item => {
      let displayName = item.medication_id
      let unit: string | undefined
      try {
        const parsed = snapshotSchema.safeParse(JSON.parse(item.medication_snapshot_json))
        if (parsed.success) {
          displayName = parsed.data.display ?? parsed.data.genericName ?? item.medication_id
          unit = parsed.data.unit
        }
      } catch {
        // Fallback to catalogItemId when snapshot JSON is malformed
      }
      return {
        catalogItemId: item.medication_id,
        external: item.prescription_category === 'external',
        quantity: item.quantity,
        ...(unit === undefined ? {} : { unit }),
        displayName,
      }
    })
  }

  readReturnedPrescriptionResolutionSnapshot(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ) {
    return this.#repository.readReturnedPrescriptionResolutionSnapshot(context, caseId)
  }

  findLatestUnresolvedReturnedPrescriptionId(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): string | undefined {
    return this.#repository.findLatestUnresolvedReturnedPrescriptionId(context, caseId)
  }

  hasUnresolvedReturnedPrescription(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, caseId: string): boolean {
    return this.#repository.hasUnresolvedReturnedPrescription(context, caseId)
  }

  hasPrescriptionDraftState(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, caseId: string): boolean {
    return this.#repository.hasPrescriptionDraftState(context, caseId)
  }

  readLegacyDraftPrescriptionSummary(context: ActorContext, caseId: string) {
    const prescription = this.#repository.findLegacyCasePrescription(context, caseId)
    if (prescription === undefined) return undefined
    const items = this.#repository.listLegacyPrescriptionItemDetails(context, prescription.prescription_id)
    return {
      id: prescription.prescription_id,
      items: items.map(item => ({
        doseText: item.dose_text,
        frequencyCode: item.frequency_code,
        medicationId: item.medication_id,
        medicationRequestId: item.medication_request_id,
        quantity: item.quantity,
        routeCode: medicationRouteSchema.parse(item.route_code),
        versionId: this.#fhir.read(context, 'MedicationRequest', item.medication_request_id).meta?.versionId ?? '1',
      })),
      number: prescription.prescription_number,
      status: prescription.status,
      version: prescription.version,
    }
  }

  listCasePrescriptionMedicationRequestIds(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): string[] {
    return this.#repository.listCasePrescriptionMedicationRequestIds(context, caseId)
  }

  readLegacyCasePrescription(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, caseId: string) {
    return this.#repository.findLegacyCasePrescription(context, caseId)
  }

  readLegacyDraftPrescriptionByCase(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, caseId: string) {
    return this.#repository.findLegacyDraftPrescriptionByCase(context, caseId)
  }

  readLegacyDraftPrescriptionById(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, prescriptionId: string) {
    return this.#repository.findLegacyDraftPrescriptionById(context, prescriptionId)
  }

  listLegacyPrescriptionItemsWithCatalog(context: ActorContext, prescriptionId: string) {
    const items = this.#repository.listLegacyPrescriptionItemDetails(context, prescriptionId)
    if (items.length === 0) return []
    const catalogRows = this.#catalog.listActiveOutpatientMedications(context.workspaceId, context.epoch)
    const catalogById = new Map(catalogRows.map(row => [row.item_id, row]))
    return items.flatMap(item => {
      const catalog = catalogById.get(item.medication_id)
      if (catalog === undefined) return []
      return [{
        code: catalog.code,
        config_json: catalog.config_json,
        course_days: item.course_days,
        dose_text: item.dose_text,
        frequency_code: item.frequency_code,
        medication_id: item.medication_id,
        medication_request_id: item.medication_request_id,
        name_en: catalog.name_en,
        name_zh: catalog.name_zh,
        price_fen: catalog.price_fen,
        quantity: item.quantity,
        route_code: item.route_code,
        version: catalog.version,
      }]
    })
  }

  listLegacyPrescriptionItemIds(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, prescriptionId: string): string[] {
    return this.#repository.listLegacyPrescriptionItemDetails(context, prescriptionId).map(item => item.medication_request_id)
  }

  countEpochPrescriptions(context: Pick<ActorContext, 'workspaceId' | 'epoch'>): number {
    return this.#repository.countEpochPrescriptions(context)
  }

  insertLegacyDraftPrescription(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    input: {
      readonly prescriptionId: string
      readonly caseId: string
      readonly prescriptionNumber: string
      readonly authoredBy: string
      readonly authoredAt: string
    },
  ): void {
    this.#repository.insertLegacyDraftPrescription(context, input)
  }

  incrementLegacyDraftPrescriptionVersion(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    prescriptionId: string,
    expectedVersion: number,
  ): boolean {
    return this.#repository.incrementLegacyDraftPrescriptionVersion(context, prescriptionId, expectedVersion)
  }

  insertLegacyPrescriptionItem(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    input: Parameters<PharmacyRepository['insertLegacyPrescriptionItem']>[1],
  ): void {
    this.#repository.insertLegacyPrescriptionItem(context, input)
  }

  updateLegacyPrescriptionItem(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    input: Parameters<PharmacyRepository['updateLegacyPrescriptionItem']>[1],
  ): void {
    this.#repository.updateLegacyPrescriptionItem(context, input)
  }

  deleteLegacyPrescriptionItem(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    prescriptionId: string,
    medicationRequestId: string,
  ): void {
    this.#repository.deleteLegacyPrescriptionItem(context, prescriptionId, medicationRequestId)
  }

  markLegacyPrescriptionSigned(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    prescriptionId: string,
    signedAt: string,
  ): void {
    this.#repository.markLegacyPrescriptionSigned(context, prescriptionId, signedAt)
  }

  freezeLegacyPrescriptionItemCoverage(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    prescriptionId: string,
    medicationRequestId: string,
    unitPriceFen: number,
    coverageJson: string,
  ): void {
    this.#repository.freezeLegacyPrescriptionItemCoverage(
      context,
      prescriptionId,
      medicationRequestId,
      unitPriceFen,
      coverageJson,
    )
  }

  savePrescriptionDraft(input: {
    bypassChangesetOwnershipGuard?: boolean | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    items: PrescriptionDraftItem[]
  }): CommandResponse<z.infer<typeof prescriptionDraftResponseSchema.shape.data>> {
    return this.#commands.execute({
      authorize: () => {
        this.#outpatient.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#outpatient.caseByEncounter(input.context, input.encounterId)
        this.#outpatient.assertCaseResponsibility(input.context, outpatientCase.case_id)
      },
      context: input.context,
      dataSchema: prescriptionDraftResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        encounterId: input.encounterId,
        expectedDraftVersion: input.expectedDraftVersion,
        items: input.items,
      },
      operation: 'encounter.save-prescription-draft',
    }, transaction => this.applySavePrescriptionDraft(transaction, input))
  }

  applySavePrescriptionDraft(_transaction: CommandTransaction, input: {
    bypassChangesetOwnershipGuard?: boolean | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    items: PrescriptionDraftItem[]
  }) {
    this.#outpatient.assertRole(input.context, ['outpatient-doctor'])
    this.assertPrescriptionConclusionSupported(input.context)
    const outpatientCase = this.#outpatient.caseByEncounter(input.context, input.encounterId)
    this.#outpatient.assertCaseResponsibility(input.context, outpatientCase.case_id)
    this.#assertLegacyDraftWritable(
      input.context,
      outpatientCase.case_id,
      'encounter.prescription.draft.set',
      input.bypassChangesetOwnershipGuard,
    )
    const encounter = this.#fhir.read(input.context, 'Encounter', input.encounterId)
    if (encounter.status !== 'in-progress' || outpatientCase.status === 'completed') {
      throw this.#workflowError(
        'WORKFLOW_CONFLICT',
        'The Encounter is not available for prescription editing',
        undefined,
        'PRESCRIPTION_ENCOUNTER_NOT_ACTIVE',
      )
    }
    this.#outpatient.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
    this.#outpatient.assertNoLegacyPrescriptionOwner(input.context, outpatientCase.case_id)
    if (this.#repository.hasNoMedicationConclusion(input.context, outpatientCase.case_id)) {
      throw this.#workflowError(
        'WORKFLOW_CONFLICT',
        'The Encounter already has a no-medication conclusion',
        undefined,
        'PRESCRIPTION_NO_MEDICATION_RECORDED',
      )
    }
    const resolvedMedications = this.#validatedPrescriptionDraftMedications(
      input.context,
      input.items,
      false,
      outpatientCase.patient_id,
      outpatientCase.case_id,
    )
    const current = this.#repository.findPrescriptionDraftState(input.context, outpatientCase.case_id)
    if ((current?.version ?? 0) !== input.expectedDraftVersion) {
      throw this.#workflowError(
        'WORKFLOW_CONFLICT',
        'The prescription draft version has changed',
        undefined,
        'PRESCRIPTION_DRAFT_STALE',
      )
    }
    const draft = prescriptionDraftContentSchema.parse({
      items: resolvedMedications.map(({ catalog: _catalog, external: _external, ...item }) => item),
    })
    const nextVersion = input.expectedDraftVersion + 1
    const updatedAt = this.#contextPort.virtualTime(input.context)
    if (current === undefined) {
      this.#repository.insertPrescriptionDraftState(input.context, {
        caseId: outpatientCase.case_id,
        version: nextVersion,
        draftJson: JSON.stringify(draft),
        updatedBy: input.context.actorId,
        updatedAt,
      })
    } else {
      const updated = this.#repository.updatePrescriptionDraftStateOptimistic(input.context, {
        caseId: outpatientCase.case_id,
        expectedVersion: input.expectedDraftVersion,
        nextVersion,
        draftJson: JSON.stringify(draft),
        updatedBy: input.context.actorId,
        updatedAt,
      })
      if (!updated) {
        throw this.#workflowError(
          'WORKFLOW_CONFLICT',
          'The prescription draft version has changed',
          undefined,
          'PRESCRIPTION_DRAFT_STALE',
        )
      }
    }
    return {
      data: { draftVersion: nextVersion },
      effects: [{
        kind: current === undefined ? 'created' as const : 'updated' as const,
        reference: `PrescriptionDraft/${outpatientCase.case_id}`,
        versionId: String(nextVersion),
      }],
    }
  }

  deletePrescriptionDraft(input: {
    bypassChangesetOwnershipGuard?: boolean | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof prescriptionDraftResponseSchema.shape.data>> {
    return this.#commands.execute({
      authorize: () => {
        this.#outpatient.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#outpatient.caseByEncounter(input.context, input.encounterId)
        this.#outpatient.assertCaseResponsibility(input.context, outpatientCase.case_id)
      },
      context: input.context,
      dataSchema: prescriptionDraftResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        encounterId: input.encounterId,
        expectedDraftVersion: input.expectedDraftVersion,
      },
      mapExpectedVersionConflict: error => this.#outpatient.expectedVersionWorkflowError(error, {
        code: 'WORKFLOW_CONFLICT',
        currentStatus: this.prescriptionDraftConflictStatus(
          input.context,
          input.encounterId,
        ),
        message: 'A prescription draft resource version has changed',
        owner: 'prescription-draft',
        resource: `Encounter/${input.encounterId}`,
      }),
      operation: 'encounter.delete-prescription-draft',
    }, () => {
      this.assertPrescriptionConclusionSupported(input.context)
      const outpatientCase = this.#outpatient.caseByEncounter(input.context, input.encounterId)
      this.#assertLegacyDraftWritable(
        input.context,
        outpatientCase.case_id,
        'encounter.prescription.draft.delete',
        input.bypassChangesetOwnershipGuard,
      )
      const encounter = this.#fhir.read(input.context, 'Encounter', input.encounterId)
      if (encounter.status !== 'in-progress' || outpatientCase.status === 'completed') {
        throw this.#workflowError(
          'WORKFLOW_CONFLICT',
          'The prescription draft cannot be deleted',
          {
            currentStatus: 'closed',
            owner: 'prescription-draft',
            resource: `PrescriptionDraft/${outpatientCase.case_id}`,
          },
        )
      }
      this.#outpatient.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
      const state = this.#repository.findPrescriptionDraftState(input.context, outpatientCase.case_id)
      if (state === undefined) {
        throw this.#workflowError(
          'WORKFLOW_CONFLICT',
          'The prescription draft does not exist',
          {
            currentStatus: 'missing',
            expectedVersion: String(input.expectedDraftVersion),
            owner: 'prescription-draft',
            resource: `PrescriptionDraft/${outpatientCase.case_id}`,
          },
        )
      }
      if (state.draft_json === null) {
        throw this.#workflowError(
          'WORKFLOW_CONFLICT',
          `The prescription draft is empty at version ${state.version}`,
          {
            currentStatus: 'empty',
            currentVersion: String(state.version),
            expectedVersion: String(input.expectedDraftVersion),
            owner: 'prescription-draft',
            resource: `PrescriptionDraft/${outpatientCase.case_id}`,
          },
        )
      }
      if (state.version !== input.expectedDraftVersion) {
        throw this.#workflowError(
          'WORKFLOW_CONFLICT',
          `The prescription draft is at version ${state.version}; expected version ${input.expectedDraftVersion}`,
          {
            currentStatus: 'draft',
            currentVersion: String(state.version),
            expectedVersion: String(input.expectedDraftVersion),
            owner: 'prescription-draft',
            resource: `PrescriptionDraft/${outpatientCase.case_id}`,
          },
        )
      }
      const draftVersion = state.version + 1
      const updated = this.#repository.updatePrescriptionDraftStateOptimistic(input.context, {
        caseId: outpatientCase.case_id,
        expectedVersion: state.version,
        nextVersion: draftVersion,
        draftJson: null,
        updatedBy: input.context.actorId,
        updatedAt: this.#contextPort.virtualTime(input.context),
        requireNonNullDraft: true,
      })
      if (!updated) {
        throw this.#workflowError('WORKFLOW_CONFLICT', 'The prescription draft version has changed')
      }
      return {
        data: { draftVersion },
        effects: [{
          kind: 'updated' as const,
          reference: `PrescriptionDraft/${outpatientCase.case_id}`,
          versionId: String(draftVersion),
        }],
      }
    })
  }

  issuePrescription(input: {
    clinicalOverride?: ClinicalOverrideInput | undefined
    context: ActorContext
    draftingAgentActorIds?: readonly string[] | undefined
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof issuePrescriptionResponseSchema.shape.data>> {
    return this.#commands.execute({
      authorize: () => {
        this.#outpatient.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#outpatient.caseByEncounter(input.context, input.encounterId)
        this.#outpatient.assertCaseResponsibility(input.context, outpatientCase.case_id)
      },
      context: input.context,
      dataSchema: issuePrescriptionResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        encounterId: input.encounterId,
        expectedDraftVersion: input.expectedDraftVersion,
        ...(input.clinicalOverride === undefined ? {} : { clinicalOverride: input.clinicalOverride }),
      },
      normalizeReplayData: normalizeLegacyIssuePrescriptionReplayData,
      operation: 'encounter.issue-prescription',
    }, transaction => this.applyIssuePrescription(transaction, input))
  }

  applyIssuePrescription(
    transaction: CommandTransaction,
    input: {
      clinicalOverride?: ClinicalOverrideInput | undefined
      context: ActorContext
      draftingAgentActorIds?: readonly string[] | undefined
      encounterId: string
      expectedDraftVersion: number
      expectedVersions: Record<string, string>
      idempotencyKey: string
    },
  ) {
    this.#outpatient.assertRole(input.context, ['outpatient-doctor'])
    this.assertPrescriptionConclusionSupported(input.context)
    if (input.context.practitionerRoleId === undefined) {
      throw this.#workflowError('ROLE_NOT_ALLOWED', 'A Practitioner Role is required to issue a prescription')
    }
    const outpatientCase = this.#outpatient.caseByEncounter(input.context, input.encounterId)
    this.#outpatient.assertCaseResponsibility(input.context, outpatientCase.case_id)
    const encounter = transaction.fhir.read(input.context, 'Encounter', input.encounterId)
    if (encounter.status !== 'in-progress' || outpatientCase.status === 'completed') {
      throw this.#workflowError(
        'WORKFLOW_CONFLICT',
        'The Encounter is not available for prescription issuing',
        undefined,
        'PRESCRIPTION_ENCOUNTER_NOT_ACTIVE',
      )
    }
    this.#outpatient.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
    this.#outpatient.assertNoLegacyPrescriptionOwner(input.context, outpatientCase.case_id)
    if (this.#repository.hasNoMedicationConclusion(input.context, outpatientCase.case_id)) {
      throw this.#workflowError(
        'WORKFLOW_CONFLICT',
        'The Encounter already has a no-medication conclusion',
        undefined,
        'PRESCRIPTION_NO_MEDICATION_RECORDED',
      )
    }
    const state = this.#repository.findPrescriptionDraftState(input.context, outpatientCase.case_id)
    if (
      state === undefined
      || state.draft_json === null
      || state.version !== input.expectedDraftVersion
    ) {
      throw this.#workflowError(
        'WORKFLOW_CONFLICT',
        'The prescription draft version has changed',
        undefined,
        'PRESCRIPTION_DRAFT_STALE',
      )
    }
    this.#outpatient.assertOutpatientOrderPrerequisites(input.context, outpatientCase.case_id, 'prescription')
    const draft = prescriptionDraftContentSchema.parse(JSON.parse(state.draft_json))
    const medications = this.#validatedPrescriptionDraftMedications(
      input.context,
      draft.items,
      true,
      outpatientCase.patient_id,
      outpatientCase.case_id,
    )
    const activeLocalIds = [...new Set(
      this.#repository.listActiveCasePrescriptionItems(input.context, outpatientCase.case_id)
        .filter(item => item.prescription_category !== 'external')
        .map(item => item.medication_id),
    )]
    const activeLocalCatalogRows = activeLocalIds.length === 0
      ? []
      : this.#catalog.listOutpatientMedicationsByIds(
          input.context.workspaceId,
          input.context.epoch,
          activeLocalIds,
        )
    const combinedLocalCatalogById = new Map<string, PharmacyCatalogRow>()
    for (const medication of medications) {
      if (!medication.external) {
        combinedLocalCatalogById.set(medication.catalogItemId, medication.catalog)
      }
    }
    for (const activeRow of activeLocalCatalogRows) {
      if (!combinedLocalCatalogById.has(activeRow.item_id)) {
        combinedLocalCatalogById.set(activeRow.item_id, activeRow)
      }
    }
    const combinedLocalCatalogEntries = [...combinedLocalCatalogById.entries()]
    this.assertMedicationAllergies(
      input.context,
      outpatientCase.patient_id,
      combinedLocalCatalogEntries.map(([, catalog]) => catalog),
      'PRESCRIPTION_ALLERGY_CONFLICT',
    )
    const confirmedDiagnoses = this.#outpatient.confirmedDiagnoses(
      input.context,
      outpatientCase.case_id,
    )
    const definitive = confirmedDiagnoses?.entries.filter(entry => entry.verificationStatus === 'confirmed') ?? []
    const confirmedDiagnosisIds = new Set(definitive.map(entry => entry.catalogItemId))
    if (!definitive.some(entry => entry.role === 'primary')) {
      throw this.#workflowError(
        'WORKFLOW_CONFLICT',
        'A confirmed diagnosis is required to issue a prescription',
        undefined,
        'PRESCRIPTION_DIAGNOSIS_UNCONFIRMED',
      )
    }
    const confirmedCodes = definitive.map(entry => entry.code)
    const disallowedIds = combinedLocalCatalogEntries.filter(([, catalog]) => {
      const config = prescriptionMedicationCatalogConfigSchema.parse(
        JSON.parse(catalog.config_json ?? '{}') as unknown,
      )
      return config.safety
        ? !medicationIndicationMatches(config.safety.indicationPrefixes, confirmedCodes)
        : !config.allowedDiagnosisCatalogItemIds.some(id => confirmedDiagnosisIds.has(id))
    }).map(([catalogItemId]) => catalogItemId)
    if (disallowedIds.length > 0) {
      throw this.#workflowError(
        'CATALOG_CONFLICT',
        `The confirmed diagnosis does not allow ${disallowedIds.join(', ')}`,
        undefined,
        'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED',
        undefined,
        disallowedIds.length === 1 ? disallowedIds[0] : undefined,
        { medicationCatalogItemIds: disallowedIds },
      )
    }
    const quality = this.#cds.enforceClinicalQuality(input.context, {
      check: this.#cds.evaluateOutpatientPrescriptionQuality(input.context, {
        caseId: outpatientCase.case_id,
        patientId: outpatientCase.patient_id,
        diagnosisCodes: confirmedCodes,
        medications: medications
          .filter(medication => !medication.external)
          .map(medication => this.#qualityMedication(input.context, medication)),
      }),
      operation: 'encounter.issue-prescription',
      override: input.clinicalOverride,
      patientId: outpatientCase.patient_id,
      subjectReference: `Encounter/${input.encounterId}`,
    })

    const buckets = splitOutpatientPrescriptionItems(medications)
    const batchId = uuidv7()
    const authoredAt = this.#contextPort.virtualTime(input.context)
    const basePrescriptionCount = this.#repository.countPrescriptions(input.context)
    const authoredByName = this.#resolvePractitionerRoleDisplayName(
      input.context,
      input.context.practitionerRoleId,
    )
    const prescriptions: Array<z.infer<typeof issuedPrescriptionSchema>> = []
    const effects: CommandEffect[] = []
    const allMedicationRequestIds: string[] = []

    for (const [bucketIndex, bucket] of buckets.entries()) {
      const prescriptionId = uuidv7()
      const prescriptionNumber
        = `CM-RX-${authoredAt.slice(0, 10).replaceAll('-', '')}-${String(basePrescriptionCount + bucketIndex + 1).padStart(4, '0')}`
      this.#repository.insertPrescription(input.context, {
        prescriptionId,
        caseId: outpatientCase.case_id,
        prescriptionNumber,
        prescriptionCategory: bucket.category,
        batchId,
        batchSequence: bucket.batchSequence,
        batchTotal: bucket.batchTotal,
        authoredBy: input.context.actorId,
        authoredByPractitionerRoleId: input.context.practitionerRoleId,
        authoredAt,
      })
      const issuedItems = bucket.items.map((medication) => {
        const medicationResourceId = medication.external ? uuidv7() : medication.catalogItemId
        if (medication.external) {
          transaction.fhir.create(input.context, {
            resourceType: 'Medication',
            id: medicationResourceId,
            status: 'active',
            code: {
              coding: [{
                code: medication.catalog.code,
                display: medication.catalog.name_zh,
                system: medication.referenceProduct?.system,
                version: medication.referenceProduct?.version,
              }],
              text: medication.catalog.name_zh,
            },
            doseForm: { text: medication.referenceProduct?.dosageForm },
            marketingAuthorizationHolder: {
              display: medication.referenceProduct?.manufacturer,
            },
          })
        }
        const medicationRequest = transaction.fhir.create(input.context, {
          resourceType: 'MedicationRequest',
          id: uuidv7(),
          status: 'active',
          intent: 'order',
          medication: {
            reference: {
              display: medication.catalog.name_zh,
              reference: `Medication/${medicationResourceId}`,
            },
          },
          subject: { reference: `Patient/${outpatientCase.patient_id}` },
          encounter: { reference: `Encounter/${input.encounterId}` },
          authoredOn: authoredAt,
          requester: { reference: `PractitionerRole/${input.context.practitionerRoleId}` },
          dosageInstruction: [{
            ...(medication.instructions === undefined ? {} : { patientInstruction: medication.instructions }),
            route: medicationRouteConcept(medication.routeCode),
            text: `${medication.doseText} ${medication.frequencyCode} for ${medication.courseDays} days`,
            timing: {
              repeat: {
                boundsDuration: {
                  code: 'd',
                  system: 'http://unitsofmeasure.org',
                  unit: 'days',
                  value: medication.courseDays,
                },
              },
            },
          }],
          dispenseRequest: { quantity: { value: medication.quantity } },
          groupIdentifier: {
            system: 'https://caizongyuan.github.io/clinmesh/fhir/prescription-number',
            value: prescriptionNumber,
          },
        })
        const localPresentation = medication.referenceProduct !== undefined
          ? undefined
          : parseCatalogMedicationPresentation(medication.catalog.config_json)
        const storedReferenceProduct = medication.referenceProduct === undefined
          ? undefined
          : referenceMedicationProductSchema.parse({
              approvalNumber: medication.referenceProduct.approvalNumber,
              brandName: medication.referenceProduct.brandName,
              code: medication.referenceProduct.code,
              dosageForm: medication.referenceProduct.dosageForm,
              genericName: medication.referenceProduct.genericName,
              id: medication.referenceProduct.id,
              manufacturer: medication.referenceProduct.manufacturer,
              packageDescription: medication.referenceProduct.packageDescription,
              sourceLocator: medication.referenceProduct.sourceLocator,
              status: medication.referenceProduct.status,
              strength: medication.referenceProduct.strength,
              system: medication.referenceProduct.system,
              version: medication.referenceProduct.version,
            })
        this.#repository.insertPrescriptionItem(input.context, {
          prescriptionId,
          medicationRequestId: medicationRequest.id,
          medicationId: medication.catalogItemId,
          medicationSnapshotJson: JSON.stringify(storedReferenceProduct ?? {
            code: medication.catalog.code,
            display: medication.catalog.name_zh,
            id: medication.catalogItemId,
            ...(localPresentation?.packageDescription === undefined ? {} : { packageDescription: localPresentation.packageDescription }),
            sourceLocator: 'operational:outpatient_catalog',
            ...(localPresentation?.strength === undefined ? {} : { strength: localPresentation.strength }),
            system: 'urn:clinmesh:operational:medication',
            ...(localPresentation?.unit === undefined ? {} : { unit: localPresentation.unit }),
            version: String(medication.catalog.version),
          }),
          quantity: medication.quantity,
          doseText: medication.doseText,
          frequencyCode: medication.frequencyCode,
          routeCode: medication.routeCode,
          courseDays: medication.courseDays,
          unitPriceFen: medication.external ? 0 : medication.catalog.price_fen,
          coverageJson: medication.external
            ? null
            : freezeCatalogCoverageJson(
                `synthetic-med:${medication.catalogItemId}`,
                `item-v${medication.catalog.version}`,
                readConfigInsuranceCoverage(medication.catalog.config_json),
              ),
        })
        allMedicationRequestIds.push(medicationRequest.id)
        return {
          catalogItemId: medication.catalogItemId,
          courseDays: medication.courseDays,
          display: medication.catalog.name_zh,
          doseText: medication.doseText,
          frequencyCode: medication.frequencyCode,
          ...(medication.instructions === undefined ? {} : { instructions: medication.instructions }),
          medicationRequestId: medicationRequest.id,
          medicationRequestVersion: medicationRequest.meta?.versionId ?? '1',
          ...(medication.referenceProduct !== undefined
            ? {
                packageDescription: medication.referenceProduct.packageDescription,
                referenceProduct: medication.referenceProduct,
                strength: medication.referenceProduct.strength,
              }
            : {
                ...(localPresentation?.packageDescription === undefined ? {} : { packageDescription: localPresentation.packageDescription }),
                ...(localPresentation?.strength === undefined ? {} : { strength: localPresentation.strength }),
                ...(localPresentation?.unit === undefined ? {} : { unit: localPresentation.unit }),
              }),
          quantity: medication.quantity,
          routeCode: medication.routeCode,
        }
      })

      effects.push(
        {
          kind: 'created' as const,
          reference: `Prescription/${prescriptionId}`,
          versionId: '1',
        },
        ...issuedItems.map(item => ({
          kind: 'created' as const,
          reference: `MedicationRequest/${item.medicationRequestId}`,
          versionId: item.medicationRequestVersion,
        })),
      )

      const isExternalPrescription = bucket.category === 'external'
      if (!isExternalPrescription && this.#isLocalPaymentRequired()) {
        const medicationTotalFen = bucket.items.reduce(
          (total, medication) => total + medication.catalog.price_fen * medication.quantity,
          0,
        )
        const totalQuantity = bucket.items.reduce((total, medication) => total + medication.quantity, 0)
        const chargeItemId = uuidv7()
        const chargeId = uuidv7()
        const chargeItem = transaction.fhir.create(input.context, {
          resourceType: 'ChargeItem',
          id: chargeItemId,
          status: 'billable',
          code: { text: `Prescription ${prescriptionNumber}` },
          subject: { reference: `Patient/${outpatientCase.patient_id}` },
          encounter: { reference: `Encounter/${input.encounterId}` },
          account: [{ reference: `Account/${outpatientCase.account_id}` }],
          occurrenceDateTime: authoredAt,
          quantity: { value: totalQuantity },
          ...(new Set(bucket.items.map(medication => medication.catalog.price_fen)).size === 1
            ? {
                unitPriceComponent: {
                  amount: { currency: 'CNY', value: (bucket.items[0]?.catalog.price_fen ?? 0) / 100 },
                },
              }
            : {}),
          totalPriceComponent: { amount: { currency: 'CNY', value: medicationTotalFen / 100 } },
        }, { sourceModule: 'billing' })
        this.#billing.recordOutpatientPrescriptionCharge(input.context, {
          chargeId,
          caseId: outpatientCase.case_id,
          accountId: outpatientCase.account_id,
          chargeItemId,
          sourceReference: `Prescription/${prescriptionId}`,
          quantity: totalQuantity,
          unitPriceFen: bucket.items.length === 1 ? bucket.items[0]?.catalog.price_fen ?? 0 : medicationTotalFen,
          totalFen: medicationTotalFen,
          createdAt: authoredAt,
          prescriptionNumber,
          batchSequence: bucket.batchSequence,
          batchTotal: bucket.batchTotal,
        })
        effects.push({
          kind: 'created' as const,
          reference: `ChargeItem/${chargeItem.id}`,
          versionId: chargeItem.meta?.versionId ?? '1',
        })
      } else if (!isExternalPrescription && !this.#isLocalPaymentRequired()) {
        transaction.enqueue({
          dedupKey: `pharmacy-ready:${outpatientCase.case_id}:${prescriptionId}`,
          kind: 'pharmacy.ready',
          payload: {
            caseId: outpatientCase.case_id,
            prescriptionId,
          },
        })
      }

      prescriptions.push(issuedPrescriptionSchema.parse({
        authoredAt,
        ...(authoredByName === undefined ? {} : { authoredByName }),
        authoredByPractitionerRoleId: input.context.practitionerRoleId,
        batchId,
        batchSequence: bucket.batchSequence,
        batchTotal: bucket.batchTotal,
        category: bucket.category,
        id: prescriptionId,
        items: issuedItems,
        number: prescriptionNumber,
        status: 'signed',
        version: 1,
      }))
    }

    const draftVersion = state.version + 1
    const updatedDraft = this.#repository.updatePrescriptionDraftStateOptimistic(input.context, {
      caseId: outpatientCase.case_id,
      expectedVersion: state.version,
      nextVersion: draftVersion,
      draftJson: null,
      updatedBy: input.context.actorId,
      updatedAt: authoredAt,
      requireNonNullDraft: true,
    })
    if (!updatedDraft) {
      throw this.#workflowError(
        'WORKFLOW_CONFLICT',
        'The prescription draft version has changed',
        undefined,
        'PRESCRIPTION_DRAFT_STALE',
      )
    }
    if (input.draftingAgentActorIds !== undefined) {
      const provenanceId = uuidv7()
      const provenance = transaction.fhir.createImmutable(input.context, {
        resourceType: 'Provenance',
        id: provenanceId,
        target: allMedicationRequestIds.map(id => ({ reference: `MedicationRequest/${id}` })),
        recorded: authoredAt,
        activity: { text: 'Outpatient prescription signing' },
        agent: provenanceAgents(input.context, 'Prescription signer', {
          draftingAgentActorIds: input.draftingAgentActorIds,
        }),
      })
      effects.push({
        kind: 'created' as const,
        reference: `Provenance/${provenance.id}`,
        versionId: provenance.meta?.versionId ?? '1',
      })
    }
    effects.push(
      {
        kind: 'updated' as const,
        reference: `PrescriptionDraft/${outpatientCase.case_id}`,
        versionId: String(draftVersion),
      },
      ...quality.effects,
    )
    return {
      data: { draftVersion, prescriptions },
      effects,
      ...(quality.receipt === undefined ? {} : { clinicalQuality: quality.receipt }),
    }
  }

  confirmNoMedication(input: {
    context: ActorContext
    draftingAgentActorIds?: readonly string[] | undefined
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof confirmNoMedicationResponseSchema.shape.data>> {
    return this.#commands.execute({
      authorize: () => {
        this.#outpatient.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#outpatient.caseByEncounter(input.context, input.encounterId)
        this.#outpatient.assertCaseResponsibility(input.context, outpatientCase.case_id)
      },
      context: input.context,
      dataSchema: confirmNoMedicationResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        encounterId: input.encounterId,
        expectedDraftVersion: input.expectedDraftVersion,
      },
      operation: 'encounter.confirm-no-medication',
    }, transaction => {
      this.#outpatient.assertRole(input.context, ['outpatient-doctor'])
      this.assertPrescriptionConclusionSupported(input.context)
      if (input.context.practitionerRoleId === undefined) {
        throw this.#workflowError(
          'ROLE_NOT_ALLOWED',
          'A Practitioner Role is required to confirm no medication',
        )
      }
      const outpatientCase = this.#outpatient.caseByEncounter(input.context, input.encounterId)
      const encounter = this.#fhir.read(input.context, 'Encounter', input.encounterId)
      if (encounter.status !== 'in-progress' || outpatientCase.status === 'completed') {
        throw this.#workflowError(
          'WORKFLOW_CONFLICT',
          'The Encounter is not available for a medication conclusion',
        )
      }
      this.#outpatient.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
      this.#outpatient.assertNoLegacyPrescriptionOwner(input.context, outpatientCase.case_id)
      if (this.#repository.hasActivePrescriptionForCase(input.context, outpatientCase.case_id)) {
        throw this.#workflowError(
          'WORKFLOW_CONFLICT',
          'The Encounter already has an active prescription',
        )
      }
      if (this.#repository.hasNoMedicationConclusion(input.context, outpatientCase.case_id)) {
        throw this.#workflowError(
          'WORKFLOW_CONFLICT',
          'The Encounter already has a no-medication conclusion',
        )
      }
      const draftState = this.#repository.findPrescriptionDraftState(input.context, outpatientCase.case_id)
      if ((draftState?.version ?? 0) !== input.expectedDraftVersion) {
        throw this.#workflowError('WORKFLOW_CONFLICT', 'The prescription draft version has changed')
      }
      this.#outpatient.assertOutpatientOrderPrerequisites(input.context, outpatientCase.case_id, 'no-medication')
      const authoredAt = this.#contextPort.virtualTime(input.context)
      const conclusionId = uuidv7()
      this.#repository.insertNoMedicationConclusion(input.context, {
        conclusionId,
        caseId: outpatientCase.case_id,
        authoredByActorId: input.context.actorId,
        authoredByPractitionerRoleId: input.context.practitionerRoleId,
        authoredAt,
      })
      const draftVersion = input.expectedDraftVersion + 1
      if (draftState === undefined) {
        this.#repository.insertPrescriptionDraftState(input.context, {
          caseId: outpatientCase.case_id,
          version: draftVersion,
          draftJson: null,
          updatedBy: input.context.actorId,
          updatedAt: authoredAt,
        })
      } else {
        const updated = this.#repository.updatePrescriptionDraftStateOptimistic(input.context, {
          caseId: outpatientCase.case_id,
          expectedVersion: input.expectedDraftVersion,
          nextVersion: draftVersion,
          draftJson: null,
          updatedBy: input.context.actorId,
          updatedAt: authoredAt,
        })
        if (!updated) {
          throw this.#workflowError('WORKFLOW_CONFLICT', 'The prescription draft version has changed')
        }
      }
      let provenanceEffect: CommandEffect | undefined
      if (input.draftingAgentActorIds !== undefined) {
        const provenanceId = uuidv7()
        const provenance = transaction.fhir.createImmutable(input.context, {
          resourceType: 'Provenance',
          id: provenanceId,
          target: [{ reference: `Encounter/${input.encounterId}` }],
          recorded: authoredAt,
          activity: { text: 'Outpatient no-medication conclusion signing' },
          agent: provenanceAgents(input.context, 'Medication conclusion signer', {
            draftingAgentActorIds: input.draftingAgentActorIds,
          }),
        })
        provenanceEffect = {
          kind: 'created' as const,
          reference: `Provenance/${provenance.id}`,
          versionId: provenance.meta?.versionId ?? '1',
        }
      }
      const noMedication = noMedicationConclusionSchema.parse({
        authoredAt,
        authoredByActorId: input.context.actorId,
        authoredByPractitionerRoleId: input.context.practitionerRoleId,
        id: conclusionId,
        version: 1,
      })
      return {
        data: { draftVersion, noMedication },
        effects: [
          {
            kind: 'created' as const,
            reference: `NoMedicationConclusion/${conclusionId}`,
            versionId: '1',
          },
          ...(provenanceEffect === undefined ? [] : [provenanceEffect]),
          {
            kind: draftState === undefined ? 'created' as const : 'updated' as const,
            reference: `PrescriptionDraft/${outpatientCase.case_id}`,
            versionId: String(draftVersion),
          },
        ],
      }
    })
  }

  executeChangesetPrescriptionSheetGroup(input: {
    readonly context: ActorContext
    readonly caseId: string
    readonly encounterId: string
    readonly payload: Record<string, unknown>
    readonly expectedVersions: Readonly<Record<string, string>>
    readonly idempotencyKey: string
    readonly clinicalOverride?: ClinicalOverrideInput | undefined
    readonly draftingAgentActorIds?: readonly string[] | undefined
  }): PharmacyChangesetExecutionResult {
    const encounterRef = `Encounter/${input.encounterId}`
    const encounterVersion = input.expectedVersions[encounterRef]
    if (encounterVersion === undefined) {
      throw this.#workflowError('WORKFLOW_CONFLICT', `Expected versions must include ${encounterRef}`)
    }
    const parsed = prescriptionSheetGroupPayloadSchema.parse(input.payload)
    if (parsed.items.length === 0) {
      throw this.#workflowError('WORKFLOW_CONFLICT', '处方组缺少可签发的药品条目')
    }
    const catalogDefaultDaysById = new Map<string, number>()
    const catalogSlice = this.catalogSlice(input.context)
    if (catalogSlice.prescriptionConclusionSupported) {
      for (const medication of catalogSlice.medications) {
        catalogDefaultDaysById.set(medication.id, medication.defaultCourseDays)
      }
    }
    const items: PrescriptionDraftItem[] = parsed.items.map(item => ({
      catalogItemId: item.catalogItemId,
      courseDays: item.courseDays ?? catalogDefaultDaysById.get(item.catalogItemId) ?? 7,
      doseText: item.doseText,
      frequencyCode: item.frequencyCode,
      ...(item.instructions === undefined ? {} : { instructions: item.instructions }),
      quantity: item.quantity,
      routeCode: item.routeCode,
    }))
    const currentDraftVersion = this.#repository.findPrescriptionDraftState(
      input.context,
      input.caseId,
    )?.version ?? 0
    const draftResult = this.savePrescriptionDraft({
      bypassChangesetOwnershipGuard: true,
      context: input.context,
      encounterId: input.encounterId,
      expectedDraftVersion: currentDraftVersion,
      expectedVersions: { [encounterRef]: encounterVersion },
      idempotencyKey: `${input.idempotencyKey}:draft`,
      items,
    })
    const issueResult = this.issuePrescription({
      clinicalOverride: input.clinicalOverride,
      context: input.context,
      draftingAgentActorIds: input.draftingAgentActorIds ?? [],
      encounterId: input.encounterId,
      expectedDraftVersion: draftResult.data.draftVersion,
      expectedVersions: { [encounterRef]: encounterVersion },
      idempotencyKey: input.idempotencyKey,
    })
    const provenanceRef = issueResult.effects.find(effect => effect.reference.startsWith('Provenance/'))?.reference
    return {
      catalogOperationId: 'encounter.prescription.issue',
      commandOperation: 'encounter.issue-prescription',
      data: {
        ...(issueResult.data as Record<string, unknown>),
        ...(provenanceRef === undefined ? {} : { provenanceId: provenanceRef.slice('Provenance/'.length) }),
      },
      effects: [...draftResult.effects, ...issueResult.effects],
      warnings: [...draftResult.warnings, ...issueResult.warnings],
      updatedVersions: {},
    }
  }

  executeChangesetMedicationConclusionGroup(input: {
    readonly context: ActorContext
    readonly caseId: string
    readonly encounterId: string
    readonly payload: Record<string, unknown>
    readonly expectedVersions: Readonly<Record<string, string>>
    readonly idempotencyKey: string
    readonly draftingAgentActorIds?: readonly string[] | undefined
  }): PharmacyChangesetExecutionResult {
    const encounterRef = `Encounter/${input.encounterId}`
    const encounterVersion = input.expectedVersions[encounterRef]
    if (encounterVersion === undefined) {
      throw this.#workflowError('WORKFLOW_CONFLICT', `Expected versions must include ${encounterRef}`)
    }
    const parsed = medicationConclusionGroupPayloadSchema.parse(input.payload)
    if (parsed.decision !== 'no-medication') {
      throw this.#workflowError('WORKFLOW_CONFLICT', '无需用药组须明确设置 decision 为 no-medication')
    }
    const currentDraftVersion = this.#repository.findPrescriptionDraftState(
      input.context,
      input.caseId,
    )?.version ?? 0
    const confirmResult = this.confirmNoMedication({
      context: input.context,
      draftingAgentActorIds: input.draftingAgentActorIds ?? [],
      encounterId: input.encounterId,
      expectedDraftVersion: currentDraftVersion,
      expectedVersions: { [encounterRef]: encounterVersion },
      idempotencyKey: input.idempotencyKey,
    })
    const provenanceRef = confirmResult.effects.find(effect => effect.reference.startsWith('Provenance/'))?.reference
    return {
      catalogOperationId: 'encounter.medication-conclusion.confirm-none',
      commandOperation: 'encounter.confirm-no-medication',
      data: {
        ...(confirmResult.data as Record<string, unknown>),
        ...(provenanceRef === undefined ? {} : { provenanceId: provenanceRef.slice('Provenance/'.length) }),
      },
      effects: confirmResult.effects,
      warnings: confirmResult.warnings,
      updatedVersions: {},
    }
  }

  withdrawNoMedication(input: {
    context: ActorContext
    encounterId: string
    conclusionId: string
    expectedConclusionVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof withdrawNoMedicationResponseSchema.shape.data>> {
    return this.#commands.execute({
      authorize: () => {
        this.#outpatient.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#outpatient.caseByEncounter(input.context, input.encounterId)
        this.#outpatient.assertCaseResponsibility(input.context, outpatientCase.case_id)
      },
      context: input.context,
      dataSchema: withdrawNoMedicationResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        encounterId: input.encounterId,
        conclusionId: input.conclusionId,
        expectedConclusionVersion: input.expectedConclusionVersion,
      },
      operation: 'encounter.withdraw-no-medication',
    }, () => {
      this.#outpatient.assertRole(input.context, ['outpatient-doctor'])
      this.assertPrescriptionConclusionSupported(input.context)
      if (input.context.practitionerRoleId === undefined) {
        throw this.#workflowError(
          'ROLE_NOT_ALLOWED',
          'A Practitioner Role is required to withdraw a no-medication conclusion',
        )
      }
      const outpatientCase = this.#outpatient.caseByEncounter(input.context, input.encounterId)
      const encounter = this.#fhir.read(input.context, 'Encounter', input.encounterId)
      if (encounter.status !== 'in-progress' || outpatientCase.status === 'completed') {
        throw this.#workflowError(
          'WORKFLOW_CONFLICT',
          'The Encounter is not available for withdrawing a no-medication conclusion',
        )
      }
      this.#outpatient.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
      const activeConclusion = this.#repository.findNoMedicationConclusion(input.context, outpatientCase.case_id)
      if (activeConclusion === undefined) {
        throw this.#workflowError(
          'WORKFLOW_CONFLICT',
          'No active no-medication conclusion exists for this Encounter',
        )
      }
      if (activeConclusion.conclusion_id !== input.conclusionId || activeConclusion.version !== input.expectedConclusionVersion) {
        throw this.#workflowError(
          'WORKFLOW_CONFLICT',
          'The active no-medication conclusion has changed',
        )
      }
      const withdrawnAt = this.#contextPort.virtualTime(input.context)
      const withdrawalId = uuidv7()
      this.#repository.insertNoMedicationConclusionWithdrawal(input.context, {
        withdrawalId,
        conclusionId: activeConclusion.conclusion_id,
        withdrawnByActorId: input.context.actorId,
        withdrawnByPractitionerRoleId: input.context.practitionerRoleId,
        withdrawnAt,
      })
      const updated = this.#repository.bumpNoMedicationConclusionVersionForWithdrawal(
        input.context,
        activeConclusion.conclusion_id,
        input.expectedConclusionVersion,
      )
      if (!updated) {
        throw this.#workflowError('WORKFLOW_CONFLICT', 'The no-medication conclusion changed concurrently')
      }
      const nextVersion = input.expectedConclusionVersion + 1
      const withdrawal = noMedicationConclusionWithdrawalSchema.parse({
        conclusionId: activeConclusion.conclusion_id,
        id: withdrawalId,
        version: 1,
        withdrawnAt,
        withdrawnByActorId: input.context.actorId,
        withdrawnByPractitionerRoleId: input.context.practitionerRoleId,
      })
      return {
        data: {
          conclusionId: activeConclusion.conclusion_id,
          conclusionVersion: nextVersion,
          status: 'withdrawn' as const,
          withdrawal,
        },
        effects: [
          {
            kind: 'created' as const,
            reference: `NoMedicationConclusionWithdrawal/${withdrawalId}`,
            versionId: '1',
          },
          {
            kind: 'updated' as const,
            reference: `NoMedicationConclusion/${activeConclusion.conclusion_id}`,
            versionId: String(nextVersion),
          },
        ],
      }
    })
  }

  withdrawPrescription(input: {
    context: ActorContext
    expectedPrescriptionVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    prescriptionId: string
  }): CommandResponse<z.infer<typeof withdrawPrescriptionResponseSchema.shape.data>> {
    return this.#commands.execute({
      authorize: () => {
        this.#outpatient.assertRole(input.context, ['outpatient-doctor'])
        this.assertPrescriptionConclusionSupported(input.context)
        if (input.context.practitionerRoleId === undefined) {
          throw this.#workflowError(
            'ROLE_NOT_ALLOWED',
            'A Practitioner Role is required to withdraw a prescription',
          )
        }
        const caseId = this.#repository.findPrescriptionCaseId(input.context, input.prescriptionId)
        if (caseId === undefined) {
          throw this.#workflowError('WORKFLOW_CONFLICT', 'The prescription was not found')
        }
        if (this.#outpatient.assertCasePersonalOwner !== undefined) {
          this.#outpatient.assertCasePersonalOwner(input.context, caseId)
        } else {
          this.#outpatient.assertCaseResponsibility(input.context, caseId)
        }
      },
      context: input.context,
      dataSchema: withdrawPrescriptionResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        expectedPrescriptionVersion: input.expectedPrescriptionVersion,
        prescriptionId: input.prescriptionId,
      },
      mapExpectedVersionConflict: error => this.#outpatient.expectedVersionWorkflowError(error, {
        code: 'WORKFLOW_CONFLICT',
        currentStatus: this.prescriptionWithdrawalConflictStatus(
          input.context,
          input.prescriptionId,
        ),
        message: 'A prescription resource version has changed',
        owner: 'prescription',
        resource: `Prescription/${input.prescriptionId}`,
      }),
      operation: 'prescription.withdraw',
    }, transaction => {
      const prescription = this.#repository.findPrescriptionForWithdrawal(input.context, input.prescriptionId)
      if (prescription === undefined) {
        throw this.#workflowError('WORKFLOW_CONFLICT', 'The prescription was not found')
      }
      if (prescription.version !== input.expectedPrescriptionVersion) {
        throw this.#workflowError(
          'WORKFLOW_CONFLICT',
          `The prescription is at version ${prescription.version}; expected version ${input.expectedPrescriptionVersion}`,
          {
            currentStatus: prescription.withdrawal_id === null
              ? prescription.status
              : 'withdrawn',
            currentVersion: String(prescription.version),
            expectedVersion: String(input.expectedPrescriptionVersion),
            owner: 'prescription',
            resource: `Prescription/${input.prescriptionId}`,
          },
        )
      }
      if (prescription.withdrawal_id !== null) {
        throw this.#workflowError(
          'WORKFLOW_CONFLICT',
          `The prescription is already withdrawn at version ${prescription.version}`,
          {
            currentStatus: 'withdrawn',
            currentVersion: String(prescription.version),
            owner: 'prescription',
            resource: `Prescription/${input.prescriptionId}`,
          },
        )
      }
      if (!['signed', 'paid'].includes(prescription.status)) {
        throw this.#workflowError(
          'WORKFLOW_CONFLICT',
          `The prescription cannot be withdrawn from status "${prescription.status}"`,
          {
            currentStatus: prescription.status,
            currentVersion: String(prescription.version),
            owner: 'prescription',
            resource: `Prescription/${input.prescriptionId}`,
          },
        )
      }
      if (this.#isLocalPaymentRequired() && this.#billing.prescriptionHasUnsettledFunds(input.context, input.prescriptionId)) {
        throw this.#workflowError(
          'WORKFLOW_CONFLICT',
          'The prescription cannot be withdrawn with active insurance allocations or unresolved or partially collected payments; cancel its insurance settlement first',
        )
      }
      const items = this.#repository.listPrescriptionItemDispensingState(input.context, input.prescriptionId)
      if (items.length === 0 || items.some(item => item.dispensed_quantity > 0)) {
        throw this.#workflowError(
          'WORKFLOW_CONFLICT',
          'The prescription cannot be withdrawn because its current state is "dispensing-started"',
          {
            currentStatus: 'dispensing-started',
            currentVersion: String(prescription.version),
            owner: 'prescription',
            resource: `Prescription/${input.prescriptionId}`,
          },
        )
      }
      const medicationReferences = items.map(
        item => `MedicationRequest/${item.medication_request_id}`,
      )
      this.#outpatient.assertExpectedVersions(input.expectedVersions, medicationReferences)
      const withdrawalId = uuidv7()
      const withdrawnAt = this.#contextPort.virtualTime(input.context)
      this.#repository.insertPrescriptionWithdrawal(input.context, {
        withdrawalId,
        prescriptionId: input.prescriptionId,
        withdrawnByActorId: input.context.actorId,
        withdrawnByPractitionerRoleId: input.context.practitionerRoleId!,
        withdrawnAt,
      })
      const medicationRequests = items.map((item) => {
        const reference = `MedicationRequest/${item.medication_request_id}`
        const request = transaction.fhir.read(
          input.context,
          'MedicationRequest',
          item.medication_request_id,
        )
        if (request.status !== 'active') {
          throw this.#workflowError(
            'WORKFLOW_CONFLICT',
            'The prescription has a medication request that cannot be cancelled',
          )
        }
        const updated = transaction.fhir.update(input.context, {
          ...request,
          status: 'cancelled',
        }, z.string().parse(input.expectedVersions[reference]))
        return {
          id: updated.id,
          version: updated.meta?.versionId ?? '2',
        }
      })
      const updated = this.#repository.bumpPrescriptionVersionForWithdrawal(
        input.context,
        input.prescriptionId,
        input.expectedPrescriptionVersion,
      )
      if (!updated) {
        throw this.#workflowError('WORKFLOW_CONFLICT', 'The prescription changed concurrently')
      }
      this.#outpatient.clearCasePrescription(input.context, prescription.case_id, input.prescriptionId, withdrawnAt)
      this.#outpatient.reconcileCaseStatusAfterPrescriptionChange?.(input.context, prescription.case_id, withdrawnAt)
      const scenario = this.#outpatient.completeScenarioIfReady(input.context, withdrawnAt)
      const withdrawal = prescriptionWithdrawalSchema.parse({
        id: withdrawalId,
        prescriptionId: input.prescriptionId,
        version: 1,
        withdrawnAt,
        withdrawnByActorId: input.context.actorId,
        withdrawnByPractitionerRoleId: input.context.practitionerRoleId,
      })
      const nextVersion = input.expectedPrescriptionVersion + 1
      return {
        data: {
          medicationRequests,
          prescriptionId: input.prescriptionId,
          prescriptionVersion: nextVersion,
          status: 'withdrawn' as const,
          withdrawal,
        },
        effects: [
          {
            kind: 'created' as const,
            reference: `PrescriptionWithdrawal/${withdrawalId}`,
            versionId: '1',
          },
          ...medicationRequests.map(request => ({
            kind: 'updated' as const,
            reference: `MedicationRequest/${request.id}`,
            versionId: request.version,
          })),
          {
            kind: 'updated' as const,
            reference: `Prescription/${input.prescriptionId}`,
            versionId: String(nextVersion),
          },
          ...scenario.effects,
        ],
      }
    })
  }

  pharmacyQueue(input: {
    context: ActorContext
    page: number
    pageSize: number
    status: 'completed' | 'exception' | 'pending'
  }) {
    this.#outpatient.assertRole(input.context, ['pharmacist'])
    if (input.status === 'exception') {
      return { items: [], page: input.page, pageSize: input.pageSize, total: 0 }
    }
    const candidateStatuses: readonly ('signed' | 'paid' | 'dispensed')[] = input.status === 'pending'
      ? (this.#isLocalPaymentRequired() ? ['paid'] : ['signed', 'paid'])
      : ['dispensed']
    const candidatePrescriptions = this.#repository.listNonWithdrawnPrescriptionsByStatuses(
      input.context,
      candidateStatuses,
    )
    if (candidatePrescriptions.length === 0) {
      return { items: [], page: input.page, pageSize: input.pageSize, total: 0 }
    }
    const uniqueCaseIds = [...new Set(candidatePrescriptions.map(row => row.case_id))]
    const casesById = this.#outpatient.readCasesByIds !== undefined
      ? this.#outpatient.readCasesByIds(input.context, uniqueCaseIds)
      : new Map(
          uniqueCaseIds.flatMap(caseId => {
            const row = this.#outpatient.readCaseById(input.context, caseId)
            return row === undefined ? [] : [[caseId, row] as const]
          }),
        )
    const eligibleEntries = candidatePrescriptions.flatMap(prescription => {
      const caseRow = casesById.get(prescription.case_id)
      return caseRow === undefined ? [] : [{ caseRow, prescription }]
    })
    const offset = (input.page - 1) * input.pageSize
    const pagedEntries = eligibleEntries.slice(offset, offset + input.pageSize)
    const today = this.#contextPort.virtualTime(input.context).slice(0, 10)
    return {
      items: pagedEntries.map(({ caseRow, prescription }) => {
        const rawItems = this.#repository.listPrescriptionItemsForQueue(
          input.context,
          prescription.prescription_id,
        )
        const catalogRows = this.#catalog.listOutpatientMedicationsByIds(
          input.context.workspaceId,
          input.context.epoch,
          [...new Set(rawItems.map(item => item.medication_id))],
        )
        const catalogById = new Map(catalogRows.map(row => [row.item_id, row]))
        const medications = rawItems.flatMap(item => {
          const catalog = catalogById.get(item.medication_id)
          if (catalog === undefined) return []
          const medRequest = this.#fhir.read(input.context, 'MedicationRequest', item.medication_request_id)
          const lots = input.context.locationId === undefined
            ? []
            : this.#repository.listAvailableInventoryLots(
                input.context,
                item.medication_id,
                input.context.locationId,
                today,
              ).map(lot => ({
                expiresOn: lot.expires_on,
                id: lot.lot_id,
                locationId: lot.location_id,
                lotNumber: lot.lot_number,
                quantityOnHand: lot.quantity_on_hand,
                version: lot.version,
              }))
          return [{
            doseText: item.dose_text,
            frequencyCode: item.frequency_code,
            medicationId: item.medication_id,
            medicationRequestId: item.medication_request_id,
            medicationRequestVersion: String(medRequest.meta?.versionId ?? '1'),
            nameEn: catalog.name_en,
            nameZh: catalog.name_zh,
            dispensedQuantity: item.dispensed_quantity,
            quantity: item.quantity,
            remainingQuantity: item.quantity - item.dispensed_quantity,
            routeCode: medicationRouteSchema.parse(item.route_code),
            unitPriceFen: catalog.price_fen,
            lots,
          }]
        })
        const patient = this.#fhir.read(input.context, 'Patient', caseRow.patient_id)
        const encounter = this.#fhir.read(input.context, 'Encounter', caseRow.encounter_id)
        return {
          allergyWarnings: this.#outpatient.patientAllergyWarnings(input.context, caseRow.patient_id),
          authoredBy: prescription.authored_by,
          caseId: caseRow.case_id,
          encounterId: caseRow.encounter_id,
          encounterStatus: encounter.status,
          encounterVersion: String(encounter.meta?.versionId ?? '1'),
          medications,
          patient: patientSummary(patient),
          ...(prescription.batch_id === null ? {} : { batchId: prescription.batch_id }),
          ...(prescription.batch_sequence === null ? {} : { batchSequence: prescription.batch_sequence }),
          ...(prescription.batch_total === null ? {} : { batchTotal: prescription.batch_total }),
          prescriptionId: prescription.prescription_id,
          prescriptionNumber: prescription.prescription_number,
          prescriptionStatus: prescription.status,
          prescriptionVersion: prescription.version,
          ...(prescription.review_id === null
            ? {}
            : {
                review: {
                  note: prescription.review_note ?? '',
                  reviewId: prescription.review_id,
                  reviewedAt: prescription.reviewed_at ?? '',
                  reviewedBy: prescription.reviewed_by ?? '',
                },
              }),
          status: prescription.status === 'dispensed'
            ? 'completed'
            : medications.some(medication => medication.dispensedQuantity > 0)
              ? 'partially-dispensed'
              : prescription.review_id === null
                ? 'awaiting-review'
                : 'awaiting-dispense',
        }
      }),
      page: input.page,
      pageSize: input.pageSize,
      total: eligibleEntries.length,
    }
  }

  returnPrescription(input: {
    context: ActorContext
    expectedPrescriptionVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    reason: string
    prescriptionId: string
  }): CommandResponse<z.infer<typeof returnPrescriptionResponseSchema.shape.data>> {
    return this.#commands.execute({
      context: input.context,
      dataSchema: returnPrescriptionResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: { prescriptionId: input.prescriptionId, expectedPrescriptionVersion: input.expectedPrescriptionVersion, reason: input.reason },
      operation: 'prescription.return',
      authorize: () => {
        this.#outpatient.assertRole(input.context, ['pharmacist'])
        if (resolveActorKind(input.context) !== 'human') throw this.#workflowError('ROLE_NOT_ALLOWED', '仅药师本人可以退回处方')
      },
    }, transaction => {
      const prescription = this.#repository.findPrescriptionWithReviewAndWithdrawal(input.context, input.prescriptionId)
      const items = this.#repository.listPrescriptionItemDispensingState(input.context, input.prescriptionId)
      if (prescription === undefined || prescription.prescription_category === 'external'
        || !['signed', 'paid'].includes(prescription.status)
        || prescription.version !== input.expectedPrescriptionVersion || prescription.withdrawal_id !== null
        || prescription.review_id !== null || items.length === 0 || items.some(item => item.dispensed_quantity > 0)) {
        throw this.#workflowError('WORKFLOW_CONFLICT', '只能退回尚未审方发药的有效处方')
      }
      const reason = input.reason.trim()
      if (reason.length === 0) throw this.#workflowError('WORKFLOW_CONFLICT', '退回理由不能为空')
      const reviewId = uuidv7()
      const returnedAt = this.#contextPort.virtualTime(input.context)
      this.#repository.insertPrescriptionReview(input.context, { reviewId, prescriptionId: input.prescriptionId,
        status: 'returned', note: reason, reviewedBy: input.context.actorId, reviewedAt: returnedAt })
      this.#repository.markPrescriptionReturned(input.context, input.prescriptionId, input.expectedPrescriptionVersion)
      this.#outpatient.clearCasePrescription(input.context, prescription.case_id, input.prescriptionId, returnedAt)
      const effects: CommandEffect[] = []
      for (const item of items) {
        const request = transaction.fhir.read(input.context, 'MedicationRequest', item.medication_request_id)
        const updated = transaction.fhir.update(input.context, { ...request, status: 'cancelled' }, request.meta!.versionId!)
        effects.push({ kind: 'updated', reference: `MedicationRequest/${updated.id}`, versionId: updated.meta!.versionId! })
      }
      this.#downstreamReturnExtension?.onReturned({ context: input.context, subjectKind: 'outpatient', subjectId: prescription.case_id,
        resourceId: input.prescriptionId, source: 'internal-pharmacist-review', reason, returnedAt })
      this.#outpatient.reconcileCaseStatusAfterPrescriptionChange?.(input.context, prescription.case_id, returnedAt)
      return { data: { prescriptionId: input.prescriptionId, prescriptionVersion: prescription.version + 1, reviewId, status: 'returned' as const },
        effects: [...effects, { kind: 'created', reference: `PrescriptionReview/${reviewId}`, versionId: '1' },
          { kind: 'updated', reference: `Prescription/${input.prescriptionId}`, versionId: String(prescription.version + 1) }] }
    })
  }

  reviewPrescription(input: {
    context: ActorContext
    expectedPrescriptionVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    note: string
    prescriptionId: string
  }): CommandResponse<{
    prescriptionId: string
    prescriptionVersion: number
    reviewId: string
    status: 'awaiting-dispense'
  }> {
    return this.#commands.execute({
      context: input.context,
      dataSchema: prescriptionReviewResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        expectedPrescriptionVersion: input.expectedPrescriptionVersion,
        note: input.note,
        prescriptionId: input.prescriptionId,
      },
      operation: 'prescription.review',
    }, () => {
      this.#outpatient.assertRole(input.context, ['pharmacist'])
      if (input.context.locationId === undefined) {
        throw this.#workflowError('ROLE_NOT_ALLOWED', 'The pharmacist has no active pharmacy location')
      }
      const prescription = this.#repository.findPrescriptionWithReviewAndWithdrawal(
        input.context,
        input.prescriptionId,
      )
      const caseRow = prescription === undefined
        ? undefined
        : this.#outpatient.readCaseById(input.context, prescription.case_id)
      const statusEligible = prescription !== undefined && prescription.prescription_category !== 'external' && (
        prescription.status === 'paid'
        || (!this.#isLocalPaymentRequired() && prescription.status === 'signed')
      )
      if (
        prescription === undefined
        || caseRow === undefined
        || !statusEligible
        || prescription.review_id !== null
        || prescription.version !== input.expectedPrescriptionVersion
        || prescription.withdrawal_id !== null
      ) {
        throw this.#workflowError('WORKFLOW_CONFLICT', 'The prescription is not ready for review')
      }
      const medicationRequestIds = this.#repository.listPrescriptionMedicationRequestIds(
        input.context,
        input.prescriptionId,
      )
      if (medicationRequestIds.length === 0) {
        throw this.#workflowError('WORKFLOW_CONFLICT', 'The prescription has no medication requests to review')
      }
      this.#outpatient.assertExpectedVersions(input.expectedVersions, [
        `Encounter/${caseRow.encounter_id}`,
        ...medicationRequestIds.map(id => `MedicationRequest/${id}`),
      ])
      const reviewId = uuidv7()
      const reviewedAt = this.#contextPort.virtualTime(input.context)
      this.#repository.insertPrescriptionReview(input.context, {
        reviewId,
        prescriptionId: input.prescriptionId,
        note: input.note,
        reviewedBy: input.context.actorId,
        reviewedAt,
      })
      const updated = this.#repository.bumpPaidPrescriptionVersion(
        input.context,
        input.prescriptionId,
        input.expectedPrescriptionVersion,
        prescription.status === 'signed' ? 'signed' : 'paid',
      )
      if (!updated) {
        throw this.#workflowError('WORKFLOW_CONFLICT', 'The prescription changed during review')
      }
      return {
        data: {
          prescriptionId: input.prescriptionId,
          prescriptionVersion: input.expectedPrescriptionVersion + 1,
          reviewId,
          status: 'awaiting-dispense' as const,
        },
        effects: [{
          kind: 'created',
          reference: `PrescriptionReview/${reviewId}`,
          versionId: '1',
        }],
      }
    })
  }

  dispensePrescription(input: {
    context: ActorContext
    expectedPrescriptionVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    lotSelections: Array<{
      expectedVersion: number
      lotId: string
      quantity: number
    }>
    prescriptionId: string
  }): CommandResponse<{
    medicationDispenseIds: string[]
    prescriptionId: string
    prescriptionVersion: number
    scenarioStatus: 'completed' | 'active'
    status: 'completed' | 'partial'
  }> {
    return this.#commands.execute({
      context: input.context,
      dataSchema: dispenseResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        expectedPrescriptionVersion: input.expectedPrescriptionVersion,
        lotSelections: input.lotSelections,
        prescriptionId: input.prescriptionId,
      },
      operation: 'prescription.dispense',
    }, transaction => {
      this.#outpatient.assertRole(input.context, ['pharmacist'])
      if (input.context.locationId === undefined) {
        throw this.#workflowError('ROLE_NOT_ALLOWED', 'The pharmacist has no active pharmacy location')
      }
      if (new Set(input.lotSelections.map(selection => selection.lotId)).size !== input.lotSelections.length) {
        throw this.#workflowError('WORKFLOW_CONFLICT', 'A lot can be selected only once')
      }
      const prescription = this.#repository.findPrescriptionWithReviewAndWithdrawal(
        input.context,
        input.prescriptionId,
      )
      const caseRow = prescription === undefined
        ? undefined
        : this.#outpatient.readCaseById(input.context, prescription.case_id)
      const statusEligible = prescription !== undefined && prescription.prescription_category !== 'external' && (
        prescription.status === 'paid'
        || (!this.#isLocalPaymentRequired() && prescription.status === 'signed')
      )
      if (
        prescription === undefined
        || caseRow === undefined
        || !statusEligible
        || prescription.review_id === null
        || prescription.version !== input.expectedPrescriptionVersion
        || prescription.withdrawal_id !== null
      ) {
        throw this.#workflowError('WORKFLOW_CONFLICT', 'The prescription is not ready for dispensing')
      }
      const items = this.#repository.listPrescriptionItemDispensingState(input.context, input.prescriptionId)
      if (items.length === 0 || input.lotSelections.length === 0) {
        throw this.#workflowError('WORKFLOW_CONFLICT', 'The prescription has no dispensable medication')
      }
      this.#outpatient.assertExpectedVersions(input.expectedVersions, [
        `Encounter/${caseRow.encounter_id}`,
        ...items.map(item => `MedicationRequest/${item.medication_request_id}`),
      ])
      const now = this.#contextPort.virtualTime(input.context)
      const today = now.slice(0, 10)
      const selections = input.lotSelections.map(selection => {
        const lot = this.#repository.findInventoryLot(input.context, selection.lotId)
        if (
          lot === undefined
          || lot.location_id !== input.context.locationId
          || lot.version !== selection.expectedVersion
          || lot.quantity_on_hand < selection.quantity
          || lot.expires_on < today
        ) {
          throw this.#workflowError('WORKFLOW_CONFLICT', `Inventory lot ${selection.lotId} is unavailable`)
        }
        return { ...selection, lot }
      })
      if (selections.some(selection => !items.some(
        item => item.medication_id === selection.lot.medication_id,
      ))) {
        throw this.#workflowError('WORKFLOW_CONFLICT', 'A selected lot is not part of the prescription')
      }
      const selectedItems = items.map(item => ({
        ...item,
        selectedQuantity: selections
          .filter(selection => selection.lot.medication_id === item.medication_id)
          .reduce((total, selection) => total + selection.quantity, 0),
      })).filter(item => item.selectedQuantity > 0)
      for (const item of selectedItems) {
        const selectedQuantity = selections
          .filter(selection => selection.lot.medication_id === item.medication_id)
          .reduce((total, selection) => total + selection.quantity, 0)
        if (selectedQuantity > item.quantity - item.dispensed_quantity) {
          throw this.#workflowError(
            'WORKFLOW_CONFLICT',
            `Selected quantity exceeds the remainder for ${item.medication_request_id}`,
          )
        }
      }

      const movementIds: string[] = []
      for (const selection of selections) {
        const decremented = this.#repository.decrementInventoryLotOptimistic(input.context, {
          lotId: selection.lotId,
          locationId: input.context.locationId,
          expectedVersion: selection.expectedVersion,
          quantity: selection.quantity,
          minExpiresOn: today,
        })
        if (!decremented) {
          throw this.#workflowError('WORKFLOW_CONFLICT', `Inventory lot ${selection.lotId} changed concurrently`)
        }
        const inventoryItem = transaction.fhir.read(
          input.context,
          'InventoryItem',
          selection.lotId,
        )
        const netContent = typeof inventoryItem.netContent === 'object'
          && inventoryItem.netContent !== null
          ? inventoryItem.netContent as Record<string, unknown>
          : {}
        transaction.fhir.updateProjection(input.context, {
          ...inventoryItem,
          netContent: {
            ...netContent,
            value: selection.lot.quantity_on_hand - selection.quantity,
          },
        }, String(selection.expectedVersion))
        const movementId = uuidv7()
        this.#repository.insertOutpatientInventoryMovement(input.context, {
          movementId,
          prescriptionId: input.prescriptionId,
          lotId: selection.lotId,
          quantity: selection.quantity,
          occurredAt: now,
        })
        movementIds.push(movementId)
      }

      for (const item of selectedItems) {
        const incremented = this.#repository.incrementPrescriptionItemDispensed(
          input.context,
          input.prescriptionId,
          item.medication_request_id,
          item.selectedQuantity,
        )
        if (!incremented) {
          throw this.#workflowError('WORKFLOW_CONFLICT', 'The prescription quantity changed concurrently')
        }
      }
      const incompleteCount = this.#repository.countIncompletePrescriptionItems(
        input.context,
        input.prescriptionId,
      )
      const dispenseStatus = incompleteCount === 0 ? 'completed' as const : 'partial' as const

      const medicationDispenses = selectedItems.map(item => {
        const medicationDispenseId = uuidv7()
        const medicationDispense = transaction.fhir.create(input.context, {
          resourceType: 'MedicationDispense',
          id: medicationDispenseId,
          status: 'completed',
          medication: { reference: { reference: `Medication/${item.medication_id}` } },
          subject: { reference: `Patient/${caseRow.patient_id}` },
          encounter: { reference: `Encounter/${caseRow.encounter_id}` },
          authorizingPrescription: [{
            reference: `MedicationRequest/${item.medication_request_id}`,
          }],
          performer: [{ actor: { reference: `PractitionerRole/${input.context.practitionerRoleId}` } }],
          location: { reference: `Location/${input.context.locationId}` },
          quantity: { value: item.selectedQuantity },
          whenPrepared: now,
          whenHandedOver: now,
        })
        this.#repository.insertOutpatientDispense(input.context, {
          dispenseId: uuidv7(),
          prescriptionId: input.prescriptionId,
          medicationDispenseId,
          dispensedBy: input.context.actorId,
          dispensedAt: now,
        })
        return medicationDispense
      })
      const currentPrescriptionStatus = prescription.status === 'signed' ? 'signed' as const : 'paid' as const
      const updated = this.#repository.updatePaidPrescriptionStatus(
        input.context,
        input.prescriptionId,
        dispenseStatus === 'completed' ? 'dispensed' : currentPrescriptionStatus,
        input.expectedPrescriptionVersion,
        currentPrescriptionStatus,
      )
      if (!updated) {
        throw this.#workflowError('WORKFLOW_CONFLICT', 'The prescription changed concurrently')
      }
      if (dispenseStatus === 'completed') {
        if (this.#outpatient.reconcileCaseStatusAfterPrescriptionChange !== undefined) {
          this.#outpatient.reconcileCaseStatusAfterPrescriptionChange(input.context, caseRow.case_id, now)
        } else {
          this.#outpatient.markCaseCompletedIfAwaitingDispense(input.context, caseRow.case_id, now)
        }
      }
      const scenario = this.#outpatient.completeScenarioIfReady(input.context, now)
      const nextVersion = input.expectedPrescriptionVersion + 1
      const medicationDispenseIds = medicationDispenses.map(dispense => dispense.id)
      return {
        data: {
          medicationDispenseIds,
          prescriptionId: input.prescriptionId,
          prescriptionVersion: nextVersion,
          scenarioStatus: scenario.status,
          status: dispenseStatus,
        },
        effects: [
          ...medicationDispenses.map(medicationDispense => ({
            kind: 'created' as const,
            reference: `MedicationDispense/${medicationDispense.id}`,
            versionId: medicationDispense.meta?.versionId ?? '1',
          })),
          ...movementIds.map(movementId => ({
            kind: 'created' as const,
            reference: `InventoryMovement/${movementId}`,
            versionId: '1',
          })),
          ...selections.map(selection => ({
            kind: 'updated' as const,
            reference: `InventoryItem/${selection.lotId}`,
            versionId: String(selection.expectedVersion + 1),
          })),
          {
            kind: 'updated' as const,
            reference: `Prescription/${input.prescriptionId}`,
            versionId: String(nextVersion),
          },
          ...scenario.effects,
        ],
      }
    })
  }

  prescriptionDraftConflictStatus(
    context: ActorContext,
    encounterId: string,
  ): NonNullable<ApiConflict['currentStatus']> {
    const outpatientCase = this.#outpatient.caseByEncounter(context, encounterId)
    const state = this.#repository.findPrescriptionDraftState(context, outpatientCase.case_id)
    if (state === undefined) return 'missing'
    return state.draft_json === null ? 'empty' : 'draft'
  }

  noMedicationConclusionHistory(
    context: ActorContext,
    caseId: string,
  ): Array<z.infer<typeof noMedicationConclusionSchema>> {
    return this.#repository.listNoMedicationConclusionsByCase(context, caseId).map(row =>
      noMedicationConclusionSchema.parse({
        authoredAt: row.authored_at,
        authoredByActorId: row.authored_by_actor_id,
        authoredByPractitionerRoleId: row.authored_by_practitioner_role_id,
        id: row.conclusion_id,
        version: row.version,
        ...(row.withdrawal_id === null
          ? {}
          : {
              withdrawal: noMedicationConclusionWithdrawalSchema.parse({
                conclusionId: row.conclusion_id,
                id: row.withdrawal_id,
                version: row.withdrawal_version!,
                withdrawnAt: row.withdrawn_at!,
                withdrawnByActorId: row.withdrawn_by_actor_id!,
                withdrawnByPractitionerRoleId: row.withdrawn_by_practitioner_role_id!,
              }),
            }),
      }),
    )
  }

  noMedicationConclusion(
    context: ActorContext,
    caseId: string,
  ): z.infer<typeof noMedicationConclusionSchema> | undefined {
    const conclusion = this.#repository.findNoMedicationConclusion(context, caseId)
    if (conclusion === undefined) return undefined
    return noMedicationConclusionSchema.parse({
      authoredAt: conclusion.authored_at,
      authoredByActorId: conclusion.authored_by_actor_id,
      authoredByPractitionerRoleId: conclusion.authored_by_practitioner_role_id,
      id: conclusion.conclusion_id,
      version: conclusion.version,
    })
  }

  prescriptionWithdrawal(
    context: ActorContext,
    prescriptionId: string,
  ): z.infer<typeof prescriptionWithdrawalSchema> | undefined {
    const withdrawal = this.#repository.findPrescriptionWithdrawal(context, prescriptionId)
    if (withdrawal === undefined) return undefined
    return prescriptionWithdrawalSchema.parse({
      id: withdrawal.withdrawal_id,
      prescriptionId,
      version: withdrawal.version,
      withdrawnAt: withdrawal.withdrawn_at,
      withdrawnByActorId: withdrawal.withdrawn_by_actor_id,
      withdrawnByPractitionerRoleId: withdrawal.withdrawn_by_practitioner_role_id,
    })
  }

  assertMedicationAllergies(
    context: ActorContext,
    patientId: string,
    medications: Array<{ code: string; item_id?: string; name_en?: string; name_zh?: string }>,
    reason?: string,
  ): void {
    const allergyCodes = this.#outpatient.patientAllergyCodes(context, patientId)
    const contraindicated = medications.find(medication => allergyCodes.has(medication.code))
    if (contraindicated !== undefined) {
      const check = this.#cds.evaluateOutpatientPrescriptionQuality(context, {
        patientId,
        medications: medications.map(item => ({
          catalogItemId: item.item_id ?? item.code,
          code: item.code,
          display: item.name_zh ?? item.name_en ?? item.code,
          pharmacologyClasses: [],
        })),
      })
      throw this.#workflowError(
        'WORKFLOW_CONFLICT',
        `Medication ${contraindicated.name_en ?? contraindicated.name_zh ?? contraindicated.code} conflicts with an active allergy`,
        undefined,
        reason,
        check.redLines.length > 0 ? check : undefined,
        contraindicated.item_id,
      )
    }
  }

  assertMedicationCatalogRules(
    medications: MedicationRuleSelection[],
    dosageReason?: PrescriptionConflictReason,
    diagnosisCodes?: readonly string[],
  ): void {
    if (new Set(medications.map(medication => medication.catalogItemId)).size !== medications.length) {
      throw this.#workflowError('WORKFLOW_CONFLICT', 'A medication can appear only once in a prescription')
    }
    for (const medication of medications) {
      const rawConfig = JSON.parse(medication.configJson ?? '{}') as unknown
      if (!isOutpatientMedicationConfig(rawConfig)) {
        throw this.#workflowError(
          'CATALOG_CONFLICT',
          `The medication ${medication.catalogItemId} is unavailable for outpatient care`,
          undefined, undefined, undefined, medication.catalogItemId,
        )
      }
      const config = legacyMedicationCatalogConfigSchema.parse(rawConfig)
      const presentation = medicationPresentationSchema.safeParse(rawConfig)
      const routes = resolveCatalogMedicationRoutes(
        { ...config, product: presentation.success ? presentation.data.product : undefined },
        medication.nameZh ?? medication.catalogItemId,
      )
      if (!medicationRouteAllowed(routes.allowedRouteCodes, medication.routeCode)) {
        throw this.#workflowError(
          'CATALOG_CONFLICT',
          `The route is not allowed for ${medication.catalogItemId}`,
          undefined,
          'PRESCRIPTION_ROUTE_NOT_ALLOWED',
          undefined,
          medication.catalogItemId,
        )
      }
      if (!medicationRegimenDoseAllowed(config, medication.doseText, medication.frequencyCode)) {
        throw this.#workflowError(
          'CATALOG_CONFLICT',
          `The dose or frequency is not allowed for ${medication.catalogItemId}`,
          undefined,
          dosageReason,
          undefined,
          medication.catalogItemId,
        )
      }
      if (
        medication.quantity !== undefined
        && medication.courseDays !== undefined
        && config.safety
        && !medicationQuantityAllowed(
          { allowedQuantities: [], safety: config.safety },
          medication.quantity,
          medication.courseDays,
          medication.frequencyCode,
        )
      ) {
        throw this.#workflowError(
          'CATALOG_CONFLICT',
          `The course or quantity is not allowed for ${medication.catalogItemId}`,
          undefined,
          dosageReason ?? 'PRESCRIPTION_DOSAGE_NOT_ALLOWED',
          undefined,
          medication.catalogItemId,
        )
      }
      if (
        diagnosisCodes !== undefined
        && config.safety
        && !medicationIndicationMatches(config.safety.indicationPrefixes, diagnosisCodes)
      ) {
        // 首个不符药品触发报错时一并列出其余适应证不符的药品，供医生逐行处理。
        const disallowedIds = medications.filter(candidate => {
          const candidateConfig = legacyMedicationCatalogConfigSchema.safeParse(JSON.parse(candidate.configJson ?? '{}'))
          return candidateConfig.success && candidateConfig.data.safety !== undefined
            && !medicationIndicationMatches(candidateConfig.data.safety.indicationPrefixes, diagnosisCodes)
        }).map(candidate => candidate.catalogItemId)
        throw this.#workflowError(
          'CATALOG_CONFLICT',
          `The diagnosis does not allow ${disallowedIds.join(', ')}`,
          undefined,
          'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED',
          undefined,
          disallowedIds.length === 1 ? disallowedIds[0] : undefined,
          { medicationCatalogItemIds: disallowedIds },
        )
      }
      const otherMedicationIds = medications
        .map(candidate => candidate.catalogItemId)
        .filter(candidateId => candidateId !== medication.catalogItemId)
      if (otherMedicationIds.some(candidateId => {
        const other = medications.find(item => item.catalogItemId === candidateId)!
        const otherConfig = legacyMedicationCatalogConfigSchema.parse(JSON.parse(other.configJson ?? '{}'))
        return config.safety && otherConfig.safety
          ? medicationCombinationConflict(config.safety.pharmacologyClasses, otherConfig.safety.pharmacologyClasses)
          : !config.allowedCombinationIds.includes(candidateId)
      })) {
        throw this.#workflowError(
          'CATALOG_CONFLICT',
          `The medication combination is not allowed for ${medication.catalogItemId}`,
          undefined,
          'PRESCRIPTION_COMBINATION_NOT_ALLOWED',
        )
      }
    }
  }

  #qualityMedication(
    context: ActorContext,
    medication: PrescriptionDraftItem & { catalog: PharmacyCatalogRow },
  ) {
    const safety = this.#cds.medicationSafety(context, medication.catalogItemId)
    return {
      catalogItemId: medication.catalogItemId,
      code: medication.catalog.code,
      display: medication.catalog.name_zh,
      doseLimits: safety?.doseLimits,
      doseText: medication.doseText,
      frequencyCode: medication.frequencyCode,
      pharmacologyClasses: [...(safety?.pharmacologyClasses ?? [])],
    }
  }

  #validatedPrescriptionDraftMedications(
    context: ActorContext,
    items: PrescriptionDraftItem[],
    trustPersistedSnapshots: boolean,
    patientId?: string,
    caseId?: string,
  ): Array<PrescriptionDraftItem & { catalog: PharmacyCatalogRow; external: boolean }> {
    const medications: Array<PrescriptionDraftItem & { catalog: PharmacyCatalogRow; external: boolean }> = items.map((item) => {
      const { referenceProduct: untrustedProduct, ...draftItem } = item
      const referenceProduct: ReferenceMedicationCatalogItem | undefined = trustPersistedSnapshots
        ? untrustedProduct === undefined
          ? undefined
          : { ...untrustedProduct, ...deriveReferenceMedicationRoutes(untrustedProduct) }
        : this.#outpatient.referenceMedicationById(context, item.catalogItemId)
      if (referenceProduct !== undefined) {
        return {
          ...draftItem,
          catalog: {
            code: referenceProduct.code,
            item_id: referenceProduct.id,
            name_en: referenceProduct.genericName,
            name_zh: referenceProduct.genericName,
            price_fen: 0,
            version: 1,
          },
          external: true as const,
          referenceProduct,
        }
      }
      return {
        ...draftItem,
        catalog: this.#outpatient.catalogItem(context, item.catalogItemId, 'medication'),
        external: false as const,
      }
    })
    const localMedications = medications.filter(medication => !medication.external)
    const attachRedLines = (error: unknown): never => {
      if (isCodedWorkflowLikeError(error)) {
        const check = this.#cds.evaluateOutpatientPrescriptionQuality(context, {
          caseId,
          patientId,
          medications: localMedications.map(medication => this.#qualityMedication(context, medication)),
        })
        if (check.redLines.length > 0) {
          throw this.#workflowError(error.code, error.message, error.conflict, error.reason, check, error.catalogItemId)
        }
      }
      throw error
    }
    if (new Set(medications.map(item => item.catalogItemId)).size !== medications.length) {
      return attachRedLines(this.#workflowError('WORKFLOW_CONFLICT', 'A medication can appear only once in a prescription'))
    }
    const activeCaseItems = caseId === undefined
      ? []
      : this.#repository.listActiveCasePrescriptionItems(context, caseId)
    const activeQuantityByCatalogId = new Map<string, number>()
    for (const activeItem of activeCaseItems) {
      activeQuantityByCatalogId.set(
        activeItem.medication_id,
        (activeQuantityByCatalogId.get(activeItem.medication_id) ?? 0) + activeItem.quantity,
      )
    }
    for (const medication of medications) {
      if (!medication.external || medication.referenceProduct === undefined) continue
      if (!medicationRouteAllowed(medication.referenceProduct.allowedRouteCodes, medication.routeCode)) {
        throw this.#workflowError(
          'CATALOG_CONFLICT',
          `The route is not allowed for ${medication.catalogItemId}`,
          undefined,
          'PRESCRIPTION_ROUTE_NOT_ALLOWED',
          undefined,
          medication.catalogItemId,
        )
      }
      const priorExternalQuantity = activeQuantityByCatalogId.get(medication.catalogItemId) ?? 0
      if (priorExternalQuantity > 0 && priorExternalQuantity + medication.quantity > 1000) {
        throw this.#workflowError(
          'CATALOG_CONFLICT',
          `同诊次 ${medication.catalog.name_zh} 累计数量（已开 ${priorExternalQuantity} + 本次 ${medication.quantity} = ${priorExternalQuantity + medication.quantity}）超出上限（1000）`,
          undefined,
          'PRESCRIPTION_DOSAGE_NOT_ALLOWED',
          undefined,
          medication.catalogItemId,
        )
      }
    }
    try {
      this.assertMedicationCatalogRules(
        localMedications.map(medication => ({
          catalogItemId: medication.catalogItemId,
          configJson: medication.catalog.config_json,
          doseText: medication.doseText,
          frequencyCode: medication.frequencyCode,
          nameZh: medication.catalog.name_zh,
          routeCode: medication.routeCode,
        })),
        'PRESCRIPTION_DOSAGE_NOT_ALLOWED',
      )
      const activeLocalIds = [...new Set(
        activeCaseItems
          .filter(item => item.prescription_category !== 'external')
          .map(item => item.medication_id),
      )]
      if (localMedications.length > 0 && activeLocalIds.length > 0) {
        const activeCatalogConfigs = this.#catalog.listOutpatientMedicationsByIds(
          context.workspaceId,
          context.epoch,
          activeLocalIds,
        ).map(activeRow => ({
          itemId: activeRow.item_id,
          config: legacyMedicationCatalogConfigSchema.parse(
            JSON.parse(activeRow.config_json ?? '{}') as unknown,
          ),
        }))
        for (const candidate of localMedications) {
          const candidateConfig = legacyMedicationCatalogConfigSchema.parse(
            JSON.parse(candidate.catalog.config_json ?? '{}') as unknown,
          )
          const conflictsWithActive = activeCatalogConfigs.some(({ itemId, config: activeConfig }) => {
            // 同品规跨处方补开不视为药理互斥，改为黄牌提示 + 下方同诊累计总量上限硬拦截
            if (itemId === candidate.catalogItemId) return false
            if (candidateConfig.safety && activeConfig.safety) {
              return medicationCombinationConflict(
                candidateConfig.safety.pharmacologyClasses,
                activeConfig.safety.pharmacologyClasses,
              )
            }
            if (!candidateConfig.safety && !activeConfig.safety) {
              return !candidateConfig.allowedCombinationIds.includes(itemId)
                || !activeConfig.allowedCombinationIds.includes(candidate.catalogItemId)
            }
            return !candidateConfig.safety
              ? !candidateConfig.allowedCombinationIds.includes(itemId)
              : !activeConfig.allowedCombinationIds.includes(candidate.catalogItemId)
          })
          if (conflictsWithActive) {
            throw this.#workflowError(
              'CATALOG_CONFLICT',
              `The medication combination is not allowed for ${candidate.catalogItemId}`,
              undefined,
              'PRESCRIPTION_COMBINATION_NOT_ALLOWED',
              undefined,
              candidate.catalogItemId,
            )
          }
        }
      }
    } catch (error) {
      return attachRedLines(error)
    }
    for (const medication of localMedications) {
      const rawConfig = JSON.parse(medication.catalog.config_json ?? '{}') as unknown
      if (!isOutpatientMedicationConfig(rawConfig)) {
        throw this.#workflowError(
          'CATALOG_CONFLICT',
          `The medication ${medication.catalogItemId} is unavailable for outpatient care`,
          undefined, undefined, undefined, medication.catalogItemId,
        )
      }
      const config = prescriptionMedicationCatalogConfigSchema.parse(rawConfig)
      if (
        !config.allowedCourseDays.includes(medication.courseDays)
        || !medicationQuantityAllowed(config, medication.quantity, medication.courseDays, medication.frequencyCode)
      ) {
        throw this.#workflowError(
          'CATALOG_CONFLICT',
          `The course or quantity is not allowed for ${medication.catalogItemId}`,
          undefined,
          'PRESCRIPTION_DOSAGE_NOT_ALLOWED',
          undefined,
          medication.catalogItemId,
        )
      }
      const priorActiveQuantity = activeQuantityByCatalogId.get(medication.catalogItemId) ?? 0
      if (priorActiveQuantity > 0) {
        const maxVisitQuantity = medicationMaxVisitQuantity(config, medication.courseDays, medication.frequencyCode)
        if (maxVisitQuantity !== undefined && priorActiveQuantity + medication.quantity > maxVisitQuantity) {
          throw this.#workflowError(
            'CATALOG_CONFLICT',
            `同诊次 ${medication.catalog.name_zh} 累计数量（已开 ${priorActiveQuantity} + 本次 ${medication.quantity} = ${priorActiveQuantity + medication.quantity}）超出目录上限（${maxVisitQuantity}）`,
            undefined,
            'PRESCRIPTION_DOSAGE_NOT_ALLOWED',
            undefined,
            medication.catalogItemId,
          )
        }
      }
    }
    return medications
  }

  prescriptionHasDispensedQuantity(context: ActorContext, prescriptionId: string): boolean {
    return this.#repository.hasPrescriptionDispensedQuantity(context, prescriptionId)
  }

  prescriptionWithdrawalConflictStatus(
    context: ActorContext,
    prescriptionId: string,
  ): NonNullable<ApiConflict['currentStatus']> {
    const prescription = this.#repository.findPrescriptionForWithdrawal(context, prescriptionId)
    if (prescription === undefined) return 'missing'
    if (prescription.withdrawal_id !== null) return 'withdrawn'
    if (this.prescriptionHasDispensedQuantity(context, prescriptionId)) {
      return 'dispensing-started'
    }
    return prescription.status
  }

  issuedPrescription(context: ActorContext, caseId: string) {
    const row = this.#repository.listIssuedPrescriptionsByCase(context, caseId)[0]
    return row && this.#projectIssuedPrescription(context, row)
  }

  private issuedPrescriptions(context: ActorContext, caseId: string) {
    return this.#repository.listIssuedPrescriptionsByCase(context, caseId)
      .map(row => this.#projectIssuedPrescription(context, row))
  }

  #projectIssuedPrescription(
    context: ActorContext,
    prescription: ReturnType<PharmacyRepository['listIssuedPrescriptionsByCase']>[number],
  ): z.infer<typeof issuedPrescriptionSchema> {
    const withdrawal = this.prescriptionWithdrawal(
      context,
      prescription.prescription_id,
    )
    let authoredByPractitionerRoleId = prescription.authored_by_practitioner_role_id ?? undefined
    const items = this.#repository.listIssuedPrescriptionItems(context, prescription.prescription_id).map((item) => {
      const resource = this.#fhir.read(context, 'MedicationRequest', item.medication_request_id)
      const request = issuedMedicationRequestSchema.parse(resource)
      if (!request.requester.reference.startsWith('PractitionerRole/')) {
        throw this.#workflowError('WORKFLOW_CONFLICT', 'The prescription requester is inconsistent')
      }
      const requesterRoleId = request.requester.reference.slice('PractitionerRole/'.length)
      authoredByPractitionerRoleId ??= requesterRoleId
      if (requesterRoleId !== authoredByPractitionerRoleId) {
        throw this.#workflowError('WORKFLOW_CONFLICT', 'The prescription requester is inconsistent')
      }
      const catalog = this.#catalog.findOutpatientMedicationItem(
        context.workspaceId,
        context.epoch,
        item.medication_id,
      )
      const rawSnapshot = JSON.parse(item.medication_snapshot_json) as unknown
      const referenceProduct = referenceMedicationProductSchema.safeParse(rawSnapshot)
      const operationalSnapshot = z.object({
        packageDescription: z.string().trim().min(1).optional(),
        strength: z.string().trim().min(1).optional(),
        unit: z.string().trim().min(1).optional(),
      }).safeParse(rawSnapshot)
      const catalogFallback = catalog === undefined
        ? undefined
        : parseCatalogMedicationPresentation(catalog.config_json)
      const strength = referenceProduct.success
        ? referenceProduct.data.strength
        : (operationalSnapshot.success ? operationalSnapshot.data.strength : undefined) ?? catalogFallback?.strength
      const packageDescription = referenceProduct.success
        ? referenceProduct.data.packageDescription
        : (operationalSnapshot.success ? operationalSnapshot.data.packageDescription : undefined) ?? catalogFallback?.packageDescription
      const unit = referenceProduct.success
        ? undefined
        : (operationalSnapshot.success ? operationalSnapshot.data.unit : undefined) ?? catalogFallback?.unit
      const instructions = request.dosageInstruction?.[0]?.patientInstruction
      return {
        catalogItemId: item.medication_id,
        courseDays: item.course_days,
        display: request.medication.reference.display
          ?? catalog?.name_zh
          ?? catalog?.name_en
          ?? item.medication_id,
        doseText: item.dose_text,
        frequencyCode: item.frequency_code,
        ...(instructions === undefined ? {} : { instructions }),
        medicationRequestId: item.medication_request_id,
        medicationRequestVersion: resource.meta?.versionId ?? '1',
        ...(packageDescription === undefined ? {} : { packageDescription }),
        quantity: item.quantity,
        ...(referenceProduct.success
          ? {
              referenceProduct: {
                ...referenceProduct.data,
                ...deriveReferenceMedicationRoutes(referenceProduct.data),
              },
            }
          : {}),
        routeCode: item.route_code,
        ...(strength === undefined ? {} : { strength }),
        ...(unit === undefined ? {} : { unit }),
      }
    })
    if (authoredByPractitionerRoleId === undefined) {
      throw this.#workflowError('WORKFLOW_CONFLICT', 'The prescription requester is incomplete')
    }
    const authoredByName = this.#resolvePractitionerRoleDisplayName(
      context,
      authoredByPractitionerRoleId,
    )
    return issuedPrescriptionSchema.parse({
      authoredAt: prescription.authored_at,
      ...(authoredByName === undefined ? {} : { authoredByName }),
      authoredByPractitionerRoleId,
      batchId: prescription.batch_id ?? prescription.prescription_id,
      batchSequence: prescription.batch_sequence,
      batchTotal: prescription.batch_total,
      category: prescription.prescription_category,
      id: prescription.prescription_id,
      items,
      number: prescription.prescription_number,
      status: withdrawal === undefined ? prescription.status : 'withdrawn',
      version: prescription.version,
      ...(withdrawal === undefined ? {} : { withdrawal }),
    })
  }

  assertPrescriptionConclusionSupported(context: ActorContext): void {
    if (!this.prescriptionConclusionSupportedInContext(context)) {
      throw this.#workflowError(
        'CATALOG_CONFLICT',
        'Independent medication conclusions are not supported by this Scenario',
      )
    }
  }

  prescriptionConclusionSupportedInContext(context: ActorContext): boolean {
    const rows = this.#catalog.listOutpatientMedicationConfigJsons(context.workspaceId, context.epoch, {
      activeOnly: true,
    })
    return this.prescriptionConclusionSupported(
      context,
      rows.flatMap((row) => {
        const rawConfig = JSON.parse(row.config_json) as unknown
        return isOutpatientMedicationConfig(rawConfig) ? [rawConfig] : []
      }),
    )
  }

  prescriptionConclusionSupported(context: ActorContext, configs: unknown[]): boolean {
    if (configs.length > 0) {
      return configs.every(config => prescriptionMedicationCatalogConfigSchema.safeParse(config).success)
    }
    const allRows = this.#catalog.listOutpatientMedicationConfigJsons(context.workspaceId, context.epoch)
    const allOutpatientConfigs = allRows.flatMap((row) => {
      const rawConfig = JSON.parse(row.config_json) as unknown
      return isOutpatientMedicationConfig(rawConfig) ? [rawConfig] : []
    })
    if (allOutpatientConfigs.length > 0) {
      return allOutpatientConfigs.every(config => prescriptionMedicationCatalogConfigSchema.safeParse(config).success)
    }
    return this.scenarioSupportsPrescriptionConclusion(context)
  }

  scenarioSupportsPrescriptionConclusion(context: ActorContext): boolean {
    return this.#contextPort.scenarioSupportsPrescriptionConclusion(context)
  }
}
