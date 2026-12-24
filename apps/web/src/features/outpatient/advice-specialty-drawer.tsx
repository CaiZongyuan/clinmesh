import {
  guidelineTopicBundleSchema,
  type GuidelineTopicId,
  type GuidelineTopicRead,
} from '@clinmesh/contracts/guideline-topics'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@clinmesh/ui/components/sheet'
import { cn } from '@clinmesh/ui/lib/utils'
import { useQuery } from '@tanstack/react-query'
import {
  BookOpenIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  Maximize2Icon,
  Minimize2Icon,
  RefreshCwIcon,
} from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { apiGet, getOutpatientClinicalScores } from '../../shell/api-client.ts'
import { apiGetBinary } from '../../shell/api-transport.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'
import { doctorClinicalScoresKey } from '../cds/index.ts'

const MIN_GUIDELINE_SHEET_WIDTH = 384
const DEFAULT_GUIDELINE_SHEET_WIDTH = 760

const JOURNAL_HEADER_RE = /^(?:·\s*\d+\s*·\s*.*|.*杂志\s*\d{4}\s*年.*第\s*\d+\s*卷.*)$/u
const TABLE_TITLE_RE = /^(?:表|图)\s*\d+[\s\S]*$/u
const TABLE_HEADER_ONLY_RE = /^(?:推荐意见|建议分类|推荐类别|推荐等级|证据级别|证据等级|推荐|建议|分类|类别|证据|级别|分级)(?:\s+(?:推荐意见|建议分类|推荐类别|推荐等级|证据级别|证据等级|推荐|建议|分类|类别|证据|级别|分级))*$/u
const TABLE_HEADER_PREFIX_RE = /^(?:推荐意见\s*建议\s*分类\s*证据级别|建议分类\s*证据级别|分类\s*证据级别|推荐类别\s*证据级别|推荐等级\s*证据等级|证据级别|证据等级)\s*(?=[\u4e00-\u9fff])/u
const STRUCTURAL_LINE_RE = /^(?:表\s*\d+|图\s*\d+|推荐意见|建议分类|推荐类别|推荐等级|证据级别|证据等级|建议|分类|参考文献|·\s*\d+\s*·|第[一二三四五六七八九十\d]+[章节条部分]|[一二三四五六七八九十]+[、.．]|[（(][一二三四五六七八九十\d]+[)）]|\d+[.、)）]\s*|[-•·*]\s+)/u
const SECTION_HEADING_RE = /^(?:第[一二三四五六七八九十\d]+[章节条部分]|[一二三四五六七八九十]+[、.．]|\d+(?:\.\d+)+\s+)/u
const SENTENCE_END_RE = /[。！？；：…）】」』》.!?;:]$/u
const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/u

const REC_CLASS_TOKEN_RE = /^(?:I{1,3}|II\s*[ab]|I\s+I\s*[ab]?|Ⅰ|Ⅱ\s*[ab]|Ⅲ)$/u
const EVIDENCE_LEVEL_TOKEN_RE = /^[A-D]$/u
const INLINE_GRADE_PAIR_RE = /^(I{1,3}|II\s*[ab]|I\s+I\s*[ab]?|Ⅰ|Ⅱ\s*[ab]|Ⅲ)\s+([A-D])$/u
const SHORT_CATEGORY_LABEL_RE = /^[\u4e00-\u9fff]{2,7}$/u
const TABLE_FOOTNOTE_RE = /^注\s*[：:]/u
const WIDE_PDF_DEFAULT_THRESHOLD = 680

export interface GuidelineTableRow {
  readonly category?: string | undefined
  readonly text: string
  readonly recClass?: string | undefined
  readonly evidenceLevel?: string | undefined
}

export type GuidelineRenderBlock =
  | { readonly kind: 'header-meta'; readonly text: string }
  | { readonly kind: 'heading'; readonly text: string }
  | { readonly kind: 'table-title'; readonly text: string }
  | { readonly kind: 'table'; readonly rows: readonly GuidelineTableRow[] }
  | { readonly kind: 'paragraph'; readonly text: string }

function normalizeRecClass(raw: string): string {
  return raw
    .replace(/\s+/gu, '')
    .replaceAll('Ⅲ', 'III')
    .replaceAll('Ⅱ', 'II')
    .replaceAll('Ⅰ', 'I')
}

function isGradeTokenLine(line: string): boolean {
  return INLINE_GRADE_PAIR_RE.test(line)
    || REC_CLASS_TOKEN_RE.test(line)
    || EVIDENCE_LEVEL_TOKEN_RE.test(line)
}

/**
 * 纯展示态双栏 PDF 句内硬折行清理：
 * 仅合并明显被期刊双栏排版截断的句内单换行（不增删任何原文内容），
 * 保留期刊页眉、表题、表头、推荐等级标记、章节标题与段落空行；
 * 界面同步提供「查看原始提取文本」开关随时逐字对照。
 */
