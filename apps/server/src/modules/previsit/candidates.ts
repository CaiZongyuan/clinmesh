import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  latestVisitFacts,
  visitFactWriteSchema,
  type VisitFact,
  type VisitFactWrite,
  type VisitFacts,
} from '@clinmesh/contracts/visit-facts'

export function hasPatientQuote(text: string, quote: string): boolean {
  return quote.trim().length > 0 && text.includes(quote)
}

export interface CandidateWorkspaceInit {
  readonly sessionId: string
  readonly turn: number
  readonly text: string
  readonly expectedFactsVersion: number
  readonly baseFacts: readonly VisitFact[]
  readonly baseClues: readonly VisitFacts['clues'][number][]
  readonly defaultSubject: VisitFact['subject']
}

export interface StageCandidateChangeInput {
  readonly candidateId?: string | undefined
  readonly factId?: string | undefined
  readonly subject?: VisitFact['subject'] | undefined
  readonly concept: string
  readonly conceptName?: string | undefined
  readonly status: VisitFact['status']
  readonly unknownReason?: VisitFact['unknownReason'] | undefined
  readonly q?: VisitFact['q'] | undefined
  readonly clearQ?: readonly (keyof VisitFact['q'])[] | undefined
  readonly time: string | null
  readonly quote: string
}

export interface StageCandidateClueInput {
  readonly title: string
  readonly quote: string
}

export type CandidateToolReceipt =
  | {
      readonly ok: true
      readonly action: 'staged' | 'updated'
      readonly candidateId: string
      readonly targetFactId?: string | undefined
    }
  | {
      readonly ok: true
      readonly action: 'unchanged'
      readonly targetFactId?: string | undefined
      readonly clueId?: string | undefined
    }
  | {
      readonly ok: true
      readonly action: 'staged'
      readonly clueId: string
    }
  | {
      readonly ok: true
      readonly action: 'removed'
      readonly candidateId: string
    }
  | {
      readonly ok: false
      readonly code:
        | 'INVALID_QUOTE'
        | 'CANDIDATE_NOT_FOUND'
        | 'CANDIDATE_TARGET_MISMATCH'
        | 'FACT_NOT_FOUND'
        | 'INVALID_CLEAR_Q'
        | 'INVALID_FACT'
        | 'INVALID_CLUE'
        | 'LIMIT_EXCEEDED'
      readonly message: string
    }

export interface StagedCandidateEntry {
  readonly candidateId: string
  readonly write: VisitFactWrite['changes'][number]
}

export interface CandidateWorkspaceSnapshot {
  readonly expectedFactsVersion: number
  readonly candidates: readonly StagedCandidateEntry[]
  readonly clues: readonly VisitFacts['clues'][number][]
  readonly previewFacts: readonly VisitFact[]
}

const MAX_ITEMS = 64

function definedEntries<T extends Record<string, unknown>>(input: T | undefined): Partial<T> {
  if (!input) return {}
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as Partial<T>
}

function sameFactContent(left: VisitFact, right: VisitFactWrite['changes'][number]): boolean {
  return (
    left.subject === right.subject
    && left.concept === right.concept
    && left.conceptName === right.conceptName
    && left.status === right.status
    && left.unknownReason === right.unknownReason
    && left.time === right.time
    && isDeepStrictEqual(left.q, right.q)
  )
}

export class PrevisitCandidateWorkspace {
  readonly #sessionId: string
  readonly #turn: number
  readonly #text: string
  readonly #expectedFactsVersion: number
  readonly #baseFacts: readonly VisitFact[]
  readonly #baseFactsById: ReadonlyMap<string, VisitFact>
  readonly #baseClues: readonly VisitFacts['clues'][number][]
  readonly #defaultSubject: VisitFact['subject']
  readonly #candidates = new Map<string, StagedCandidateEntry>()
  readonly #candidateIdByFactId = new Map<string, string>()
  readonly #stagedClues: VisitFacts['clues'][number][] = []

