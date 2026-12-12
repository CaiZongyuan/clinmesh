import Database from 'better-sqlite3'
import { expect, vi } from 'vitest'
import type { ClinMeshDatabase } from '../../src/infrastructure/sqlite/database.ts'

export async function withLockedPreview<Result>(database: ClinMeshDatabase, preview: () => Promise<Result>) {
  const writer = new Database(database.databasePath, { timeout: 0, fileMustExist: true })
  const lockedPath = vi.spyOn(database, 'withPreviewSnapshot').mockImplementationOnce(work => {
    const connection = vi.spyOn(database, 'driver', 'get').mockReturnValue(writer)
    try {
      return work()
    } finally {
      connection.mockRestore()
    }
  })
  try {
    const result = await preview()
    expect(lockedPath).toHaveBeenCalledOnce()
    return result
  } finally {
    lockedPath.mockRestore()
    writer.close()
  }
}
