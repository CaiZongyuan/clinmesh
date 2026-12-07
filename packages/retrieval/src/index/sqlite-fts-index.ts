import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'
import type {
  RetrievalItemKind,
  RetrievalProviderId,
  RetrievalRetentionTier,
} from '@clinmesh/contracts/retrieval'
import type { PersistentCacheBackend } from '../cache.ts'
import type {
  SearchIndexDocument,
  SearchIndexHit,
  SearchIndexPort,
  SearchIndexQuery,
} from '../types.ts'

/**
 * Produces space-separated ASCII words plus CJK 2-gram and 3-gram tokens so SQLite FTS5
 * `unicode61` delivers high-recall Chinese + English medical full-text search with zero
 * native ICU/jieba extension dependencies.
 */
export function tokenizeBilingualForFts(raw: string): string {
  const normalized = raw.toLowerCase().normalize('NFKC')
  const runs = normalized.match(/\p{Script=Han}+|[a-z0-9]+(?:[-_./:][a-z0-9]+)*/gu) ?? []
  const tokens: string[] = []
  for (const run of runs) {
    if (/^\p{Script=Han}+$/u.test(run)) {
      if (run.length === 1) {
        tokens.push(run)
      } else {
        for (let i = 0; i <= run.length - 2; i += 1) {
          tokens.push(run.slice(i, i + 2))
        }
        if (run.length >= 3) {
          for (let i = 0; i <= run.length - 3; i += 1) {
            tokens.push(run.slice(i, i + 3))
          }
        }
      }
    } else if (run.length >= 1) {
      tokens.push(run)
      // Also split DOI/compound identifiers on punctuation for partial token lookup
      if (/[-_./:]/.test(run)) {
        for (const part of run.split(/[-_./:]+/)) {
          if (part.length >= 2) tokens.push(part)
        }
      }
    }
  }
  return tokens.join(' ')
}

