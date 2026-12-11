import type { ConceptVocabulary } from '@clinmesh/contracts/concept-vocabulary'
import {
  ASCII_TERM_ONLY_RE,
  matchesAsciiWordBoundaryTerm,
  type EffectiveDiseasePack,
} from '@clinmesh/contracts/disease-pack'
import type { DiseasePackTriggerCandidate } from '@clinmesh/contracts/disease-pack-declarations'
import { resolveCanonicalItemCode } from '@clinmesh/core/clinical-fact-ledger'
import { getConceptAncestors } from '@clinmesh/core/concept-vocabulary'
import { collectApprovedExactTargets } from '@clinmesh/core/disease-pack'

type Basis = DiseasePackTriggerCandidate['basis'][number]
interface Posting { readonly entry: number; readonly triggerId: string; readonly matchedCode: string }
export interface CandidateIndexEntry {
  readonly effective: EffectiveDiseasePack
  readonly vocabulary: ConceptVocabulary
  readonly packVocabulary: ConceptVocabulary | undefined
}

function equivalents(code: string, vocabulary: ConceptVocabulary | undefined): Set<string> {
  const codes = new Set([code])
  let changed = true
  while (changed) {
    changed = false
    for (const mapping of vocabulary?.mappings ?? []) {
      if (codes.has(mapping.sourceCode) && !codes.has(mapping.targetConceptCode)) {
        codes.add(mapping.targetConceptCode)
        changed = true
      }
      if (codes.has(mapping.targetConceptCode) && !codes.has(mapping.sourceCode)) {
        codes.add(mapping.sourceCode)
        changed = true
      }
    }
  }
  return codes
}

export function expandEligibleExactMappings(vocabulary: ConceptVocabulary): ConceptVocabulary {
  const mappings: ConceptVocabulary['mappings'] = []
  const visited = new Set<string>()
  for (const mapping of vocabulary.mappings) {
    if (visited.has(mapping.sourceCode)) continue
    const codes = equivalents(mapping.sourceCode, vocabulary)
    for (const sourceCode of codes) {
      visited.add(sourceCode)
      for (const targetConceptCode of codes) {
        if (sourceCode === targetConceptCode) continue
        mappings.push({ ...mapping, id: `candidate-exact-${mappings.length}`, sourceCode, sourceDisplay: sourceCode, targetConceptCode })
      }
    }
  }
  return { ...vocabulary, mappings }
}

function factConceptCodes(code: string, vocabulary: ConceptVocabulary): ReadonlySet<string> {
  const codes = new Set([resolveCanonicalItemCode(code)])
  for (const equivalent of equivalents(code, vocabulary)) {
    codes.add(equivalent)
    for (const ancestor of getConceptAncestors(equivalent, vocabulary)) codes.add(ancestor)
  }
  return codes
}

function textMatchesTerm(rawText: string, term: string): boolean {
  if (term.trim().length < 2) return false
  if (ASCII_TERM_ONLY_RE.test(term)) return matchesAsciiWordBoundaryTerm(rawText, term)
  return rawText.includes(term.toLowerCase())
    || rawText.replace(/\s+/g, '').includes(term.toLowerCase().replace(/\s+/g, ''))
}

export class DiseasePackCandidateIndex {
  readonly #exact = new Map<string, Posting[]>()
  readonly #prefix = new Map<string, Posting[]>()
  readonly #terms = new Map<string, Array<Posting & { readonly inputCode: string }>>()
  readonly entries: readonly CandidateIndexEntry[]

  constructor(entries: readonly CandidateIndexEntry[]) {
    this.entries = entries
    const add = (map: Map<string, Posting[]>, key: string, posting: Posting) => {
      const values = map.get(key) ?? []
      if (!values.some(value => value.entry === posting.entry && value.triggerId === posting.triggerId && value.matchedCode === posting.matchedCode)) values.push(posting)
      map.set(key, values)
    }
    entries.forEach(({ effective, vocabulary, packVocabulary }, entry) => {
      const anchors: Array<{ prefix?: string; codes: ReadonlySet<string>; posting: Posting }> = []
      for (const trigger of effective.pack.triggers) {
        for (const anchor of trigger.anchors ?? []) {
          for (const code of anchor.conceptCodes ?? []) anchors.push({ codes: collectApprovedExactTargets([code], vocabulary, undefined), posting: { entry, matchedCode: code, triggerId: trigger.id } })
          for (const code of anchor.codePrefixes ?? []) anchors.push({ prefix: code, codes: new Set(), posting: { entry, matchedCode: code, triggerId: trigger.id } })
        }
      }
      for (const anchor of anchors) {
        if (anchor.prefix !== undefined) add(this.#prefix, anchor.prefix, anchor.posting)
        else for (const code of anchor.codes) add(this.#exact, code, anchor.posting)
      }
      const matching = (codes: ReadonlySet<string>) => anchors.filter(anchor => [...codes].some(code => anchor.prefix === undefined ? anchor.codes.has(code) : code.startsWith(anchor.prefix)))
      const inputCodes = new Set([
        ...vocabulary.nodes.map(node => node.code),
        ...vocabulary.mappings.flatMap(mapping => [mapping.sourceCode, mapping.targetConceptCode]),
        ...anchors.flatMap(anchor => [...anchor.codes]),
      ])
      for (const code of inputCodes) {
        for (const anchor of matching(factConceptCodes(code, vocabulary))) add(this.#exact, code, anchor.posting)
      }
      for (const node of packVocabulary?.nodes ?? []) {
        for (const anchor of matching(factConceptCodes(node.code, vocabulary))) {
          for (const term of node.synonyms) {
            const postings = this.#terms.get(term) ?? []
            postings.push({ ...anchor.posting, inputCode: node.code })
            this.#terms.set(term, postings)
          }
        }
      }
    })
  }

  recall(codes: readonly { readonly code: string; readonly factId?: string }[], complaint: string): ReadonlyMap<number, readonly Basis[]> {
    const matches = new Map<number, Basis[]>()
    const add = (posting: Posting, basis: Omit<Basis, 'triggerId' | 'matchedCode'>) => {
      const values = matches.get(posting.entry) ?? []
      const value: Basis = { ...basis, matchedCode: posting.matchedCode, triggerId: posting.triggerId }
      if (!values.some(existing => JSON.stringify(existing) === JSON.stringify(value))) values.push(value)
      matches.set(posting.entry, values)
    }
    for (const { code, factId } of codes) {
      const basis = { kind: factId === undefined ? 'concept-code' as const : 'fact' as const, inputCode: code, ...(factId === undefined ? {} : { factId }) }
      for (const lookupCode of new Set([code, resolveCanonicalItemCode(code)])) {
        for (const posting of this.#exact.get(lookupCode) ?? []) add(posting, basis)
        for (let length = 1; length <= lookupCode.length; length += 1) {
          for (const posting of this.#prefix.get(lookupCode.slice(0, length)) ?? []) add(posting, basis)
        }
      }
    }
    const text = complaint.trim().toLowerCase()
    if (text.length > 0) {
      for (const [term, postings] of this.#terms) {
        if (!textMatchesTerm(text, term)) continue
        for (const posting of postings) add(posting, { kind: 'chief-complaint', inputCode: posting.inputCode, term })
      }
    }
    return matches
  }
}
