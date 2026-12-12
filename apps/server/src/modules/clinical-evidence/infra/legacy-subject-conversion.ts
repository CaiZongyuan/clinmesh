import { createHash } from 'node:crypto'
import { subjectPackBindingSchema } from '@clinmesh/contracts/patient-pack-binding'
import { z } from 'zod'
import { AuditQuery, WorkspaceRepository, type ClinMeshDatabase, type RepositoryContext } from '../../../kernel/index.ts'
import { hasHistoricalWorkspaceActor } from '../../identity/index.ts'
import { DiseasePackRuntimeError } from '../domain/errors.ts'
import { PatientPackBindingRepository } from './patient-pack-binding-repository.ts'

const marker = 'clinical-evidence.subject-conversion.v1'
const text = z.string().min(1)
const timestamp = z.iso.datetime({ offset: true })
const keySchema = z.strictObject({ workspace_id: text, epoch: text, subject_kind: z.enum(['outpatient', 'inpatient']), subject_id: text, pack_id: text })
const overrideSchema = keySchema.extend({ override_mode: z.enum(['enabled', 'disabled']), note: z.string().max(500).nullable(),
  updated_by_actor_id: text, updated_at: timestamp, version: z.number().int().positive() })
const exitSchema = keySchema.extend({ status: z.enum(['exited', 're-enabled']), exit_criterion_id: text, exit_reason_zh: text,
  matched_fact_ids_json: text, audit_id: text, exit_summary_delivered: z.union([z.literal(0), z.literal(1)]), exited_at: timestamp,
  re_enabled_at: timestamp.nullable(), re_enabled_by_actor_id: text.nullable() })
const receiptSchema = z.object({ auditId: text, effects: z.array(z.object({ reference: text, versionId: text })),
  data: z.object({ packId: text, version: text, manualOverride: z.enum(['enabled', 'disabled']).nullable(), manualOverrideVersion: z.number().int().nonnegative() }) })
type Key = z.infer<typeof keySchema>
type Sources = { override: z.infer<typeof overrideSchema> | undefined; exit: z.infer<typeof exitSchema> | undefined }
type Evidence = {
  patient(scope: RepositoryContext, kind: Key['subject_kind'], id: string): string | undefined
  snapshots(scope: RepositoryContext, kind: Key['subject_kind'], id: string, packId: string): readonly { version: string; asOf: string }[]
  artifactHash(packId: string, version: string): string
}

function convert(database: ClinMeshDatabase, evidence: Evidence, key: Key, { override, exit }: Sources) {
  const { workspace_id: workspaceId, epoch, subject_kind: subjectKind, subject_id: subjectId, pack_id: packId } = key
  const scope = { workspaceId, epoch }
  const patientId = evidence.patient(scope, subjectKind, subjectId)
  if (!patientId) throw new Error('主体或患者不存在')
  const repository = new PatientPackBindingRepository(database)
  const prior = repository.listSubject(scope, { subjectKind, subjectId }).find(row => row.packId === packId)
  const audit = new AuditQuery(database)
  const exitAudit = exit && audit.verifiedRead(scope, exit.audit_id, 'disease-pack.exit', {
    exitCriterionId: exit.exit_criterion_id, exitReasonZh: exit.exit_reason_zh, packId, subjectId, subjectKind,
  })
  const exitActor = exitAudit?.actorId
  if (exit && !exitAudit) throw new Error('退出审计无法核验')
  if (exit && (exit.status === 're-enabled'
    ? !exit.re_enabled_at || !exit.re_enabled_by_actor_id || Date.parse(exit.re_enabled_at) < Date.parse(exit.exited_at)
    : exit.re_enabled_at !== null || exit.re_enabled_by_actor_id !== null)) throw new Error('重新启用出处冲突')
  if (exit?.re_enabled_at && override && Date.parse(override.updated_at) < Date.parse(exit.re_enabled_at)) throw new Error('开关早于重新启用记录')
  const matchedFactIds = exit ? z.array(text).parse(JSON.parse(exit.matched_fact_ids_json)) : []
  for (const actor of [override?.updated_by_actor_id, exitActor, exit?.re_enabled_by_actor_id]) {
    if (actor && !hasHistoricalWorkspaceActor(database, workspaceId, actor)) throw new Error('原署名无法核验')
  }
  const reference = `DiseasePackActivation/${subjectKind}:${subjectId}:${packId}`
  const operation = subjectKind === 'outpatient' ? 'doctor.case.disease-packs.toggle' : 'inpatient.disease-packs.toggle'
  const receipts = audit.completedReceiptsForEffect(scope, operation, reference).map(({ response, ...source }) => {
    const { data, effects, auditId: responseAudit } = receiptSchema.parse(response)
    if (responseAudit !== source.auditId || data.packId !== packId || !effects.some(effect => effect.reference === reference && effect.versionId === String(data.manualOverrideVersion))) throw new Error('回执出处冲突')
    return { ...source, ...data }
  })
  const latest = receipts.at(-1)
  if (override && latest && (latest.actorId !== override.updated_by_actor_id || latest.manualOverride !== override.override_mode
    || latest.manualOverrideVersion !== override.version || Date.parse(latest.asOf) !== Date.parse(override.updated_at))) throw new Error('开关与末次主体回执冲突')
  const afterExit = exitAudit && receipts.filter(row => row.sequence > exitAudit.sequence)
  if (afterExit?.some(row => row.manualOverride === null)) throw new Error('自动开关与旧退出记录冲突')
  const reactivation = afterExit?.find(row => row.manualOverride === 'enabled')
  if (exit?.status === 're-enabled' && (!reactivation || reactivation.actorId !== exit.re_enabled_by_actor_id
    || Date.parse(reactivation.asOf) !== Date.parse(exit.re_enabled_at!))) throw new Error('重新启用署名或时间与回执冲突')
  const snapshots = evidence.snapshots(scope, subjectKind, subjectId, packId)
  const operationAt = override?.updated_at ?? exit?.re_enabled_at ?? exit!.exited_at
  const versions = new Set(snapshots.filter(row => Date.parse(row.asOf) === Date.parse(operationAt)).map(row => row.version))
  const decision = override ? latest : exit?.status === 're-enabled' ? reactivation : undefined
  if (decision) versions.add(decision.version)
  if (versions.size !== 1) throw new Error('缺少唯一可证明的主体版本')
  const packVersion = [...versions][0]!
  const contentHash = evidence.artifactHash(packId, packVersion)
  if (!database.driver.prepare('SELECT 1 FROM disease_pack_version WHERE workspace_id=? AND pack_id=? AND pack_version=? AND content_hash=?')
    .get(workspaceId, packId, packVersion, contentHash)) throw new Error('缺少匹配历史制品')
  const provenance = JSON.stringify({ override, exit, exitActor, packVersion, contentHash, receipts, snapshots })
  const updatedAt = new Date(Math.max(...[override?.updated_at, exit?.exited_at, exit?.re_enabled_at].flatMap(value => value ? [Date.parse(value)] : []))).toISOString()
  if (prior) {
    if (prior.patientId !== patientId || prior.sourceKind !== 'clinician-confirm' || Date.parse(prior.updatedAt) < Date.parse(updatedAt) || prior.revision <= (override?.version ?? 0)) throw new Error('既有主体结果与旧来源冲突')
    const result = database.driver.prepare(`UPDATE patient_pack_binding SET legacy_provenance_json=?, revision=revision+1
      WHERE workspace_id=? AND epoch=? AND binding_id=? AND legacy_provenance_json IS NULL`).run(provenance, workspaceId, epoch, prior.bindingId)
    if (result.changes !== 1) throw new Error('已有旧来源')
    return
  }
  const actor = override?.updated_by_actor_id ?? exit?.re_enabled_by_actor_id ?? exitActor
  const adopted = override ? override.override_mode === 'enabled' : exit?.status === 're-enabled'
  const binding = subjectPackBindingSchema.parse({ bindingKind: 'subject', bindingId: createHash('sha256').update(JSON.stringify(key)).digest('hex'),
    patientId, subjectKind, subjectId, packId, packVersion, status: adopted ? 'adopted' : 'disabled', sourceKind: 'legacy-subject',
    evidence: [{ kind: 'legacy-subject', note: override?.note ?? null, reason: override?.note || exit?.exit_reason_zh || `原手工开关：${override?.override_mode}`,
      auditId: exit?.audit_id ?? latest?.auditId ?? null, matchedFactIds }], decisionChoices: {}, revision: override?.version ?? 1,
    createdByActorId: actor, updatedByActorId: actor, createdAt: updatedAt, updatedAt })
  repository.saveSubject(scope, binding, provenance)
}

