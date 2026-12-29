import { registerClockCalibration } from './infra/clock-calibration.ts'
import { z } from 'zod'
import {
  MEDICATION_LIST_PORT,
  getTablesByOwner,
  ModuleDisabledError,
  resolveEffectivePaymentGatePolicy,
  shouldRegisterInternalCapabilityPort,
  type ModuleDefinition,
  type OutboxHandlerRegistry,
} from '../../kernel/index.ts'
import {
  BILLING_OUTPATIENT_PAYMENT_SETTLED_HOOK,
  BILLING_PHARMACY_PEER_PORT,
  BILLING_PORT,
  type BillingPharmacyPort,
  type BillingPort,
} from '../billing/ports.ts'
import {
  CDS_PHARMACY_PEER_PORT,
  CDS_PORT,
} from '../cds/ports.ts'
import { CLINICAL_EVIDENCE_PORT } from '../clinical-evidence/ports.ts'
import { DIAGNOSTICS_PORT } from '../diagnostics/ports.ts'
import {
  HOSPITAL_CATALOG_PORT,
  HOSPITAL_CATALOG_REPOSITORY_PORT,
  INPATIENT_CATALOG_SEARCH_PORT,
  REFERENCE_DATA_PORT,
} from '../hospital-catalog/index.ts'
import { ACCESS_JUDGMENT_PORT, IDENTITY_PORT } from '../identity/ports.ts'
import { InpatientOrders } from './application/inpatient-orders.ts'
import { createInternalMedicationListProvider } from './application/medication-list-port.ts'
import { OrderSetDraftService } from './application/order-set-draft-service.ts'
import { OutpatientPrescriptionService } from './application/outpatient-prescription-service.ts'
import { PharmacyService } from './application/pharmacy-service.ts'
import { createPharmacyRouter } from './http/routes.ts'
import { createPharmacyAccessContributor } from './infra/pharmacy-access-contributor.ts'
import { PharmacyRepository } from './infra/pharmacy-repository.ts'
import {
  PHARMACY_CHANGESET_EXECUTOR_PORT,
  PHARMACY_DRG_ORDER_REVIEW_PORT,
  PHARMACY_INPATIENT_PEER_PORT,
  PHARMACY_OUTPATIENT_PEER_PORT,
  PHARMACY_PORT,
  PHARMACY_SCOPE_LOOKUP_PORT,
  PHARMACY_SIMULATION_POLICY_PORT,
  PharmacyError,
  type PharmacyContextPort,
  type PharmacyDrgOrderReviewPort,
  type PharmacyInpatientContextPort,
  type PharmacyOutpatientContextPort,
  type PharmacyPort,
  type PharmacySimulationPolicyPort,
} from './ports.ts'

export interface CreatePharmacyModuleOptions {
  /** Optional injected implementation for unit tests; omitted for normal 3-phase self-assembly. */
  readonly pharmacy?: PharmacyPort | undefined
}

const PHARMACY_OWNED_TABLES = getTablesByOwner('pharmacy')

export const PHARMACY_OUTBOX_HANDLER_KINDS = ['pharmacy.ready'] as const

const pharmacyReadyPayloadSchema = z.object({
  caseId: z.string().min(1),
  prescriptionId: z.string().min(1),
})

function registerPharmacyOutboxHandlers(registry: OutboxHandlerRegistry): Array<() => void> {
  return [
    registry.register({
      kind: 'pharmacy.ready',
      schema: pharmacyReadyPayloadSchema,
      ownerModuleId: 'pharmacy',
      handler: async () => ({ status: 'completed' }),
    }),
  ]
}

