import type { AgentContentBlock } from '@clinmesh/contracts/agent-sessions'
import { Button } from '@clinmesh/ui/components/button'
import { CrosshairIcon } from 'lucide-react'
import { useMemo } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { locateClinicalProposalTarget } from './locator-store.ts'
import {
  extractProposalReceiptsFromBlocks,
  type ProposalReceiptTarget,
} from './merge-layer.ts'

/**
 * 右栏单行起草回执（B2）：
 * - 单轮助手多次在中栏起草时合并为一行，不携带修订号与时间戳；
 * - 严禁出现采纳、批准或签批按钮；
 * - 点击「定位」通知中栏切换至目标页签（已在目标页签时仅滚动并轻闪对应位置）。
 */
export function AssistantProposalReceipt({
  blocks,
  locale,
  onLocate,
}: {
  readonly blocks: readonly AgentContentBlock[]
  readonly locale: WorkspaceLocale
  readonly onLocate?: ((target: ProposalReceiptTarget) => void) | undefined
}): React.JSX.Element | null {
  const receipts = useMemo(
    () => extractProposalReceiptsFromBlocks(blocks, locale),
    [blocks, locale],
  )

  if (receipts.length === 0) return null

  return (
    <div className="flex flex-col gap-1" data-testid="assistant-proposal-receipts">
      {receipts.map((receipt) => (
        <div
          className="flex items-center justify-between gap-2 rounded-md border border-info/35 bg-info/8 px-2.5 py-1.5 text-xs text-foreground"
          data-receipt-kind={receipt.kind}
          data-testid={`assistant-proposal-receipt-${receipt.kind}`}
          key={receipt.kind}
          role="status"
        >
          <span className="min-w-0 flex-1 truncate">{receipt.summaryText}</span>
          <Button
            className="h-6 shrink-0 gap-1 px-1.5 text-xs text-info hover:text-info"
            data-testid={`assistant-proposal-locate-${receipt.kind}`}
            onClick={() => {
              if (onLocate !== undefined) {
                onLocate(receipt.target)
              } else {
                locateClinicalProposalTarget(receipt.target)
              }
            }}
            size="xs"
            type="button"
            variant="ghost"
          >
            <CrosshairIcon aria-hidden="true" className="size-3" />
            <span>{receipt.locateLabel}</span>
          </Button>
        </div>
      ))}
    </div>
  )
}
