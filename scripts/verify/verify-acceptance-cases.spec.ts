import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ACCEPTANCE_CASES_RELATIVE_PATH,
  FROZEN_ACCEPTANCE_CASES_SHA256,
  PENDING_ACCEPTANCE_CASES_RELATIVE_PATH,
  extractActiveTestTitles,
  verifyDeterministicCaseCoverage,
  verifyFrozenCasesHash,
} from './verify-acceptance-cases.ts'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const tempDirs: string[] = []

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'clinmesh-acceptance-verify-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'data/manifests'), { recursive: true })
  mkdirSync(join(dir, 'apps/server/tests'), { recursive: true })
  copyFileSync(
    resolve(REPO_ROOT, ACCEPTANCE_CASES_RELATIVE_PATH),
    join(dir, ACCEPTANCE_CASES_RELATIVE_PATH),
  )
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('SYS-04 & SYS-06 冻结用例哈希与确定性用例覆盖门禁', () => {
  it('SYS-04 仓内冻结用例文件字节级哈希与 spec 记录一致', () => {
    const result = verifyFrozenCasesHash(REPO_ROOT)
    expect(result.ok, result.errors.join('\n')).toBe(true)
    expect(result.actualSha256).toBe(FROZEN_ACCEPTANCE_CASES_SHA256)
    expect(result.actualSha256).toBe('416e7fc7fb4480a557f831996bf59c2ed63608aac12507a59e90a46a90cd8f78')
    expect(result.caseCount).toBe(72)
    expect(result.deterministicCaseIds).toHaveLength(30)
  })

  it('SYS-04 冻结用例文件出现任意单字节改动时立即失败', () => {
    const dir = makeTempRepo()
    const target = join(dir, ACCEPTANCE_CASES_RELATIVE_PATH)
    const original = readFileSync(target, 'utf8')
    writeFileSync(target, `${original}\n`, 'utf8')

    const result = verifyFrozenCasesHash(dir)
    expect(result.ok).toBe(false)
    expect(result.actualSha256).not.toBe(FROZEN_ACCEPTANCE_CASES_SHA256)
    expect(result.errors.some(err => err.includes('SYS-04'))).toBe(true)
  })

  it('SYS-06 仓内全部确定性用例均已被测试覆盖或登记在待交付清单中', () => {
    const result = verifyDeterministicCaseCoverage(REPO_ROOT)
    expect(result.ok, result.errors.join('\n')).toBe(true)
    expect(result.totalDeterministic).toBe(30)
    expect(result.missingIds).toEqual([])
    expect(result.stalePendingIds).toEqual([])
    expect(result.coveredIds).toContain('SYS-04')
    expect(result.coveredIds).toContain('SYS-06')
    expect(result.coveredIds).toContain('PF-01')
    expect(result.coveredIds).toContain('PF-08')
    expect(result.coveredIds).toContain('DR-11')
    expect(result.coveredIds).toContain('DR-13')
    expect(result.coveredIds).toContain('SYS-01')
    expect(result.coveredIds).toContain('SYS-02')
    expect(result.coveredIds).toContain('SYS-03')
    expect(result.coveredIds).toContain('SYS-05')
  })

  it('SYS-06 忽略注释、describe 标题与跳过用例，仅识别活跃测试标题', () => {
    const sample = `
      // PF-03 in comment must not count
      describe('PF-04 in describe must not count', () => {
        it.skip('PF-05 skipped must not count', () => {})
        test.todo('PF-06 todo must not count')
        it('PF-01 active simple', () => {})
        it.each(['a'])('SYS-03 active parameterized %s', () => {})
        test(cond ? 'DR-13 active branch' : 'other', () => {})
        it('PF-08 active ' + suffix, () => {})
      })
    `
    const titles = extractActiveTestTitles(sample, 'sample.test.ts').map(item => item.title)
    expect(titles.join('\n')).toContain('PF-01')
    expect(titles.join('\n')).toContain('SYS-03')
    expect(titles.join('\n')).toContain('DR-13')
    expect(titles.join('\n')).toContain('PF-08')
    expect(titles.join('\n')).not.toContain('PF-03')
    expect(titles.join('\n')).not.toContain('PF-04')
    expect(titles.join('\n')).not.toContain('PF-05')
    expect(titles.join('\n')).not.toContain('PF-06')
  })

  it('SYS-06 缺少清单外确定性用例测试时失败并列出缺失编号', () => {
    const dir = makeTempRepo()
    copyFileSync(
      resolve(REPO_ROOT, PENDING_ACCEPTANCE_CASES_RELATIVE_PATH),
      join(dir, PENDING_ACCEPTANCE_CASES_RELATIVE_PATH),
    )
    // Only cover SYS-04 and SYS-06 in temp repo, leaving other non-pending IDs missing
    writeFileSync(
      join(dir, 'apps/server/tests/minimal.test.ts'),
      `it('SYS-04 ok', () => {})\nit('SYS-06 ok', () => {})\n`,
      'utf8',
    )

    const result = verifyDeterministicCaseCoverage(dir)
    expect(result.ok).toBe(false)
    expect(result.missingIds).toContain('PF-01')
    expect(result.missingIds).toContain('DR-11')
    expect(result.errors.some(err => err.includes('PF-01'))).toBe(true)
  })

  it('SYS-06 待交付清单中的编号已有活跃测试时判失败，迫使实现票删减清单', () => {
    const dir = makeTempRepo()
    const pendingContent = readFileSync(resolve(REPO_ROOT, PENDING_ACCEPTANCE_CASES_RELATIVE_PATH), 'utf8')
    writeFileSync(join(dir, PENDING_ACCEPTANCE_CASES_RELATIVE_PATH), pendingContent, 'utf8')

    // Cover all non-pending IDs PLUS one pending ID (PF-03) while PF-03 is still in pending list
    const covered = [
      'PF-01', 'PF-02', 'PF-03', 'PF-08', 'PF-09', 'PF-12',
      'DR-11', 'DR-13',
      'SYS-01', 'SYS-02', 'SYS-03', 'SYS-04', 'SYS-05', 'SYS-06',
    ]
    writeFileSync(
      join(dir, 'apps/server/tests/stale-pending.test.ts'),
      covered.map(id => `it('${id} covered', () => {})`).join('\n') + '\n',
      'utf8',
    )

    const result = verifyDeterministicCaseCoverage(dir)
    expect(result.ok).toBe(false)
    expect(result.stalePendingIds).toEqual(['PF-03'])
    expect(result.errors.some(err => err.includes('PF-03'))).toBe(true)
  })

  it('SYS-06 禁止将已交付编号重新加回待交付清单（清单只减不增）', () => {
    const dir = makeTempRepo()
    const parsed = JSON.parse(
      readFileSync(resolve(REPO_ROOT, PENDING_ACCEPTANCE_CASES_RELATIVE_PATH), 'utf8'),
    ) as { schema: string; note: string; pending: Array<{ id: string; tickets: string[] }> }
    parsed.pending.push({ id: 'PF-01', tickets: ['T08', 'T14'] })
    writeFileSync(
      join(dir, PENDING_ACCEPTANCE_CASES_RELATIVE_PATH),
      `${JSON.stringify(parsed, null, 2)}\n`,
      'utf8',
    )

    const covered = [
      'PF-02', 'PF-08', 'PF-09', 'PF-12',
      'DR-11', 'DR-13',
      'SYS-01', 'SYS-02', 'SYS-03', 'SYS-04', 'SYS-05', 'SYS-06',
    ]
    writeFileSync(
      join(dir, 'apps/server/tests/ratchet.test.ts'),
      covered.map(id => `it('${id} covered', () => {})`).join('\n') + '\n',
      'utf8',
    )

    const result = verifyDeterministicCaseCoverage(dir)
    expect(result.ok).toBe(false)
    expect(result.errors.some(err => err.includes('PF-01') && err.includes('只允许删减'))).toBe(true)
  })
})
