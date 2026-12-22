import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { z } from 'zod'
import { recognitionSchema, type DocumentRecognition } from '@clinmesh/contracts/patient-channel'
import type { UnitOfWork } from '../../../kernel/index.ts'

export const digest = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
export const mediaTypeSchema = z.enum(['image/jpeg', 'application/pdf'])
const rowSchema = z.object({
  document_id: z.uuid(), object_id: z.uuid(), digest: z.hash('sha256'), size: z.int().positive(),
  verified_by: z.string().nullish(), supplement_owner: z.string().nullish(),
  media_type: mediaTypeSchema.or(z.literal('application/json')), uploaded_at: z.iso.datetime(), expires_at: z.int(),
  version: z.int().positive(), supplements: z.uuid().nullable(), registration_id: z.string(),
})
const storedRecognitionSchema = z.strictObject({
  workspaceId: z.string().min(1),
  epoch: z.string().min(1),
  documentId: z.uuid(),
  digest: z.hash('sha256'),
  version: z.literal(1),
  recognition: recognitionSchema,
})
export type DocumentRow = z.infer<typeof rowSchema>
type Subject = { workspaceId: string; epoch: string; patientId: string }

export class PatientDocumentStore {
  readonly root: string
  readonly recognitionRoot: string

  constructor(private readonly database: UnitOfWork['database']) {
    const path = resolve(database.databasePath)
    const baseDir = path.startsWith(resolve(tmpdir()) + sep) ? dirname(path) : join(homedir(), '.clinmesh')
    const key = digest(path)
    this.root = join(baseDir, 'patient-originals', key)
    this.recognitionRoot = join(baseDir, 'patient-document-recognitions', key)
  }

  private recognitionFile(scope: Pick<Subject, 'workspaceId' | 'epoch'>, documentId: string) {
    return join(this.recognitionRoot, `${digest(`${scope.workspaceId}\0${scope.epoch}\0${documentId}`)}.json`)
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
    if (existsSync(this.recognitionRoot)) {
      try {
        const findDoc = this.database.driver.prepare('SELECT version, expires_at FROM patient_document WHERE workspace_id=? AND epoch=? AND document_id=?')
        for (const name of readdirSync(this.recognitionRoot)) {
          if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
          const filePath = join(this.recognitionRoot, name)
          try {
            const parsed = storedRecognitionSchema.safeParse(JSON.parse(readFileSync(filePath, 'utf8')))
            if (!parsed.success) {
              rmSync(filePath, { force: true })
              continue
            }
            const doc = z.object({ version: z.int(), expires_at: z.int() }).optional().parse(
              findDoc.get(parsed.data.workspaceId, parsed.data.epoch, parsed.data.documentId),
            )
            if (!doc || doc.version !== 1 || doc.expires_at <= Date.now()) rmSync(filePath, { force: true })
          } catch { /* 清理过期识别摘要不影响原件回收告警格式 */ }
        }
      } catch { /* 忽略目录读取错误 */ }
    }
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
    this.removeRecognition(scope, row.document_id)
  }

  findEarlierDuplicate(
    scope: Subject,
    registrationId: string,
    contentDigest: string,
    options?: { excludeIds?: readonly string[]; beforeDocumentId?: string },
  ): DocumentRow | undefined {
    const exclude = new Set(options?.excludeIds ?? [])
    let beforeRowId: number | undefined
    if (options?.beforeDocumentId) {
      const target = z.object({ rowid: z.int() }).optional().parse(
        this.database.driver.prepare(`SELECT rowid FROM patient_document
          WHERE workspace_id=? AND epoch=? AND patient_id=? AND document_id=?`).get(
          scope.workspaceId, scope.epoch, scope.patientId, options.beforeDocumentId,
        ),
      )
      if (!target) return undefined
      beforeRowId = target.rowid
      exclude.add(options.beforeDocumentId)
    }
    const candidates = rowSchema.array().parse(this.database.driver.prepare(`SELECT d.* FROM patient_document d
      WHERE d.workspace_id=? AND d.epoch=? AND d.patient_id=? AND d.registration_id=?
        AND d.digest=? AND d.version=1 AND d.expires_at>?
        AND (? IS NULL OR d.rowid<?)
        AND NOT EXISTS (
          SELECT 1 FROM patient_document s
          WHERE s.workspace_id=d.workspace_id AND s.epoch=d.epoch AND s.supplements=d.document_id
        )
      ORDER BY d.rowid ASC`).all(
      scope.workspaceId, scope.epoch, scope.patientId, registrationId, contentDigest, Date.now(), beforeRowId ?? null, beforeRowId ?? null,
    ))
    return candidates.find(item => !exclude.has(item.document_id))
  }

  saveRecognition(scope: Pick<Subject, 'workspaceId' | 'epoch'>, row: DocumentRow, recognition: DocumentRecognition) {
    if (row.version !== 1) throw new Error('Document changed')
    const payload = storedRecognitionSchema.parse({
      workspaceId: scope.workspaceId,
      epoch: scope.epoch,
      documentId: row.document_id,
      digest: row.digest,
      version: 1,
      recognition,
    })
    mkdirSync(this.recognitionRoot, { recursive: true, mode: 0o700 })
    writeFileSync(this.recognitionFile(scope, row.document_id), JSON.stringify(payload), { mode: 0o600, flush: true })
  }

  readRecognition(scope: Pick<Subject, 'workspaceId' | 'epoch'>, row: DocumentRow): DocumentRecognition | undefined {
    if (row.version !== 1 || row.expires_at <= Date.now()) return undefined
    const filePath = this.recognitionFile(scope, row.document_id)
    if (!existsSync(filePath)) return undefined
    try {
      const parsed = storedRecognitionSchema.safeParse(JSON.parse(readFileSync(filePath, 'utf8')))
      if (!parsed.success) return undefined
      const data = parsed.data
      if (data.workspaceId !== scope.workspaceId || data.epoch !== scope.epoch || data.documentId !== row.document_id || data.digest !== row.digest) {
        return undefined
      }
      return data.recognition
    } catch {
      return undefined
    }
  }

  removeRecognition(scope: Pick<Subject, 'workspaceId' | 'epoch'>, documentId: string) {
    try { rmSync(this.recognitionFile(scope, documentId), { force: true }) } catch { return }
  }

  remove(objectId: string) {
    try { rmSync(join(this.root, objectId), { force: true }) } catch { return }
  }
}
