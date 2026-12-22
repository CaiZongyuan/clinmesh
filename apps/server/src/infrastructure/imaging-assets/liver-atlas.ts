import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { clinMeshAssetManifestSchema } from '@clinmesh/contracts/data-foundation'
import { liverAtlasCatalogSchema } from '@clinmesh/contracts/imaging'
import { sha256 } from './imaging-pack-store.ts'

// Only the catalog produced from the reviewed Atlas revision is accepted.
export const liverAtlasManifest = clinMeshAssetManifestSchema.parse({
  schemaVersion: 'clinmesh.asset.v1', id: 'liver-atlas', version: '0e9ebb4',
  category: 'multimodal', packKind: 'dataset-package', title: 'Liver Atlas · TCIA Colorectal Liver Metastases',
  classification: 'public-deidentified', origin: 'open-dataset',
  source: { publisher: 'The Cancer Imaging Archive', sourceId: '10.7937/QXK2-QG03', url: 'https://doi.org/10.7937/QXK2-QG03' },
  license: { id: 'CC-BY-4.0', redistribution: true, attribution: 'Simpson AL et al. (2023), TCIA. Cropped and windowed by Liver Atlas, local surfaces by Medical Spatial.', termsUrl: 'https://creativecommons.org/licenses/by/4.0/' },
  deidentification: {
    attestedBy: 'TCIA Colorectal Liver Metastases publisher', attestedAt: '2023-03-01T00:00:00Z',
    method: 'TCIA public de-identification and Liver Atlas export without original headers or patient identifiers',
    noDirectIdentifiers: true,
    notes: 'https://github.com/CaiZongyuan/liver-atlas/blob/0e9ebb48c0f45a85a7ee653179534204e9d1d259/DATA.md',
  },
  storage: { format: 'liver-atlas-msbg-v1', uri: '.data/imaging-assets/liver-atlas', sha256: 'bb1f26cd1b400656ae12c0185383fb693f69b7b7fbec8b5c2b74fed606250d93' },
  createdAt: '2026-12-22T00:00:00Z',
})

export async function readAtlasCatalog(directory: string) {
  const bytes = await readFile(join(directory, 'catalog.json'))
  if (sha256(bytes) !== liverAtlasManifest.storage.sha256) throw new Error('Liver Atlas catalog mismatch')
  return liverAtlasCatalogSchema.parse(JSON.parse(bytes.toString('utf8')))
}

export async function readAtlasCase(directory: string, entry: string) {
  const catalog = await readAtlasCatalog(directory)
  if (entry === 'catalog') return catalog
  const record = catalog.find(row => row.id === entry)
  if (!record) return undefined
  const bytes = await readFile(join(directory, record.sha256 + '.gz'))
  if (sha256(bytes) !== record.sha256) throw new Error('Liver Atlas package mismatch')
  return bytes
}