export function formatGuidelinePassageForReading(raw: string): string {
  const normalized = raw.replace(/\r\n?/gu, '\n')
  const rawLines = normalized.split('\n')
  const out: string[] = []

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim()
    if (trimmed.length === 0) {
      if (out.length > 0 && out[out.length - 1] !== '') {
        out.push('')
      }
      continue
    }
    if (out.length === 0 || out[out.length - 1] === '') {
      out.push(trimmed)
      continue
    }
    const prev = out[out.length - 1]!
    const prevBefore = out.length >= 2 ? out[out.length - 2]! : ''
    const prevStartedAtBoundary =
      out.length === 1
      || prevBefore === ''
      || SENTENCE_END_RE.test(prevBefore)
      || isGradeTokenLine(prevBefore)
      || TABLE_HEADER_ONLY_RE.test(prevBefore)
      || STRUCTURAL_LINE_RE.test(prevBefore)
    const keepBreak =
      SENTENCE_END_RE.test(prev)
      || JOURNAL_HEADER_RE.test(prev)
      || JOURNAL_HEADER_RE.test(trimmed)
      || TABLE_HEADER_ONLY_RE.test(prev)
      || TABLE_HEADER_ONLY_RE.test(trimmed)
      || isGradeTokenLine(prev)
      || isGradeTokenLine(trimmed)
      || STRUCTURAL_LINE_RE.test(prev)
      || STRUCTURAL_LINE_RE.test(trimmed)
      || (prevStartedAtBoundary && SHORT_CATEGORY_LABEL_RE.test(prev))
      || (prev.length <= 6 && !CJK_CHAR_RE.test(prev))

    if (keepBreak) {
      out.push(trimmed)
      continue
    }

    const prevLast = prev.slice(-1)
    const nextFirst = trimmed.slice(0, 1)
    const joinWithoutSpace = CJK_CHAR_RE.test(prevLast) || CJK_CHAR_RE.test(nextFirst)
    out[out.length - 1] = joinWithoutSpace ? `${prev}${trimmed}` : `${prev} ${trimmed}`
  }

  return out.join('\n').replace(/\n{3,}/gu, '\n\n').trim()
}

/**
 * 将重排后的指南文本解析为结构化阅读块：
 * - 期刊页眉行以淡色元数据提示呈现；
 * - 「表 N」与拆成竖列的 `I / I / I / A / C / C` 推荐类别与证据级别自动还原为结构化推荐表格；
 * - 其余正文段落保持清晰间距；未配对的标记原样保留不丢失。
 */
export function parseGuidelinePassageBlocks(raw: string): readonly GuidelineRenderBlock[] {
  const reflowed = formatGuidelinePassageForReading(raw)
  const lines = reflowed.split('\n').map(line => line.trim())
  const blocks: GuidelineRenderBlock[] = []
  let inTable = false
  let pendingCategory: string | undefined
  let tableRows: Array<{ category?: string; text: string; recClass?: string; evidenceLevel?: string }> = []

  const flushTable = () => {
    if (pendingCategory) {
      tableRows.push({ text: pendingCategory })
      pendingCategory = undefined
    }
    if (tableRows.length > 0) {
      blocks.push({ kind: 'table', rows: tableRows })
      tableRows = []
    }
  }

  let idx = 0
  while (idx < lines.length) {
    const line = lines[idx]!
    if (line.length === 0) {
      idx += 1
      continue
    }

    if (JOURNAL_HEADER_RE.test(line)) {
      flushTable()
      inTable = false
      blocks.push({ kind: 'header-meta', text: line })
      idx += 1
      continue
    }

    if (TABLE_TITLE_RE.test(line) && line.length <= 48) {
      flushTable()
      inTable = true
      blocks.push({ kind: 'table-title', text: line })
      idx += 1
      continue
    }

    if (inTable && tableRows.length === 0 && TABLE_HEADER_ONLY_RE.test(line)) {
      idx += 1
      continue
    }

    // Inline grade pair: e.g. "I A" or "Ⅰ C"
    const inlinePair = INLINE_GRADE_PAIR_RE.exec(line)
    if (inlinePair) {
      const recClass = normalizeRecClass(inlinePair[1]!)
      const evidenceLevel = inlinePair[2]!
      if (tableRows.length > 0 && tableRows[tableRows.length - 1]!.recClass === undefined) {
        tableRows[tableRows.length - 1]!.recClass = recClass
        tableRows[tableRows.length - 1]!.evidenceLevel = evidenceLevel
      } else if (!inTable && blocks.length > 0 && blocks[blocks.length - 1]!.kind === 'paragraph') {
        const lastPara = blocks.pop() as { kind: 'paragraph'; text: string }
        inTable = true
        tableRows.push({ text: lastPara.text, recClass, evidenceLevel })
      } else {
        tableRows.push({ text: line })
      }
      idx += 1
      continue
    }

    // Stacked vertical PDF columns: N class tokens followed by N level tokens (skipping optional blank lines)
    if (REC_CLASS_TOKEN_RE.test(line)) {
      const classes: string[] = []
      let scan = idx
      while (scan < lines.length && (lines[scan] === '' || REC_CLASS_TOKEN_RE.test(lines[scan]!))) {
        if (lines[scan] !== '') classes.push(normalizeRecClass(lines[scan]!))
        scan += 1
      }
      const levels: string[] = []
      while (scan < lines.length && (lines[scan] === '' || EVIDENCE_LEVEL_TOKEN_RE.test(lines[scan]!))) {
        if (lines[scan] !== '') levels.push(lines[scan]!)
        scan += 1
      }
      if (classes.length > 0 && classes.length === levels.length) {
        // Pull preceding ungraded rows (or short paragraphs if table header wasn't present)
        if (tableRows.length < classes.length) {
          const needed = classes.length - tableRows.length
          const pulled: Array<{ text: string; recClass?: string; evidenceLevel?: string }> = []
          const canPullParagraphs = !blocks.some(block => block.kind === 'table')
          while (
            canPullParagraphs
            && pulled.length < needed
            && blocks.length > 0
            && blocks[blocks.length - 1]!.kind === 'paragraph'
            && (blocks[blocks.length - 1] as { kind: 'paragraph'; text: string }).text.length <= 140
          ) {
            const p = blocks.pop() as { kind: 'paragraph'; text: string }
            pulled.unshift({ text: p.text })
          }
          if (pulled.length > 0) {
            inTable = true
            tableRows = [...pulled, ...tableRows]
          }
        }
        const ungradedIndices: number[] = []
        for (let r = tableRows.length - 1; r >= 0 && ungradedIndices.length < classes.length; r -= 1) {
          if (tableRows[r]!.recClass === undefined) ungradedIndices.unshift(r)
        }
        if (ungradedIndices.length === classes.length) {
          for (let k = 0; k < classes.length; k += 1) {
            const row = tableRows[ungradedIndices[k]!]!
            row.recClass = classes[k]!
            row.evidenceLevel = levels[k]!
          }
          idx = scan
          continue
        }
      }
    }

    if (inTable) {
      const hasGradedRows = tableRows.some(row => row.recClass !== undefined || row.evidenceLevel !== undefined)
      let nextNonEmpty = ''
      for (let lookahead = idx + 1; lookahead < lines.length; lookahead += 1) {
        if (lines[lookahead]!.length > 0) {
          nextNonEmpty = lines[lookahead]!
          break
        }
      }
      const isPostTableNarrative =
        hasGradedRows
        && line.length > 90
        && (line.match(/[。！？]/gu)?.length ?? 0) >= 2
        && !isGradeTokenLine(nextNonEmpty)

      if (TABLE_FOOTNOTE_RE.test(line)) {
        flushTable()
        inTable = false
        blocks.push({ kind: 'paragraph', text: line })
      } else if (SECTION_HEADING_RE.test(line) && line.length <= 40) {
        flushTable()
        inTable = false
        blocks.push({ kind: 'heading', text: line })
      } else if (isPostTableNarrative) {
        flushTable()
        inTable = false
        blocks.push({ kind: 'paragraph', text: line })
      } else if (SHORT_CATEGORY_LABEL_RE.test(line) && !TABLE_HEADER_ONLY_RE.test(line) && pendingCategory === undefined) {
        pendingCategory = line
      } else {
        // Strip leading glued table column headers (e.g., "分类证据级别根据患者病史..." -> "根据患者病史...")
        const cleaned = tableRows.length === 0 ? line.replace(TABLE_HEADER_PREFIX_RE, '') : line
        tableRows.push({
          ...(pendingCategory ? { category: pendingCategory } : {}),
          text: cleaned || line,
        })
        pendingCategory = undefined
      }
      idx += 1
      continue
    }

    if (SECTION_HEADING_RE.test(line) && line.length <= 44) {
      blocks.push({ kind: 'heading', text: line })
    } else {
      blocks.push({ kind: 'paragraph', text: line })
    }
    idx += 1
  }

  flushTable()
  return blocks
}

