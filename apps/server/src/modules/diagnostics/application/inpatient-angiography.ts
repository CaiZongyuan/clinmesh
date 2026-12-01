import {
  inpatientAngiographyReportSchema,
  inpatientAngiographyReportsSchema,
} from '@clinmesh/contracts/inpatient-angiography'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type {
  ActorContext,
  CommandExecutor,
  CommandTransaction,
  FhirRepository,
  OutboxHandlerInput,
  OutboxHandlerResult,
} from '../../../kernel/index.ts'
import {
  extractAngiographyFindings,
  formatAngiographyDiagnosticReportConclusion,
} from '../domain/request-policies.ts'
import type { DiagnosticsRepository } from '../infra/diagnostics-repository.ts'
import {
  DIAGNOSTICS_ANGIOGRAPHY_RECORDED_EVENT,
  type DiagnosticsContextPort,
  type DiagnosticsInpatientHostPort,
} from '../ports.ts'
import {
  createDiagnosticsInpatientError,
  type DiagnosticsEventPublisher,
  type PendingDiagnosticsEvent,
} from './diagnostics-events.ts'

export interface InpatientAngiographyOptions {
  readonly commands: CommandExecutor
  readonly contextPort: DiagnosticsContextPort
  readonly events: DiagnosticsEventPublisher
  readonly fhir: FhirRepository
  readonly inpatientHost: DiagnosticsInpatientHostPort
  readonly repository: DiagnosticsRepository
}

/** 只有仿真 worker 读取隔离来源；临床入口只返回已物化的本院报告。 */
export class InpatientAngiography {
  readonly #commands: CommandExecutor
  readonly #contextPort: DiagnosticsContextPort
  readonly #events: DiagnosticsEventPublisher
  readonly #fhir: FhirRepository
  readonly #inpatientHost: DiagnosticsInpatientHostPort
  readonly #repository: DiagnosticsRepository

  constructor(options: InpatientAngiographyOptions) {
    this.#commands = options.commands
    this.#contextPort = options.contextPort
    this.#events = options.events
    this.#fhir = options.fhir
    this.#inpatientHost = options.inpatientHost
    this.#repository = options.repository
  }

  list(context: ActorContext, admissionId: string) {
    let result: z.infer<typeof inpatientAngiographyReportsSchema>
    try {
      this.#inpatientHost.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
      this.#inpatientHost.readAdmissionBinding(context, admissionId)
      result = inpatientAngiographyReportsSchema.parse({ admissionId, reports: this.reports(context, admissionId) })
    } catch (error) {
      if (!this.#inpatientHost.inTransaction()) {
        try {
          this.#commands.auditRead(context, 'inpatient.angiography-reports.read', { admissionId }, 'failed')
        } catch {
          // preserve original error
        }
      }
      throw error
    }
    if (!this.#inpatientHost.inTransaction()) {
      this.#commands.auditRead(context, 'inpatient.angiography-reports.read', { admissionId }, 'success')
    }
    return result
  }

  reports(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, admissionId: string) {
    return this.#repository
      .listInpatientAngiographyReportJsons(context, admissionId)
      .map(reportJson => inpatientAngiographyReportSchema.parse(JSON.parse(reportJson)))
  }