const PHARMACY_MODULE_METADATA = {
  id: 'pharmacy',
  registerClockCalibration,
  layer: 2,
  tier: 'domain',
  worlds: ['sandbox', 'live'],
  requires: ['identity', 'hospital-catalog', 'cds', 'diagnostics'],
  optionalConsumes: ['billing', 'clinical-evidence', 'outpatient', 'inpatient', 'drg-cn'],
  ownedTables: PHARMACY_OWNED_TABLES,
  providesPorts: [
    PHARMACY_PORT,
    PHARMACY_CHANGESET_EXECUTOR_PORT,
    PHARMACY_SCOPE_LOOKUP_PORT,
    BILLING_PHARMACY_PEER_PORT,
    CDS_PHARMACY_PEER_PORT,
  ],
  consumesPorts: [IDENTITY_PORT, HOSPITAL_CATALOG_PORT, CDS_PORT, DIAGNOSTICS_PORT],
  subscribesHooks: [BILLING_OUTPATIENT_PAYMENT_SETTLED_HOOK],
} as const satisfies Omit<ModuleDefinition, 'register'>

function disabledPeer(
  moduleId: 'billing' | 'outpatient' | 'inpatient' | 'drg-cn',
  capability: string,
): never {
  throw new ModuleDisabledError(
    `pharmacy.${capability}`,
    moduleId,
    `Pharmacy capability "${capability}" requires disabled module "${moduleId}"`,
  )
}

