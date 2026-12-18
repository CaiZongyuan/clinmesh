import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import { adviceInvestigationRow, type OutpatientAdviceCandidate } from '@clinmesh/contracts/clinical-prompt-cards'
import type { ProposeGroupDraftInput } from '@clinmesh/contracts/clinical-proposal'
import type { AdviceProposalPort } from '../ports.ts'
import type { ClinicalCatalog } from '@clinmesh/contracts/his'
import type { EvaluatedPackForPromptBuild, OrderCatalogLookupResult } from '@clinmesh/core/clinical-prompt-cards'
import type { ActorContext } from '../../../kernel/index.ts'
import { BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID } from '../../identity/ports.ts'

function digest(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
}

// Only the display catalog crosses the model boundary. Row values and paths stay server-side.
export function buildAdviceCandidates(
  pack: EvaluatedPackForPromptBuild,
  diagnoses: ClinicalCatalog['diagnoses'],
  lookup: (codes: readonly string[]) => OrderCatalogLookupResult,
) {
  const { manifest, orderSets, ruleOutChecklist } = pack.effective.pack
  const candidates: OutpatientAdviceCandidate[] = []
  const proposals = new Map<string, ProposeGroupDraftInput>()
  function add(id: string, kind: OutpatientAdviceCandidate['kind'], label: string, group: ProposeGroupDraftInput) {
    if (proposals.has(id)) return
    candidates.push({ id, kind, label, source: `${manifest.id}@${manifest.version}#${id}` })
    proposals.set(id, group)
  }

  const prefixes = manifest.applicability?.autoActivateOn.confirmedDiagnosisCodePrefixes ?? []
  for (const diagnosis of diagnoses) {
    const prefix = prefixes.find(code => diagnosis.code.startsWith(code))
    if (!prefix) continue
    const id = `manifest/applicability/autoActivateOn/confirmedDiagnosisCodePrefixes/${prefix}/${diagnosis.code}`
    const rowId = digest(manifest.id, id)
    add(id, 'differential', `${diagnosis.nameZh}（${diagnosis.code}，待核实）`, {
      groupKind: 'diagnosis-set',
      entries: [{
        operation: 'list-add', rowId, fieldPath: `diagnosis.items[${rowId}]`, sourceReferences: [],
        value: { rowId, catalogItemId: diagnosis.id, role: 'secondary', verificationStatus: 'unconfirmed' },
      }],
    })
  }
  for (const set of orderSets ?? []) {
    if (!set.scopes.includes('outpatient') || set.unlockCondition) continue
    for (const item of set.items) {
      if (item.unlockCondition || !item.scopes?.includes('outpatient')) continue
      const options: NonNullable<OutpatientAdviceCandidate['options']> = []
      for (const [index, option] of (item.options ?? []).entries()) {
        if (option.kind !== 'examination' && option.kind !== 'laboratory') continue
        const code = option.kind === 'examination' ? option.examCode : option.referenceCode
        const match = lookup([code])
        if (!('catalogItemId' in match) || match.catalogItemKind !== option.kind) continue
        const optionId = 'O' + (index + 1)
        if (option.kind === 'examination') {
          options.push({ optionId, code, kind: option.kind, serviceId: match.reviewedService?.id ?? match.catalogItemId, indication: option.indication })
        } else if (match.allowedIndicationCodes?.length) {
          options.push({ optionId, code, kind: option.kind, catalogItemId: match.catalogItemId, allowedIndicationCodes: [...match.allowedIndicationCodes] })
        }
      }
      const id = `orderSets/${set.id}/${item.key}`
      if (options.length && !candidates.some(entry => entry.id === id)) candidates.push({
        id, kind: 'investigation', label: item.titleZh, options, rowId: digest(manifest.id, id),
        source: `${manifest.id}@${manifest.version}#${id}`,
      })
    }
  }
  for (const rule of ruleOutChecklist ?? []) {
    add(`ruleOutChecklist/${rule.id}`, 'management', rule.actionHintZh, {
      groupKind: 'clinical-note',
      entries: [{ operation: 'set', fieldPath: 'clinicalNote.disposition', value: rule.actionHintZh, sourceReferences: [] }],
    })
  }
  return { candidates, proposals }
}

