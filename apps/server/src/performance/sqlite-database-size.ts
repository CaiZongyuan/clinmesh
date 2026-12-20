import Database from 'better-sqlite3'
import { z } from 'zod'

const allocationSchema = z.object({ bytes: z.number().int().nonnegative() }).strict()

export function readDatabaseAllocatedBytes(databasePath: string): number {
  const database = new Database(databasePath, { fileMustExist: true, readonly: true })
  try {
    const allocation = database.prepare(`
      SELECT page_count * page_size AS bytes
      FROM pragma_page_count(), pragma_page_size()
    `).get()
    return allocationSchema.parse(allocation).bytes
  } finally {
    database.close()
  }
}
