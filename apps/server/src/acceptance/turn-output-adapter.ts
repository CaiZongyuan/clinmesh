import type { FallbackReason, TurnProcessing } from '../modules/previsit/ports.ts'
import type { Presentation } from '@clinmesh/contracts/patient-channel'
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
  readonly fields: Readonly<Record<string, string | number | boolean | null | undefined>>
}

export interface NormalizedPrevisitCard {
  readonly declared?: { readonly kind: CardType; readonly recordIds: readonly string[] } | null | undefined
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
  readonly openingMode?: 'model' | 'degraded' | 'fixed' | undefined
  readonly priorFacts?: VisitFacts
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
  readonly processing?: TurnProcessing | undefined
  readonly fallbackReason?: FallbackReason | undefined
  readonly raw: unknown
}

export interface VisibleDocument {
  readonly id: string
  readonly version: number
  readonly name: string
  readonly date: string
  readonly source: string
  readonly origin: 'external' | 'hospital'
}

export interface NormalizedVisibleRecords {
  readonly prescriptions: ReadonlyMap<string, VisiblePrescription>
  readonly results: ReadonlyMap<string, VisibleResult>
  readonly documents: ReadonlyMap<string, VisibleDocument>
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
    readonly source?: 'guide' | undefined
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
  readonly doctor?: Awaited<ReturnType<typeof import('./doctor-driver.ts').driveDoctor>>
  readonly turns: readonly NormalizedPrevisitTurnOutput[]
  readonly patientUtterances: ReadonlyMap<number, string>
  readonly visitDate?: string
  readonly hospitalRecords?: readonly {
    readonly recordType: string; readonly recordId: string; readonly version: number; readonly text: string
  }[]
  readonly documentFindings: ReadonlyMap<string, string>
  readonly visitFacts: VisitFacts
  readonly factHistory?: readonly VisitFact[] | undefined
  readonly handoff?: NormalizedHandoff | undefined
  readonly attachments: readonly NormalizedAttachment[]
  readonly materials: readonly NormalizedMaterialClue[]
  readonly visibleRecords: NormalizedVisibleRecords
}

function adaptCard(presentation: Presentation): NormalizedPrevisitCard {
  const items = presentation.type === 'location' ? [] : presentation.items.map(({ id, ...fields }) => ({
    refId: id, fields,
  }))
  return { type: presentation.type, refs: presentation.recordIds, items }
}

export function adaptPrevisitTurnOutput(view: PrevisitTaskView, turn: number): NormalizedPrevisitTurnOutput {
  if (turn === 0) {
    if (!view.opening) throw new Error('预问诊任务缺少开场')
    const openingMode = view.opened ? view.opening.mode : 'fixed'
    return {
      turn, openingMode, replyText: view.opening.reply, replyGuides: view.opening.guides,
      card: view.opening.card && adaptCard(view.opening.card),
      nextTarget: null, intents: [], patientQuestions: [], urgentInPerson: false,
      wrapUp: false, wrapUpReason: null, modelUnavailable: openingMode !== 'model', raw: view,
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
    card: output.presentation
      ? { ...adaptCard(output.presentation), declared: output.card }
      : output.card && { type: output.card.kind, refs: output.card.recordIds, declared: output.card },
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
  uploadedDocuments: readonly VisibleDocument[] = [],
): NormalizedVisibleRecords {
  return {
    prescriptions: new Map((setup?.visible?.prescriptions ?? []).map(item => [item.id, item])),
    results: new Map((setup?.visible?.results ?? []).map(item => [item.id, item])),
    documents: new Map(uploadedDocuments.map(item => [item.id, item])),
  }
}
