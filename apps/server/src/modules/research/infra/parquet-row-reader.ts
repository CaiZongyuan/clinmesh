import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withDuckDbConnection } from '@clinmesh/data-foundation/lakehouse'
import { z } from 'zod'

const rowListSchema = z.array(z.record(z.string(), z.unknown()))

function escapeSqlStringLiteral(value: string): string {
  return `'${value.replaceAll('\'', '\'\'')}'`
}

function toDuckDbPath(filePath: string): string {
  return filePath.replaceAll('\\', '/')
}

/**
 * Reads a verified Parquet blob into plain JSON-serializable row objects via the
 * lazy `@duckdb/node-api` loader in `@clinmesh/data-foundation/lakehouse`, ensuring
 * temp file cleanup in `finally` and zero static DuckDB startup cost.
 */
export async function readParquetBytesToRows(
  bytes: Uint8Array,
  options?: { readonly maxRows?: number },
): Promise<Record<string, unknown>[]> {
  const maxRows = Math.min(Math.max(Math.trunc(options?.maxRows ?? 50_000), 1), 100_000)
  let tempDir: string | undefined

  try {
    tempDir = await mkdtemp(join(tmpdir(), 'clinmesh-research-parquet-'))
    const parquetPath = join(tempDir, 'dataset.parquet')
    await writeFile(parquetPath, bytes)

    const duckdbPath = escapeSqlStringLiteral(toDuckDbPath(parquetPath))
    const rawRows = await withDuckDbConnection(async (conn) => {
      const reader = await conn.runAndReadAll(
        `SELECT * FROM read_parquet(${duckdbPath}) LIMIT ${maxRows}`,
      )
      return reader.getRowObjectsJson()
    })

    return rowListSchema.parse(rawRows)
  } finally {
    if (tempDir !== undefined) {
      await rm(tempDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      }).catch(() => undefined)
    }
  }
}