  constructor(init: CandidateWorkspaceInit) {
    this.#sessionId = init.sessionId
    this.#turn = init.turn
    this.#text = init.text
    this.#expectedFactsVersion = init.expectedFactsVersion
    this.#baseFacts = [...init.baseFacts]
    this.#baseFactsById = new Map(this.#baseFacts.map(fact => [fact.factId, fact]))
    this.#baseClues = [...init.baseClues]
    this.#defaultSubject = init.defaultSubject
  }

  stageChange(input: StageCandidateChangeInput): CandidateToolReceipt {
    if (!hasPatientQuote(this.#text, input.quote)) {
      return { ok: false, code: 'INVALID_QUOTE', message: '引文不属于当前轮患者原话' }
    }

    let existing: StagedCandidateEntry | undefined
    let resolvedFactId = input.factId
    if (input.candidateId !== undefined) {
      existing = this.#candidates.get(input.candidateId)
      if (!existing) {
        // 模型常将已有病历的 factId 错填进 candidateId；若该 ID 属于既有事实且未另传 factId，自动兼容为修订该既有事实。
        if (resolvedFactId === undefined && this.#baseFactsById.has(input.candidateId)) {
          resolvedFactId = input.candidateId
        } else {
          return {
            ok: false,
            code: 'CANDIDATE_NOT_FOUND',
            message: '候选事实不存在（修订已有 visitFacts.facts 记录请填 factId，仅修改本轮刚暂存的草稿才填 candidateId）',
          }
        }
      } else if (resolvedFactId !== undefined && existing.write.factId !== resolvedFactId) {
        return { ok: false, code: 'CANDIDATE_TARGET_MISMATCH', message: '候选事实与目标事实标识不匹配' }
      }
    }

    const targetFactId = resolvedFactId ?? existing?.write.factId
    const baseFact = targetFactId !== undefined ? this.#baseFactsById.get(targetFactId) : undefined
    if (targetFactId !== undefined && !baseFact) {
      return { ok: false, code: 'FACT_NOT_FOUND', message: '修订目标事实不存在' }
    }

    if (!existing && targetFactId !== undefined) {
      const mappedId = this.#candidateIdByFactId.get(targetFactId)
      if (mappedId !== undefined) existing = this.#candidates.get(mappedId)
    }

    const clearQ = input.clearQ ?? []
    const incomingQ = definedEntries(input.q)
    if (clearQ.length > 0) {
      if (!baseFact) {
        return { ok: false, code: 'INVALID_CLEAR_Q', message: '新增事实不能使用 clearQ' }
      }
      if (baseFact.concept !== input.concept) {
        return { ok: false, code: 'INVALID_CLEAR_Q', message: '更正概念时不能使用 clearQ' }
      }
      if (clearQ.some(key => Object.hasOwn(incomingQ, key))) {
        return { ok: false, code: 'INVALID_CLEAR_Q', message: '不能同时赋值并撤回同一限定' }
      }
    }

    const baseQ = existing && existing.write.concept === input.concept
      ? existing.write.q
      : baseFact && baseFact.concept === input.concept
        ? baseFact.q
        : {}
    const mergedQ: Record<string, unknown> = { ...baseQ, ...incomingQ }
    for (const key of clearQ) delete mergedQ[key]

    const conceptName = input.conceptName !== undefined
      ? input.conceptName
      : existing && existing.write.concept === input.concept
        ? existing.write.conceptName
        : baseFact && baseFact.concept === input.concept
          ? baseFact.conceptName
          : undefined

    const subject = input.subject ?? existing?.write.subject ?? baseFact?.subject ?? this.#defaultSubject
    const currentSource = {
      kind: 'patient' as const,
      sessionId: this.#sessionId,
      turn: this.#turn,
      quote: input.quote,
    }
    const candidatePayload = {
      ...(targetFactId !== undefined && { factId: targetFactId }),
      subject,
      concept: input.concept,
      ...(conceptName !== undefined && { conceptName }),
      status: input.status,
      ...(input.unknownReason !== undefined && { unknownReason: input.unknownReason }),
      q: mergedQ,
      time: input.time,
      sources: [...(baseFact?.sources ?? []), currentSource],
    }

    const parsed = visitFactWriteSchema.shape.changes.element.safeParse(candidatePayload)
    if (!parsed.success) {
      const message = parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')
      return { ok: false, code: 'INVALID_FACT', message }
    }

    if (baseFact && sameFactContent(baseFact, parsed.data)) {
      if (existing) {
        this.#candidates.delete(existing.candidateId)
        this.#candidateIdByFactId.delete(baseFact.factId)
      }
      return { ok: true, action: 'unchanged', targetFactId: baseFact.factId }
    }

    if (!existing && this.#candidates.size >= MAX_ITEMS) {
      return { ok: false, code: 'LIMIT_EXCEEDED', message: '单轮候选事实已达上限' }
    }

    const candidateId = existing?.candidateId ?? randomUUID()
    const entry: StagedCandidateEntry = { candidateId, write: parsed.data }
    this.#candidates.set(candidateId, entry)
    if (targetFactId !== undefined) this.#candidateIdByFactId.set(targetFactId, candidateId)

    return {
      ok: true,
      action: existing ? 'updated' : 'staged',
      candidateId,
      ...(targetFactId !== undefined && { targetFactId }),
    }
  }

  stageClue(input: StageCandidateClueInput): CandidateToolReceipt {
    const title = input.title.trim()
    if (!title || title.length > 4000) {
      return { ok: false, code: 'INVALID_CLUE', message: '资料线索标题无效' }
    }
    if (!hasPatientQuote(this.#text, input.quote)) {
      return { ok: false, code: 'INVALID_QUOTE', message: '引文不属于当前轮患者原话' }
    }
    const existing = [...this.#baseClues, ...this.#stagedClues].find(item => item.title.trim() === title)
    if (existing) {
      return { ok: true, action: 'unchanged', ...(existing.clueId !== undefined && { clueId: existing.clueId }) }
    }
    if (this.#baseClues.length + this.#stagedClues.length >= MAX_ITEMS) {
      return { ok: false, code: 'LIMIT_EXCEEDED', message: '资料线索已达上限' }
    }
    const clueId = randomUUID()
    this.#stagedClues.push({
      clueId,
      title,
      status: 'not-uploaded',
      source: {
        kind: 'patient',
        sessionId: this.#sessionId,
        turn: this.#turn,
        quote: input.quote,
      },
    })
    return { ok: true, action: 'staged', clueId }
  }

  removeCandidate(candidateId: string): CandidateToolReceipt {
    const existing = this.#candidates.get(candidateId)
    if (!existing) {
      return { ok: false, code: 'CANDIDATE_NOT_FOUND', message: '候选事实不存在' }
    }
    this.#candidates.delete(candidateId)
    if (existing.write.factId !== undefined) {
      this.#candidateIdByFactId.delete(existing.write.factId)
    }
    return { ok: true, action: 'removed', candidateId }
  }

  snapshot(): CandidateWorkspaceSnapshot {
    const nextVersion = this.#expectedFactsVersion + 1
    const previewUpdates: VisitFact[] = [...this.#candidates.values()].map(({ candidateId, write }) => {
      const base = write.factId !== undefined ? this.#baseFactsById.get(write.factId) : undefined
      const revisions = base
        ? [...base.revisions, { previousVersion: base.version, version: nextVersion, source: write.sources.at(-1)! }]
        : []
      return {
        ...write,
        factId: base?.factId ?? candidateId,
        version: nextVersion,
        revisions,
      }
    })
    return {
      expectedFactsVersion: this.#expectedFactsVersion,
      candidates: structuredClone([...this.#candidates.values()]),
      clues: structuredClone([...this.#baseClues, ...this.#stagedClues]),
      previewFacts: structuredClone(latestVisitFacts([...this.#baseFacts, ...previewUpdates])),
    }
  }

  buildCommitWrite(): VisitFactWrite | undefined {
    if (this.#candidates.size === 0 && this.#stagedClues.length === 0) return undefined
    return visitFactWriteSchema.parse({
      expectedVersion: this.#expectedFactsVersion,
      changes: [...this.#candidates.values()].map(entry => entry.write),
      ...(this.#stagedClues.length > 0 && { clues: [...this.#baseClues, ...this.#stagedClues] }),
    })
  }
}
