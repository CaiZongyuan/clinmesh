import { useMemo, useState } from 'react'
import CheckIcon from 'kubai-icons-react/line/icons/check'
import Code2Icon from 'kubai-icons-react/line/icons/code'
import CopyIcon from 'kubai-icons-react/line/icons/copy'
import TerminalIcon from 'kubai-icons-react/line/icons/terminal'
import type { OperationCatalogEntry } from '../../../../scripts/extractors/extract-operations.ts'
import {
  buildAgentToolSnippet,
  buildCliSnippet,
  buildHttpSnippet,
  buildSyntheticPayload,
} from './operation-helpers.ts'

export type ConsoleTabId = 'cli' | 'payload' | 'http' | 'agent'

const CONSOLE_TABS: readonly {
  readonly id: ConsoleTabId
  readonly label: string
  readonly caption: string
}[] = [
  {
    id: 'cli',
    label: 'CLI 调用',
    caption: '真实 cliPath 命令与回执恢复流（合成参数占位）',
  },
  {
    id: 'payload',
    label: '合成载荷 JSON',
    caption: '合成示例载荷（基于真实输入 Zod Schema 推演，不含真实患者数据）',
  },
  {
    id: 'http',
    label: 'HTTP 请求',
    caption: '合成 HTTP 报文示例（实际运行依赖受信会话与角色上下文）',
  },
  {
    id: 'agent',
    label: 'Agent Tool',
    caption: 'Agent 原位工具调用映射（合成示例参数）',
  },
]

export function OperationConsole({
  op,
}: {
  readonly op: OperationCatalogEntry
}): React.JSX.Element {
  const [consoleTab, setConsoleTab] = useState<ConsoleTabId>('cli')
  const [copied, setCopied] = useState(false)

  const snippets = useMemo<Record<ConsoleTabId, string>>(() => ({
    cli: buildCliSnippet(op),
    payload: JSON.stringify(buildSyntheticPayload(op.input), null, 2),
    http: buildHttpSnippet(op),
    agent: buildAgentToolSnippet(op),
  }), [op])

  const activeText = snippets[consoleTab]
  const activeMeta = CONSOLE_TABS.find(tab => tab.id === consoleTab) ?? CONSOLE_TABS[0]!

  const handleCopy = () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return
    void navigator.clipboard.writeText(activeText).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    })
  }

  return (
    <div
      className="dark overflow-hidden rounded-xl border border-border bg-app-shell text-foreground shadow-sm"
      data-slot="operation-console"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border bg-card px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <TerminalIcon className="size-3.5 shrink-0 text-info" aria-hidden="true" />
          <span className="truncate font-mono text-xs text-foreground">{op.cliCommand}</span>
        </div>
        <button
          type="button"
          onClick={handleCopy}
          aria-label={`复制${activeMeta.label}示例`}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border bg-muted px-2 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-secondary"
        >
          {copied
            ? <CheckIcon className="size-3 text-success" aria-hidden="true" />
            : <CopyIcon className="size-3" aria-hidden="true" />}
          {copied ? '已复制' : '复制'}
        </button>
      </div>

      <div
        role="tablist"
        aria-label="调用示例控制台视图"
        className="flex flex-wrap items-center gap-1 border-b border-border bg-background px-3 py-2 text-xs"
      >
        {CONSOLE_TABS.map(tab => {
          const isSelected = consoleTab === tab.id
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={isSelected}
              onClick={() => setConsoleTab(tab.id)}
              className={`cursor-pointer rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                isSelected
                  ? 'bg-accent text-accent-foreground ring-1 ring-info/40'
                  : 'text-muted-foreground hover:bg-muted hover:text-foreground'
              }`}
            >
              {tab.label}
            </button>
          )
        })}
      </div>

      <div role="tabpanel" aria-label={activeMeta.label} className="p-3.5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[10px] text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <Code2Icon className="size-3 text-info" aria-hidden="true" />
            {activeMeta.caption}
          </span>
          <span className="inline-flex items-center gap-1.5 font-mono">
            <span className="rounded border border-info/30 bg-info/10 px-1.5 py-0.5 text-[10px] text-info">
              合成数据
            </span>
            <span>v{op.version}</span>
          </span>
        </div>
        <pre className="max-h-[380px] overflow-auto rounded-lg border border-border/60 bg-background p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words text-foreground">
          {activeText}
        </pre>
      </div>
    </div>
  )
}
