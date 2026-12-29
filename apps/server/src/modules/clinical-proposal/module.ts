import { CLOSURE_ACTION_PORT, CLOSURE_ITEMS_PORT, PLAN_ACTION_PORT } from '../longitudinal-care/ports.ts'
import { closureChangesets } from './infra/closure-changesets.ts'
import { z } from 'zod'
import { externalClinicalWriteStatusEventPayloadSchema } from '@clinmesh/contracts/narrow-ports'
import { HOSPITAL_CATALOG_PORT, HOSPITAL_CATALOG_REPOSITORY_PORT, REFERENCE_DATA_PORT } from '../hospital-catalog/index.ts'
import {
  EXTERNAL_EVIDENCE_SOURCE_PORT,
  EXTERNAL_CLINICAL_WRITE_PORT,
  getTablesByOwner,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import { CDS_PORT } from '../cds/ports.ts'
import {
  CLINICAL_EVIDENCE_EXTERNAL_DOCUMENT_CHANGED_HOOK,
  CLINICAL_EVIDENCE_REPORT_INGESTED_HOOK,
  CLINICAL_REPORTED_FACTS_PORT,
} from '../clinical-evidence/ports.ts'
import {
  DIAGNOSTICS_CHANGESET_EXECUTOR_PORT,
  DIAGNOSTICS_PORT,
  DIAGNOSTICS_REPORT_VIEWED_HOOK,
  DIAGNOSTICS_REPORT_PUBLISHED_HOOK,
  type DiagnosticsPort,
} from '../diagnostics/ports.ts'
import {
  ACCESS_JUDGMENT_PORT,
  CARE_TEAM_SERVICE_PORT,
  IDENTITY_PORT,
} from '../identity/ports.ts'
import {
  INPATIENT_CHANGESET_EXECUTOR_PORT,
  INPATIENT_PORT,
  INPATIENT_SCOPE_LOOKUP_PORT,
  type InpatientPort,
} from '../inpatient/ports.ts'
import {
  OUTPATIENT_CHANGESET_EXECUTOR_PORT,
  OUTPATIENT_MEDICATION_CONCLUSION_EXTENSION_PORT,
  OUTPATIENT_PORT,
  OUTPATIENT_SCOPE_LOOKUP_PORT,
  type OutpatientPort,
} from '../outpatient/ports.ts'
import {
  PHARMACY_CHANGESET_EXECUTOR_PORT,
  PHARMACY_PORT,
  type PharmacyPort,
} from '../pharmacy/ports.ts'
import { ClinicalProposalService } from './application/clinical-proposal-service.ts'
import { createClinicalProposalRouter } from './http/routes.ts'
import { CLINICAL_PROPOSAL_PORT } from './ports.ts'

export interface CreateClinicalProposalModuleOptions {
  readonly now?: (() => Date) | undefined
}

const CLINICAL_PROPOSAL_OWNED_TABLES = getTablesByOwner('clinical-proposal')

const CLINICAL_PROPOSAL_MODULE_METADATA = {
  id: 'clinical-proposal',
  layer: 3,
  tier: 'domain',
  worlds: ['sandbox', 'live'],
  requires: ['identity'],
  optionalConsumes: [
    'longitudinal-care',
    'cds',
    'clinical-evidence',
    'outpatient',
    'inpatient',
    'diagnostics',
    'pharmacy',
  ],
  ownedTables: CLINICAL_PROPOSAL_OWNED_TABLES,
  providesPorts: [
    CLINICAL_PROPOSAL_PORT,
    OUTPATIENT_MEDICATION_CONCLUSION_EXTENSION_PORT,
  ],
  consumesPorts: [IDENTITY_PORT, ACCESS_JUDGMENT_PORT],
  subscribesHooks: [
    DIAGNOSTICS_REPORT_VIEWED_HOOK,
    CLINICAL_EVIDENCE_REPORT_INGESTED_HOOK,
    CLINICAL_EVIDENCE_EXTERNAL_DOCUMENT_CHANGED_HOOK,
    DIAGNOSTICS_REPORT_PUBLISHED_HOOK,
  ],
} as const satisfies Omit<ModuleDefinition, 'register'>

export function createClinicalProposalModule(
  options: CreateClinicalProposalModuleOptions = {},
): ModuleDefinition {
  return {
    ...CLINICAL_PROPOSAL_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      const accessJudgment = context.ports.resolve(ACCESS_JUDGMENT_PORT)
      if (context.unitOfWork === undefined) {
        throw new Error('clinical-proposal module requires kernel unitOfWork')
      }
      const { businessClock, commands, database, workspaces, fhir: rootFhir } = context.unitOfWork
      const fhir = rootFhir.forModule('clinical-proposal')
      const service = new ClinicalProposalService({
        demoProfile: context.demoProfile,
        accessJudgment,
        businessClock,
        commands,
        database,
        fhir,
        ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
        ...(options.now === undefined ? {} : { now: options.now }),
      })

      context.ports.register(CLINICAL_PROPOSAL_PORT, service, {
        providerModuleId: 'clinical-proposal',
      })
      if (!context.ports.has(OUTPATIENT_MEDICATION_CONCLUSION_EXTENSION_PORT)) {
        context.ports.register(OUTPATIENT_MEDICATION_CONCLUSION_EXTENSION_PORT, {
          evaluate: (actorContext, caseId) => (
            service.evaluateMedicationConclusionExtension(actorContext, caseId)
          ),
        }, {
          providerModuleId: 'clinical-proposal',
        })
      }

      context.mountRoutes('/', createClinicalProposalRouter({
        identity,
        clinicalProposal: service,
        ...(context.demoProfile === undefined ? {} : { demoProfile: context.demoProfile }),
      }))

      let linkedOutpatient: OutpatientPort | undefined
      let linkedInpatient: InpatientPort | undefined
      let linkedPharmacy: PharmacyPort | undefined
      let linkedDiagnostics: DiagnosticsPort | undefined
      const unregisterHooks: Array<() => void> = []

      return {
        link(linkContext) {
          const actions = linkContext.ports.tryResolve(CLOSURE_ACTION_PORT)
          service.planActions = linkContext.ports.tryResolve(PLAN_ACTION_PORT)
          if (actions) {
            const groups = closureChangesets(database, businessClock)
            service.closureProposals = { actions, groups }
            unregisterHooks.push(actions.connect(groups))
          }
          const reviews = linkContext.ports.tryResolve(CLOSURE_ITEMS_PORT)
          if (reviews) unregisterHooks.push(service.registerPersonalItemSource(reviews))
          const careTeam = linkContext.ports.tryResolve(CARE_TEAM_SERVICE_PORT)
          const cds = linkContext.ports.tryResolve(CDS_PORT)
          const outpatient = linkContext.ports.tryResolve(OUTPATIENT_PORT)
          const outpatientExecutor = linkContext.ports.tryResolve(OUTPATIENT_CHANGESET_EXECUTOR_PORT)
          const outpatientScopeLookup = linkContext.ports.tryResolve(OUTPATIENT_SCOPE_LOOKUP_PORT)
          const inpatient = linkContext.ports.tryResolve(INPATIENT_PORT)
          const inpatientExecutor = linkContext.ports.tryResolve(INPATIENT_CHANGESET_EXECUTOR_PORT)
          const inpatientScopeLookup = linkContext.ports.tryResolve(INPATIENT_SCOPE_LOOKUP_PORT)
          const diagnostics = linkContext.ports.tryResolve(DIAGNOSTICS_PORT)
          const diagnosticsExecutor = linkContext.ports.tryResolve(DIAGNOSTICS_CHANGESET_EXECUTOR_PORT)
          const pharmacy = linkContext.ports.tryResolve(PHARMACY_PORT)
          const pharmacyExecutor = linkContext.ports.tryResolve(PHARMACY_CHANGESET_EXECUTOR_PORT)

          service.attachOptionalDependencies({
            hospitalCatalog: linkContext.ports.tryResolve(HOSPITAL_CATALOG_PORT),
            catalog: linkContext.ports.tryResolve(HOSPITAL_CATALOG_REPOSITORY_PORT),
            referenceData: linkContext.ports.tryResolve(REFERENCE_DATA_PORT),
            resolveExternalEvidence: () => linkContext.ports.tryResolve(EXTERNAL_EVIDENCE_SOURCE_PORT),
            reportedFacts: linkContext.ports.tryResolve(CLINICAL_REPORTED_FACTS_PORT),
            cds,
            diagnostics,
            diagnosticsExecutor,
            inpatient,
            inpatientExecutor,
            inpatientScopeLookup,
            outpatient,
            outpatientExecutor,
            outpatientScopeLookup,
            pharmacy,
            pharmacyExecutor,
            resolveExternalClinicalWrite: () => linkContext.ports.tryResolve(EXTERNAL_CLINICAL_WRITE_PORT),
          })

          // 向 identity 的照护团队转交扩展点注入执行中守卫（409 CHANGESET_EXECUTING）
          if (careTeam !== undefined) {
            unregisterHooks.push(
              careTeam.registerTransferBlocker((transferInput) => (
                service.checkCareTeamTransferBlocker(transferInput)
              )),
            )
          }

          // 向低层模块注入旧草稿所有权守卫与门诊完诊／住院离院扩展（低层不反向导入 clinical-proposal）
          if (outpatient !== undefined) {
            outpatient.setLegacyDraftOwnershipGuard?.({
              assertLegacyDraftWritable: (guardInput) => service.assertLegacyDraftWritable(guardInput),
            })
            outpatient.setEncounterCompletionExtension?.({
              evaluateCompletionConditions: (actorContext, caseId) => (
                service.evaluateEncounterCompletionConditions(actorContext, caseId)
              ),
              getPrescriptionReturnChangesetStatus: (actorContext, caseId, prescriptionId) => (
                service.getPrescriptionReturnChangesetStatus(actorContext, caseId, prescriptionId)
              ),
              isPrescriptionReturnResolvedByChangeset: (actorContext, caseId, prescriptionId) => (
                service.isPrescriptionReturnResolvedByChangeset(actorContext, caseId, prescriptionId)
              ),
              onEncounterCompleted: (actorContext, completionInput) => (
                service.onEncounterCompleted(actorContext, completionInput)
              ),
            })
            linkedOutpatient = outpatient
          }
          if (inpatient !== undefined) {
            inpatient.setDischargeChangesetExtension?.({
              countUnsignedOrderDrafts: (actorContext, admissionId) => (
                service.countUnsignedInpatientOrderDrafts(actorContext, admissionId)
              ),
              onPatientDeparted: (actorContext, departureInput) => (
                service.onInpatientDeparted(actorContext, departureInput)
              ),
            })
            linkedInpatient = inpatient
          }
          if (pharmacy !== undefined) {
            pharmacy.setDownstreamReturnExtension?.({ onReturned: (input) => service.onInternalDownstreamReturned(input) })
            pharmacy.setLegacyDraftOwnershipGuard?.({
              assertLegacyDraftWritable: (guardInput) => service.assertLegacyDraftWritable(guardInput),
            })
            linkedPharmacy = pharmacy
          }
          if (diagnostics !== undefined) {
            diagnostics.setLegacyDraftOwnershipGuard?.({
              assertLegacyDraftWritable: (guardInput) => service.assertLegacyDraftWritable(guardInput),
            })
            linkedDiagnostics = diagnostics
          }

          const inboundReliability = linkContext.kernel.inboundReliability
          if (inboundReliability !== undefined) {
            unregisterHooks.push(inboundReliability.registerMessageHandler('external-clinical-write', handler => {
              const payload = externalClinicalWriteStatusEventPayloadSchema.parse(handler.payload)
              const response = handler.executeAsSystem({ dataSchema: z.object({ changed: z.boolean() }).strict(), input: payload }, () => ({
                data: { changed: service.applyExternalDownstreamStatus(handler.systemActor, payload) }, effects: [],
              }))
              return { outcome: response.data.changed ? 'accepted' : 'ignored-stale', effects: response.effects }
            }))
          }
          const lastPollByGroup = new Map<string, number>()
          unregisterHooks.push(businessClock.registerDueScanner({
            id: 'clinical-proposal.external-downstream',
            listDue(input) {
              const time = Date.parse(input.businessTime)
              const groups = service.listExternalGroupsForTracking(input.context, input.afterCursor ?? '', input.limit)
              return { items: groups.filter(group => time - (lastPollByGroup.get(JSON.stringify([input.context.workspaceId, input.context.epoch, group.execution_idempotency_key])) ?? -Infinity) >= 60_000)
                .map(group => ({ key: group.execution_idempotency_key!, priority: 'routine' as const, payload: group.execution_idempotency_key! })),
                ...(groups.length === input.limit ? { nextCursor: groups.at(-1)!.execution_idempotency_key! } : {}) }
            },
            async handle(item, input) {
              lastPollByGroup.set(JSON.stringify([input.context.workspaceId, input.context.epoch, item.payload]), Date.parse(input.businessTime))
              const scenarioRunId = input.context.scenarioRunId ?? workspaces.getActiveScenarioRunId(input.context.workspaceId, input.context.epoch)
              if (scenarioRunId === undefined) return
              const actor = identity.resolveSystemActor({ ...input.context, scenarioRunId, actorId: 'actor-system-background',
                operation: 'inbound.external-clinical-write.status.ingest', resource: 'inbound-event' })
              await service.pollExternalDownstreamStatus(actor, item.payload)
            },
          }))

          const inTransactionHooks = linkContext.kernel.inTransactionHooks
          if (inTransactionHooks !== undefined) {
            if (linkContext.isModuleEnabled('clinical-evidence')) {
              unregisterHooks.push(
                inTransactionHooks.register(CLINICAL_EVIDENCE_REPORT_INGESTED_HOOK, {
                  subscriberModuleId: 'clinical-proposal',
                  handler: (payload) => {
                    service.onExternalReportIngested(payload)
                  },
                }),
                inTransactionHooks.register(CLINICAL_EVIDENCE_EXTERNAL_DOCUMENT_CHANGED_HOOK, {
                  subscriberModuleId: 'clinical-proposal',
                  handler: (payload) => {
                    service.onExternalDocumentChanged(payload)
                  },
                }),
              )
            }
            if (linkContext.isModuleEnabled('diagnostics')) {
              unregisterHooks.push(
                inTransactionHooks.register(DIAGNOSTICS_REPORT_VIEWED_HOOK, {
                  subscriberModuleId: 'clinical-proposal',
                  handler: ({ context, caseId, recordAudit }) => {
                    if (context.roleCode !== 'outpatient-doctor') return
                    const actor = identity.tryResolveSystemActor({
                      ...context, actorId: 'actor-system-background',
                      operation: 'clinical-changeset.summarize-reports', resource: 'clinical-note',
                    })
                    if (actor) service.summarizeReviewedReports(context, caseId, actor, recordAudit)
                  },
                }),
                inTransactionHooks.register(DIAGNOSTICS_REPORT_PUBLISHED_HOOK, {
                  subscriberModuleId: 'clinical-proposal',
                  handler: (payload) => {
                    service.onDiagnosticsReportPublished(payload)
                  },
                }),
              )
            }
          }
        },
        start(startContext) {
          service.attachExternalClinicalWriteResolver(
            () => startContext.ports.tryResolve(EXTERNAL_CLINICAL_WRITE_PORT),
          )
        },
        shutdown() {
          for (const unregister of unregisterHooks) unregister()
          unregisterHooks.length = 0
          linkedOutpatient?.setLegacyDraftOwnershipGuard?.(undefined)
          linkedOutpatient?.setEncounterCompletionExtension?.(undefined)
          linkedOutpatient = undefined
          linkedInpatient?.setDischargeChangesetExtension?.(undefined)
          linkedInpatient = undefined
          linkedPharmacy?.setDownstreamReturnExtension?.(undefined)
          linkedPharmacy?.setLegacyDraftOwnershipGuard?.(undefined)
          linkedPharmacy = undefined
          linkedDiagnostics?.setLegacyDraftOwnershipGuard?.(undefined)
          linkedDiagnostics = undefined
          service.clearOptionalDependencies()
        },
        healthCheck: () => ({
          ok: true,
          message: 'Clinical Proposal module ready',
          details: {
            ownedTableCount: CLINICAL_PROPOSAL_OWNED_TABLES.length,
          },
        }),
      }
    },
  }
}

export const clinicalProposalModule: ModuleDefinition = createClinicalProposalModule()