export function buildFtsMatchExpression(rawQuery: string): string {
  const normalized = rawQuery.toLowerCase().normalize('NFKC').trim()
  if (normalized.length === 0) return ''
  const runs = normalized.match(/\p{Script=Han}+|[a-z0-9]+(?:[-_./:][a-z0-9]+)*/gu) ?? []
  const clauses: string[] = []

  for (const run of runs) {
    if (/^\p{Script=Han}+$/u.test(run)) {
      if (run.length === 1) {
        clauses.push(`"${run}"`)
      } else {
        const grams: string[] = []
        for (let i = 0; i <= run.length - 2; i += 1) {
          grams.push(`"${run.slice(i, i + 2)}"`)
        }
        if (grams.length > 0) {
          clauses.push(`(${grams.slice(0, 8).join(' OR ')})`)
        }
      }
    } else if (run.length >= 2) {
      const escaped = run.replace(/"/g, '""')
      clauses.push(`"${escaped}"*`)
    }
  }

  return clauses.slice(0, 12).join(' OR ')
}

function buildSnippet(doc: { title: string; abstract: string; bodyText: string }, rawQuery: string): string {
  const source = (doc.abstract || doc.bodyText || doc.title).trim()
  if (source.length === 0) return doc.title
  const lowerSource = source.toLowerCase()
  const terms = rawQuery
    .toLowerCase()
    .normalize('NFKC')
    .match(/\p{Script=Han}{2,}|[a-z0-9]{2,}/gu) ?? []
  let hitPos = -1
  for (const term of terms) {
    const idx = lowerSource.indexOf(term)
    if (idx !== -1 && (hitPos === -1 || idx < hitPos)) {
      hitPos = idx
    }
  }
  if (hitPos === -1) return source.slice(0, 220)
  const start = Math.max(0, hitPos - 60)
  const end = Math.min(source.length, hitPos + 180)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < source.length ? '…' : ''
  return `${prefix}${source.slice(start, end).replace(/\s+/g, ' ').trim()}${suffix}`
}

export interface SqliteFtsSearchIndexOptions {
  readonly dbPath: string
}

/**
 * Rebuildable standalone SQLite FTS5 search index + L2 result cache
 * (default file: `.data/clinmesh-retrieval.sqlite`, isolated from Operational HIS SQLite).
 */
export class SqliteFtsSearchIndex implements SearchIndexPort {
  readonly engineName = 'sqlite-fts5'
  readonly #db: Database.Database

  constructor(options: SqliteFtsSearchIndexOptions) {
    if (options.dbPath !== ':memory:') {
      mkdirSync(dirname(options.dbPath), { recursive: true })
    }
    this.#db = new Database(options.dbPath)
    this.#db.pragma('journal_mode = WAL')
    this.#db.pragma('synchronous = NORMAL')
    this.#db.pragma('busy_timeout = 5000')
    this.#initializeSchema()
  }

  #initializeSchema(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS retrieval_doc_meta (
        rowid_key INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        title TEXT NOT NULL,
        abstract TEXT NOT NULL DEFAULT '',
        body_text TEXT NOT NULL DEFAULT '',
        journal TEXT,
        jurisdiction TEXT NOT NULL DEFAULT 'Global',
        retention TEXT NOT NULL DEFAULT 'retained',
        retraction_status TEXT NOT NULL DEFAULT 'active',
        published_at TEXT,
        updated_at TEXT NOT NULL,
        UNIQUE (workspace_id, item_id)
      );

      CREATE INDEX IF NOT EXISTS idx_retrieval_doc_meta_filter
        ON retrieval_doc_meta (workspace_id, kind, provider_id, retention);

      CREATE VIRTUAL TABLE IF NOT EXISTS retrieval_fts USING fts5(
        title_tok,
        abstract_tok,
        body_tok,
        meta_tok,
        tokenize = 'unicode61 remove_diacritics 2'
      );

      CREATE TABLE IF NOT EXISTS retrieval_result_cache (
        cache_key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_retrieval_result_cache_exp
        ON retrieval_result_cache (expires_at_ms);
    `)
  }

  upsert(doc: SearchIndexDocument): void {
    this.upsertBatch([doc])
  }

  upsertBatch(docs: readonly SearchIndexDocument[]): void {
    if (docs.length === 0) return

    const findExisting = this.#db.prepare(
      'SELECT rowid_key FROM retrieval_doc_meta WHERE workspace_id = ? AND item_id = ?',
    )
    const deleteFts = this.#db.prepare('DELETE FROM retrieval_fts WHERE rowid = ?')
    const deleteMeta = this.#db.prepare('DELETE FROM retrieval_doc_meta WHERE rowid_key = ?')
    const insertMeta = this.#db.prepare(`
      INSERT INTO retrieval_doc_meta (
        workspace_id, item_id, kind, provider_id, title, abstract, body_text,
        journal, jurisdiction, retention, retraction_status, published_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const insertFts = this.#db.prepare(`
      INSERT INTO retrieval_fts (rowid, title_tok, abstract_tok, body_tok, meta_tok)
      VALUES (?, ?, ?, ?, ?)
    `)

    const tx = this.#db.transaction((batch: readonly SearchIndexDocument[]) => {
      for (const doc of batch) {
        const existing = findExisting.get(doc.workspaceId, doc.itemId) as { rowid_key: number } | undefined
        if (existing) {
          deleteFts.run(existing.rowid_key)
          deleteMeta.run(existing.rowid_key)
        }
        const info = insertMeta.run(
          doc.workspaceId,
          doc.itemId,
          doc.kind,
          doc.providerId,
          doc.title,
          doc.abstract,
          doc.bodyText,
          doc.journal ?? null,
          doc.jurisdiction,
          doc.retention,
          doc.retractionStatus,
          doc.publishedAt ?? null,
          doc.updatedAt,
        )
        const rowId = Number(info.lastInsertRowid)
        const metaTok = tokenizeBilingualForFts(
          [doc.journal ?? '', doc.authorsText ?? '', doc.identifiersText ?? '', doc.jurisdiction].join(' '),
        )
        insertFts.run(
          rowId,
          tokenizeBilingualForFts(doc.title),
          tokenizeBilingualForFts(doc.abstract),
          tokenizeBilingualForFts(doc.bodyText.slice(0, 60_000)),
          metaTok,
        )
      }
    })

    tx(docs)
  }

  remove(workspaceId: string, itemId: string): void {
    const existing = this.#db
      .prepare('SELECT rowid_key FROM retrieval_doc_meta WHERE workspace_id = ? AND item_id = ?')
      .get(workspaceId, itemId) as { rowid_key: number } | undefined
    if (!existing) return
    const tx = this.#db.transaction((rowId: number) => {
      this.#db.prepare('DELETE FROM retrieval_fts WHERE rowid = ?').run(rowId)
      this.#db.prepare('DELETE FROM retrieval_doc_meta WHERE rowid_key = ?').run(rowId)
    })
    tx(existing.rowid_key)
  }

  search(query: SearchIndexQuery): SearchIndexHit[] {
    const matchExpr = buildFtsMatchExpression(query.query)
    if (!matchExpr) return []

    const conditions: string[] = ['m.workspace_id = ?']
    const params: unknown[] = [matchExpr, query.workspaceId]

    if (query.kinds && query.kinds.length > 0) {
      conditions.push(`m.kind IN (${query.kinds.map(() => '?').join(', ')})`)
      params.push(...query.kinds)
    }
    if (query.providerIds && query.providerIds.length > 0) {
      conditions.push(`m.provider_id IN (${query.providerIds.map(() => '?').join(', ')})`)
      params.push(...query.providerIds)
    }
    if (query.retentions && query.retentions.length > 0) {
      conditions.push(`m.retention IN (${query.retentions.map(() => '?').join(', ')})`)
      params.push(...query.retentions)
    }
    if (query.excludeRetracted) {
      conditions.push("m.retraction_status != 'retracted'")
    }

    const limit = Math.min(Math.max(query.limit, 1), 100)
    params.push(limit)

    // Weighted BM25: title (4.0), abstract (2.2), body (1.0), metadata/identifiers (2.5)
    const sql = `
      SELECT
        m.item_id,
        m.kind,
        m.provider_id,
        m.title,
        m.abstract,
        m.body_text,
        m.retention,
        -bm25(retrieval_fts, 4.0, 2.2, 1.0, 2.5) AS score
      FROM retrieval_fts
      INNER JOIN retrieval_doc_meta m ON m.rowid_key = retrieval_fts.rowid
      WHERE retrieval_fts MATCH ?
        AND ${conditions.join(' AND ')}
      ORDER BY score DESC, m.updated_at DESC
      LIMIT ?
    `

    const rows = this.#db.prepare(sql).all(...params) as {
      item_id: string
      kind: RetrievalItemKind
      provider_id: RetrievalProviderId
      title: string
      abstract: string
      body_text: string
      retention: RetrievalRetentionTier
      score: number
    }[]

    return rows.map(row => ({
      itemId: row.item_id,
      kind: row.kind,
      providerId: row.provider_id,
      retention: row.retention,
      score: Number(Math.max(0.0001, row.score).toFixed(4)),
      snippet: buildSnippet({ title: row.title, abstract: row.abstract, bodyText: row.body_text }, query.query),
    }))
  }

  count(workspaceId?: string): number {
    if (workspaceId) {
      const row = this.#db
        .prepare('SELECT COUNT(*) AS cnt FROM retrieval_doc_meta WHERE workspace_id = ?')
        .get(workspaceId) as { cnt: number }
      return row.cnt
    }
    const row = this.#db
      .prepare('SELECT COUNT(*) AS cnt FROM retrieval_doc_meta')
      .get() as { cnt: number }
    return row.cnt
  }

  clear(workspaceId?: string): void {
    if (!workspaceId) {
      this.#db.exec('DELETE FROM retrieval_fts; DELETE FROM retrieval_doc_meta;')
      return
    }
    const tx = this.#db.transaction((ws: string) => {
      const rows = this.#db
        .prepare('SELECT rowid_key FROM retrieval_doc_meta WHERE workspace_id = ?')
        .all(ws) as { rowid_key: number }[]
      const delFts = this.#db.prepare('DELETE FROM retrieval_fts WHERE rowid = ?')
      for (const r of rows) delFts.run(r.rowid_key)
      this.#db.prepare('DELETE FROM retrieval_doc_meta WHERE workspace_id = ?').run(ws)
    })
    tx(workspaceId)
  }

  // PersistentCacheBackend (L2 SQLite cache)
  get(key: string, nowMs: number): string | undefined {
    const row = this.#db
      .prepare('SELECT value_json, expires_at_ms FROM retrieval_result_cache WHERE cache_key = ?')
      .get(key) as { value_json: string; expires_at_ms: number } | undefined
    if (!row) return undefined
    if (row.expires_at_ms <= nowMs) {
      this.#db.prepare('DELETE FROM retrieval_result_cache WHERE cache_key = ?').run(key)
      return undefined
    }
    return row.value_json
  }

  set(key: string, value: string, expiresAtMs: number): void {
    this.#db
      .prepare(`
        INSERT INTO retrieval_result_cache (cache_key, value_json, expires_at_ms)
        VALUES (?, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET
          value_json = excluded.value_json,
          expires_at_ms = excluded.expires_at_ms
      `)
      .run(key, value, expiresAtMs)
  }

  prune(nowMs: number): number {
    const res = this.#db
      .prepare('DELETE FROM retrieval_result_cache WHERE expires_at_ms <= ?')
      .run(nowMs)
    return res.changes
  }

  clearCache(): void {
    this.#db.exec('DELETE FROM retrieval_result_cache;')
  }

  asCacheBackend(): PersistentCacheBackend {
    return {
      get: (key, nowMs) => this.get(key, nowMs),
      set: (key, value, expiresAtMs) => this.set(key, value, expiresAtMs),
      prune: nowMs => this.prune(nowMs),
      clear: () => this.clearCache(),
    }
  }

  close(): void {
    this.#db.close()
  }
}
