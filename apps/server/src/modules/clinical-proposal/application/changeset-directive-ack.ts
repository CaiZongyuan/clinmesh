import {
CLINICAL_PROPOSAL_ERROR_CODES,
acknowledgeClinicalDirectiveDataSchema,
acknowledgeClinicalDirectiveInputSchema,
type AcknowledgeClinicalDirectiveInput,
type AcknowledgeClinicalDirectiveResponse
} from '@clinmesh/contracts/clinical-proposal'
import {
resolveActorKind,
type ActorContext
} from '../../../kernel/index.ts'
import { ClinicalProposalError } from '../domain/errors.ts'

import type { ChangesetProjectionService } from './changeset-projection.ts'
import {
ClinicalProposalContext
} from './service-context.ts'


export class ChangesetDirectiveAckService {
  readonly #ctx: ClinicalProposalContext
  readonly #projection: ChangesetProjectionService

  constructor(ctx: ClinicalProposalContext, projection: ChangesetProjectionService) {
    this.#ctx = ctx
    this.#projection = projection
  }

  acknowledgeDirective(input: {
    readonly context: ActorContext
    readonly body: AcknowledgeClinicalDirectiveInput
    readonly idempotencyKey: string
  }): AcknowledgeClinicalDirectiveResponse {
    const parsed = acknowledgeClinicalDirectiveInputSchema.parse(input.body)
    const assertOutpatientHumanDoctor = () => {
      if (resolveActorKind(input.context) !== 'human') {
        throw new ClinicalProposalError(
          'OPERATION_IDENTITY_NOT_ALLOWED',
          '结构化指令确认已录入属于医生本人高危声明，仅允许人类门诊医生执行',
          403,
        )
      }
      if (
        input.context.roleCode !== 'outpatient-doctor'
        || input.context.practitionerRoleId === undefined
        || input.context.practitionerRoleId.trim().length === 0
      ) {
        throw new ClinicalProposalError(
          'ROLE_NOT_ALLOWED',
          '仅门诊医生可确认结构化临床指令已录入医院系统',
          403,
        )
      }
    }

    return this.#ctx.commands.execute({
      authorize: () => {
        assertOutpatientHumanDoctor()
        this.#ctx.resolveAndAuthorizeSubject(input.context, 'outpatient', parsed.subjectId, 'write')
      },
      context: input.context,
      dataSchema: acknowledgeClinicalDirectiveDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsed,
      operation: 'clinical-changeset.directive.acknowledge',
    }, () => {
      const now = this.#ctx.currentTime(input.context)
      const changeset = this.#ctx.repository.findOpenChangesetBySubject(
        input.context,
        'outpatient',
        parsed.subjectId,
      )
      if (changeset === undefined) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
          '当前门诊病例不存在未关闭的待签批变更',
          404,
        )
      }
      const directiveRow = this.#ctx.repository.findDirectiveReceiptById(input.context, parsed.directiveId)
      if (directiveRow === undefined || directiveRow.changeset_id !== changeset.changeset_id) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
          `结构化指令回执 "${parsed.directiveId}" 不存在或不属于当前门诊病例`,
          404,
          { directiveId: parsed.directiveId },
        )
      }
      const currentStatus = directiveRow.copy_acknowledged_at === null
        ? 'pending-copy-acknowledgement'
        : 'acknowledged'
      if (parsed.expectedStatus !== currentStatus || currentStatus !== 'pending-copy-acknowledgement') {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
          `结构化指令回执 "${parsed.directiveId}" 当前状态为 "${currentStatus}"，与期望状态 "${parsed.expectedStatus}" 不一致或已确认录入`,
          409,
          {
            directiveId: parsed.directiveId,
            currentStatus,
            expectedStatus: parsed.expectedStatus,
          },
        )
      }

      const acknowledged = this.#ctx.repository.acknowledgeDirectiveReceipt(input.context, {
        directiveId: directiveRow.directive_id,
        acknowledgedByActorId: input.context.actorId,
        acknowledgedAt: now,
      })
      if (!acknowledged) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
          `结构化指令回执 "${parsed.directiveId}" 状态已变更，无法重复确认录入`,
          409,
          { directiveId: parsed.directiveId },
        )
      }

      this.#ctx.commands.recordAuditEventInCurrentTransaction(
        input.context,
        'clinical-changeset.directive-acknowledged',
        {
          changesetId: changeset.changeset_id,
          groupId: directiveRow.group_id,
          directiveId: directiveRow.directive_id,
          directiveKind: directiveRow.directive_kind,
          acknowledgedByActorId: input.context.actorId,
          acknowledgedByPractitionerRoleId: input.context.practitionerRoleId ?? null,
          acknowledgedAt: now,
        },
        'success',
        {
          action: 'E',
          entityReference: `ClinicalDirectiveReceipt/${directiveRow.directive_id}`,
          entityRole: 'clinical-directive-receipt',
        },
      )

      const refreshedDirectiveRow = this.#ctx.repository.findDirectiveReceiptById(
        input.context,
        directiveRow.directive_id,
      )!
      const groupRow = this.#ctx.repository.findGroupById(
        input.context,
        changeset.changeset_id,
        directiveRow.group_id,
      )
      const directiveView = this.#ctx.toDirectiveReceiptView(
        refreshedDirectiveRow,
        groupRow?.investigation_kind ?? null,
      )
      const refreshedView = this.#projection.loadChangesetViewOrThrow(
        input.context,
        'outpatient',
        parsed.subjectId,
      )
      return {
        data: {
          directive: directiveView,
          changeset: refreshedView,
        },
        effects: [{
          kind: 'updated' as const,
          reference: `ClinicalDirectiveReceipt/${directiveRow.directive_id}`,
          versionId: '2',
        }],
      }
    })
  }

  // ── Internal Sign / Preview / Recover Orchestration Helpers ────────────────

}
