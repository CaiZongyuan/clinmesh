import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { expect, it } from 'vitest'

const forbidden = /冻结|事实|口径|推演|派发|授权|版本|模型|草稿|仿真时间|虚拟时间|尚应收|净额/g

const clinicalDraftFiles = new Set(['/features/clinical-proposal/inpatient-changeset.tsx', '/features/inpatient/inpatient-discharge-draft.tsx', '/features/inpatient/inpatient-legacy-draft-migration.tsx'])
const clinicalDraftCopy = /^(?:丢弃草稿|.*住院医嘱草稿未签批|本地草稿无法读取，请核查原草稿。|本地草稿迁入|发现未提交的本地草稿（|本地草稿清除失败，请重试。|请先恢复原住院操作，再迁入未提交草稿。)$/

function visibleSystemTerms(source: string, name = 'fixture.tsx'): string[] {
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, name.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const found: string[] = []
  function visit(node: ts.Node) {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node)
      || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) || ts.isJsxText(node)) {
      const parent = node.parent
      const identifier = ts.isElementAccessExpression(parent) && parent.argumentExpression === node
        || (ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent)) && parent.name === node
        || ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent) || ts.isLiteralTypeNode(parent)
      if (!identifier) {
        const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1
        for (const match of node.text.matchAll(forbidden)) {
          if (match[0] === '草稿' && clinicalDraftFiles.has(name) && clinicalDraftCopy.test(node.text)) continue
          found.push(`${name}:${line}: ${match[0]}`)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

it('旧的可见系统文案会失败，标识符、属性名和注释不会被当作界面文案', () => {
  expect(visibleSystemTerms('const Page = () => <p>DRG 推演 · 预览已冻结</p>')).toEqual([
    'fixture.tsx:1: 推演', 'fixture.tsx:1: 冻结',
  ])
  expect(visibleSystemTerms('const 模型 = source["模型"]; const labels = { "版本": id }; // 草稿')).toEqual([])
  expect(visibleSystemTerms('const Page = () => <p>DRG 预分组 · 本次结算金额已固定</p>')).toEqual([])
  expect(visibleSystemTerms('const Page = () => <p>发现未提交的本地草稿（</p>', '/features/inpatient/inpatient-legacy-draft-migration.tsx')).toEqual([])
  expect(visibleSystemTerms('const Page = () => <p>普通草稿</p>', '/features/inpatient/inpatient-legacy-draft-migration.tsx')).toHaveLength(1)
})

it('住院界面的中文可见常量遵守岗位术语表', async () => {
  const srcRoot = fileURLToPath(new URL('../../', import.meta.url))
  const inpatientFiles: string[] = []
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = `${dir}/${entry.name}`
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.name.startsWith('inpatient-') && /\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) {
        inpatientFiles.push(full)
      }
    }
  }
  await walk(srcRoot)
  expect(inpatientFiles.length).toBeGreaterThan(50)
  const found = (await Promise.all(inpatientFiles.map(async full => visibleSystemTerms(await readFile(full, 'utf8'), full.slice(srcRoot.length))))).flat()
  expect(found).toEqual([])
})
