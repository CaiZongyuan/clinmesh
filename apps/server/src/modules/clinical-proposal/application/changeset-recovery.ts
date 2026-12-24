import {
CLINICAL_PROPOSAL_ERROR_CODES,
acknowledgeClinicalDirectiveDataSchema,
acknowledgeClinicalDirectiveInputSchema,
recoverClinicalChangesetDataSchema,
recoverClinicalChangesetInputSchema,
type AcknowledgeClinicalDirectiveInput,
type AcknowledgeClinicalDirectiveResponse,
type RecoverClinicalChangesetInput,
type RecoverClinicalChangesetResponse
} from '@clinmesh/contracts/clinical-proposal'
import { clinicalOverrideInputSchema } from '@clinmesh/contracts/clinical-quality'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
resolveActorKind,
withChangesetTelemetry,
withChangesetTelemetryAsync,
type ActorContext,
type RecoveredCommandReceipt
} from '../../../kernel/index.ts'
import {
assertEnabledGroupKind,
assertEnabledSubjectKind,
computeGroupPayloadSha256,
resolveChangesetAttentionReason
} from '../domain/changeset-rules.ts'
import { ClinicalProposalError } from '../domain/errors.ts'
import {
parseGroupPayloadJson,
type ClinicalChangesetGroupRow
} from '../infra/clinical-proposal-repository.ts'
import {
summarizeSignGroupError
} from './changeset-sign-errors.ts'

import type { ChangesetExecutionEngine } from './changeset-execution-engine.ts'
import type { ChangesetProjectionService } from './changeset-projection.ts'
import {
ClinicalProposalContext,
StaleExternalLeaseError,
projectExternalDownstreamStatus
} from './service-context.ts'

export class ChangesetRecoveryOrchestrator {
  readonly #ctx: ClinicalProposalContext
  readonly #projection: ChangesetProjectionService
  readonly #engine: ChangesetExecutionEngine

  constructor(
    ctx: ClinicalProposalContext,
    projection: ChangesetProjectionService,
    engine: ChangesetExecutionEngine,
  ) {
    this.#ctx = ctx
    this.#projection = projection
    this.#engine = engine
  }

