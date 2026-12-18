import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { latestVisitFacts, visitFactsSchema, visitFactWriteSchema } from '@clinmesh/contracts/visit-facts'
import { CommandConflictError, type UnitOfWork } from '../../../kernel/index.ts'
import { InvalidVisitFactSource, type VisitFactsPort } from '../ports.ts'
import { PatientDocumentStore } from './patient-document-store.ts'

export { InvalidVisitFactSource }


export const documentClueUrl = 'https://clinmesh.local/fhir/StructureDefinition/previsit-clue'
const extension = z.object({ url: z.string(), valueString: z.string().optional() })
export function documentClue(resource: unknown) {
  const entries = z.object({ extension: z.array(extension) }).safeParse(resource).data?.extension
  return entries?.find(item => item.url === documentClueUrl)?.valueString
}

export function createVisitFactsPort({ database, fhir }: UnitOfWork): VisitFactsPort {
  const { driver } = database
  const read: VisitFactsPort['read'] = (actor, scope, version) => {
    const row = driver.prepare(`SELECT snapshot_json FROM visit_fact_snapshot
      WHERE workspace_id=? AND epoch=? AND patient_id=? AND visit_id=? AND (? IS NULL OR version=?)
      ORDER BY version DESC LIMIT 1`).get(actor.workspaceId, actor.epoch, scope.patientId, scope.visitId, version ?? null, version ?? null)
    if (!row) return version ? undefined : { version: 0, facts: [], clues: [] }
    return visitFactsSchema.parse(JSON.parse(z.object({ snapshot_json: z.string() }).parse(row).snapshot_json))
  }
  return {
    read,
    pendingClues(actor, scope, clues) {
      if (!clues.length) return clues
      const rows = new PatientDocumentStore(database).list({ ...actor, patientId: scope.patientId }, scope.visitId)
      const replaced = new Set(rows.map(row => row.supplements))
      const linked = new Set(rows.filter(row => row.version === 1 && row.expires_at > Date.now() && !replaced.has(row.document_id))
        .map(row => documentClue(fhir.forModule('clinical-evidence').tryRead(actor, 'DocumentReference', row.document_id))))
      return clues.filter(item => !item.clueId || !linked.has(item.clueId))
    },
    writeInCurrentTransaction(actor, scope, input, resolveSource) {
      if (!driver.inTransaction) throw new Error('就诊事实须在命令事务内写入')
      const { changes, expectedVersion, clues } = visitFactWriteSchema.parse(input)
      const current = read(actor, scope)!
      if (current.version !== expectedVersion) throw new CommandConflictError('就诊事实已更新')
      const version = current.version + 1
      const sources = [...changes.flatMap(change => change.sources), ...(clues ?? []).map(clue => clue.source)]
      const originals = new Map<string, string>()
      for (const { quote, ...locator } of sources) {
        const key = JSON.stringify(locator)
        const original = originals.get(key) ?? resolveSource(locator)
        if (!original || !original.includes(quote)) throw new InvalidVisitFactSource()
        originals.set(key, original)
      }
      const previous = new Map(current.facts.map(item => [item.factId, item]))
      const updates = changes.map(change => {
        if (!change.factId) return { ...change, factId: randomUUID(), version, revisions: [] }
        const old = previous.get(change.factId)
        if (!old) throw new CommandConflictError('更正目标不存在或重复')
        previous.delete(change.factId)
        const revision = { previousVersion: old.version, version, source: change.sources.at(-1)! }
        return { ...change, factId: old.factId, version, revisions: [...old.revisions, revision] }
      })
      const facts = latestVisitFacts([...current.facts, ...updates])
      const next = visitFactsSchema.parse({ version, facts, clues: clues ?? current.clues })
      driver.prepare(`INSERT INTO visit_fact_snapshot (workspace_id, epoch, patient_id, visit_id, version, snapshot_json)
        VALUES (?, ?, ?, ?, ?, ?)`).run(actor.workspaceId, actor.epoch, scope.patientId, scope.visitId, version, JSON.stringify(next))
      return next
    },
  }
}
