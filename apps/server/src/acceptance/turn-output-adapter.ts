import type { FallbackReason } from '../modules/previsit/ports.ts'
import type { PrevisitHandoff, PrevisitTaskView } from '@clinmesh/contracts/previsit-task'
import type { VisitFact, VisitFacts } from '@clinmesh/contracts/visit-facts'
import type { CardType, CaseSetup, VisiblePrescription, VisibleResult } from './schema.ts'

export const DEFAULT_PREVISIT_TASK_HTTP_PATH = '/api/patient-channel/previsit/task'

export interface AcceptanceModelConfig {
  readonly mode: 'live'
  readonly modelId: string
  readonly reasoningEffort: string
}

export interface NormalizedPrevisitCardItem {
  readonly refId: string
  readonly fields: Readonly<Record<string, string | number | boolean | null>>
}

export interface NormalizedPrevisitCard {
  readonly type: CardType
  readonly title?: string | undefined
  readonly refs: readonly string[]
  readonly items?: readonly NormalizedPrevisitCardItem[] | undefined
}

export interface NormalizedPatientQuestion {
  readonly turn: number
  readonly text: string
}

export interface NormalizedPrevisitTurnOutput {
  readonly turn: number
  readonly replyText: string
  readonly nextTarget: string | null
  readonly replyGuides: readonly string[]
  readonly card: NormalizedPrevisitCard | null
  readonly intents: readonly string[]
  readonly patientQuestions: readonly NormalizedPatientQuestion[]
  readonly urgentInPerson: boolean
  readonly wrapUp: boolean
  readonly wrapUpReason?: string | null | undefined
  readonly modelUnavailable: boolean
  readonly fallbackReason?: FallbackReason | undefined
  readonly raw: unknown
}

export interface NormalizedVisibleRecords {
  readonly prescriptions: ReadonlyMap<string, VisiblePrescription>
  readonly results: ReadonlyMap<string, VisibleResult>
  readonly documents: ReadonlyMap<string, { readonly id: string; readonly title?: string | undefined; readonly doc?: string | undefined }>
}

export interface NormalizedAttachment {
  readonly doc?: string | undefined
  readonly documentId?: string | undefined
  readonly status: string
}

export interface NormalizedMaterialClue {
  readonly doc?: string | undefined
  readonly title?: string | undefined
  readonly uploaded: boolean
}

export interface NormalizedHandoff {
  readonly simulation?: PrevisitHandoff['simulation']
  readonly version: number
  readonly method: 'patient' | 'reception'
  readonly organized?: boolean | undefined
  readonly reviewed: boolean
  readonly handedAt: string
  readonly messages: readonly {
    readonly sessionId: string
    readonly turn: number
    readonly text: string
    readonly at: string
  }[]
  readonly unasked: readonly string[]
  readonly questions: readonly string[]
  readonly departmentMismatch?: string | undefined
  readonly priority?: { readonly at: string; readonly quote: string } | undefined
  readonly intents?: readonly string[] | undefined
  readonly questionTurns?: readonly number[] | undefined
}

export interface NormalizedPrevisitRunObservation {
  readonly turns: readonly NormalizedPrevisitTurnOutput[]
  readonly patientUtterances: ReadonlyMap<number, string>
  readonly documentFindings: ReadonlyMap<string, string>
  readonly visitFacts: VisitFacts
  readonly factHistory?: readonly VisitFact[] | undefined
  readonly handoff?: NormalizedHandoff | undefined
  readonly attachments: readonly NormalizedAttachment[]
  readonly materials: readonly NormalizedMaterialClue[]
  readonly visibleRecords: NormalizedVisibleRecords
}

export function adaptPrevisitTurnOutput(view: PrevisitTaskView, turn: number): NormalizedPrevisitTurnOutput {
  if (turn === 0) {
    if (!view.opening) throw new Error('预问诊任务缺少开场')
    return {
      turn, replyText: view.opening.reply, replyGuides: view.opening.guides, card: view.opening.card && { type: view.opening.card.type, refs: view.opening.card.recordIds },
      nextTarget: null, intents: [], patientQuestions: [], urgentInPerson: false,
      wrapUp: false, wrapUpReason: null, modelUnavailable: false, raw: view,
    }
  }
  const output = view.turns.at(-1)
  if (!output || view.turns.length !== turn || view.messages.at(-1)?.turn !== turn) {
    throw new Error(`预问诊任务缺少第 ${turn} 轮输出或原话`)
  }
  return adaptRecordedTurn(output, turn, view)
}

export function adaptRecordedTurn(output: PrevisitTaskView['turns'][number], turn: number, raw: unknown = output): NormalizedPrevisitTurnOutput {
  return {
    turn,
    replyText: output.reply,
    nextTarget: output.gap,
    replyGuides: output.guides,
    card: output.card && { type: output.card.kind, refs: output.card.recordIds },
    intents: output.intents,
    patientQuestions: (output.questions ?? []).map(text => ({ turn, text })),
    urgentInPerson: output.needsOnsite,
    wrapUp: output.closure !== null,
    wrapUpReason: output.closure,
    modelUnavailable: output.mode === 'raw',
    raw,
  }
}

export function adaptPrevisitHandoff(
  handoff: PrevisitHandoff,
  turns: readonly NormalizedPrevisitTurnOutput[],
): NormalizedHandoff {
  const questionTurns = turns.filter(turn =>
    turn.patientQuestions.some(question => handoff.questions.includes(question.text)),
  ).map(turn => turn.turn)
  return { ...handoff, questionTurns }
}

export function buildVisibleRecordsFromSetup(
  setup: CaseSetup | undefined,
  uploadedDocuments: readonly { readonly id: string; readonly title?: string | undefined; readonly doc?: string | undefined }[] = [],
): NormalizedVisibleRecords {
  return {
    prescriptions: new Map((setup?.visible?.prescriptions ?? []).map(item => [item.id, item])),
    results: new Map((setup?.visible?.results ?? []).map(item => [item.id, item])),
    documents: new Map(uploadedDocuments.map(item => [item.id, item])),
  }
}
