import { useMemo, useState } from 'react'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import type {
  MechanismFailureClass,
  MechanismFailureRow,
  MechanismRetryPolicy,
} from '../../../../scripts/extractors/extract-mechanisms.ts'
import { PortalLink } from '../../portal/portal-link.tsx'

const FAILURE_CLASSES: readonly MechanismFailureClass[] = [
  'validation',
  'authorization',
  'conflict',
  'transient',
  'ambiguous',
  'invariant',
]

const FAILURE_CLASS_BADGE: Record<
  MechanismFailureClass,
  { readonly variant: 'outline' | 'info' | 'warning' | 'destructive' | 'secondary' }
> = {
  validation: { variant: 'outline' },
  authorization: { variant: 'destructive' },
  conflict: { variant: 'warning' },
  transient: { variant: 'info' },
  ambiguous: { variant: 'destructive' },
  invariant: { variant: 'secondary' },
}

function retryPolicyVariant(
  policy: MechanismRetryPolicy,
): 'destructive' | 'warning' | 'info' | 'secondary' {
  if (policy === 'query-receipt-first') return 'destructive'
  if (policy === 'refresh-then-resubmit') return 'warning'
  if (policy === 'bounded-retry') return 'info'
  return 'secondary'
}

export function FailureMatrixPanel({
  rows,
}: {
  readonly rows: readonly MechanismFailureRow[]
}): React.JSX.Element {
  const [failureFilter, setFailureFilter] = useState<'all' | MechanismFailureClass>('all')
  const [retryFilter, setRetryFilter] = useState<'all' | MechanismRetryPolicy>('all')

  const filteredFailures = useMemo(
    () => rows.filter(row => {
      if (failureFilter !== 'all' && row.failureClass !== failureFilter) return false
      if (retryFilter !== 'all' && row.retryPolicy !== retryFilter) return false
      return true
    }),
    [rows, failureFilter, retryFilter],
  )

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card p-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-xs font-medium text-muted-foreground">六类失败语义：</span>
          <Button
            aria-pressed={failureFilter === 'all'}
            onClick={() => { setFailureFilter('all') }}
            size="xs"
            type="button"
            variant={failureFilter === 'all' ? 'default' : 'outline'}
          >
            全部 ({rows.length})
          </Button>
          {FAILURE_CLASSES.map(cls => (
            <Button
              aria-pressed={failureFilter === cls}
              key={cls}
              onClick={() => { setFailureFilter(cls) }}
              size="xs"
              type="button"
              variant={failureFilter === cls ? 'default' : 'outline'}
            >
              {cls}
            </Button>
          ))}
        </div>

        <SegmentedControl
          aria-label="按恢复策略筛选"
          onValueChange={val => {
            if (
              val === 'all'
              || val === 'no-retry'
              || val === 'refresh-then-resubmit'
              || val === 'query-receipt-first'
              || val === 'bounded-retry'
            ) {
              setRetryFilter(val)
            }
          }}
          value={retryFilter}
        >
          <SegmentedControlItem value="all">全部动作</SegmentedControlItem>
          <SegmentedControlItem value="query-receipt-first">先查回执</SegmentedControlItem>
          <SegmentedControlItem value="refresh-then-resubmit">刷新重提</SegmentedControlItem>
          <SegmentedControlItem value="bounded-retry">有界重试</SegmentedControlItem>
          <SegmentedControlItem value="no-retry">禁止重试</SegmentedControlItem>
        </SegmentedControl>
      </div>

      <div className="rounded-xl border border-border bg-card">
        <Table aria-label="失败语义与恢复决策矩阵">
          <TableHeader>
            <TableRow>
              <TableHead>失败语义 / 错误码</TableHead>
              <TableHead>触发条件</TableHead>
              <TableHead>事务与审计行为</TableHead>
              <TableHead>客户端恢复决策（严禁 vs 正确）</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {filteredFailures.length === 0 ? (
              <TableRow>
                <TableCell className="py-6 text-center text-xs text-muted-foreground" colSpan={4}>
                  <div className="flex flex-col items-center gap-2">
                    <span>当前失败类别与恢复策略组合下无匹配项。</span>
                    <Button
                      onClick={() => {
                        setFailureFilter('all')
                        setRetryFilter('all')
                      }}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      重置失败矩阵筛选
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ) : (
              filteredFailures.map(row => (
                <TableRow key={row.id}>
                  <TableCell className="align-top whitespace-normal">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant={FAILURE_CLASS_BADGE[row.failureClass].variant}>{row.failureClass}</Badge>
                      <Badge variant="outline">{row.httpStatus}</Badge>
                    </div>
                    <div className="mt-1.5 font-mono text-xs font-semibold text-foreground">{row.errorCode}</div>
                    <div className="mt-1 text-[11px] text-muted-foreground">{row.failureClassZh}</div>
                  </TableCell>
                  <TableCell className="max-w-[260px] align-top text-xs leading-relaxed whitespace-normal text-foreground">
                    {row.trigger}
                  </TableCell>
                  <TableCell className="max-w-[260px] align-top text-xs leading-relaxed whitespace-normal text-muted-foreground">
                    {row.txAndAuditBehavior}
                    <div className="mt-1.5 font-mono text-[10px]">
                      <PortalLink className="text-info hover:underline" to={row.docRoute}>
                        {row.docCitation}
                      </PortalLink>
                    </div>
                  </TableCell>
                  <TableCell className="max-w-[300px] align-top text-xs leading-relaxed whitespace-normal">
                    <Badge variant={retryPolicyVariant(row.retryPolicy)}>{row.retryPolicyLabel}</Badge>
                    <div className="mt-1.5 text-destructive">
                      <strong>严禁：</strong>{row.forbiddenAction}
                    </div>
                    <div className="mt-1 text-foreground">
                      <strong>正确：</strong>{row.recoveryAction}
                    </div>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  )
}