export function convertLegacySubjects(database: ClinMeshDatabase, evidence: Evidence) {
  const workspaces = new WorkspaceRepository(database)
  let subject = ''
  try {
    database.driver.transaction(() => {
      const completed = workspaces.readRuntimeMetadata(marker)
      const tables = database.driver.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('disease_pack_activation_override','disease_pack_exit_state')").all()
      if (completed !== undefined && tables.length === 0) {
        z.strictObject({ version: z.literal(1), subjects: z.number().int().nonnegative() }).parse(JSON.parse(completed))
        return
      }
      if (completed !== undefined || tables.length !== 2) throw new Error('完成标记与来源表不一致')
      const keys = database.driver.prepare(`SELECT workspace_id,epoch,subject_kind,subject_id,pack_id FROM disease_pack_activation_override
        UNION SELECT workspace_id,epoch,subject_kind,subject_id,pack_id FROM disease_pack_exit_state`).all().map(raw => keySchema.parse(raw))
      const override = database.driver.prepare('SELECT * FROM disease_pack_activation_override WHERE workspace_id=? AND epoch=? AND subject_kind=? AND subject_id=? AND pack_id=?')
      const exit = database.driver.prepare('SELECT * FROM disease_pack_exit_state WHERE workspace_id=? AND epoch=? AND subject_kind=? AND subject_id=? AND pack_id=?')
      const audit = new AuditQuery(database)
      const verified = new Set<string>()
      for (const key of keys) {
        subject = JSON.stringify(key)
        const epochKey = JSON.stringify([key.workspace_id, key.epoch])
        if (!verified.has(epochKey)) {
          const chain = audit.verifyChain({ workspaceId: key.workspace_id, epoch: key.epoch })
          if (!chain.ok) throw new Error(`原审计链无法核验：${chain.reason}`)
          verified.add(epochKey)
        }
        const args = [key.workspace_id, key.epoch, key.subject_kind, key.subject_id, key.pack_id]
        convert(database, evidence, key, { override: overrideSchema.optional().parse(override.get(...args)), exit: exitSchema.optional().parse(exit.get(...args)) })
      }
      database.driver.exec('DROP TABLE disease_pack_activation_override; DROP TABLE disease_pack_exit_state')
      workspaces.writeRuntimeMetadata(marker, JSON.stringify({ version: 1, subjects: keys.length }))
    }).immediate()
  } catch (error) {
    throw new DiseasePackRuntimeError('PACK_LEGACY_CONVERSION_FAILED', `旧主体转换失败，原来源保留 ${subject}：${error instanceof Error ? error.message : String(error)}`, 422)
  }
}