export function createPharmacyModule(options: CreatePharmacyModuleOptions = {}): ModuleDefinition {
  if (options.pharmacy !== undefined) {
    const injectedPharmacy = options.pharmacy
    return {
      ...PHARMACY_MODULE_METADATA,
      providesPorts: [PHARMACY_PORT],
      register(context) {
        context.ports.register(PHARMACY_PORT, injectedPharmacy, { providerModuleId: 'pharmacy' })
        const identity = context.ports.resolve(IDENTITY_PORT)
        context.ports.resolve(HOSPITAL_CATALOG_PORT)
        context.ports.resolve(CDS_PORT)
        context.ports.resolve(DIAGNOSTICS_PORT)
        context.mountRoutes('/', createPharmacyRouter({
          identity,
          pharmacy: injectedPharmacy,
        }))
        let unregisterOutbox: Array<() => void> = []
        return {
          link(linkContext) {
            unregisterOutbox = registerPharmacyOutboxHandlers(linkContext.outbox)
          },
          healthCheck: () => ({
            ok: true,
            message: 'Pharmacy module ready',
            details: {
              ownedTableCount: PHARMACY_OWNED_TABLES.length,
              outboxHandlerCount: unregisterOutbox.length,
            },
          }),
          shutdown: () => {
            for (const unregister of unregisterOutbox) unregister()
            unregisterOutbox = []
          },
        }
      },
    }
  }

  return {
    ...PHARMACY_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      context.ports.resolve(HOSPITAL_CATALOG_PORT)
      const catalogRepository = context.ports.resolve(HOSPITAL_CATALOG_REPOSITORY_PORT)
      const referenceData = context.ports.tryResolve(REFERENCE_DATA_PORT)
      const inpatientCatalogSearch = context.ports.tryResolve(INPATIENT_CATALOG_SEARCH_PORT)
      const cds = context.ports.resolve(CDS_PORT)
      const diagnostics = context.ports.resolve(DIAGNOSTICS_PORT)

      if (context.unitOfWork === undefined) {
        throw new Error('pharmacy module self-assembly requires kernel unitOfWork')
      }
      const { businessClock, commands, database, fhir: rootFhir } = context.unitOfWork
      const fhir = rootFhir.forModule('pharmacy')
      const repository = new PharmacyRepository(database)

      let billingPort: BillingPort | undefined
      let outpatientPeer: PharmacyOutpatientContextPort | undefined
      let inpatientPeer: PharmacyInpatientContextPort | undefined
      let simulationPolicy: PharmacySimulationPolicyPort | undefined
      let drgOrderReview: PharmacyDrgOrderReviewPort | undefined

      const effectivePaymentGatePolicy = resolveEffectivePaymentGatePolicy({
        capabilityScope: context.capabilityScope,
        paymentGatePolicy: context.paymentGatePolicy,
      })

      const billingAdapter: BillingPharmacyPort = {
        recordOutpatientPrescriptionCharge(actor, input) {
          billingPort?.recordOutpatientPrescriptionCharge(actor, input)
        },
        prescriptionHasUnsettledFunds(actor, prescriptionId) {
          return billingPort?.prescriptionHasUnsettledFunds(actor, prescriptionId) ?? false
        },
        recordInpatientOrderCharge(actor, input, effects) {
          return billingPort?.recordInpatientOrderCharge(actor, input, effects) ?? false
        },
        readInpatientChargeFacts(scope, admissionId) {
          return billingPort?.readInpatientChargeFacts(scope, admissionId) ?? { charges: [], chargesFen: 0 }
        },
        reverseInpatientCharge(actor, input, effects) {
          return (billingPort ?? disabledPeer('billing', 'reverseInpatientCharge')).reverseInpatientCharge(
            actor,
            input,
            effects,
          )
        },
      }

      const requireOutpatientPeer = (capability: string): PharmacyOutpatientContextPort => (
        outpatientPeer ?? disabledPeer('outpatient', capability)
      )
      const requireInpatientPeer = (capability: string): PharmacyInpatientContextPort => (
        inpatientPeer ?? disabledPeer('inpatient', capability)
      )

      const contextPort: PharmacyContextPort = {
        virtualTime(scope) {
          const value = businessClock.tryNow({
            workspaceId: scope.workspaceId,
            epoch: scope.epoch,
          })
          if (value === undefined) {
            throw new PharmacyError('WORKFLOW_CONFLICT', 'The active virtual clock is unavailable', 409)
          }
          return value
        },
        scenarioSupportsPrescriptionConclusion(scope) {
          if (simulationPolicy !== undefined) {
            return simulationPolicy.scenarioSupportsPrescriptionConclusion(scope)
          }
          return true
        },
        createWorkflowError(code, message, conflict, reason, clinicalQuality, details) {
          return new PharmacyError(
            code,
            message,
            code === 'ROLE_NOT_ALLOWED' ? 403 : 409,
            conflict,
            reason,
            clinicalQuality,
            details,
          )
        },
        createInpatientError(code, message, status = 409, reason, clinicalQuality) {
          return new PharmacyError(code, message, status, undefined, reason, clinicalQuality)
        },
      }

      const outpatientContext: PharmacyOutpatientContextPort = {
        assertRole(actor, roles) {
          if (outpatientPeer !== undefined) {
            outpatientPeer.assertRole(actor, roles)
            return
          }
          if (!roles.includes(actor.roleCode)) {
            throw new PharmacyError('ROLE_NOT_ALLOWED', 'The active Practitioner Role cannot perform this action', 403)
          }
        },
        assertCaseResponsibility(actor, caseId) {
          requireOutpatientPeer('assertCaseResponsibility').assertCaseResponsibility(actor, caseId)
        },
        assertCasePersonalOwner(actor, caseId) {
          const peer = requireOutpatientPeer('assertCasePersonalOwner')
          if (peer.assertCasePersonalOwner !== undefined) {
            peer.assertCasePersonalOwner(actor, caseId)
            return
          }
          peer.assertCaseResponsibility(actor, caseId)
        },
        assertCaseReadable(actor, caseId) {
          const peer = requireOutpatientPeer('assertCaseReadable')
          if (peer.assertCaseReadable !== undefined) {
            peer.assertCaseReadable(actor, caseId)
            return
          }
          peer.assertCaseResponsibility(actor, caseId)
        },
        assertExpectedVersions(expectedVersions, references) {
          requireOutpatientPeer('assertExpectedVersions').assertExpectedVersions(expectedVersions, references)
        },
        assertNoLegacyPrescriptionOwner(actor, caseId) {
          requireOutpatientPeer('assertNoLegacyPrescriptionOwner').assertNoLegacyPrescriptionOwner(actor, caseId)
        },
        assertOutpatientOrderPrerequisites(actor, caseId, purpose = 'prescription') {
          outpatientPeer?.assertOutpatientOrderPrerequisites(actor, caseId, purpose)
        },
        requireDoctorCase(actor, caseId) {
          requireOutpatientPeer('requireDoctorCase').requireDoctorCase(actor, caseId)
        },
        caseByEncounter(actor, encounterId) {
          return requireOutpatientPeer('caseByEncounter').caseByEncounter(actor, encounterId)
        },
        readCaseById(scope, caseId) {
          return outpatientPeer?.readCaseById(scope, caseId)
        },
        readCasesByIds(scope, caseIds) {
          if (outpatientPeer?.readCasesByIds !== undefined) {
            return outpatientPeer.readCasesByIds(scope, caseIds)
          }
          const map = new Map<string, ReturnType<NonNullable<typeof outpatientPeer>['readCaseById']> & object>()
          for (const id of caseIds) {
            const row = outpatientPeer?.readCaseById(scope, id)
            if (row !== undefined) map.set(id, row)
          }
          return map
        },
        listPharmacyQueueCases(scope, input) {
          if (outpatientPeer === undefined) return { total: 0, rows: [] }
          return outpatientPeer.listPharmacyQueueCases(scope, input)
        },
        clearCasePrescription(scope, caseId, prescriptionId, updatedAt) {
          requireOutpatientPeer('clearCasePrescription').clearCasePrescription(scope, caseId, prescriptionId, updatedAt)
        },
        bindCasePrescriptionIfUnset(scope, caseId, prescriptionId, updatedAt) {
          return requireOutpatientPeer('bindCasePrescriptionIfUnset')
            .bindCasePrescriptionIfUnset(scope, caseId, prescriptionId, updatedAt)
        },
        markCaseCompletedIfAwaitingDispense(scope, caseId, updatedAt) {
          requireOutpatientPeer('markCaseCompletedIfAwaitingDispense')
            .markCaseCompletedIfAwaitingDispense(scope, caseId, updatedAt)
        },
        reconcileCaseStatusAfterPrescriptionChange(actor, caseId, updatedAt) {
          if (outpatientPeer?.reconcileCaseStatusAfterPrescriptionChange !== undefined) {
            outpatientPeer.reconcileCaseStatusAfterPrescriptionChange(actor, caseId, updatedAt)
          } else {
            outpatientPeer?.markCaseCompletedIfAwaitingDispense(actor, caseId, updatedAt)
          }
        },
        confirmedDiagnoses(actor, caseId) {
          return outpatientPeer?.confirmedDiagnoses(actor, caseId)
        },
        patientAllergyCodes(actor, patientId) {
          return requireOutpatientPeer('patientAllergyCodes').patientAllergyCodes(actor, patientId)
        },
        patientAllergyWarnings(actor, patientId) {
          return requireOutpatientPeer('patientAllergyWarnings').patientAllergyWarnings(actor, patientId)
        },
        catalogItem(actor, itemId, kind) {
          if (outpatientPeer !== undefined) {
            return outpatientPeer.catalogItem(actor, itemId, kind)
          }
          const row = catalogRepository.findActiveOutpatientCatalogItem(actor.workspaceId, actor.epoch, itemId, kind)
          if (row === undefined) {
            throw new PharmacyError('WORKFLOW_CONFLICT', 'The catalog item was not found', 409)
          }
          return row
        },
        referenceMedicationById(actor, itemId) {
          return referenceData?.medicationById(actor, itemId)
        },
        expectedVersionWorkflowError(error, details) {
          if (outpatientPeer !== undefined) {
            return outpatientPeer.expectedVersionWorkflowError(error, details)
          }
          return new PharmacyError(details.code, details.message, 409, {
            currentStatus: details.currentStatus,
            currentVersion: error.currentVersion,
            expectedVersion: error.expectedVersion,
            owner: details.owner,
            resource: details.resource,
          })
        },
        completeScenarioIfReady(actor, now) {
          if (outpatientPeer === undefined) return { status: 'active', effects: [] }
          return outpatientPeer.completeScenarioIfReady(actor, now)
        },
      }

      const inpatientContext: PharmacyInpatientContextPort = {
        assertRole(actor, roles) {
          requireInpatientPeer('assertRole').assertRole(actor, roles)
        },
        assertReadRole(actor, roles) {
          requireInpatientPeer('assertReadRole').assertReadRole(actor, roles)
        },
        assertNotArchived(actor, admissionId) {
          requireInpatientPeer('assertNotArchived').assertNotArchived(actor, admissionId)
        },
        admissionBinding(actor, admissionId) {
          return requireInpatientPeer('admissionBinding').admissionBinding(actor, admissionId)
        },
        readAdmissionBinding(actor, admissionId) {
          return requireInpatientPeer('readAdmissionBinding').readAdmissionBinding(actor, admissionId)
        },
        readAdmissionDetail(actor, admissionId) {
          return requireInpatientPeer('readAdmissionDetail').readAdmissionDetail(actor, admissionId)
        },
        listAdmissionsByIdsOrdered(scope, admissionIds) {
          if (inpatientPeer === undefined) return []
          return inpatientPeer.listAdmissionsByIdsOrdered(scope, admissionIds)
        },
        listActiveAdmittedUnarchivedAdmissionIds(scope) {
          if (inpatientPeer === undefined) return new Set()
          return inpatientPeer.listActiveAdmittedUnarchivedAdmissionIds(scope)
        },
        assertSurgeryExecution(actor, admissionId, surgeryExecutionId) {
          requireInpatientPeer('assertSurgeryExecution').assertSurgeryExecution(actor, admissionId, surgeryExecutionId)
        },
        listSurgeryExecutionIdsForRequest(scope, admissionId, requestId) {
          if (inpatientPeer === undefined) return []
          return inpatientPeer.listSurgeryExecutionIdsForRequest(scope, admissionId, requestId)
        },
        readSurgeryExecutionContext(actor, admissionId, surgeryExecutionId) {
          return inpatientPeer?.readSurgeryExecutionContext(actor, admissionId, surgeryExecutionId)
        },
        assertDrgOrderReview(actor, admissionId, selection, expectedDrgFingerprint) {
          if (drgOrderReview !== undefined) {
            drgOrderReview.assertOrderReview(actor, admissionId, selection, expectedDrgFingerprint)
            return
          }
          throw new ModuleDisabledError(
            PHARMACY_DRG_ORDER_REVIEW_PORT.id,
            'drg-cn',
            '可选模块 "drg-cn" 未启用，无法校验 DRG 推演指纹',
          )
        },
        readDiagnosis(actor, admissionId) {
          return requireInpatientPeer('readDiagnosis').readDiagnosis(actor, admissionId)
        },
        resolveReferenceDiagnosis(actor, catalogItemId) {
          if (referenceData === undefined) return undefined
          const reference = referenceData.diagnosisById(actor, catalogItemId)
          if (reference === undefined) return undefined
          return {
            id: reference.id,
            system: reference.system,
            version: reference.version,
            code: reference.code,
            display: reference.display,
            sourceLocator: reference.sourceLocator,
            releaseId: referenceData.current().releaseId,
          }
        },
        recordDiagnosisConfirmation(actor, input) {
          return requireInpatientPeer('recordDiagnosisConfirmation').recordDiagnosisConfirmation(actor, input)
        },
      }

      const outpatientPrescriptions = new OutpatientPrescriptionService({
        billing: billingAdapter,
        catalog: catalogRepository,
        cds,
        commands,
        contextPort,
        fhir,
        outpatientContext,
        repository,
        isLocalPaymentRequired: () => billingPort !== undefined && effectivePaymentGatePolicy === 'required',
      })

      const inpatientOrders = new InpatientOrders({
        billing: billingAdapter,
        catalogRepository,
        cds,
        commands,
        contextPort,
        fhir,
        inpatientContext,
        repository,
      })

      const orderSets = new OrderSetDraftService({
        catalogRepository,
        cds,
        commands,
        contextPort,
        diagnostics,
        fhir,
        inpatient: {
          commands,
          inpatientContext,
          orders: inpatientOrders,
        },
        outpatientContext,
      })

      const pharmacy = new PharmacyService({
        inpatientOrders,
        orderSets,
        outpatientPrescriptions,
        repository,
      })

      context.ports.register(PHARMACY_PORT, pharmacy, { providerModuleId: 'pharmacy' })
      context.ports.register(
        PHARMACY_CHANGESET_EXECUTOR_PORT,
        pharmacy.createChangesetExecutor(),
        { providerModuleId: 'pharmacy' },
      )
      context.ports.register(
        PHARMACY_SCOPE_LOOKUP_PORT,
        {
          findPrescriptionCaseId: (scope, resourceId, resourceKind) => (
            repository.findPrescriptionCaseId(scope, resourceId, resourceKind)
          ),
        },
        { providerModuleId: 'pharmacy' },
      )
      context.ports.register(
        BILLING_PHARMACY_PEER_PORT,
        {
          listPrescriptionItems: (scope, prescriptionId) => (
            repository.listPrescriptionItemsForBilling(scope, prescriptionId)
          ),
          listInactivePrescriptionIds: (scope) => (
            repository.listInactivePrescriptionIds(scope)
          ),
          readPrescriptionPaymentState: (scope, prescriptionId) => (
            repository.readPrescriptionPaymentState(scope, prescriptionId)
          ),
          listPrescriptionChargeLines: (scope, prescriptionId) => {
            const items = repository.listPrescriptionChargeItemRows(scope, prescriptionId)
            const pricing = catalogRepository.listOutpatientCatalogPricingByIds(
              scope.workspaceId,
              scope.epoch,
              items.map(item => item.medication_id),
            )
            return items.flatMap((item) => {
              const catalog = pricing.get(item.medication_id)
              if (catalog === undefined) return []
              return [{
                descriptionEn: catalog.name_en,
                descriptionZh: catalog.name_zh,
                quantity: item.quantity,
                sourceReference: `MedicationRequest/${item.medication_request_id}`,
                subtotalFen: catalog.price_fen * item.quantity,
                unitPriceFen: catalog.price_fen,
              }]
            })
          },
        },
        { providerModuleId: 'pharmacy' },
      )
      context.ports.register(
        CDS_PHARMACY_PEER_PORT,
        {
          readOutpatientPrescriptionDraftItems: (scope, caseId) => (
            repository.readOutpatientPrescriptionDraftItems(scope, caseId)
          ),
          readActiveOutpatientPrescriptionItems: (scope, caseId) => (
            repository.readActiveOutpatientPrescriptionItems(scope, caseId)
          ),
          readLocalPrescriptionMetaByMedicationRequestId: (scope) => (
            repository.readLocalPrescriptionMetaByMedicationRequestId(scope)
          ),
          listWithdrawnPrescriptionMedicationRequestIds: (scope) => (
            repository.listWithdrawnPrescriptionMedicationRequestIds(scope)
          ),
          listCompletedInpatientMedicationExecutions: (scope, admissionId) => (
            repository.listCompletedInpatientMedicationExecutions(scope, admissionId)
          ),
          listActiveExecutedInpatientMedicationOrders: (scope, admissionId) => (
            repository.listActiveExecutedInpatientMedicationOrders(scope, admissionId)
          ),
          listInpatientMedicationOrdersWithExecutionsByAdmissionIds: (scope, admissionIds) => (
            repository.listInpatientMedicationOrdersWithExecutionsByAdmissionIds(scope, admissionIds)
          ),
          listLongTermInpatientMedicationsBeforeCutoff: (scope, admissionId, cutoff, includeStoppedAfterCutoff) => (
            repository.listLongTermInpatientMedicationsBeforeCutoff(scope, admissionId, cutoff, includeStoppedAfterCutoff)
          ),
        },
        { providerModuleId: 'pharmacy' },
      )

      context.mountRoutes('/', createPharmacyRouter({
        identity,
        pharmacy,
      }))

      let unregisterOutbox: Array<() => void> = []
      let unregisterAccessContributor: (() => void) | undefined

      return {
        link(linkContext) {
          unregisterAccessContributor?.()
          unregisterAccessContributor = linkContext.ports
            .tryResolve(ACCESS_JUDGMENT_PORT)
            ?.registerTaskContributor(createPharmacyAccessContributor(database))
          billingPort = linkContext.isModuleEnabled('billing')
            ? linkContext.ports.tryResolve(BILLING_PORT)
            : undefined
          outpatientPeer = linkContext.ports.tryResolve(PHARMACY_OUTPATIENT_PEER_PORT)
          inpatientPeer = linkContext.ports.tryResolve(PHARMACY_INPATIENT_PEER_PORT)
          simulationPolicy = linkContext.ports.tryResolve(PHARMACY_SIMULATION_POLICY_PORT)
          drgOrderReview = linkContext.ports.tryResolve(PHARMACY_DRG_ORDER_REVIEW_PORT)
          if (linkContext.isModuleEnabled('billing') && linkContext.kernel.inTransactionHooks !== undefined) {
            linkContext.kernel.inTransactionHooks.register(BILLING_OUTPATIENT_PAYMENT_SETTLED_HOOK, {
              subscriberModuleId: 'pharmacy',
              handler: (payload) => {
                if (
                  payload.category === 'medication'
                  && payload.nextStatus === 'awaiting-dispense'
                  && payload.prescriptionId !== null
                ) {
                  repository.markPrescriptionPaid(payload.context, payload.prescriptionId)
                }
              },
            })
          }
          const clinicalEvidence = linkContext.ports.tryResolve(CLINICAL_EVIDENCE_PORT)
          if (clinicalEvidence !== undefined) {
            orderSets.setDiseasePacks(clinicalEvidence.diseasePacks)
          }
          inpatientCatalogSearch?.attachOrdersMedicationsReader((actor, ids) => (
            inpatientOrders.medications(actor, ids)
          ))
          unregisterOutbox = registerPharmacyOutboxHandlers(linkContext.outbox)
          if (
            shouldRegisterInternalCapabilityPort({
              ports: linkContext.ports,
              capabilityBindings: linkContext.capabilityBindings,
              portKey: 'medication-list',
            })
          ) {
            linkContext.ports.register(
              MEDICATION_LIST_PORT,
              createInternalMedicationListProvider({ fhir, repository }),
              { providerModuleId: 'pharmacy' },
            )
          }
        },
        healthCheck: () => ({
          ok: true,
          message: 'Pharmacy module ready',
          details: {
            ownedTableCount: PHARMACY_OWNED_TABLES.length,
            outboxHandlerCount: unregisterOutbox.length,
          },
        }),
        shutdown: () => {
          unregisterAccessContributor?.()
          unregisterAccessContributor = undefined
          for (const unregister of unregisterOutbox) unregister()
          unregisterOutbox = []
          billingPort = undefined
          outpatientPeer = undefined
          inpatientPeer = undefined
          simulationPolicy = undefined
          drgOrderReview = undefined
          inpatientCatalogSearch?.attachOrdersMedicationsReader(undefined)
        },
      }
    },
  }
}

export const pharmacyModule: ModuleDefinition = createPharmacyModule()
