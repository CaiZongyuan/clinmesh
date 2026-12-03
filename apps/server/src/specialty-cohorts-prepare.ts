import { resolve } from 'node:path'
import { openDataCatalogStore } from '@clinmesh/data-foundation/catalog'
import { openClinicalLakehouseStore } from '@clinmesh/data-foundation/lakehouse'
import { LocalFsBlobStore } from '@clinmesh/data-foundation/storage'
import { ensureSpecialtyCohortsMaterialized } from './modules/applications/index.ts'

async function main(): Promise<void> {
  const repoRoot = resolve(import.meta.dirname, '../../..')
  const runtimeDataDir = resolve(repoRoot, '.data')
  const allowNetworkFetch = !process.argv.includes('--offline')
  const forceRefresh = process.argv.includes('--force')

  const catalogStore = openDataCatalogStore({
    databasePath: resolve(runtimeDataDir, 'clinmesh-catalog.sqlite'),
  })
  const lakehouseStore = openClinicalLakehouseStore({
    lakeRootDir: resolve(runtimeDataDir, 'lake'),
    blobStore: new LocalFsBlobStore(resolve(runtimeDataDir, 'blobs')),
    dataCatalog: catalogStore,
  })

  try {
    const results = await ensureSpecialtyCohortsMaterialized(lakehouseStore, {
      sourcesCacheDir: resolve(runtimeDataDir, 'specialty-sources'),
      allowNetworkFetch,
      forceRefresh,
    })
    for (const item of results) {
      console.log(
        `[specialty-data:prepare] ${item.tableName} -> v${item.snapshot.snapshotVersion} (${item.snapshot.rowCount} rows, ${item.sourceMode}, sha256=${item.snapshot.parquetSha256.slice(0, 12)})`,
      )
    }
  } finally {
    lakehouseStore.close()
    catalogStore.close()
  }
}

void main()
