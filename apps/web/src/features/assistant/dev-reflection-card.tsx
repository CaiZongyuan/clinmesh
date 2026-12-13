import type {
  AgentDevReflection,
  AgentDevReflectionCategory,
} from '@clinmesh/contracts/agent-sessions'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { CheckIcon, CopyIcon, SparklesIcon } from 'lucide-react'
import { useState } from 'react'

const DEV_REFLECTION_CATEGORY_LABELS: Readonly<Record<AgentDevReflectionCategory, { zh: string; en: string }>> = {
  'missing-field': { zh: '字段缺失', en: 'Missing field' },
  'schema-friction': { zh: '参数契约摩擦', en: 'Schema friction' },
  'version-conflict': { zh: '乐观锁版本冲突', en: 'Version conflict' },
  'approval-fatigue': { zh: '审批打断过多', en: 'Approval fatigue' },
  'slow-loop': { zh: '多步往返偏慢', en: 'Slow multi-step loop' },
  'ui-bridge-mismatch': { zh: '界面桥接偏差', en: 'UI bridge mismatch' },
  'prompt-gap': { zh: '提示词或指引缺口', en: 'Prompt / playbook gap' },
  'tool-error': { zh: '工具执行失败', en: 'Tool execution error' },
}

function buildDevReflectionCopyBrief(reflection: AgentDevReflection): string {
  return [
    `# [ClinMesh Dev Reflection] ${reflection.title}`,
    `- 分类：${reflection.category}`,
    `- 涉及工具：${reflection.affectedTools.join(', ') || '无'}`,
    `- 遥测：${reflection.telemetry.turnToolCalls} 次调用 / ${reflection.telemetry.turnErrors} 次失败 / ${reflection.telemetry.turnApprovals} 次审批 / ${reflection.telemetry.turnDurationMs}ms`,
    `- 现象：${reflection.symptom}`,
    `- 根因假设：${reflection.rootCause}`,
    `- 建议改造：${reflection.suggestedFix}`,
  ].join('\n')
}

export function DevReflectionCard({
  reflection,
  pending,
  onAction,
  onCopy,
  zh,
}: {
  reflection: AgentDevReflection
  pending: boolean
  onAction: (reflectionId: string, action: 'save' | 'dismiss') => void
  onCopy?: ((brief: string) => void) | undefined
  zh: boolean
}): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  const categoryLabel = DEV_REFLECTION_CATEGORY_LABELS[reflection.category]

  const handleCopyBrief = async () => {
    const brief = buildDevReflectionCopyBrief(reflection)
    if (onCopy !== undefined) {
      onCopy(brief)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1_600)
      return
    }
    try {
      await navigator.clipboard?.writeText(brief)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1_600)
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  }

  return (
    <div
      aria-label={reflection.title}
      className="flex flex-col gap-2 rounded-lg border border-info/50 bg-info/10 p-2.5 text-xs"
      data-testid="assistant-dev-reflection-card"
      role="region"
    >
      <div className="flex items-start gap-2">
        <SparklesIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-info" />
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-foreground">{reflection.title}</span>
            <Badge className="px-1.5 py-0 text-[0.625rem]" variant="secondary">
              {zh ? '开发期优化建议' : 'Dev reflection'}
            </Badge>
            <Badge className="px-1.5 py-0 text-[0.625rem]" variant="outline">
              {zh ? categoryLabel.zh : categoryLabel.en}
            </Badge>
          </div>
          <p className="text-[0.75rem] leading-snug text-muted-foreground">{reflection.symptom}</p>
        </div>
      </div>

      <div className="space-y-1 rounded-md border border-border/70 bg-background/85 px-2.5 py-2 text-[0.75rem] leading-snug">
        <div>
          <span className="font-medium text-foreground">{zh ? '根因判断：' : 'Root cause: '}</span>
          <span className="text-muted-foreground">{reflection.rootCause}</span>
        </div>
        <div>
          <span className="font-medium text-foreground">{zh ? '建议改造：' : 'Suggested fix: '}</span>
          <span className="text-foreground">{reflection.suggestedFix}</span>
        </div>
        {reflection.affectedTools.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1 pt-0.5">
            <span className="text-[0.6875rem] text-muted-foreground">{zh ? '涉及工具：' : 'Tools:'}</span>
            {reflection.affectedTools.map(tool => (
              <code
                className="rounded border border-border/70 bg-muted/60 px-1 py-0.5 font-mono text-[0.625rem] text-foreground"
                key={tool}
              >
                {tool}
              </code>
            ))}
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        {reflection.status === 'saved' && reflection.savedPath ? (
          <span
            className="truncate font-mono text-[0.6875rem] text-foreground"
            data-testid="assistant-dev-reflection-saved-path"
          >
            {zh ? `已记录：${reflection.savedPath}` : `Saved: ${reflection.savedPath}`}
          </span>
        ) : (
          <span className="text-[0.6875rem] text-muted-foreground tabular-nums">
            {zh
              ? `本轮 ${reflection.telemetry.turnToolCalls} 次调用 · ${reflection.telemetry.turnErrors} 次失败 · ${(reflection.telemetry.turnDurationMs / 1000).toFixed(1)}s（可在设置 → 开发者 → 工具调用反思调整阈值）`
              : `${reflection.telemetry.turnToolCalls} calls · ${reflection.telemetry.turnErrors} errors · ${(reflection.telemetry.turnDurationMs / 1000).toFixed(1)}s (tune in Settings → Developer)`}
          </span>
        )}

        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            data-testid="assistant-dev-reflection-copy"
            onClick={() => { void handleCopyBrief() }}
            size="xs"
            type="button"
            variant="ghost"
          >
            {copied ? <CheckIcon aria-hidden="true" className="size-3 text-success" /> : <CopyIcon aria-hidden="true" className="size-3" />}
            {copied ? (zh ? '已复制简报' : 'Copied') : (zh ? '复制研发简报' : 'Copy brief')}
          </Button>
          <Button
            agentResponsibility
            data-testid="assistant-dev-reflection-dismiss"
            disabled={pending}
            onClick={() => onAction(reflection.reflectionId, 'dismiss')}
            size="xs"
            type="button"
            variant="outline"
          >
            {zh ? '忽略' : 'Dismiss'}
          </Button>
          {reflection.status !== 'saved' ? (
            <Button
              agentResponsibility
              data-testid="assistant-dev-reflection-save"
              disabled={pending}
              onClick={() => onAction(reflection.reflectionId, 'save')}
              size="xs"
              type="button"
              variant="default"
            >
              <CheckIcon aria-hidden="true" className="size-3.5" />
              {zh ? '记录到反思队列' : 'Save reflection'}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  )
}
