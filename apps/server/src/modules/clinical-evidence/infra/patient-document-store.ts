import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { UnitOfWork } from '../../../kernel/index.ts'

export const digest = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
export const mediaTypeSchema = z.enum(['image/jpeg', 'application/pdf'])
const rowSchema = z.object({
  document_id: z.uuid(), object_id: z.uuid(), digest: z.hash('sha256'), size: z.int().positive(),
  verified_by: z.string().nullish(), supplement_owner: z.string().nullish(),
  media_type: mediaTypeSchema.or(z.literal('application/json')), uploaded_at: z.iso.datetime(), expires_at: z.int(),
  version: z.int().positive(), supplements: z.uuid().nullable(), registration_id: z.string(),
})
export type DocumentRow = z.infer<typeof rowSchema>
type Subject = { workspaceId: string; epoch: string; patientId: string }

export class PatientDocumentStore {
  readonly root: string

  constructor(private readonly database: UnitOfWork['database']) {
    const path = resolve(database.databasePath)
    this.root = path.startsWith(resolve(tmpdir()) + sep) ? join(dirname(path), 'patient-originals', digest(path))
      : join(homedir(), '.clinmesh', 'patient-originals', digest(path))
  }

  collect() {
    if (!existsSync(this.root)) return
    let failures = 0
    try {
      const find = this.database.driver.prepare('SELECT expires_at FROM patient_document WHERE object_id=?')
      for (const name of readdirSync(this.root)) {
        if (!z.uuid().safeParse(name).success) continue
        try {
          const row = z.object({ expires_at: z.int() }).optional().parse(find.get(name))
          const path = join(this.root, name)
          if ((row?.expires_at ?? statSync(path).mtimeMs + 300_000) <= Date.now()) rmSync(path, { force: true })
        } catch { failures++ }
      }
    } catch { failures++ }
    if (failures) console.warn('患者原件回收失败', { failures })
  }

  list(scope: Subject, registration?: string) {
    return rowSchema.array().parse(this.database.driver.prepare(`SELECT * FROM patient_document
      WHERE workspace_id=? AND epoch=? AND patient_id=? AND (? IS NULL OR registration_id=?)
      ORDER BY uploaded_at DESC, rowid DESC`).all(scope.workspaceId, scope.epoch, scope.patientId, registration ?? null, registration ?? null))
  }

  ownsUpload(sessionId: string, documentId: string) {
    return !!this.database.driver.prepare('SELECT 1 FROM patient_document WHERE session_id=? AND document_id=?').get(sessionId, documentId)
  }

  used(sessionId: string) {
    return z.object({ total: z.int() }).parse(this.database.driver.prepare(
      'SELECT coalesce(sum(size),0) AS total FROM patient_document WHERE session_id=?').get(sessionId)).total
  }

  save(scope: Subject & { sessionId: string; scopeId: string }, row: DocumentRow, bytes: Uint8Array) {
    mkdirSync(this.root, { recursive: true, mode: 0o700 })
    writeFileSync(join(this.root, row.object_id), bytes, { flag: 'wx', mode: 0o600, flush: true })
    this.database.driver.prepare(`INSERT INTO patient_document(workspace_id,epoch,patient_id,registration_id,
      session_id,document_id,object_id,digest,media_type,size,uploaded_at,expires_at,supplements)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(scope.workspaceId, scope.epoch, scope.patientId, scope.scopeId,
      scope.sessionId, row.document_id, row.object_id, row.digest, row.media_type, row.size, row.uploaded_at, row.expires_at, row.supplements)
  }

  original(row: DocumentRow) {
    if (row.expires_at <= Date.now()) return
    const bytes = readFileSync(join(this.root, row.object_id))
    if (bytes.length === row.size && digest(bytes) === row.digest) return bytes
  }

  requestSupplement(scope: Subject, row: DocumentRow, actorId: string) {
    const result = this.database.driver.prepare(`UPDATE patient_document SET supplement_owner=?
      WHERE workspace_id=? AND epoch=? AND patient_id=? AND document_id=? AND version=1 AND supplement_owner IS NULL`)
      .run(actorId, scope.workspaceId, scope.epoch, scope.patientId, row.document_id)
    if (result.changes !== 1) throw new Error('Document changed')
  }

  verify(scope: Subject, row: DocumentRow, actorId: string) {
    const result = this.database.driver.prepare(`UPDATE patient_document SET verified_by=?
      WHERE workspace_id=? AND epoch=? AND patient_id=? AND document_id=? AND version=1`)
      .run(actorId, scope.workspaceId, scope.epoch, scope.patientId, row.document_id)
    if (result.changes !== 1) throw new Error('Document changed')
  }

  archive(scope: Subject, row: DocumentRow) {
    const result = this.database.driver.prepare(`UPDATE patient_document SET version=version+1
      WHERE workspace_id=? AND epoch=? AND patient_id=? AND document_id=? AND version=1`)
      .run(scope.workspaceId, scope.epoch, scope.patientId, row.document_id)
    if (result.changes !== 1) throw new Error('Document changed')
  }

  remove(objectId: string) {
    try { rmSync(join(this.root, objectId), { force: true }) } catch { return }
  }
}