function recClassVariant(recClass: string): 'info' | 'secondary' | 'warning' | 'destructive' {
  if (recClass === 'I') return 'info'
  if (recClass === 'IIa') return 'secondary'
  if (recClass === 'III') return 'destructive'
  return 'warning'
}

export function OutpatientSpecialtyScoresBody({
  caseId,
  scope,
  locale,
  onNavigateRecord,
}: {
  readonly caseId: string
  readonly scope: string
  readonly locale: WorkspaceLocale
  readonly onNavigateRecord?: (() => void) | undefined
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const messages = getWorkspaceMessages(locale)
  const scoresQuery = useQuery({
    queryKey: doctorClinicalScoresKey(scope, caseId),
    queryFn: ({ signal }) => getOutpatientClinicalScores(caseId, signal),
    retry: false,
  })
  const scores = scoresQuery.data?.scores ?? []
  const hasIncomplete = scores.some(score => score.status === 'incomplete')

  return (
    <div
      className="flex flex-col gap-2 rounded-lg border border-border/80 bg-card p-2 text-xs"
      data-testid="specialty-dock-scores-body"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-foreground">
          {zh ? '确定性临床评分（零 AI 调用）' : 'Deterministic Clinical Scores (0 AI calls)'}
        </span>
        <div className="flex items-center gap-1">
          {hasIncomplete && onNavigateRecord ? (
            <Button
              className="h-6 px-1.5 text-xs text-info"
              onClick={onNavigateRecord}
              size="xs"
              type="button"
              variant="ghost"
            >
              {zh ? '去病历补齐' : 'Complete facts'}
            </Button>
          ) : null}
          <Button
            aria-label={zh ? '刷新评分' : 'Refresh scores'}
            className="h-6 px-1.5 text-xs text-muted-foreground"
            disabled={scoresQuery.isFetching}
            onClick={() => { void scoresQuery.refetch() }}
            size="xs"
            type="button"
            variant="ghost"
          >
            <RefreshCwIcon aria-hidden="true" className="size-3" />
          </Button>
        </div>
      </div>

      {scoresQuery.isPending ? (
        <p className="m-0 text-muted-foreground" role="status">
          {zh ? '正在按已记录指标实时计算评分…' : 'Calculating clinical scores from recorded indicators…'}
        </p>
      ) : scoresQuery.error ? (
        <Alert variant="destructive">
          <AlertDescription className="flex items-center justify-between gap-2">
            <span>{getWorkspaceErrorMessage(scoresQuery.error, messages)}</span>
            <Button onClick={() => { void scoresQuery.refetch() }} size="xs" type="button" variant="outline">
              {zh ? '重试' : 'Retry'}
            </Button>
          </AlertDescription>
        </Alert>
      ) : scores.length === 0 ? (
        <p className="m-0 text-muted-foreground">
          {zh ? '当前病例暂无可展示的专病评分项。' : 'No clinical scores configured for this encounter.'}
        </p>
      ) : (
        <div className="grid grid-cols-1 gap-1.5">
          {scores.map(score => (
            <div
              className="flex flex-col gap-0.5 rounded-md border border-border/70 bg-muted/25 px-2 py-1.5"
              data-score-id={score.id}
              key={score.id}
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="font-medium text-foreground">{zh ? score.titleZh : score.titleEn}</span>
                <Badge
                  className="px-1.5 py-0 text-[11px] tabular-nums"
                  variant={score.status === 'complete' ? 'info' : 'outline'}
                >
                  {score.status === 'complete'
                    ? (zh ? score.summaryZh : score.summaryEn)
                    : (zh ? `缺 ${score.missingInputs.length} 项` : `${score.missingInputs.length} missing`)}
                </Badge>
              </div>
              {score.status === 'incomplete' ? (
                <p className="m-0 text-[11px] text-muted-foreground">
                  {zh ? score.summaryZh : score.summaryEn}
                </p>
              ) : null}
              {score.sourceReferences.length > 0 ? (
                <p className="m-0 text-[11px] text-muted-foreground tabular-nums">
                  {zh ? '关键事实：' : 'Key facts: '}
                  {score.sourceReferences.map(ref => ref.label).join(' · ')}
                </p>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function GuidelineStructuredPassage({
  text,
  zh,
  testId,
}: {
  readonly text: string
  readonly zh: boolean
  readonly testId: string
}): React.JSX.Element {
  const blocks = parseGuidelinePassageBlocks(text)
  return (
    <div className="flex flex-col gap-2.5 text-[13.5px] leading-7 text-foreground/90" data-testid={testId}>
      {blocks.map((block, index) => {
        if (block.kind === 'header-meta') {
          return (
            <div
              className="border-b border-border/60 pb-1.5 text-[11px] leading-snug text-muted-foreground"
              key={`meta-${index}`}
            >
              {block.text}
            </div>
          )
        }
        if (block.kind === 'table-title') {
          return (
            <div className="pt-1 text-[13px] font-semibold text-foreground" key={`tt-${index}`}>
              {block.text}
            </div>
          )
        }
        if (block.kind === 'heading') {
          return (
            <h5 className="m-0 pt-1 text-[13.5px] font-semibold text-foreground" key={`hd-${index}`}>
              {block.text}
            </h5>
          )
        }
        if (block.kind === 'table') {
          const hasGrades = block.rows.some(row => row.recClass !== undefined || row.evidenceLevel !== undefined)
          return (
            <div
              className="overflow-hidden rounded-lg border border-border/80 bg-muted/15"
              data-testid={`${testId}-table`}
              key={`tbl-${index}`}
            >
              {hasGrades ? (
                <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b border-border/70 bg-muted/45 px-3 py-1.5 text-[11px] font-semibold text-muted-foreground">
                  <span>{zh ? '推荐意见' : 'Recommendation'}</span>
                  <span>{zh ? '分类 / 证据' : 'Class / Level'}</span>
                </div>
              ) : null}
              <ul className="m-0 list-none divide-y divide-border/60 p-0">
                {block.rows.map((row, rowIdx) => (
                  <li
                    className={cn(
                      'px-3 py-2 text-[13px] leading-relaxed',
                      hasGrades ? 'grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3' : 'block',
                    )}
                    key={`row-${rowIdx}`}
                  >
                    <div className="min-w-0 space-y-1 break-words text-foreground/90">
                      {row.category ? (
                        <div className="text-[11px] font-semibold text-info">{row.category}</div>
                      ) : null}
                      <div>{row.text}</div>
                    </div>
                    {hasGrades ? (
                      (row.recClass || row.evidenceLevel) ? (
                        <div className="flex shrink-0 items-center gap-1 pt-0.5">
                          {row.recClass ? (
                            <Badge className="px-1.5 py-0 text-[11px] tabular-nums" variant={recClassVariant(row.recClass)}>
                              {row.recClass}
                            </Badge>
                          ) : null}
                          {row.evidenceLevel ? (
                            <Badge className="px-1.5 py-0 text-[11px] tabular-nums" variant="outline">
                              {row.evidenceLevel}
                            </Badge>
                          ) : null}
                        </div>
                      ) : (
                        <span className="text-[11px] text-muted-foreground">—</span>
                      )
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          )
        }
        return (
          <p className="m-0 break-words" key={`p-${index}`}>
            {block.text}
          </p>
        )
      })}
    </div>
  )
}

type GuidelinePassageViewMode = 'pdf' | 'reading' | 'raw'

function GuidelinePdfFrame({
  caseId,
  evidenceId,
  onFallbackToText,
  pageNumber,
  sourceId,
  title,
  zh,
}: {
  readonly caseId: string
  readonly evidenceId: string
  readonly onFallbackToText: () => void
  readonly pageNumber?: number | undefined
  readonly sourceId: string
  readonly title: string
  readonly zh: boolean
}): React.JSX.Element {
  const [blobUrl, setBlobUrl] = useState<string | undefined>(undefined)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setBlobUrl(undefined)
    setFailed(false)
    const controller = new AbortController()
    let objectUrl: string | undefined
    const pdfApiPath = `/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/guideline-sources/${encodeURIComponent(sourceId)}/pdf`
    void apiGetBinary(pdfApiPath, controller.signal)
      .then((bytes) => {
        if (controller.signal.aborted) return
        if (bytes.byteLength < 5) throw new Error('Empty PDF response')
        objectUrl = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: 'application/pdf' }))
        setBlobUrl(pageNumber ? `${objectUrl}#page=${pageNumber}` : objectUrl)
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [caseId, pageNumber, sourceId])

  if (failed) {
    return (
      <Alert data-testid={`guideline-pdf-error-${evidenceId}`} variant="destructive">
        <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
          <span>
            {zh
              ? '指南原件 PDF 暂时不可用或未通过权限／完整性核验，已保护不展示空白页。'
              : 'Original guideline PDF is unavailable or failed verification.'}
          </span>
          <Button
            data-testid={`guideline-pdf-fallback-${evidenceId}`}
            onClick={onFallbackToText}
            size="xs"
            type="button"
            variant="outline"
          >
            {zh ? '切换文本摘录' : 'Switch to text'}
          </Button>
        </AlertDescription>
      </Alert>
    )
  }

  if (!blobUrl) {
    return (
      <p className="m-0 py-4 text-xs text-muted-foreground" data-testid={`guideline-pdf-loading-${evidenceId}`} role="status">
        {zh ? '正在安全拉取并核验指南原件 PDF…' : 'Loading verified guideline PDF…'}
      </p>
    )
  }

  return (
    <div className="flex flex-col gap-1.5" data-testid={`guideline-pdf-viewer-${evidenceId}`}>
      <p className="m-0 text-[11px] text-muted-foreground">
        {zh
          ? `只读原件 PDF 直渲${pageNumber ? ` · 定位物理第 ${pageNumber} 页` : ''}（跟随抽屉拖拽宽度自适应缩放）`
          : `Read-only original PDF${pageNumber ? ` · Physical page ${pageNumber}` : ''} (scales with drawer width)`}
      </p>
      <iframe
        className="h-[68vh] min-h-[420px] w-full rounded-md border border-border bg-muted/15"
        data-agent-hidden=""
        data-testid={`guideline-pdf-iframe-${evidenceId}`}
        referrerPolicy="no-referrer"
        src={blobUrl}
        title={zh
          ? `${title}（原件 PDF${pageNumber ? ` · 第 ${pageNumber} 页` : ''}）`
          : `${title} (Original PDF${pageNumber ? ` · Page ${pageNumber}` : ''})`}
      />
    </div>
  )
}

function GuidelineTopicReadBody({
  caseId,
  preferPdfByDefault,
  read,
  sheetOpen,
  zh,
}: {
  readonly caseId: string
  readonly preferPdfByDefault: boolean
  readonly read: GuidelineTopicRead
  readonly sheetOpen: boolean
  readonly zh: boolean
}): React.JSX.Element {
  const [defaultTextMode, setDefaultTextMode] = useState<'reading' | 'raw'>('reading')
  const [passageModes, setPassageModes] = useState<Record<string, GuidelinePassageViewMode>>({})
  const [openPassages, setOpenPassages] = useState<Record<string, boolean>>({})

  const isPassageOpen = (id: string, index: number) =>
    openPassages[id] !== undefined ? openPassages[id] : index === 0
  const allOpen = read.guidelines.length > 0 && read.guidelines.every((g, i) => isPassageOpen(g.id, i))

  const resolvePassageMode = (source: GuidelineTopicRead['guidelines'][number]): GuidelinePassageViewMode => {
    const canShowPdf = source.pdfAvailable === true && Boolean(source.sourceId)
    const explicit = passageModes[source.id]
    if (explicit !== undefined) {
      return explicit === 'pdf' && !canShowPdf ? defaultTextMode : explicit
    }
    if (canShowPdf && preferPdfByDefault) return 'pdf'
    return defaultTextMode
  }

  const toggleAllPassages = () => {
    const next = !allOpen
    const map: Record<string, boolean> = {}
    for (const source of read.guidelines) map[source.id] = next
    setOpenPassages(map)
  }

  return (
    <div className="flex flex-col gap-3.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-semibold text-foreground">
          {zh ? read.topic.titleZh : read.topic.titleEn}
        </span>
        <Badge variant={read.status === 'available' ? 'secondary' : 'outline'}>
          {read.status === 'available'
            ? (zh ? '原文已核验 · 零 AI 调用' : 'Verified passages · 0 AI calls')
            : (zh ? '原文暂不可用' : 'Sources unavailable')}
        </Badge>
      </div>

      {read.status === 'unavailable' && read.degradedReason ? (
        <Alert>
          <AlertTitle>{zh ? '本专题原文暂不可用' : 'Topic sources unavailable'}</AlertTitle>
          <AlertDescription>{read.degradedReason}</AlertDescription>
        </Alert>
      ) : null}

      {(read.patientIndicators.length > 0 || read.missingPatientInputs.length > 0) ? (
        <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
          {read.patientIndicators.length > 0 ? (
            <section className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/25 p-3">
              <h4 className="m-0 font-semibold text-foreground">
                {zh ? '当前患者客观指标对照' : 'Patient Objective Indicators'}
              </h4>
              <ul className="m-0 list-none space-y-1.5 p-0">
                {read.patientIndicators.map(indicator => (
                  <li className="flex flex-wrap items-center gap-1.5" key={indicator.code}>
                    <Badge
                      className="px-1.5 py-0 text-[10px]"
                      variant={indicator.status === 'present' ? 'success' : 'outline'}
                    >
                      {indicator.status === 'present' ? (zh ? '已记录' : 'Present') : (zh ? '待补充' : 'Missing')}
                    </Badge>
                    <span className="text-foreground">{zh ? indicator.labelZh : indicator.labelEn}</span>
                    {indicator.valueText ? (
                      <span className="text-muted-foreground tabular-nums">· {indicator.valueText}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {read.missingPatientInputs.length > 0 ? (
            <section className="flex flex-col gap-1.5 rounded-lg border border-dashed border-warning/40 bg-warning/10 p-3 text-warning">
              <h4 className="m-0 font-semibold">{zh ? '待补充客观资料' : 'Missing Patient Inputs'}</h4>
              <ul className="m-0 list-disc space-y-1 pl-4">
                {read.missingPatientInputs.map(item => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      ) : null}

      {read.guidelines.length > 0 ? (
        <section className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="m-0 text-[13px] font-semibold text-foreground">
              {zh ? `经核验指南原文段落（${read.guidelines.length}）` : `Verified Guideline Passages (${read.guidelines.length})`}
            </h4>
            <div className="flex items-center gap-1.5">
              <Button
                aria-pressed={defaultTextMode === 'raw'}
                className="h-6.5 px-2 text-xs"
                data-testid="guideline-raw-toggle"
                onClick={() => {
                  const nextMode: 'reading' | 'raw' = defaultTextMode === 'raw' ? 'reading' : 'raw'
                  setDefaultTextMode(nextMode)
                  setPassageModes((prev) => {
                    const updated: Record<string, GuidelinePassageViewMode> = { ...prev }
                    for (const source of read.guidelines) {
                      if (resolvePassageMode(source) !== 'pdf') {
                        updated[source.id] = nextMode
                      }
                    }
                    return updated
                  })
                }}
                size="xs"
                type="button"
                variant="outline"
              >
                {defaultTextMode === 'raw'
                  ? (zh ? '切换阅读排版' : 'Reading view')
                  : (zh ? '查看原始提取文本' : 'View raw extract')}
              </Button>
              {read.guidelines.length > 1 ? (
                <Button
                  className="h-6.5 px-2 text-xs text-info"
                  data-testid="guideline-toggle-all"
                  onClick={toggleAllPassages}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  {allOpen ? (zh ? '全部收起' : 'Collapse all') : (zh ? '全部展开' : 'Expand all')}
                </Button>
              ) : null}
            </div>
          </div>

          <p className="m-0 text-[11px] text-muted-foreground">
            {defaultTextMode === 'raw'
              ? (zh ? '当前为离线 PDF 原始提取文本（保留原始换行与页码），用于逐字溯源核对。' : 'Showing unmodified offline PDF extract for verbatim audit.')
              : (zh ? '阅读排版仅自动重组双栏 PDF 断行与推荐分级表，未增删原文；可随时切换「原始提取文本」逐字核对。' : 'Reading view reflows PDF line breaks and recommendation grades without altering wording; toggle raw extract anytime.')}
          </p>

          {read.guidelines.map((source, index) => {
            const open = isPassageOpen(source.id, index)
            const canShowPdf = source.pdfAvailable === true && Boolean(source.sourceId)
            const effectiveMode = resolvePassageMode(source)
            const previewLine = formatGuidelinePassageForReading(source.text).replace(/\s+/gu, ' ').slice(0, 96)
            const pdfLabel = source.pageNumber
              ? (zh ? `原件版面（第 ${source.pageNumber} 页）` : `Original PDF (p.${source.pageNumber})`)
              : (zh ? '原件版面' : 'Original PDF')
            return (
              <article
                className="overflow-hidden rounded-lg border border-border bg-card"
                data-testid={`guideline-passage-${source.id}`}
                key={source.id}
              >
                <div className="relative flex items-start justify-between gap-2 bg-muted/25 px-3.5 py-2.5 transition-colors hover:bg-muted/45">
                  <div className="pointer-events-none min-w-0 flex-1 space-y-0.5">
                    <p className="m-0 text-[13px] font-semibold text-foreground">{source.title}</p>
                    <p className="m-0 text-[11px] text-muted-foreground">
                      {source.version} · {source.locator} · {source.publisher}
                    </p>
                    {!open ? (
                      <p className="m-0 truncate pt-0.5 text-xs text-muted-foreground">
                        {previewLine}…
                      </p>
                    ) : null}
                  </div>
                  <Button
                    aria-expanded={open}
                    aria-label={open ? (zh ? `收起原文：${source.title}` : `Collapse ${source.title}`) : (zh ? `展开原文：${source.title}` : `Expand ${source.title}`)}
                    className="static size-6 shrink-0 p-0 text-muted-foreground hover:bg-transparent hover:text-foreground active:not-aria-[haspopup]:translate-none before:absolute before:inset-0 before:cursor-pointer before:content-['']"
                    data-testid={`guideline-passage-toggle-${source.id}`}
                    onClick={() => setOpenPassages(prev => ({ ...prev, [source.id]: !open }))}
                    size="icon-xs"
                    type="button"
                    variant="ghost"
                  >
                    {open
                      ? <ChevronUpIcon aria-hidden="true" className="size-3.5" />
                      : <ChevronDownIcon aria-hidden="true" className="size-3.5" />}
                  </Button>
                </div>
                {open ? (
                  <div className="flex flex-col gap-3 border-t border-border/70 px-4 py-3">
                    {canShowPdf ? (
                      <div
                        aria-label={zh ? '指南原文视图切换' : 'Guideline passage view mode'}
                        className="flex flex-wrap items-center gap-1.5"
                        data-testid={`guideline-view-modes-${source.id}`}
                        role="group"
                      >
                        <Button
                          aria-pressed={effectiveMode === 'pdf'}
                          className="h-6.5 px-2 text-xs"
                          data-testid={`guideline-view-pdf-${source.id}`}
                          onClick={() => setPassageModes(prev => ({ ...prev, [source.id]: 'pdf' }))}
                          size="xs"
                          type="button"
                          variant={effectiveMode === 'pdf' ? 'secondary' : 'outline'}
                        >
                          {pdfLabel}
                        </Button>
                        <Button
                          aria-pressed={effectiveMode === 'reading'}
                          className="h-6.5 px-2 text-xs"
                          data-testid={`guideline-view-reading-${source.id}`}
                          onClick={() => setPassageModes(prev => ({ ...prev, [source.id]: 'reading' }))}
                          size="xs"
                          type="button"
                          variant={effectiveMode === 'reading' ? 'secondary' : 'outline'}
                        >
                          {zh ? '文本摘录' : 'Text excerpt'}
                        </Button>
                        <Button
                          aria-pressed={effectiveMode === 'raw'}
                          className="h-6.5 px-2 text-xs"
                          data-testid={`guideline-view-raw-${source.id}`}
                          onClick={() => setPassageModes(prev => ({ ...prev, [source.id]: 'raw' }))}
                          size="xs"
                          type="button"
                          variant={effectiveMode === 'raw' ? 'secondary' : 'outline'}
                        >
                          {zh ? '原始提取文本' : 'Raw extract'}
                        </Button>
                      </div>
                    ) : null}

                    {sheetOpen && effectiveMode === 'pdf' && canShowPdf && source.sourceId ? (
                      <GuidelinePdfFrame
                        caseId={caseId}
                        evidenceId={source.id}
                        onFallbackToText={() => setPassageModes(prev => ({ ...prev, [source.id]: 'reading' }))}
                        pageNumber={source.pageNumber}
                        sourceId={source.sourceId}
                        title={source.title}
                        zh={zh}
                      />
                    ) : effectiveMode === 'raw' ? (
                      <blockquote
                        className="m-0 border-l-2 border-info/45 pl-3.5 text-xs leading-6 whitespace-pre-wrap break-words text-muted-foreground"
                        data-testid={`guideline-passage-body-${source.id}`}
                      >
                        {source.text}
                      </blockquote>
                    ) : (
                      <GuidelineStructuredPassage
                        testId={`guideline-passage-body-${source.id}`}
                        text={source.text}
                        zh={zh}
                      />
                    )}
                  </div>
                ) : null}
              </article>
            )
          })}
        </section>
      ) : null}

      {read.limitations.length > 0 ? (
        <section className="flex flex-col gap-1 rounded-lg border border-border/70 bg-muted/20 p-3 text-muted-foreground">
          <h4 className="m-0 font-semibold text-foreground">{zh ? '适用局限与免责边界' : 'Scope & Limitations'}</h4>
          <ul className="m-0 list-disc space-y-0.5 pl-4">
            {read.limitations.map(item => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  )
}

export function OutpatientGuidelineSheet({
  open,
  onOpenChange,
  caseId,
  scope,
  locale,
  activePackTitle,
}: {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly caseId: string
  readonly scope: string
  readonly locale: WorkspaceLocale
  readonly activePackTitle?: string | undefined
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const pickerId = useId()
  const messages = getWorkspaceMessages(locale)
  const [selectedTopic, setSelectedTopic] = useState<GuidelineTopicId | undefined>(undefined)
  const [viewportWidth, setViewportWidth] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 1440))
  const [sheetWidth, setSheetWidth] = useState(DEFAULT_GUIDELINE_SHEET_WIDTH)
  const [resizing, setResizing] = useState(false)
  const dragStateRef = useRef<{ startX: number; startWidth: number } | null>(null)

  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const onResize = () => setViewportWidth(window.innerWidth)
    onResize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [open])

  const maxSheetWidth = Math.max(MIN_GUIDELINE_SHEET_WIDTH, viewportWidth)
  const effectiveWidth = Math.min(maxSheetWidth, Math.max(MIN_GUIDELINE_SHEET_WIDTH, sheetWidth))
  const isMaximized = effectiveWidth >= maxSheetWidth - 40

  const topicQuery = useQuery({
    queryKey: ['outpatient-guideline-topics', scope, caseId],
    queryFn: ({ signal }) =>
      apiGet(`/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/guideline-topics`, guidelineTopicBundleSchema, signal),
    enabled: open,
    retry: false,
  })

  const items = topicQuery.error === null ? (topicQuery.data?.items ?? []) : []
  const activeTopicId = items.some(item => item.topic.id === selectedTopic)
    ? selectedTopic
    : items[0]?.topic.id
  const activeRead = items.find(item => item.topic.id === activeTopicId)

  return (
    <Sheet onOpenChange={onOpenChange} open={open}>
      <SheetContent
        className={cn(
          'flex flex-col gap-0 overflow-hidden p-0 data-[side=right]:w-auto data-[side=right]:sm:max-w-none',
          !resizing && 'transition-[width] duration-150',
        )}
        data-agent-hidden=""
        data-testid="outpatient-guideline-sheet"
        data-wide={isMaximized ? 'true' : 'false'}
        side="right"
        style={{ width: `${effectiveWidth}px`, maxWidth: '100vw' }}
      >
        {/* Left-edge drag resizer: min 384px, freely draggable up to full viewport width */}
        <div
          aria-label={zh ? '拖拽调整指南阅读抽屉宽度' : 'Resize guideline reader width'}
          aria-orientation="vertical"
          aria-valuemax={maxSheetWidth}
          aria-valuemin={MIN_GUIDELINE_SHEET_WIDTH}
          aria-valuenow={effectiveWidth}
          className="group absolute inset-y-0 left-0 z-20 flex w-2.5 -translate-x-1 cursor-col-resize items-center justify-center touch-none select-none"
          data-testid="guideline-sheet-resizer"
          onDoubleClick={() => setSheetWidth(DEFAULT_GUIDELINE_SHEET_WIDTH)}
          onKeyDown={event => {
            if (event.key === 'ArrowLeft') {
              event.preventDefault()
              setSheetWidth(prev => Math.min(maxSheetWidth, prev + 40))
            } else if (event.key === 'ArrowRight') {
              event.preventDefault()
              setSheetWidth(prev => Math.max(MIN_GUIDELINE_SHEET_WIDTH, prev - 40))
            } else if (event.key === 'Home') {
              event.preventDefault()
              setSheetWidth(MIN_GUIDELINE_SHEET_WIDTH)
            } else if (event.key === 'End') {
              event.preventDefault()
              setSheetWidth(maxSheetWidth)
            }
          }}
          onPointerCancel={() => {
            dragStateRef.current = null
            setResizing(false)
          }}
          onPointerDown={event => {
            dragStateRef.current = { startX: event.clientX, startWidth: effectiveWidth }
            setResizing(true)
            event.currentTarget.setPointerCapture?.(event.pointerId)
          }}
          onPointerMove={event => {
            const drag = dragStateRef.current
            if (!drag) return
            const delta = drag.startX - event.clientX
            setSheetWidth(Math.min(maxSheetWidth, Math.max(MIN_GUIDELINE_SHEET_WIDTH, Math.round(drag.startWidth + delta))))
          }}
          onPointerUp={event => {
            dragStateRef.current = null
            setResizing(false)
            event.currentTarget.releasePointerCapture?.(event.pointerId)
          }}
          role="separator"
          tabIndex={0}
          title={zh ? '左右拖拽自由调整宽度（双击恢复默认）' : 'Drag to resize width (double-click to reset)'}
        >
          <span
            aria-hidden="true"
            className={cn(
              'h-12 w-1 rounded-full transition-colors',
              resizing ? 'bg-info' : 'bg-border/80 group-hover:bg-info/70',
            )}
          />
        </div>

        <SheetHeader className="border-b border-border px-5 py-3.5 pr-12">
          <div className="flex items-center justify-between gap-2">
            <SheetTitle className="flex items-center gap-1.5 text-base">
              <BookOpenIcon aria-hidden="true" className="size-4 text-info" />
              <span>{zh ? '离线循证指南原文与指标对照' : 'Verified Clinical Guideline Passages'}</span>
            </SheetTitle>
            <Button
              aria-label={isMaximized ? (zh ? '恢复标准宽度' : 'Standard width') : (zh ? '展开最大宽度' : 'Maximize width')}
              aria-pressed={isMaximized}
              className="hidden h-7 gap-1 px-2 text-xs text-muted-foreground sm:inline-flex"
              data-testid="guideline-sheet-wide-toggle"
              onClick={() => setSheetWidth(isMaximized ? DEFAULT_GUIDELINE_SHEET_WIDTH : maxSheetWidth)}
              size="xs"
              type="button"
              variant="ghost"
            >
              {isMaximized
                ? <Minimize2Icon aria-hidden="true" className="size-3.5" />
                : <Maximize2Icon aria-hidden="true" className="size-3.5" />}
              <span>{isMaximized ? (zh ? '标准宽度' : 'Standard') : (zh ? '加宽阅读' : 'Maximize')}</span>
            </Button>
          </div>
          <SheetDescription className="text-xs">
            {activePackTitle
              ? (zh ? `当前专病包：${activePackTitle} · 左边缘可拖拽自由调宽（${MIN_GUIDELINE_SHEET_WIDTH}px～全屏）` : `Active pack: ${activePackTitle} · Drag left edge to resize freely`)
              : (zh ? '只读查阅离线核验指南条款 · 左边缘可拖拽自由调宽' : 'Read-only offline verified guideline passages · Drag left edge to resize')}
          </SheetDescription>
        </SheetHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-5 py-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {items.length > 0 ? (
              <div className="flex min-w-0 flex-1 items-center gap-2 text-xs">
                <label className="shrink-0 font-medium text-muted-foreground" htmlFor={pickerId}>
                  {zh ? '指南专题' : 'Topic'}
                </label>
                <div className="min-w-0 max-w-md flex-1">
                  <WorkspaceSelect
                    ariaLabel={zh ? '指南专题' : 'Guideline topic'}
                    id={pickerId}
                    items={items.map(item => ({
                      value: item.topic.id,
                      label: zh ? item.topic.titleZh : item.topic.titleEn,
                    }))}
                    onValueChange={value => {
                      if (value) setSelectedTopic(value)
                    }}
                    placeholder={zh ? '请选择指南专题' : 'Select guideline topic'}
                    value={activeTopicId ?? null}
                  />
                </div>
              </div>
            ) : null}
            <Button
              disabled={topicQuery.isFetching}
              onClick={() => { void topicQuery.refetch() }}
              size="xs"
              type="button"
              variant="outline"
            >
              <RefreshCwIcon aria-hidden="true" className="size-3" />
              {zh ? '刷新' : 'Refresh'}
            </Button>
          </div>

          {topicQuery.isPending ? (
            <p className="m-0 text-xs text-muted-foreground" role="status">
              {zh ? '正在读取经核验指南原文与客观指标…' : 'Loading verified guideline passages…'}
            </p>
          ) : topicQuery.error ? (
            <Alert variant="destructive">
              <AlertTitle>{zh ? '指南原文读取失败' : 'Failed to load guideline topics'}</AlertTitle>
              <AlertDescription>{getWorkspaceErrorMessage(topicQuery.error, messages)}</AlertDescription>
            </Alert>
          ) : activeRead ? (
            <GuidelineTopicReadBody
              caseId={caseId}
              key={activeRead.topic.id}
              preferPdfByDefault={effectiveWidth >= WIDE_PDF_DEFAULT_THRESHOLD}
              read={activeRead}
              sheetOpen={open}
              zh={zh}
            />
          ) : (
            <p className="m-0 text-xs text-muted-foreground">
              {zh ? '当前病例暂无关联的离线循证指南专题。' : 'No guideline topics linked to this case.'}
            </p>
          )}
        </div>
      </SheetContent>
    </Sheet>
  )
}
