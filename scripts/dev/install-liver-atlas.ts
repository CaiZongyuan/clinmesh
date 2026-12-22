import { copyFile, mkdir, rename } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { readAtlasCatalog, readAtlasCase } from '../../apps/server/src/infrastructure/imaging-assets/liver-atlas.ts'

if (!process.argv[2]) throw new Error('Expected the prepared Liver Atlas directory')
const source = resolve(process.argv[2])
const target = join(resolve(process.argv[3] ?? resolve(import.meta.dirname, '../../.data/imaging-assets')), 'liver-atlas')
const catalog = await readAtlasCatalog(source)
await mkdir(target, { recursive: true })
async function publish(file: string) {
  const stage = join(target, randomUUID() + '.tmp')
  await copyFile(join(source, file), stage)
  await rename(stage, join(target, file))
}
for (const entry of catalog) {
  await readAtlasCase(source, entry.id)
  await publish(entry.sha256 + '.gz')
}
await publish('catalog.json')
console.log('Validated and installed', catalog.length, 'Liver Atlas teaching cases')
