import { createHash } from 'node:crypto'
import { consultationClueSchema, type ConsultationClueInput } from '@clinmesh/contracts/disease-pack-preload'
import type { ActorContext, ClinMeshDatabase } from '../../../kernel/index.ts'
import {
  OutpatientConsultationClueRepository,
  type ConsultationClueState,
} from '../infra/outpatient-consultation-clue-repository.ts'
import { WorkflowError } from '../domain/workflow-error.ts'
import type { OutpatientWorkflowContext } from './outpatient-workflow-context.ts'

export interface RecordConsultationCluesInput {
  readonly clues: readonly ConsultationClueInput[]
  readonly throughSequence: number
  readonly expectedVersion?: number | undefined
}

/** Source-bound auxiliary state. Mutations run inside the caller's shared Command transaction. */
export class OutpatientConsultationClueService {
  readonly #context: OutpatientWorkflowContext
  readonly #repository: OutpatientConsultationClueRepository

  constructor(context: OutpatientWorkflowContext, database: ClinMeshDatabase) {
    this.#context = context
    this.#repository = new OutpatientConsultationClueRepository(database)
  }

  read(context: ActorContext, caseId: string): ConsultationClueState {
    return this.#repository.read(context, caseId)
  }

  record(context: ActorContext, caseId: string, input: RecordConsultationCluesInput, allowedConceptCodes: ReadonlySet<string>): ConsultationClueState {
    const caseRow = this.#assertWritable(context, caseId)
    const current = this.read(context, caseId)
    const turns = this.#context.consultations.listConsultationTurns(context, caseId)
    const availableThrough = turns.at(-1)?.sequence ?? 0
    if (input.throughSequence > availableThrough) {
      throw new WorkflowError(
        'WORKFLOW_CONFLICT',
        `问诊线索 throughSequence=${input.throughSequence} 超出已公开轮次范围（当前最大 seq=${availableThrough}）`,
        undefined,
        'CONSULTATION_CLUE_SOURCE_INVALID',
      )
    }
    const turnsById = new Map(turns.filter(turn => turn.kind === 'text').map(turn => [turn.turn_id, turn]))
    const sortedAllowedConceptCodes = [...allowedConceptCodes].sort()
    const incoming = input.clues.map((clue) => {
      if (!allowedConceptCodes.has(clue.conceptCode)) {
        const preview = sortedAllowedConceptCodes.length > 0
          ? `（当前可用概念码：${sortedAllowedConceptCodes.slice(0, 20).join(', ')}${sortedAllowedConceptCodes.length > 20 ? ` 等共 ${sortedAllowedConceptCodes.length} 项` : ''}）`
          : '（当前无可用专病包概念码）'
        throw new WorkflowError(
          'WORKFLOW_CONFLICT',
          `问诊线索概念 ${clue.conceptCode} 未由可用专病包声明${preview}`,
          undefined,
          'CONSULTATION_CLUE_CONCEPT_UNKNOWN',
        )
      }
      const refs = clue.sourceRefs.map((ref) => {
        const turn = turnsById.get(ref.turnId)
        if (turn === undefined) {
          throw new WorkflowError(
            'WORKFLOW_CONFLICT',
            `问诊线索引用的 turnId=${ref.turnId} 不属于本次就诊已公开文本轮次`,
            undefined,
            'CONSULTATION_CLUE_SOURCE_INVALID',
          )
        }
        if (turn.sequence > input.throughSequence) {
          throw new WorkflowError(
            'WORKFLOW_CONFLICT',
            `问诊线索引用的 turnId=${ref.turnId}（seq=${turn.sequence}）超出本轮 throughSequence=${input.throughSequence}`,
            undefined,
            'CONSULTATION_CLUE_SOURCE_INVALID',
          )
        }
        if (!turn.message_text.includes(ref.quote)) {
          throw new WorkflowError(
            'WORKFLOW_CONFLICT',
            `问诊线索在 turnId=${ref.turnId}（seq=${turn.sequence}）中未找到逐字匹配的原话片段「${ref.quote.slice(0, 40)}」，请直接逐字复制该轮原话`,
            undefined,
            'CONSULTATION_CLUE_SOURCE_INVALID',
          )
        }
        return { quote: ref.quote, sequence: turn.sequence, speaker: turn.speaker, turnId: turn.turn_id }
      }).sort((left, right) => left.sequence - right.sequence || left.quote.localeCompare(right.quote))
      if (!refs.some(ref => ref.speaker === 'patient')
        || (clue.speechAct === 'statement' && refs.at(-1)?.speaker !== 'patient')) {
        throw new WorkflowError('WORKFLOW_CONFLICT', '问诊线索须引用患者实际陈述，陈述的最后一条引用须为患者原话', undefined, 'CONSULTATION_CLUE_QUESTION_NOT_EVIDENCE')
      }
      for (const ref of refs.filter(item => item.speaker === 'patient' && /^(?:是(?:的)?|对(?:的)?|有|没有|没(?:有)?(?:了)?|不(?:是)?|否|嗯)[。！!，,\s]*$/.test(item.quote))) {
        const previous = turns.filter(turn => turn.kind === 'text' && turn.sequence < ref.sequence).at(-1)
        if (previous?.speaker !== 'doctor' || !refs.some(item => item.turnId === previous.turn_id)) {
          throw new WorkflowError('WORKFLOW_CONFLICT', '简短肯否回答须同时引用紧邻的医生提问', undefined, 'CONSULTATION_CLUE_ANSWER_CONTEXT_REQUIRED')
        }
      }
      const canonical = { ...clue, sourceRefs: refs }
      const id = `clue-${createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 32)}`
      return consultationClueSchema.parse({ ...canonical, id, sourceRevision: Math.max(...refs.map(ref => ref.sequence)) })
    })
    const knownIds = new Set(current.clues.map(clue => clue.id))
    const added = incoming.filter(clue => {
      if (knownIds.has(clue.id)) return false
      knownIds.add(clue.id)
      return true
    })
    const nextRevision = Math.max(current.sourceRevision, input.throughSequence)
    // Cross-session duplicate extraction remains a no-op even if its optional CAS is stale.
    if (added.length === 0 && nextRevision === current.sourceRevision) return current
    this.#assertVersion(current.version, input.expectedVersion)
    const next = {
      ...current,
      clues: [...current.clues, ...added],
      sourceRevision: nextRevision,
      version: current.version + 1,
    }
    this.#repository.save(context, { ...next, caseId, encounterId: caseRow.encounter_id, updatedAt: this.#context.virtualTime(context) })
    return next
  }

