import { diseasePackRuntimeEntrySchema } from '@clinmesh/contracts/disease-pack'
import type { ActorContext, ClinMeshDatabase, CommandExecutor } from '../../src/kernel/index.ts'

const legacyData = diseasePackRuntimeEntrySchema.omit({ bindingStatus: true, degradation: true })

export function enableLegacyPack(database: ClinMeshDatabase, commands: CommandExecutor, context: ActorContext, input: {
  kind: 'outpatient' | 'inpatient'; id: string; key: string; expectedVersion: number; note?: string
}) {
  const { kind, id, key, expectedVersion, note } = input
  const packId = 'coronary-cad'
  const revision = expectedVersion + 1
  const subject = kind === 'outpatient' ? { caseId: id } : { admissionId: id }
  return commands.execute({ context, operation: kind === 'outpatient' ? 'doctor.case.disease-packs.toggle' : 'inpatient.disease-packs.toggle',
    input: { ...subject, packId, expectedVersion, overrideMode: 'enabled', ...(note === undefined ? {} : { note }) },
    expectedVersions: {}, idempotencyKey: key, dataSchema: legacyData }, () => {
    const now = commands.businessClock.tryNow(context)!
    const identity = [context.workspaceId, context.epoch, kind, id, packId]
    database.driver.prepare(`INSERT INTO disease_pack_activation_override VALUES (?,?,?,?,?,'enabled',?,?,?,?)`)
      .run(...identity, note ?? null, context.actorId, now, revision)
    database.driver.prepare(`UPDATE disease_pack_exit_state SET status='re-enabled',re_enabled_at=?,re_enabled_by_actor_id=?
      WHERE workspace_id=? AND epoch=? AND subject_kind=? AND subject_id=? AND pack_id=? AND status='exited'`).run(now, context.actorId, ...identity)
    return {
      effects: [{ kind: expectedVersion === 0 ? 'created' : 'updated', reference: `DiseasePackActivation/${kind}:${id}:${packId}`, versionId: String(revision) }],
      data: legacyData.parse({ packId, version: '2026-12-11.r1', activationReason: 'manual-enabled', activationStatus: 'active', allowedTools: [], currentStageId: null,
        forbiddenActions: [], localizations: {}, manualOverride: 'enabled', manualOverrideNote: note ?? null, manualOverrideVersion: revision,
        matchedInapplicableIds: [], matchedInapplicables: [], matchedTriggerIds: [], matchedTriggers: [], packType: 'full', readinessTasks: [],
        recognitionCard: null, specialty: 'cardiology', stages: [], status: 'active', titleEn: 'Synthetic CAD', titleZh: '合成冠心病' }),
    }
  })
}
