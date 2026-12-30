// @vitest-environment node
import { resolve } from 'node:path'
import { build, type Rollup } from 'vite'
import { expect, it } from 'vitest'
import { pureContractDeclarationsPlugin } from '../../vite.config.ts'

const contractsRoot = resolve(import.meta.dirname, '../../../../packages/contracts/src').replaceAll('\\', '/')
const contractsId = `${contractsRoot}/treeshake-fixture.ts`
const outsideId = resolve(import.meta.dirname, 'treeshake-fixture.ts').replaceAll('\\', '/')
const modules: Record<string, string> = {
  entry: `
    import { used, run } from ${JSON.stringify(contractsId)}
    import { kept } from ${JSON.stringify(outsideId)}
    globalThis.result = [used, run, kept]
  `,
  [contractsId]: `
    const make = globalThis.make
    const base: unknown = make('shared-base')
    export const used = base.extend({ field: make('used-schema').optional() })
    export const unused = make('unused-schema').strict().refine(() => true)
    export const unusedDerived = base.extend(new Map([['unused-derived', make('unused-nested')]]))
    make('standalone-statement')
    export function run() { const ignored = make('function-body') }
  `,
  [outsideId]: `
    export const kept = 1
    export const outside = globalThis.make('outside-contracts')
  `,
}

it('drops only unreferenced contract declarations from the production bundle', async () => {
  const output = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      { name: 'fixture', enforce: 'pre', resolveId: id => id in modules ? id : null, load: id => modules[id] ?? null },
      pureContractDeclarationsPlugin(),
    ],
    build: { write: false, minify: false, rollupOptions: { input: 'entry' } },
  }) as Rollup.RollupOutput
  const code = output.output[0].code

  for (const kept of ['shared-base', 'used-schema', 'standalone-statement', 'function-body', 'outside-contracts']) {
    expect(code).toContain(kept)
  }
  for (const dropped of ['unused-schema', 'unused-derived', 'unused-nested']) {
    expect(code).not.toContain(dropped)
  }
})