  schedule(context: ActorContext, admissionId: string, procedureId: string, transaction: CommandTransaction): void {
    const procedure = this.#fhir.read(context, 'Procedure', procedureId)
    if (
      !z.object({ code: z.object({ coding: z.array(z.object({ code: z.string() })) }) })
        .parse(procedure)
        .code.coding.some(coding => ['88.5500', '88.5600'].includes(coding.code))
    ) {
      return
    }
    const report = inpatientAngiographyReportSchema.parse({
      id: uuidv7(),
      version: 1,
      admissionId,
      procedureId,
      status: 'processing',
      synthetic: true,
      targetSite: null,
      measurements: [],
      vessels: [],
      conclusion: null,
      missing: [],
      issuedAt: null,
    })
    this.#repository.insertInpatientAngiographyReport(context, {
      admissionId,
      procedureId,
      reportId: report.id,
      reportJson: JSON.stringify(report),
    })
    transaction.enqueue({
      kind: 'inpatient.angiography.report',
      dedupKey: `angiography:${procedureId}`,
      payload: { admissionId, procedureId },
    })
    const pendingEvents: PendingDiagnosticsEvent[] = []
    this.#events.record(
      pendingEvents,
      DIAGNOSTICS_ANGIOGRAPHY_RECORDED_EVENT,
      {
        reportId: report.id,
        admissionId,
        procedureId,
        status: report.status,
        version: report.version,
        issuedAt: report.issuedAt,
      },
      {
        workspaceId: context.workspaceId,
        epoch: context.epoch,
        occurredAt: this.#contextPort.virtualTime(context),
      },
    )
    transaction.onCommit(() => {
      this.#events.flush(pendingEvents)
    })
  }

  async process(event: OutboxHandlerInput, context: ActorContext): Promise<OutboxHandlerResult> {
    const input = z.object({ admissionId: z.string(), procedureId: z.string() }).strict().parse(event.payload)
    const pendingEvents: PendingDiagnosticsEvent[] = []
    this.#commands.execute(
      {
        context,
        input,
        idempotencyKey: `angiography:${input.procedureId}`,
        operation: 'inpatient.angiography.publish',
        expectedVersions: {},
        dataSchema: inpatientAngiographyReportSchema,
        authorize: () => this.#inpatientHost.assertRole(context, ['lis-system']),
      },
      () => {
        const report = this.reports(context, input.admissionId).find(item => item.procedureId === input.procedureId)
        if (!report) {
          throw createDiagnosticsInpatientError(
            this.#contextPort,
            'INPATIENT_ANGIOGRAPHY_NOT_FOUND',
            '未找到待生成的造影报告',
            404,
          )
        }
        if (report.status !== 'processing') return { data: report, effects: [] }
        const admission = this.#contextPort.readInpatientAdmissionOwner(context, input.admissionId)
        if (admission === undefined) {
          throw createDiagnosticsInpatientError(
            this.#contextPort,
            'INPATIENT_ADMISSION_NOT_FOUND',
            '未找到本次住院',
            404,
          )
        }
        const truth = admission.source_case_id === null
          ? undefined
          : this.#contextPort.readSyntheticCaseTruthForSimulator(context.workspaceId, admission.source_case_id)
        const hiddenResources = (truth?.hiddenResources ?? []).map(item => item.resource)
        const extracted = extractAngiographyFindings(hiddenResources, report.id, report.version)
        const issuedAt = this.#contextPort.virtualTime(context)
        const result = inpatientAngiographyReportSchema.parse({
          ...report,
          targetSite: extracted.targetSite,
          measurements: extracted.measurements,
          vessels: extracted.vessels,
          conclusion: extracted.conclusion,
          missing: extracted.missing,
          status: !extracted.hasAnySource ? 'unavailable' : extracted.missing.length > 0 ? 'partial' : 'final',
          issuedAt,
        })
        this.#repository.updateInpatientAngiographyReport(context, {
          procedureId: input.procedureId,
          reportJson: JSON.stringify(result),
        })
        this.#fhir.create(context, {
          resourceType: 'DiagnosticReport',
          id: report.id,
          status: result.status === 'unavailable' ? 'cancelled' : result.status === 'partial' ? 'partial' : 'final',
          code: { text: '冠脉造影报告（合成）' },
          subject: { reference: `Patient/${admission.patient_id}` },
          encounter: { reference: `Encounter/${input.admissionId}` },
          issued: result.issuedAt,
          supportingInfo: [{ type: { text: '造影操作' }, reference: { reference: `Procedure/${input.procedureId}` } }],
          conclusion: formatAngiographyDiagnosticReportConclusion(result, extracted.hasQcaSource),
        })
        this.#inpatientHost.preparePendingPciSelection(context, input.admissionId)
        this.#events.record(
          pendingEvents,
          DIAGNOSTICS_ANGIOGRAPHY_RECORDED_EVENT,
          {
            reportId: result.id,
            admissionId: result.admissionId,
            procedureId: result.procedureId,
            status: result.status,
            version: result.version,
            issuedAt: result.issuedAt,
          },
          { workspaceId: context.workspaceId, epoch: context.epoch, occurredAt: issuedAt },
        )
        return {
          data: result,
          effects: [{ kind: 'created' as const, reference: `DiagnosticReport/${report.id}`, versionId: '1' }],
        }
      },
    )
    this.#events.flush(pendingEvents)
    return { status: 'completed' }
  }
}