  async recover(input: {
    readonly context: ActorContext
    readonly body: RecoverClinicalChangesetInput
    readonly idempotencyKey: string
  }): Promise<RecoverClinicalChangesetResponse> {
    const parsed = recoverClinicalChangesetInputSchema.parse(input.body)
    const subjectKind = assertEnabledSubjectKind(parsed.subjectKind)
    this.#ctx.assertSigningDoctorActor(input.context)

    return withChangesetTelemetryAsync(
      this.#ctx.telemetry,
      {
        stage: 'recover',
        subjectKind,
        groupId: parsed.groupId,
        recoverAction: parsed.action,
        workspaceId: input.context.workspaceId,
        epoch: input.context.epoch,
      },
      async (recordMeta) => {
        // 先于当前主体写权限校验重放同操作者已提交回执，以便交接或转科后仍可恢复结果
        const replayed = this.#ctx.commands.replayIfExists({
          context: input.context,
          dataSchema: recoverClinicalChangesetDataSchema,
          expectedVersions: {},
          idempotencyKey: input.idempotencyKey,
          input: parsed,
          operation: 'clinical-changeset.recover',
        })
        if (replayed !== null) {
          recordMeta({
            outcome: 'replayed',
            changesetId: replayed.data.changeset.changesetId,
            groupId: replayed.data.group.groupId,
            groupKind: replayed.data.group.groupKind,
          })
          return replayed
        }

        const subject = this.#ctx.resolveAndAuthorizeSubject(input.context, subjectKind, parsed.subjectId, 'write')

        const changeset = this.#ctx.repository.findOpenChangesetBySubject(
          input.context,
          subject.subjectKind,
          subject.subjectId,
        )
        if (changeset === undefined) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
            '当前就诊主体不存在未关闭的待签批变更',
            404,
          )
        }
        const group = this.#ctx.repository.findGroupById(input.context, changeset.changeset_id, parsed.groupId)
        if (group === undefined) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
            `待签批组 "${parsed.groupId}" 不存在`,
            404,
            { groupId: parsed.groupId },
          )
        }
        this.#ctx.assertGroupAllowed(group)
        recordMeta({
          outcome: 'error',
          changesetId: changeset.changeset_id,
          groupId: group.group_id,
          groupKind: group.group_kind,
          executionBinding: group.execution_binding ?? undefined,
        })

        // 处于执行中或对账冻结的外部组禁止重试、退回草稿、放弃或接手（409 CHANGESET_GROUP_RECONCILIATION_FROZEN）；
        // 对账冻结组仅允许经人工核实登记对账结论（reconcile-verdict）离开冻结；执行中的外部组一律拒绝。
        if (group.status === 'executing' && group.execution_binding === 'external-write-port') {
          this.#ctx.assertGroupNotReconciliationFrozen(group)
        }
        if (parsed.action !== 'reconcile-verdict') {
          this.#ctx.assertGroupNotReconciliationFrozen(group)
        }

        if (changeset.status === 'executing') {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
            '待签批变更正在签批执行中，拒绝恢复或同事接手操作',
            409,
          )
        }

        if (group.status !== parsed.expectedGroupStatus) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
            `待签批组 "${group.group_id}" 当前状态为 "${group.status}"，与期望状态 "${parsed.expectedGroupStatus}" 不一致`,
            409,
            {
              groupId: group.group_id,
              currentStatus: group.status,
              expectedGroupStatus: parsed.expectedGroupStatus,
            },
          )
        }

        if (parsed.action === 'discard' && group.status === 'committed'
          && (group.downstream_status === 'returned' || group.downstream_status === 'cancelled') && group.return_resolution === null) {
          return this.#ctx.commands.execute({ context: input.context, dataSchema: recoverClinicalChangesetDataSchema, expectedVersions: {},
            idempotencyKey: input.idempotencyKey, input: parsed, operation: 'clinical-changeset.recover' }, () => {
            const now = this.#ctx.currentTime(input.context)
            if (!this.#ctx.repository.resolveDownstreamReturn(input.context, group, null, now)) {
              throw new ClinicalProposalError('CHANGESET_REV_CONFLICT', '退回已处理，请刷新后核对', 409)
            }
            this.#ctx.refreshDownstreamAttention(input.context, changeset.changeset_id, now)
            const current = this.#ctx.repository.findGroupById(input.context, changeset.changeset_id, group.group_id)!
            return { data: { action: parsed.action, outcome: 'discarded' as const, groupId: group.group_id, supersededByGroupId: null,
              changeset: this.#projection.loadChangesetViewOrThrow(input.context, subject.subjectKind, subject.subjectId),
              group: this.#projection.toSignGroupOutcome(current), replacementGroup: null }, effects: [] }
          })
        }

        const groupKind = assertEnabledGroupKind(group.group_kind, subject.subjectKind, {
          investigationKind: group.investigation_kind,
          orderAction: group.order_action,
        })

        if (parsed.action === 'reconcile-verdict') {
          const verdict = parsed.reconciliationVerdict!
          if (
            group.execution_binding !== 'external-write-port'
            || group.status !== 'ambiguous'
            || group.reconciliation_state !== 'frozen'
          ) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              '仅处于对账冻结态（ambiguous / frozen）的外部写端口组支持登记人工对账结论',
              409,
              {
                groupId: group.group_id,
                status: group.status,
                executionBinding: group.execution_binding,
                reconciliationState: group.reconciliation_state,
              },
            )
          }
          await this.#ctx.testHooks?.onBeforeRecoverClaim?.({
            changesetId: changeset.changeset_id,
            groupId: group.group_id,
            action: parsed.action,
            actorId: input.context.actorId,
          })

          const response = this.#ctx.commands.execute({
            context: input.context,
            dataSchema: recoverClinicalChangesetDataSchema,
            expectedVersions: {},
            idempotencyKey: input.idempotencyKey,
            input: parsed,
            operation: 'clinical-changeset.recover',
          }, () => {
            const now = this.#ctx.currentTime(input.context)
            const currentChangeset = this.#ctx.repository.findOpenChangesetBySubject(
              input.context,
              subject.subjectKind,
              subject.subjectId,
            )
            if (currentChangeset === undefined) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
                '待签批变更不存在或已关闭',
                404,
              )
            }
            const currentGroup = this.#ctx.repository.findGroupById(
              input.context,
              currentChangeset.changeset_id,
              parsed.groupId,
            )
            if (currentGroup === undefined) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
                `待签批组 "${parsed.groupId}" 不存在`,
                404,
              )
            }
            if (currentGroup.status === 'executing' && currentGroup.execution_binding === 'external-write-port') {
              this.#ctx.assertGroupNotReconciliationFrozen(currentGroup)
            }
            if (currentChangeset.status === 'executing') {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
                '待签批变更正在签批执行中，拒绝登记对账结论',
                409,
              )
            }
            if (
              currentGroup.execution_binding !== 'external-write-port'
              || currentGroup.status !== 'ambiguous'
              || currentGroup.reconciliation_state !== 'frozen'
            ) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                '目标外部组已离开对账冻结态，请刷新后核对',
                409,
                {
                  groupId: currentGroup.group_id,
                  currentStatus: currentGroup.status,
                  reconciliationState: currentGroup.reconciliation_state,
                },
              )
            }

            const accepted = currentGroup.receipt_json === null ? undefined : parseGroupPayloadJson(currentGroup.receipt_json)
            if (accepted && (verdict !== 'confirmed-applied' || (parsed.externalReceiptId && parsed.externalReceiptId !== accepted.externalReceiptId))) {
              throw new ClinicalProposalError('CHANGESET_GROUP_MISMATCH', '医院已受理，请核对原回执并确认已执行', 409)
            }
            const manualReceiptJson = verdict === 'confirmed-applied'
              ? JSON.stringify({
                  catalogOperationId: currentGroup.catalog_operation_id,
                  commandOperation: currentGroup.command_operation,
                  ...accepted,
                  idempotencyKey: currentGroup.execution_idempotency_key,
                  executionBinding: 'external-write-port',
                  reconciledByManualVerdict: true,
                  reconciliationVerdict: 'confirmed-applied',
                  verifiedByActorId: input.context.actorId,
                  verifiedByPractitionerRoleId: input.context.practitionerRoleId ?? null,
                  verifiedAt: now,
                  externalReceiptId: accepted?.externalReceiptId ?? parsed.externalReceiptId ?? null,
                  reason: parsed.reason ?? null,
                })
              : null
            const manualErrorJson = verdict === 'confirmed-not-applied'
              ? JSON.stringify({
                  code: 'EXTERNAL_WRITE_CONFIRMED_NOT_APPLIED',
                  message: parsed.reason ?? '医生人工核实外部系统未执行该写入，已解除对账冻结，可原键重试或放弃',
                  reason: 'confirmed-not-applied',
                  httpStatus: 409,
                })
              : null

            const updated = this.#ctx.repository.applyExternalReconciliationVerdict(input.context, {
              changesetId: currentChangeset.changeset_id,
              groupId: currentGroup.group_id,
              verdict,
              receiptJson: manualReceiptJson,
              errorJson: manualErrorJson,
              updatedAt: now,
            })
            if (!updated) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                '目标外部组状态已变化，未能登记对账结论',
                409,
              )
            }

            const allGroups = this.#ctx.repository.listGroupsByChangeset(input.context, currentChangeset.changeset_id)
            const nextAttentionReason = resolveChangesetAttentionReason(allGroups)
            this.#ctx.repository.updateChangesetAttentionState(input.context, {
              changesetId: currentChangeset.changeset_id,
              nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
              attentionReason: nextAttentionReason,
              updatedAt: now,
            })

            this.#ctx.commands.recordAuditEventInCurrentTransaction(
              input.context,
              'clinical-changeset.reconciliation-verdict',
              {
                changesetId: currentChangeset.changeset_id,
                groupId: currentGroup.group_id,
                idempotencyKey: currentGroup.execution_idempotency_key,
                verdict,
                ...(parsed.externalReceiptId === undefined ? {} : { externalReceiptId: parsed.externalReceiptId }),
                ...(parsed.reason === undefined ? {} : { reason: parsed.reason }),
              },
              'success',
              {
                action: 'E',
                entityReference: `ClinicalChangesetGroup/${currentGroup.group_id}`,
                entityRole: 'clinical-changeset-reconciliation',
              },
            )

            const refreshedView = this.#projection.loadChangesetViewOrThrow(
              input.context,
              subject.subjectKind,
              subject.subjectId,
            )
            const refreshedRow = this.#ctx.repository.findGroupById(
              input.context,
              currentChangeset.changeset_id,
              currentGroup.group_id,
            )!
            const outcome = verdict === 'confirmed-applied'
              ? 'reconciled-confirmed-applied' as const
              : 'reconciled-confirmed-not-applied' as const

            return {
              data: {
                action: 'reconcile-verdict' as const,
                outcome,
                groupId: currentGroup.group_id,
                changeset: refreshedView,
                group: this.#projection.toSignGroupOutcome(refreshedRow),
                supersededByGroupId: null,
                replacementGroup: null,
              },
              effects: [{
                kind: 'updated' as const,
                reference: `ClinicalChangesetGroup/${currentGroup.group_id}`,
                versionId: String(refreshedView.rev),
              }],
            }
          })
          recordMeta({
            outcome: response.data.outcome,
            changesetId: changeset.changeset_id,
            groupId: group.group_id,
            groupKind,
            executionBinding: 'external-write-port',
          })
          return response
        }

        if (parsed.action === 'retry-original-key' && group.return_source) {
          this.#ctx.repository.requireReturnSource(input.context, group.changeset_id, group.return_source)
        }
        if (parsed.action === 'retry-original-key' && group.execution_binding === 'external-write-port') {
          if (
            parsed.expectedAttemptActorId !== undefined
            && group.attempt_actor_id !== null
            && parsed.expectedAttemptActorId !== group.attempt_actor_id
          ) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              `期望原执行医生 "${parsed.expectedAttemptActorId}" 与实际执行医生 "${group.attempt_actor_id}" 不一致`,
              409,
            )
          }

          const outpatientBaseline = this.#ctx.readOutpatientBaselineIfNeeded(input.context, subject)
          const inpatientBaseline = this.#ctx.readInpatientBaselineIfNeeded(input.context, subject)

          await this.#ctx.testHooks?.onBeforeRecoverClaim?.({
            changesetId: changeset.changeset_id,
            groupId: group.group_id,
            action: parsed.action,
            actorId: input.context.actorId,
          })

          const retryRunId = uuidv7()
          const retryStartedAt = this.#ctx.currentTime(input.context)
          const claimedExternal = this.#ctx.commands.runInTransaction(() => {
            const currentChangeset = this.#ctx.repository.findOpenChangesetBySubject(
              input.context,
              subject.subjectKind,
              subject.subjectId,
            )
            if (currentChangeset === undefined) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
                '待签批变更不存在或已关闭',
                404,
              )
            }
            const currentGroup = this.#ctx.repository.findGroupById(
              input.context,
              currentChangeset.changeset_id,
              parsed.groupId,
            )
            if (currentGroup === undefined) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
                `待签批组 "${parsed.groupId}" 不存在`,
                404,
              )
            }
            this.#ctx.assertGroupNotReconciliationFrozen(currentGroup)
            if (currentChangeset.status === 'executing') {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
                '待签批变更正在签批执行中，拒绝并发重试',
                409,
              )
            }
            if (
              currentGroup.status !== 'failed'
              || currentGroup.execution_binding !== 'external-write-port'
              || currentGroup.execution_idempotency_key === null
              || currentGroup.approved_by_actor_id === null
              || currentGroup.approved_at === null
              || currentGroup.catalog_operation_id === null
              || currentGroup.command_operation === null
            ) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                `外部写端口组 "${currentGroup.group_id}" 当前状态为 "${currentGroup.status}"，不可原键重试`,
                409,
                { groupId: currentGroup.group_id, currentStatus: currentGroup.status },
              )
            }

            if (currentGroup.frozen_expected_versions_json !== null) {
              const frozenExpectedVersions = z.record(z.string(), z.string()).parse(
                JSON.parse(currentGroup.frozen_expected_versions_json),
              )
              this.#ctx.assertExpectedVersionsCurrent(input.context, subject, frozenExpectedVersions)
            }

            const currentPayload = parseGroupPayloadJson(currentGroup.payload_json)
            if (
              currentGroup.frozen_payload_sha256 !== null
              && computeGroupPayloadSha256(currentPayload) !== currentGroup.frozen_payload_sha256
            ) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                '失败外部组冻结载荷摘要校验不一致，禁止原键重发',
                409,
              )
            }

            this.#engine.assertNonInternalStaticSafetyClear(input.context, subject, {
              group: currentGroup,
              groupKind,
              payload: currentPayload,
            })

            const claim = this.#ctx.repository.claimFailedExternalGroupForRetry(input.context, {
              changesetId: currentChangeset.changeset_id,
              groupId: currentGroup.group_id,
              runId: retryRunId,
              startedAt: retryStartedAt,
            })
            if (!claim.changesetClaimed) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
                '待签批变更已被其他签批或恢复任务锁定',
                409,
              )
            }
            if (!claim.groupClaimed) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                '目标外部失败组已被其他并发操作处理',
                409,
              )
            }
            return {
              lockedGroup: currentGroup,
              leaseVersion: claim.leaseVersion,
              frozenPayload: currentPayload,
            }
          })

          const lockedGroup = claimedExternal.lockedGroup
          const leaseVersion = claimedExternal.leaseVersion
          const originalIdempotencyKey = lockedGroup.execution_idempotency_key!

          await this.#ctx.testHooks?.onAfterRecoverClaim?.({
            changesetId: changeset.changeset_id,
            groupId: lockedGroup.group_id,
            action: 'retry-original-key',
            runId: retryRunId,
          })

          const submitted = await withChangesetTelemetryAsync(
            this.#ctx.telemetry,
            {
              stage: 'group_execute',
              changesetId: changeset.changeset_id,
              runId: retryRunId,
              subjectKind: subject.subjectKind,
              groupId: lockedGroup.group_id,
              groupKind,
              executionBinding: 'external-write-port',
              workspaceId: input.context.workspaceId,
              epoch: input.context.epoch,
            },
            async (groupMeta) => {
              await this.#ctx.testHooks?.onBeforeExternalSubmit?.({
                changesetId: changeset.changeset_id,
                groupId: lockedGroup.group_id,
                groupKind,
                idempotencyKey: originalIdempotencyKey,
                leaseVersion,
              })
              const outcome = await this.#engine.executeExternalWritePortAttempt({
                returnSource: lockedGroup.return_source,
                context: input.context,
                subject,
                encounterId: outpatientBaseline?.encounterId ?? inpatientBaseline?.encounterId,
                changesetId: changeset.changeset_id,
                groupId: lockedGroup.group_id,
                groupKind,
                investigationKind: lockedGroup.investigation_kind,
                orderAction: lockedGroup.order_action,
                stepNo: lockedGroup.step_no,
                payload: claimedExternal.frozenPayload,
                catalogOperationId: lockedGroup.catalog_operation_id!,
                commandOperation: lockedGroup.command_operation!,
                idempotencyKey: originalIdempotencyKey,
                approvedByActorId: lockedGroup.approved_by_actor_id!,
                approvedAt: lockedGroup.approved_at!,
                leaseVersion,
              })
              groupMeta({
                outcome: outcome.kind === 'committed'
                  ? 'committed'
                  : outcome.kind === 'ambiguous'
                    ? 'ambiguous_frozen'
                    : 'failed',
              })
              return outcome
            },
          )

          // 在同一事务内按 lease_version 条件更新、落库外部写入审计并写入命令回执
          let response: RecoverClinicalChangesetResponse
          try {
            response = this.#ctx.commands.execute({
              context: input.context,
              dataSchema: recoverClinicalChangesetDataSchema,
              expectedVersions: {},
              idempotencyKey: input.idempotencyKey,
              input: parsed,
              operation: 'clinical-changeset.recover',
            }, () => {
              const now = this.#ctx.currentTime(input.context)
              const externalAttempt = submitted.kind === 'committed' && lockedGroup.return_source
                && !this.#ctx.repository.findPendingReturnSource(input.context, changeset.changeset_id, lockedGroup.return_source)
                ? this.#engine.freezeReturnConflict(submitted) : submitted
              const recoverOutcome = externalAttempt.kind === 'committed'
                ? (externalAttempt.reconciledViaLookup ? 'reconciled-from-receipt' as const : 'replayed-and-committed' as const)
                : externalAttempt.kind === 'ambiguous' ? 'frozen-ambiguous' as const : 'retry-failed' as const
              if (externalAttempt.kind === 'committed') {
                const projectedDownstream = projectExternalDownstreamStatus(externalAttempt.downstreamStatus)
                const committed = this.#ctx.repository.commitExternalGroupWithLease(input.context, {
                  changesetId: changeset.changeset_id,
                  groupId: lockedGroup.group_id,
                  leaseVersion,
                  receiptJson: JSON.stringify(externalAttempt.receipt),
                  updatedAt: now,
                  ...(projectedDownstream === undefined ? {} : { downstream: projectedDownstream }),
                })
                if (!committed) {
                  throw new StaleExternalLeaseError(lockedGroup.group_id, leaseVersion)
                }
                const currentGroups = this.#ctx.repository.listGroupsByChangeset(input.context, changeset.changeset_id)
                const nextAttentionReason = resolveChangesetAttentionReason(currentGroups)
                this.#ctx.repository.completeExecutionRun(input.context, {
                  changesetId: changeset.changeset_id,
                  runId: retryRunId,
                  nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
                  attentionReason: nextAttentionReason,
                  updatedAt: now,
                })
                this.#ctx.commands.recordAuditEventInCurrentTransaction(
                  input.context,
                  'clinical-changeset.external-write-committed',
                  {
                    changesetId: changeset.changeset_id,
                    groupId: lockedGroup.group_id,
                    idempotencyKey: originalIdempotencyKey,
                    leaseVersion,
                    externalReceiptId: externalAttempt.externalReceiptId,
                    reconciledViaLookup: externalAttempt.reconciledViaLookup,
                  },
                  'success',
                  {
                    action: 'E',
                    entityReference: `ClinicalChangesetGroup/${lockedGroup.group_id}`,
                    entityRole: 'clinical-changeset-external-write',
                  },
                )
              } else if (externalAttempt.kind === 'ambiguous') {
                const frozen = this.#ctx.repository.freezeExternalGroupAmbiguousWithLease(input.context, {
                  changesetId: changeset.changeset_id,
                  groupId: lockedGroup.group_id,
                  leaseVersion,
                  errorJson: JSON.stringify(externalAttempt.error),
                  receiptJson: JSON.stringify(externalAttempt.receipt),
                  updatedAt: now,
                })
                if (!frozen) {
                  throw new StaleExternalLeaseError(lockedGroup.group_id, leaseVersion)
                }
                const currentGroups = this.#ctx.repository.listGroupsByChangeset(input.context, changeset.changeset_id)
                const nextAttentionReason = resolveChangesetAttentionReason(currentGroups) ?? 'outcome-ambiguous'
                this.#ctx.repository.completeExecutionRun(input.context, {
                  changesetId: changeset.changeset_id,
                  runId: retryRunId,
                  nextStatus: 'attention-required',
                  attentionReason: nextAttentionReason,
                  updatedAt: now,
                })
                this.#ctx.commands.recordAuditEventInCurrentTransaction(
                  input.context,
                  'clinical-changeset.external-write-ambiguous',
                  {
                    changesetId: changeset.changeset_id,
                    groupId: lockedGroup.group_id,
                    idempotencyKey: originalIdempotencyKey,
                    leaseVersion,
                    code: externalAttempt.error.code,
                  },
                  'failed',
                  {
                    action: 'E',
                    entityReference: `ClinicalChangesetGroup/${lockedGroup.group_id}`,
                    entityRole: 'clinical-changeset-external-write',
                  },
                )
              } else {
                const failed = this.#ctx.repository.failExternalGroupWithLease(input.context, {
                  changesetId: changeset.changeset_id,
                  groupId: lockedGroup.group_id,
                  leaseVersion,
                  errorJson: JSON.stringify(externalAttempt.error),
                  updatedAt: now,
                })
                if (!failed) {
                  throw new StaleExternalLeaseError(lockedGroup.group_id, leaseVersion)
                }
                const currentGroups = this.#ctx.repository.listGroupsByChangeset(input.context, changeset.changeset_id)
                const nextAttentionReason = resolveChangesetAttentionReason(currentGroups) ?? 'group-failed'
                this.#ctx.repository.completeExecutionRun(input.context, {
                  changesetId: changeset.changeset_id,
                  runId: retryRunId,
                  nextStatus: 'attention-required',
                  attentionReason: nextAttentionReason,
                  updatedAt: now,
                })
                this.#ctx.commands.recordAuditEventInCurrentTransaction(
                  input.context,
                  'clinical-changeset.external-write-failed',
                  {
                    changesetId: changeset.changeset_id,
                    groupId: lockedGroup.group_id,
                    idempotencyKey: originalIdempotencyKey,
                    leaseVersion,
                    code: externalAttempt.error.code,
                  },
                  'failed',
                  {
                    action: 'E',
                    entityReference: `ClinicalChangesetGroup/${lockedGroup.group_id}`,
                    entityRole: 'clinical-changeset-external-write',
                  },
                )
              }
              const refreshedView = this.#projection.loadChangesetViewOrThrow(
                input.context,
                subject.subjectKind,
                subject.subjectId,
              )
              const refreshedRow = this.#ctx.repository.findGroupById(
                input.context,
                changeset.changeset_id,
                lockedGroup.group_id,
              )!
              return {
                data: {
                  action: 'retry-original-key' as const,
                  outcome: recoverOutcome,
                  groupId: lockedGroup.group_id,
                  changeset: refreshedView,
                  group: this.#projection.toSignGroupOutcome(refreshedRow),
                  supersededByGroupId: null,
                  replacementGroup: null,
                },
                effects: [{
                  kind: 'updated' as const,
                  reference: `ClinicalChangesetGroup/${lockedGroup.group_id}`,
                  versionId: String(refreshedView.rev),
                }],
              }
            })
          } catch (error) {
            if (error instanceof StaleExternalLeaseError) {
              recordMeta({
                outcome: 'stale_lease_ignored',
                changesetId: changeset.changeset_id,
                groupId: lockedGroup.group_id,
                groupKind,
                executionBinding: 'external-write-port',
              })
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_FENCING_LOST,
                `外部写入重试结果的租约版本已过期（groupId=${lockedGroup.group_id}, leaseVersion=${leaseVersion}），晚到结果已忽略`,
                409,
                { groupId: lockedGroup.group_id, leaseVersion, staleLeaseIgnored: true },
              )
            }
            throw error
          }
          recordMeta({
            outcome: response.data.outcome,
            changesetId: changeset.changeset_id,
            groupId: lockedGroup.group_id,
            groupKind,
            executionBinding: 'external-write-port',
          })
          return response
        }

        if (parsed.action === 'retry-original-key') {
          if (group.execution_binding !== 'internal-command' || group.attempt_actor_id === null) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              '仅内部失败组支持原键重试',
              409,
              { groupId: group.group_id, executionBinding: group.execution_binding },
            )
          }
          if (group.attempt_actor_id !== input.context.actorId) {
            throw new ClinicalProposalError(
              'ROLE_NOT_ALLOWED',
              '原键重试仅限原执行医生本人操作，其他同事请使用同事接手（colleague-takeover）',
              403,
              { groupId: group.group_id, attemptActorId: group.attempt_actor_id },
            )
          }
          if (
            group.attempt_practitioner_role_id !== null
            && group.attempt_practitioner_role_id !== input.context.practitionerRoleId
          ) {
            throw new ClinicalProposalError(
              'ROLE_NOT_ALLOWED',
              '原键重试必须使用原冻结执业岗位，切岗后请改用退回草稿或同事接手',
              403,
              {
                groupId: group.group_id,
                attemptPractitionerRoleId: group.attempt_practitioner_role_id,
                currentPractitionerRoleId: input.context.practitionerRoleId ?? null,
              },
            )
          }
          if (
            parsed.expectedAttemptActorId !== undefined
            && parsed.expectedAttemptActorId !== group.attempt_actor_id
          ) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              `期望原执行医生 "${parsed.expectedAttemptActorId}" 与实际执行医生 "${group.attempt_actor_id}" 不一致`,
              409,
            )
          }
          const preparedByGroupId = await this.#engine.prepareAsyncGroupContexts(
            input.context,
            subject,
            [{ group, groupKind }],
          )
          await this.#ctx.testHooks?.onBeforeRecoverClaim?.({
            changesetId: changeset.changeset_id,
            groupId: group.group_id,
            action: parsed.action,
            actorId: input.context.actorId,
          })

          const retryRunId = uuidv7()
          const retryStartedAt = this.#ctx.currentTime(input.context)
          const claimOutcome = this.#ctx.commands.runInTransaction(():
            | {
                readonly mode: 'reconcile'
                readonly receipt: RecoveredCommandReceipt
                readonly lockedGroup: ClinicalChangesetGroupRow
              }
            | {
                readonly mode: 'replay'
                readonly lockedGroup: ClinicalChangesetGroupRow
                readonly frozenExpectedVersions: Record<string, string>
              } => {
            const currentChangeset = this.#ctx.repository.findOpenChangesetBySubject(
              input.context,
              subject.subjectKind,
              subject.subjectId,
            )
            if (currentChangeset === undefined) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
                '待签批变更不存在或已关闭',
                404,
              )
            }
            if (currentChangeset.status === 'executing') {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
                '待签批变更正在签批执行中，拒绝并发重试',
                409,
              )
            }
            const currentGroup = this.#ctx.repository.findGroupById(
              input.context,
              currentChangeset.changeset_id,
              parsed.groupId,
            )
            if (currentGroup === undefined) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
                `待签批组 "${parsed.groupId}" 不存在`,
                404,
              )
            }
            this.#ctx.assertGroupNotReconciliationFrozen(currentGroup)
            if (currentGroup.status !== 'failed') {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                `待签批组 "${currentGroup.group_id}" 当前状态为 "${currentGroup.status}"，无法继续原键重试`,
                409,
                { groupId: currentGroup.group_id, currentStatus: currentGroup.status },
              )
            }
            if (
              currentGroup.execution_binding !== 'internal-command'
              || currentGroup.attempt_actor_id !== input.context.actorId
              || (
                currentGroup.attempt_practitioner_role_id !== null
                && currentGroup.attempt_practitioner_role_id !== input.context.practitionerRoleId
              )
              || currentGroup.command_operation === null
              || currentGroup.execution_idempotency_key === null
              || currentGroup.frozen_expected_versions_json === null
            ) {
              throw new ClinicalProposalError(
                'ROLE_NOT_ALLOWED',
                '原键重试仅限原执行医生在原执业岗位下对内部失败组操作',
                403,
              )
            }

            // 先经内核恢复查询核对原幂等键是否已提交
            const lookup = this.#ctx.commands.lookupRecoveryReceipt({
              workspaceId: input.context.workspaceId,
              epoch: input.context.epoch,
              actorId: currentGroup.attempt_actor_id,
              operation: currentGroup.command_operation,
              idempotencyKey: currentGroup.execution_idempotency_key,
            })
            if (lookup.found) {
              return { mode: 'reconcile', receipt: lookup.receipt, lockedGroup: currentGroup }
            }

            // 确认回执不存在后，校验全部冻结预期版本是否发生漂移
            const frozenExpectedVersions = z.record(z.string(), z.string()).parse(
              JSON.parse(currentGroup.frozen_expected_versions_json),
            )
            this.#ctx.assertExpectedVersionsCurrent(input.context, subject, frozenExpectedVersions)

            const currentPayload = parseGroupPayloadJson(currentGroup.payload_json)
            if (
              currentGroup.frozen_payload_sha256 !== null
              && computeGroupPayloadSha256(currentPayload) !== currentGroup.frozen_payload_sha256
            ) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                '失败组冻结载荷摘要校验不一致，禁止原键重放',
                409,
              )
            }

            const claimed = this.#ctx.repository.claimFailedGroupForRetry(input.context, {
              changesetId: currentChangeset.changeset_id,
              groupId: currentGroup.group_id,
              runId: retryRunId,
              attemptActorId: input.context.actorId,
              startedAt: retryStartedAt,
            })
            if (!claimed.changesetClaimed) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
                '待签批变更已被其他签批或恢复任务锁定',
                409,
              )
            }
            if (!claimed.groupClaimed) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                '目标失败组已被其他并发操作处理',
                409,
              )
            }
            return { mode: 'replay', lockedGroup: currentGroup, frozenExpectedVersions }
          })

          if (claimOutcome.mode === 'reconcile') {
            const response = this.#ctx.commands.execute({
              context: input.context,
              dataSchema: recoverClinicalChangesetDataSchema,
              expectedVersions: {},
              idempotencyKey: input.idempotencyKey,
              input: parsed,
              operation: 'clinical-changeset.recover',
            }, () => {
              const now = this.#ctx.currentTime(input.context)
              const currentChangeset = this.#ctx.repository.findOpenChangesetBySubject(
                input.context,
                subject.subjectKind,
                subject.subjectId,
              )
              if (currentChangeset === undefined) {
                throw new ClinicalProposalError(
                  CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
                  '待签批变更不存在或已关闭',
                  404,
                )
              }
              if (currentChangeset.status === 'executing') {
                throw new ClinicalProposalError(
                  CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
                  '待签批变更正在签批执行中，拒绝并发补记',
                  409,
                )
              }
              const receiptPayload = this.#projection.buildRecoveredReceiptPayload(
                claimOutcome.lockedGroup,
                claimOutcome.receipt,
              )
              const reconciled = this.#ctx.repository.reconcileFailedGroupFromReceipt(input.context, {
                changesetId: changeset.changeset_id,
                groupId: claimOutcome.lockedGroup.group_id,
                attemptActorId: input.context.actorId,
                receiptJson: JSON.stringify(receiptPayload),
                updatedAt: now,
              })
              if (!reconciled) {
                throw new ClinicalProposalError(
                  CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                  '目标失败组状态已变化，无法补记已提交状态',
                  409,
                )
              }
              const allGroups = this.#ctx.repository.listGroupsByChangeset(input.context, changeset.changeset_id)
              const nextAttentionReason = resolveChangesetAttentionReason(allGroups)
              const updatedAttention = this.#ctx.repository.updateChangesetAttentionState(input.context, {
                changesetId: changeset.changeset_id,
                nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
                attentionReason: nextAttentionReason,
                updatedAt: now,
              })
              if (!updatedAttention) {
                throw new ClinicalProposalError(
                  CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
                  '待签批变更状态已变化，无法更新待处理状态',
                  409,
                )
              }
              this.#ctx.commands.recordAuditEventInCurrentTransaction(
                input.context,
                'clinical-changeset.recover-reconciled',
                {
                  changesetId: changeset.changeset_id,
                  groupId: claimOutcome.lockedGroup.group_id,
                  idempotencyKey: claimOutcome.lockedGroup.execution_idempotency_key,
                },
                'success',
                {
                  action: 'E',
                  entityReference: `ClinicalChangeset/${changeset.changeset_id}`,
                  entityRole: 'clinical-changeset-recover',
                },
              )
              const refreshedView = this.#projection.loadChangesetViewOrThrow(
                input.context,
                subject.subjectKind,
                subject.subjectId,
              )
              const refreshedRow = this.#ctx.repository.findGroupById(
                input.context,
                changeset.changeset_id,
                claimOutcome.lockedGroup.group_id,
              )!
              return {
                data: {
                  action: 'retry-original-key' as const,
                  outcome: 'reconciled-from-receipt' as const,
                  groupId: claimOutcome.lockedGroup.group_id,
                  changeset: refreshedView,
                  group: this.#projection.toSignGroupOutcome(refreshedRow),
                  supersededByGroupId: null,
                  replacementGroup: null,
                },
                effects: [{
                  kind: 'updated' as const,
                  reference: `ClinicalChangesetGroup/${claimOutcome.lockedGroup.group_id}`,
                  versionId: String(refreshedView.rev),
                }],
              }
            })
            recordMeta({
              outcome: 'reconciled-from-receipt',
              changesetId: changeset.changeset_id,
              groupId: group.group_id,
              groupKind,
              executionBinding: 'internal-command',
            })
            return response
          }

          // 以原幂等键与原冻结载荷重放内部组，并在同一事务提交前栅栏中转为 committed
          const lockedGroup = claimOutcome.lockedGroup
          const practitionerRoleId = input.context.practitionerRoleId!
          const originalIdempotencyKey = lockedGroup.execution_idempotency_key!

          try {
            await this.#ctx.testHooks?.onAfterRecoverClaim?.({
              changesetId: changeset.changeset_id,
              groupId: lockedGroup.group_id,
              action: 'retry-original-key',
              runId: retryRunId,
            })
            const frozenPayload = parseGroupPayloadJson(lockedGroup.payload_json)
            const frozenOverride = lockedGroup.clinical_override_json === null
              ? undefined
              : clinicalOverrideInputSchema.parse(JSON.parse(lockedGroup.clinical_override_json))
            const outpatientBaseline = this.#ctx.readOutpatientBaselineIfNeeded(input.context, subject)
            const inpatientBaseline = this.#ctx.readInpatientBaselineIfNeeded(input.context, subject)
            const allGroupsForLineage = this.#ctx.repository.listGroupsByChangeset(input.context, changeset.changeset_id)
            const draftingAgentActorIds = this.#engine.resolveDraftingAgentActorIds(
              input.context,
              changeset.changeset_id,
              lockedGroup.group_id,
              allGroupsForLineage,
            )

            let execReceipt: Record<string, unknown> = {}
            const execResult = withChangesetTelemetry(
              this.#ctx.telemetry,
              {
                stage: 'group_execute',
                changesetId: changeset.changeset_id,
                runId: retryRunId,
                subjectKind: subject.subjectKind,
                groupId: lockedGroup.group_id,
                groupKind,
                executionBinding: 'internal-command',
                workspaceId: input.context.workspaceId,
                epoch: input.context.epoch,
              },
              (groupMeta) => {
                const replayedResult = this.#ctx.commands.runInTransaction(
                  () => {
                    const result = this.#engine.executeInternalGroup({
                      context: input.context,
                      subject,
                      outpatientBaseline,
                      inpatientBaseline,
                      plan: {
                        group: lockedGroup,
                        groupKind,
                        payload: frozenPayload,
                      },
                      expectedVersions: claimOutcome.frozenExpectedVersions,
                      idempotencyKey: originalIdempotencyKey,
                      prepared: preparedByGroupId.get(lockedGroup.group_id),
                      clinicalOverride: frozenOverride,
                      draftingAgentActorIds,
                      isPreview: false,
                    })
                    execReceipt = {
                      catalogOperationId: result.catalogOperationId,
                      commandOperation: result.commandOperation,
                      idempotencyKey: originalIdempotencyKey,
                      data: result.data,
                      effects: result.effects,
                    }
                    return result
                  },
                  {
                    beforeCommit: () => {
                      this.#ctx.testHooks?.onBeforeGroupCommit?.({
                        changesetId: changeset.changeset_id,
                        groupId: lockedGroup.group_id,
                        groupKind,
                        runId: retryRunId,
                      })
                      const fenced = this.#ctx.repository.commitGroupFenced(input.context, {
                        changesetId: changeset.changeset_id,
                        groupId: lockedGroup.group_id,
                        runId: retryRunId,
                        attemptActorId: input.context.actorId,
                        attemptPractitionerRoleId: practitionerRoleId,
                        receiptJson: JSON.stringify(execReceipt),
                        updatedAt: this.#ctx.currentTime(input.context),
                      })
                      if (!fenced) {
                        throw new ClinicalProposalError(
                          CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_FENCING_LOST,
                          '重放提交前栅栏校验失败：执行归属或组状态已变更，本组已完整回滚',
                          409,
                          { groupId: lockedGroup.group_id, runId: retryRunId },
                        )
                      }
                    },
                  },
                )
                groupMeta({ outcome: 'committed' })
                return replayedResult
              },
            )

            const response = this.#ctx.commands.execute({
              context: input.context,
              dataSchema: recoverClinicalChangesetDataSchema,
              expectedVersions: {},
              idempotencyKey: input.idempotencyKey,
              input: parsed,
              operation: 'clinical-changeset.recover',
            }, () => {
              const now = this.#ctx.currentTime(input.context)
              const currentGroups = this.#ctx.repository.listGroupsByChangeset(input.context, changeset.changeset_id)
              const nextAttentionReason = resolveChangesetAttentionReason(currentGroups)
              this.#ctx.repository.completeExecutionRun(input.context, {
                changesetId: changeset.changeset_id,
                runId: retryRunId,
                nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
                attentionReason: nextAttentionReason,
                updatedAt: now,
              })
              const refreshedView = this.#projection.loadChangesetViewOrThrow(
                input.context,
                subject.subjectKind,
                subject.subjectId,
              )
              const refreshedRow = this.#ctx.repository.findGroupById(
                input.context,
                changeset.changeset_id,
                lockedGroup.group_id,
              )!
              return {
                data: {
                  action: 'retry-original-key' as const,
                  outcome: 'replayed-and-committed' as const,
                  groupId: lockedGroup.group_id,
                  changeset: refreshedView,
                  group: this.#projection.toSignGroupOutcome(refreshedRow),
                  supersededByGroupId: null,
                  replacementGroup: null,
                },
                effects: [...execResult.effects],
                warnings: [...execResult.warnings],
              }
            })
            recordMeta({
              outcome: 'replayed-and-committed',
              changesetId: changeset.changeset_id,
              groupId: lockedGroup.group_id,
              groupKind,
              executionBinding: 'internal-command',
            })
            return response
          } catch (error) {
            const errorSummary = summarizeSignGroupError(error)
            this.#ctx.commands.runInTransaction(() => {
              const now = this.#ctx.currentTime(input.context)
              this.#ctx.repository.failRetryingGroup(input.context, {
                changesetId: changeset.changeset_id,
                groupId: lockedGroup.group_id,
                runId: retryRunId,
                errorJson: JSON.stringify(errorSummary),
                updatedAt: now,
              })
              const currentGroups = this.#ctx.repository.listGroupsByChangeset(input.context, changeset.changeset_id)
              const nextAttentionReason = resolveChangesetAttentionReason(currentGroups)
              this.#ctx.repository.completeExecutionRun(input.context, {
                changesetId: changeset.changeset_id,
                runId: retryRunId,
                nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
                attentionReason: nextAttentionReason,
                updatedAt: now,
              })
              this.#ctx.commands.recordAuditEventInCurrentTransaction(
                input.context,
                'clinical-changeset.recover',
                {
                  changesetId: changeset.changeset_id,
                  groupId: lockedGroup.group_id,
                  action: 'retry-original-key',
                  code: errorSummary.code,
                },
                'failed',
                {
                  action: 'E',
                  entityReference: `ClinicalChangeset/${changeset.changeset_id}`,
                  entityRole: 'clinical-changeset-recover',
                },
              )
            })
            throw error
          }
        }

        // 其余三种恢复动作（return-to-draft / discard / colleague-takeover）在单一原子命令事务内完成
        await this.#ctx.testHooks?.onBeforeRecoverClaim?.({
          changesetId: changeset.changeset_id,
          groupId: group.group_id,
          action: parsed.action,
          actorId: input.context.actorId,
        })

        if (parsed.action === 'return-to-draft') {
          if (group.execution_binding !== 'internal-command' || group.attempt_actor_id === null) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              '仅内部失败组支持退回草稿',
              409,
            )
          }
          if (group.attempt_actor_id !== input.context.actorId) {
            throw new ClinicalProposalError(
              'ROLE_NOT_ALLOWED',
              '退回草稿仅限原执行医生本人操作，其他同事请使用同事接手（colleague-takeover）',
              403,
              { groupId: group.group_id, attemptActorId: group.attempt_actor_id },
            )
          }

          const response = this.#ctx.commands.execute({
            context: input.context,
            dataSchema: recoverClinicalChangesetDataSchema,
            expectedVersions: {},
            idempotencyKey: input.idempotencyKey,
            input: parsed,
            operation: 'clinical-changeset.recover',
          }, () => {
            const now = this.#ctx.currentTime(input.context)
            const currentChangeset = this.#ctx.repository.findOpenChangesetBySubject(
              input.context,
              subject.subjectKind,
              subject.subjectId,
            )
            if (currentChangeset === undefined) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
                '待签批变更不存在或已关闭',
                404,
              )
            }
            const currentGroup = this.#ctx.repository.findGroupById(
              input.context,
              currentChangeset.changeset_id,
              parsed.groupId,
            )
            if (currentGroup === undefined) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
                `待签批组 "${parsed.groupId}" 不存在`,
                404,
              )
            }
            this.#ctx.assertGroupNotReconciliationFrozen(currentGroup)
            if (currentChangeset.status === 'executing') {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
                '待签批变更正在签批执行中，拒绝退回草稿',
                409,
              )
            }
            if (
              currentGroup.status !== 'failed'
              || currentGroup.execution_binding !== 'internal-command'
              || currentGroup.attempt_actor_id !== input.context.actorId
            ) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                '目标组状态或执行归属已变化，无法退回草稿',
                409,
              )
            }
            // 防重复执行：若原幂等键实际已有提交回执，拒绝退回草稿
            if (currentGroup.command_operation !== null && currentGroup.execution_idempotency_key !== null) {
              const existingReceipt = this.#ctx.commands.lookupRecoveryReceipt({
                workspaceId: input.context.workspaceId,
                epoch: input.context.epoch,
                actorId: currentGroup.attempt_actor_id,
                operation: currentGroup.command_operation,
                idempotencyKey: currentGroup.execution_idempotency_key,
              })
              if (existingReceipt.found) {
                throw new ClinicalProposalError(
                  CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                  '原幂等键命令回执已存在（实际已提交），不可退回草稿，请使用原键重试以补记已提交状态',
                  409,
                  { groupId: currentGroup.group_id },
                )
              }
            }
            const returned = this.#ctx.repository.returnFailedInternalGroupToDraft(input.context, {
              changesetId: currentChangeset.changeset_id,
              groupId: currentGroup.group_id,
              attemptActorId: input.context.actorId,
              updatedAt: now,
            })
            if (!returned) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                '目标失败组状态已变化，未能退回草稿',
                409,
              )
            }
            const allGroups = this.#ctx.repository.listGroupsByChangeset(input.context, currentChangeset.changeset_id)
            const nextAttentionReason = resolveChangesetAttentionReason(allGroups)
            this.#ctx.repository.updateChangesetAttentionState(input.context, {
              changesetId: currentChangeset.changeset_id,
              nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
              attentionReason: nextAttentionReason,
              updatedAt: now,
            })
            const refreshedView = this.#projection.loadChangesetViewOrThrow(
              input.context,
              subject.subjectKind,
              subject.subjectId,
            )
            const refreshedRow = this.#ctx.repository.findGroupById(
              input.context,
              currentChangeset.changeset_id,
              currentGroup.group_id,
            )!
            return {
              data: {
                action: 'return-to-draft' as const,
                outcome: 'returned-to-draft' as const,
                groupId: currentGroup.group_id,
                changeset: refreshedView,
                group: this.#projection.toSignGroupOutcome(refreshedRow),
                supersededByGroupId: null,
                replacementGroup: null,
              },
              effects: [{
                kind: 'updated' as const,
                reference: `ClinicalChangesetGroup/${currentGroup.group_id}`,
                versionId: String(refreshedView.rev),
              }],
            }
          })
          recordMeta({
            outcome: 'returned-to-draft',
            changesetId: changeset.changeset_id,
            groupId: group.group_id,
            groupKind,
            executionBinding: 'internal-command',
          })
          return response
        }

        if (parsed.action === 'discard') {
          const response = this.#ctx.commands.execute({
            context: input.context,
            dataSchema: recoverClinicalChangesetDataSchema,
            expectedVersions: {},
            idempotencyKey: input.idempotencyKey,
            input: parsed,
            operation: 'clinical-changeset.recover',
          }, () => {
            const now = this.#ctx.currentTime(input.context)
            const currentChangeset = this.#ctx.repository.findOpenChangesetBySubject(
              input.context,
              subject.subjectKind,
              subject.subjectId,
            )
            if (currentChangeset === undefined) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
                '待签批变更不存在或已关闭',
                404,
              )
            }
            const currentGroup = this.#ctx.repository.findGroupById(
              input.context,
              currentChangeset.changeset_id,
              parsed.groupId,
            )
            if (currentGroup === undefined) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
                `待签批组 "${parsed.groupId}" 不存在`,
                404,
              )
            }
            this.#ctx.assertGroupNotReconciliationFrozen(currentGroup)
            if (currentChangeset.status === 'executing') {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
                '待签批变更正在签批执行中，拒绝放弃失败组',
                409,
              )
            }
            if (currentGroup.status !== 'failed') {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                `目标组 "${currentGroup.group_id}" 当前状态为 "${currentGroup.status}"，不可按失败组放弃`,
                409,
              )
            }
            if (
              currentGroup.execution_binding === 'internal-command'
              && currentGroup.attempt_actor_id !== null
              && currentGroup.command_operation !== null
              && currentGroup.execution_idempotency_key !== null
            ) {
              const existingReceipt = this.#ctx.commands.lookupRecoveryReceipt({
                workspaceId: input.context.workspaceId,
                epoch: input.context.epoch,
                actorId: currentGroup.attempt_actor_id,
                operation: currentGroup.command_operation,
                idempotencyKey: currentGroup.execution_idempotency_key,
              })
              if (existingReceipt.found) {
                throw new ClinicalProposalError(
                  CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                  '原幂等键命令回执已存在（实际已提交），不可放弃该失败组，请先补记已提交状态',
                  409,
                  { groupId: currentGroup.group_id },
                )
              }
            }
            const discarded = this.#ctx.repository.discardFailedGroup(input.context, {
              changesetId: currentChangeset.changeset_id,
              groupId: currentGroup.group_id,
              updatedAt: now,
            })
            if (!discarded) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                '目标失败组状态已变化，无法放弃',
                409,
              )
            }
            const allGroups = this.#ctx.repository.listGroupsByChangeset(input.context, currentChangeset.changeset_id)
            const nextAttentionReason = resolveChangesetAttentionReason(allGroups)
            this.#ctx.repository.updateChangesetAttentionState(input.context, {
              changesetId: currentChangeset.changeset_id,
              nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
              attentionReason: nextAttentionReason,
              updatedAt: now,
            })
            const refreshedView = this.#projection.loadChangesetViewOrThrow(
              input.context,
              subject.subjectKind,
              subject.subjectId,
            )
            const refreshedRow = this.#ctx.repository.findGroupById(
              input.context,
              currentChangeset.changeset_id,
              currentGroup.group_id,
            )!
            return {
              data: {
                action: 'discard' as const,
                outcome: 'discarded' as const,
                groupId: currentGroup.group_id,
                changeset: refreshedView,
                group: this.#projection.toSignGroupOutcome(refreshedRow),
                supersededByGroupId: null,
                replacementGroup: null,
              },
              effects: [{
                kind: 'updated' as const,
                reference: `ClinicalChangesetGroup/${currentGroup.group_id}`,
                versionId: String(refreshedView.rev),
              }],
            }
          })
          recordMeta({
            outcome: 'discarded',
            changesetId: changeset.changeset_id,
            groupId: group.group_id,
            groupKind,
            executionBinding: group.execution_binding ?? undefined,
          })
          return response
        }

        // colleague-takeover（A5：同事接手其他医生留下的内部失败组）
        if (group.execution_binding !== 'internal-command' || group.attempt_actor_id === null) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
            '同事接手仅支持内部失败组',
            409,
          )
        }
        if (group.attempt_actor_id === input.context.actorId) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
            '原执行医生本人无需同事接手，请使用原键重试或退回草稿',
            409,
          )
        }
        if (
          parsed.expectedAttemptActorId !== undefined
          && parsed.expectedAttemptActorId !== group.attempt_actor_id
        ) {
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
            `期望原执行医生 "${parsed.expectedAttemptActorId}" 与实际执行医生 "${group.attempt_actor_id}" 不一致`,
            409,
          )
        }

        let takeoverOutcome: 'taken-over' | 'takeover-voided-original-committed' = 'taken-over'
        const response = this.#ctx.commands.execute({
          context: input.context,
          dataSchema: recoverClinicalChangesetDataSchema,
          expectedVersions: {},
          idempotencyKey: input.idempotencyKey,
          input: parsed,
          operation: 'clinical-changeset.recover',
        }, () => {
          const now = this.#ctx.currentTime(input.context)
          const currentChangeset = this.#ctx.repository.findOpenChangesetBySubject(
            input.context,
            subject.subjectKind,
            subject.subjectId,
          )
          if (currentChangeset === undefined) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
              '待签批变更不存在或已关闭',
              404,
            )
          }
          const currentGroup = this.#ctx.repository.findGroupById(
            input.context,
            currentChangeset.changeset_id,
            parsed.groupId,
          )
          if (currentGroup === undefined) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_NOT_FOUND,
              `待签批组 "${parsed.groupId}" 不存在`,
              404,
            )
          }
          this.#ctx.assertGroupNotReconciliationFrozen(currentGroup)
          if (currentChangeset.status === 'executing') {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_EXECUTING,
              '待签批变更正在签批执行中，拒绝同事接手',
              409,
            )
          }
          if (
            currentGroup.status !== 'failed'
            || currentGroup.execution_binding !== 'internal-command'
            || currentGroup.attempt_actor_id === null
            || currentGroup.attempt_actor_id === input.context.actorId
          ) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              '原失败组状态或执行归属已发生变化，同事接手未生效',
              409,
              { groupId: currentGroup.group_id, currentStatus: currentGroup.status },
            )
          }
          if (
            parsed.expectedAttemptActorId !== undefined
            && parsed.expectedAttemptActorId !== currentGroup.attempt_actor_id
          ) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              `期望原执行医生 "${parsed.expectedAttemptActorId}" 与实际执行医生 "${currentGroup.attempt_actor_id}" 不一致`,
              409,
            )
          }

          // 若原医生事务实际已提交（存在已完成的 command_receipt），接手自动作废并补记原组为 committed
          const originalReceipt = currentGroup.command_operation !== null && currentGroup.execution_idempotency_key !== null
            ? this.#ctx.commands.lookupRecoveryReceipt({
                workspaceId: input.context.workspaceId,
                epoch: input.context.epoch,
                actorId: currentGroup.attempt_actor_id,
                operation: currentGroup.command_operation,
                idempotencyKey: currentGroup.execution_idempotency_key,
              })
            : { found: false as const }

          if (originalReceipt.found) {
            takeoverOutcome = 'takeover-voided-original-committed'
            const receiptPayload = this.#projection.buildRecoveredReceiptPayload(currentGroup, originalReceipt.receipt)
            const reconciled = this.#ctx.repository.reconcileFailedGroupFromReceipt(input.context, {
              changesetId: currentChangeset.changeset_id,
              groupId: currentGroup.group_id,
              attemptActorId: currentGroup.attempt_actor_id,
              receiptJson: JSON.stringify(receiptPayload),
              updatedAt: now,
            })
            if (!reconciled) {
              throw new ClinicalProposalError(
                CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
                '原失败组状态已变化，无法补记已提交状态',
                409,
              )
            }
            const allGroups = this.#ctx.repository.listGroupsByChangeset(input.context, currentChangeset.changeset_id)
            const nextAttentionReason = resolveChangesetAttentionReason(allGroups)
            this.#ctx.repository.updateChangesetAttentionState(input.context, {
              changesetId: currentChangeset.changeset_id,
              nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
              attentionReason: nextAttentionReason,
              updatedAt: now,
            })
            this.#ctx.commands.recordAuditEventInCurrentTransaction(
              input.context,
              'clinical-changeset.takeover-voided',
              {
                changesetId: currentChangeset.changeset_id,
                groupId: currentGroup.group_id,
                originalAttemptActorId: currentGroup.attempt_actor_id,
                takeoverActorId: input.context.actorId,
              },
              'success',
              {
                action: 'E',
                entityReference: `ClinicalChangeset/${currentChangeset.changeset_id}`,
                entityRole: 'clinical-changeset-recover',
              },
            )
            const refreshedView = this.#projection.loadChangesetViewOrThrow(
              input.context,
              subject.subjectKind,
              subject.subjectId,
            )
            const refreshedRow = this.#ctx.repository.findGroupById(
              input.context,
              currentChangeset.changeset_id,
              currentGroup.group_id,
            )!
            return {
              data: {
                action: 'colleague-takeover' as const,
                outcome: 'takeover-voided-original-committed' as const,
                groupId: currentGroup.group_id,
                changeset: refreshedView,
                group: this.#projection.toSignGroupOutcome(refreshedRow),
                supersededByGroupId: null,
                replacementGroup: null,
              },
              effects: [{
                kind: 'updated' as const,
                reference: `ClinicalChangesetGroup/${currentGroup.group_id}`,
                versionId: String(refreshedView.rev),
              }],
            }
          }

          // 同一事务内先条件置 skipped + superseded_by_group_id（自引用外键延迟到提交时校验），再插入承接草稿组
          const replacementGroupId = uuidv7()
          const skipped = this.#ctx.repository.skipFailedInternalGroupForTakeover(input.context, {
            changesetId: currentChangeset.changeset_id,
            groupId: currentGroup.group_id,
            attemptActorId: currentGroup.attempt_actor_id,
            supersededByGroupId: replacementGroupId,
            updatedAt: now,
          })
          if (!skipped) {
            throw new ClinicalProposalError(
              CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT,
              '原失败组状态或执行归属已发生变化，同事接手未生效',
              409,
              { groupId: currentGroup.group_id },
            )
          }
          const createdSeq = this.#ctx.repository.nextGroupCreatedSeq(input.context, currentChangeset.changeset_id)
          this.#ctx.repository.insertDraftGroup(input.context, {
            returnSource: currentGroup.return_source,
            changesetId: currentChangeset.changeset_id,
            groupId: replacementGroupId,
            groupKind: currentGroup.group_kind,
            investigationKind: currentGroup.investigation_kind,
            orderAction: currentGroup.order_action,
            stepNo: currentGroup.step_no,
            createdSeq,
            payloadJson: currentGroup.payload_json,
            lockedFieldPathsJson: currentGroup.locked_field_paths_json,
            agentDraftJson: currentGroup.agent_draft_json,
            now,
          })
          const allGroups = this.#ctx.repository.listGroupsByChangeset(input.context, currentChangeset.changeset_id)
          const nextAttentionReason = resolveChangesetAttentionReason(allGroups)
          this.#ctx.repository.updateChangesetAttentionState(input.context, {
            changesetId: currentChangeset.changeset_id,
            nextStatus: nextAttentionReason === null ? 'open' : 'attention-required',
            attentionReason: nextAttentionReason,
            updatedAt: now,
          })
          this.#ctx.commands.recordAuditEventInCurrentTransaction(
            input.context,
            'clinical-changeset.colleague-takeover',
            {
              changesetId: currentChangeset.changeset_id,
              originalGroupId: currentGroup.group_id,
              originalAttemptActorId: currentGroup.attempt_actor_id,
              replacementGroupId,
              takeoverActorId: input.context.actorId,
            },
            'success',
            {
              action: 'E',
              entityReference: `ClinicalChangeset/${currentChangeset.changeset_id}`,
              entityRole: 'clinical-changeset-recover',
              details: [
                { type: 'originalGroupId', value: currentGroup.group_id },
                { type: 'replacementGroupId', value: replacementGroupId },
                { type: 'originalAttemptActorId', value: currentGroup.attempt_actor_id },
                { type: 'takeoverActorId', value: input.context.actorId },
              ],
            },
          )
          const refreshedView = this.#projection.loadChangesetViewOrThrow(
            input.context,
            subject.subjectKind,
            subject.subjectId,
          )
          const refreshedRow = this.#ctx.repository.findGroupById(
            input.context,
            currentChangeset.changeset_id,
            currentGroup.group_id,
          )!
          const replacementGroup = refreshedView.groups.find(g => g.groupId === replacementGroupId)!
          return {
            data: {
              action: 'colleague-takeover' as const,
              outcome: 'taken-over' as const,
              groupId: currentGroup.group_id,
              changeset: refreshedView,
              group: this.#projection.toSignGroupOutcome(refreshedRow),
              supersededByGroupId: replacementGroupId,
              replacementGroup,
            },
            effects: [
              {
                kind: 'updated' as const,
                reference: `ClinicalChangesetGroup/${currentGroup.group_id}`,
                versionId: String(refreshedView.rev),
              },
              {
                kind: 'created' as const,
                reference: `ClinicalChangesetGroup/${replacementGroupId}`,
                versionId: String(refreshedView.rev),
              },
            ],
          }
        })
        recordMeta({
          outcome: takeoverOutcome,
          changesetId: changeset.changeset_id,
          groupId: group.group_id,
          groupKind,
          executionBinding: 'internal-command',
        })
        return response
      },
    )
  }

  // ── Operation 9: clinical-changeset.directive.acknowledge ─────────────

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
