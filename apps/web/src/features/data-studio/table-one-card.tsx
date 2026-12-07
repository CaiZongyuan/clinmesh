import type { AnalyticsDatasetDescriptor } from '@clinmesh/contracts/analytics'
import type { DatasetProfileReport } from '@clinmesh/contracts/data-sources'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { CheckIcon, ClipboardCopyIcon, Table2Icon } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export interface TableOneCardProps {
  readonly dataset: AnalyticsDatasetDescriptor
  readonly profile: DatasetProfileReport | undefined
  readonly locale: WorkspaceLocale
}

function fmt(val: number | undefined, digits = 1): string {
  if (val === undefined || !Number.isFinite(val)) return '—'
  return Number.isInteger(val) ? String(val) : val.toFixed(digits)
}

interface TableOneRow {
  readonly variable: string
  readonly kind: 'continuous' | 'categorical' | 'protected'
  readonly summary: string
  readonly secondary: string
  readonly missingText: string
}

/**
 * Publication-ready Clinical Baseline Characteristics (Table 1) generator.
 * Summarizes continuous variables as Mean ± SD & Median [IQR] and categorical variables by levels,
 * with 1-click TSV copy for Word/Excel/manuscript drafting.
 */
export function TableOneCard({
  dataset,
  profile,
  locale,
}: TableOneCardProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [copied, setCopied] = useState(false)

  const rows = useMemo<readonly TableOneRow[]>(() => {
    if (profile && profile.columns.length > 0) {
      return profile.columns.map(col => {
        const missingPct = `${(col.missingRate * 100).toFixed(1)}%`
        if (col.topValuesRedactedReason === 'identifier-column') {
          return {
            variable: col.name,
            kind: 'protected',
            summary: zh ? '已自动脱敏隐藏明细' : 'Redacted identifier',
            secondary: `${col.distinctCount.toLocaleString()} ${zh ? '个独立值' : 'distinct'}`,
            missingText: missingPct,
          }
        }
        if (col.mean !== undefined || col.p50 !== undefined) {
          const meanSd = col.mean !== undefined
            ? `${fmt(col.mean)} ± ${fmt(col.stddev)}`
            : '—'
          const medianIqr = col.p50 !== undefined
            ? `${fmt(col.p50)} [${fmt(col.p25)}–${fmt(col.p75)}]`
            : `${fmt(col.min)}–${fmt(col.max)}`
          return {
            variable: col.name,
            kind: 'continuous',
            summary: meanSd,
            secondary: medianIqr,
            missingText: missingPct,
          }
        }
        const topSummary = col.topValues && col.topValues.length > 0
          ? col.topValues
              .slice(0, 3)
              .map(tv => {
                const pct = col.rowCount > 0 ? ((tv.count / col.rowCount) * 100).toFixed(1) : '0.0'
                return `${tv.value}: ${tv.count} (${pct}%)`
              })
              .join('；')
          : `${col.distinctCount.toLocaleString()} ${zh ? '个分类水平' : 'levels'}`
        return {
          variable: col.name,
          kind: 'categorical',
          summary: topSummary,
          secondary: `${col.distinctCount.toLocaleString()} ${zh ? '类' : 'levels'}`,
          missingText: missingPct,
        }
      })
    }
    return dataset.columns.map(col => ({
      variable: col.label ?? col.name,
      kind: col.type === 'number' ? 'continuous' : 'categorical',
      summary: zh ? '加载质量画像后自动汇总' : 'Summary available after profile loads',
      secondary: col.type,
      missingText: '—',
    }))
  }, [dataset.columns, profile, zh])

  const handleCopyTsv = () => {
    const header = zh
      ? '临床变量\t类型\t均值±标准差 / 构成比\t中位数 [IQR] / 水平数\t缺失率'
      : 'Variable\tType\tMean ± SD / Distribution\tMedian [IQR] / Levels\tMissing %'
    const lines = rows.map(r => `${r.variable}\t${r.kind}\t${r.summary}\t${r.secondary}\t${r.missingText}`)
    const tsv = [header, ...lines].join('\n')
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(tsv).then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 2000)
      }).catch(() => {})
    }
  }

  const totalN = profile?.rowCount ?? dataset.rowCountEstimate

  return (
    <Card data-testid="clinical-table-one-card">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Table2Icon aria-hidden="true" className="size-4 text-primary" />
            <div>
              <CardTitle className="text-sm">
                {zh ? 'Table 1 · 临床基线特征自动汇总' : 'Table 1 · Clinical Baseline Characteristics'}
              </CardTitle>
              <CardDescription className="text-xs">
                {zh
                  ? `${dataset.title}${totalN !== undefined ? `（总样本 N = ${totalN.toLocaleString()}）` : ''} · 连续变量展示 Mean ± SD 与中位数 [IQR]，分类变量展示构成比`
                  : `${dataset.title}${totalN !== undefined ? ` (N = ${totalN.toLocaleString()})` : ''} · Continuous as Mean ± SD / Median [IQR]`}
              </CardDescription>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Badge variant={dataset.nature === 'observed' ? 'success' : 'secondary'}>
              {dataset.nature === 'observed'
                ? (zh ? '可发表基线' : 'Observed')
                : (zh ? '演示基线' : 'Simulated')}
            </Badge>
            <Button
              data-testid="copy-table-one-tsv-btn"
              onClick={handleCopyTsv}
              size="xs"
              type="button"
              variant="outline"
            >
              {copied ? (
                <CheckIcon aria-hidden="true" className="size-3.5 text-success" />
              ) : (
                <ClipboardCopyIcon aria-hidden="true" className="size-3.5" />
              )}
              <span>{copied ? (zh ? '已复制 TSV' : 'Copied TSV') : (zh ? '复制 Table 1 (TSV)' : 'Copy TSV')}</span>
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        <div className="overflow-x-auto rounded-lg border border-border">
          <Table className="text-xs">
            <TableHeader>
              <TableRow className="bg-muted/40">
                <TableHead>{zh ? '基线变量 (Characteristic)' : 'Characteristic'}</TableHead>
                <TableHead>{zh ? 'Mean ± SD / 频数 (%)' : 'Mean ± SD / Distribution'}</TableHead>
                <TableHead>{zh ? 'Median [P25–P75] / 水平' : 'Median [IQR] / Levels'}</TableHead>
                <TableHead className="text-right">{zh ? '缺失率' : 'Missing %'}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.slice(0, 12).map(row => (
                <TableRow key={row.variable}>
                  <TableCell className="font-medium text-foreground">
                    <span>{row.variable}</span>
                    {row.kind === 'protected' ? (
                      <Badge className="ml-1.5 text-[10px]" variant="secondary">PII</Badge>
                    ) : null}
                  </TableCell>
                  <TableCell className="tabular-nums text-foreground">{row.summary}</TableCell>
                  <TableCell className="tabular-nums text-muted-foreground">{row.secondary}</TableCell>
                  <TableCell className="text-right font-mono text-[11px] tabular-nums text-muted-foreground">
                    {row.missingText}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  )
}