function investigationProposal(item: OutpatientAdviceCandidate): ProposeGroupDraftInput | undefined {
  const row = adviceInvestigationRow(item)
  if (!row) return
  const { rowId } = row.value
  return {
    groupKind: 'investigation-batch', investigationKind: row.kind,
    entries: [{ operation: 'list-add', rowId, fieldPath: `investigation.items[${rowId}]`, value: row.value, sourceReferences: [] }],
  }
}

export function proposeAdviceCandidates(input: {
  context: ActorContext
  caseId: string
  proposal: AdviceProposalPort
  catalog: ReturnType<typeof buildAdviceCandidates> | undefined
  selected: readonly OutpatientAdviceCandidate[]
  previous: readonly OutpatientAdviceCandidate[]
  ignoredCandidateSources: string[]
  watermark: string
}): OutpatientAdviceCandidate[] {
  const { context, caseId, proposal, catalog, selected, previous, watermark } = input
  if (!previous.length && !selected.length) return []
  const subject = { subjectKind: 'outpatient' as const, subjectId: caseId }
  const { changeset } = proposal.readChangeset(context, subject)
  const turnId = `advice-${digest(caseId, watermark)}`
  const drafts = changeset?.groups.flatMap(group => group.agentDrafts) ?? []
  const currentIds = new Set(drafts.map(draft => draft.draftId))
  // A previously offered draft that left the changeset was handled by the clinician.
  // Carry this decision across refreshes, including revisions with no active pack.
  for (const item of previous) {
    if (item.draftId && !currentIds.has(item.draftId) && !input.ignoredCandidateSources.includes(item.source)) {
      input.ignoredCandidateSources.push(item.source)
    }
  }
  const active = previous.filter(item => !item.draftId || currentIds.has(item.draftId))
  const requested = selected.filter(item => !input.ignoredCandidateSources.includes(item.source))
  if (active.length === requested.length && requested.every((item, index) => {
    const prior = active[index]
    return prior?.source === item.source && prior.label === item.label && prior.quote === item.quote
      && prior.optionId === item.optionId && prior.indicationCode === item.indicationCode
      && isDeepStrictEqual(prior.options, item.options)
      && (!prior.draftId || drafts.some(draft => draft.draftId === prior.draftId && !draft.stale))
  })) return active

  const draftIds = active.flatMap(item => item.draftId && currentIds.has(item.draftId) ? [item.draftId] : [])
  let expectedRev = changeset?.rev ?? 0
  if (draftIds.length) {
    expectedRev = proposal.dismiss({
      context, idempotencyKey: `${turnId}-withdraw-${expectedRev}`,
      body: { ...subject, expectedRev, mode: 'entries', draftIds },
    }).data.changeset.rev
  }
  const groups = new Map<string, ProposeGroupDraftInput>()
  const pending: OutpatientAdviceCandidate[] = []
  for (const item of requested) {
    const group = item.options ? investigationProposal(item) : catalog?.proposals.get(item.id)
    if (item.options && !group) pending.push(item)
    const entry = group?.entries[0]
    if (!entry || !group) continue
    const key = group.investigationKind ?? group.groupKind
    if (group.groupKind === 'clinical-note' && groups.has(key)) continue
    const draftId = `advice-${digest(turnId, item.source)}`
    const rationale = [item.source, item.quote].filter(Boolean).join(' · ').slice(0, 600)
    const entries = [...(groups.get(key)?.entries ?? []), { ...entry, draftId, rationale }]
    groups.set(key, { ...group, entries })
    pending.push({ ...item, draftId, ...(entry.rowId ? { rowId: entry.rowId } : {}) })
  }
  if (!groups.size) return pending
  const { data } = proposal.propose({
    context: { ...context, actorKind: 'agent', actorId: BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID, delegatingActorId: context.actorId },
    idempotencyKey: `${turnId}-propose-${expectedRev}`,
    body: { ...subject, turnId, expectedRev, proposals: [...groups.values()] },
  })
  return pending.map(item => {
    if (!item.draftId) return item
    const group = data.changeset.groups.find(group => group.agentDrafts.some(draft => draft.draftId === item.draftId))
    if (!group) throw new Error('诊疗建议未进入待签批变更')
    return { ...item, groupId: group.groupId }
  })
}