  dismiss(context: ActorContext, caseId: string, packId: string, input: { expectedVersion: number; sourceRevision: number }): ConsultationClueState {
    const caseRow = this.#assertWritable(context, caseId)
    const current = this.read(context, caseId)
    if (current.dismissedPackIds.includes(packId)) return current
    this.#assertVersion(current.version, input.expectedVersion)
    if (current.sourceRevision !== input.sourceRevision) {
      throw new WorkflowError('WORKFLOW_CONFLICT', '专病预加载依据已更新，请核对后重试', undefined, 'CONSULTATION_CLUE_VERSION_CONFLICT')
    }
    const next = { ...current, dismissedPackIds: [...current.dismissedPackIds, packId], version: current.version + 1 }
    this.#repository.save(context, { ...next, caseId, encounterId: caseRow.encounter_id, updatedAt: this.#context.virtualTime(context) })
    return next
  }

  #assertVersion(actual: number, expected: number | undefined): void {
    if (expected !== undefined && expected !== actual) {
      throw new WorkflowError('WORKFLOW_CONFLICT', '问诊线索版本已更新，请重新读取', undefined, 'CONSULTATION_CLUE_VERSION_CONFLICT')
    }
  }

  #assertWritable(context: ActorContext, caseId: string) {
    this.#context.requireDoctorCase(context, caseId)
    this.#context.assertCaseResponsibility(context, caseId)
    const caseRow = this.#context.cases.findCaseById(context, caseId)
    if (caseRow === undefined || caseRow.status === 'completed') {
      throw new WorkflowError('WORKFLOW_CONFLICT', '本次就诊已结束，停止更新问诊线索')
    }
    const encounter = this.#context.fhir.read(context, 'Encounter', caseRow.encounter_id)
    if (encounter.status !== 'in-progress') {
      throw new WorkflowError('WORKFLOW_CONFLICT', '本次就诊未在进行中，停止更新问诊线索')
    }
    return caseRow
  }
}
