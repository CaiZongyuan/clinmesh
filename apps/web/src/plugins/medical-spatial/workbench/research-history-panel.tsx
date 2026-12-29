import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  AlertTriangleIcon,
  HistoryIcon,
  LoaderCircleIcon,
  PlayIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
} from 'lucide-react'
import type {
  CoreArtifactSummary,
  CoreResearchRunItem,
  CoreRunReplaySnapshot,
} from '../core/core-client.ts'

export interface ResearchHistoryPanelProps {
  readonly locale: 'zh-CN' | 'en-US'
  readonly runs: readonly CoreResearchRunItem[]
  readonly artifacts: readonly CoreArtifactSummary[]
  readonly activeReplay: CoreRunReplaySnapshot | null
  readonly loading: boolean
  readonly replayingRunId: string | null
  readonly errorMessage: string | null
  readonly onRefresh: () => void
  readonly onReplayRun: (runId: string) => void
  readonly onCloseReplay: () => void
}

export function ResearchHistoryPanel({
  locale,
  runs,
  artifacts,
  activeReplay,
  loading,
  replayingRunId,
  errorMessage,
  onRefresh,
  onReplayRun,
  onCloseReplay,
}: ResearchHistoryPanelProps): React.JSX.Element {
  const zh = locale === 'zh-CN'

  return (
    <div className="space-y-3 text-xs" data-testid="ms-history-panel">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
          <HistoryIcon aria-hidden="true" className="size-3.5 text-info" />
          <span>{zh ? `研究执行记录 (${runs.length})` : `Research Runs (${runs.length})`}</span>
        </span>
        <Button
          aria-label={zh ? '刷新研究执行记录' : 'Refresh research runs'}
          disabled={loading}
          onClick={onRefresh}
          size="icon-xs"
          type="button"
          variant="ghost"
        >
          <RefreshCwIcon aria-hidden="true" className="size-3" />
        </Button>
      </div>

      {errorMessage !== null ? (
        <Alert variant="destructive">
          <AlertTriangleIcon aria-hidden="true" />
          <AlertDescription className="text-xs">{errorMessage}</AlertDescription>
        </Alert>
      ) : null}

      {/* Read-only zero-side-effect replay viewer */}
      {activeReplay !== null ? (
        <div className="space-y-2 rounded-md border border-info/60 bg-muted/20 p-2.5" data-testid="ms-run-replay-card">
          <div className="flex items-center justify-between gap-1.5">
            <span className="inline-flex items-center gap-1 font-semibold text-foreground">
              <ShieldCheckIcon aria-hidden="true" className="size-3.5 text-success" />
              <span>{zh ? '只读无副作用回放' : 'Read-only Replay'}</span>
            </span>
            <Button onClick={onCloseReplay} size="xs" type="button" variant="ghost">
              {zh ? '关闭' : 'Close'}
            </Button>
          </div>
          <dl className="space-y-0.5 font-mono text-[10px] text-muted-foreground">
            <div className="flex justify-between gap-2">
              <dt className="font-sans">Run ID</dt>
              <dd className="truncate text-foreground">{activeReplay.runId}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="font-sans">{zh ? '引擎 / 算法' : 'Engine'}</dt>
              <dd className="text-foreground">{activeReplay.engineVersion} · v{activeReplay.algorithmVersion}</dd>
            </div>
            {activeReplay.manifestRef ? (
              <div className="flex justify-between gap-2">
                <dt className="font-sans">{zh ? '归档清单' : 'Manifest'}</dt>
                <dd className="text-foreground">{activeReplay.manifestRef.id}@{activeReplay.manifestRef.revision}</dd>
              </div>
            ) : null}
          </dl>
          {activeReplay.steps.length > 0 ? (
            <ol className="max-h-36 space-y-1 overflow-y-auto border-t pt-2 font-mono text-[10px]">
              {activeReplay.steps.map((step, idx) => (
                <li className="flex items-center justify-between gap-2" key={step.stepId}>
                  <span className="truncate text-foreground">{idx + 1}. {step.operationId}</span>
                  <Badge className="h-4 px-1 text-[9px]" variant="secondary">{step.status}</Badge>
                </li>
              ))}
            </ol>
          ) : (
            <p className="text-[11px] text-muted-foreground">
              {zh ? '该归档记录未包含细粒度步骤条目。' : 'No recorded step entries in this archive.'}
            </p>
          )}
        </div>
      ) : null}

      {/* Runs list */}
      {runs.length === 0 ? (
        <p className="rounded-md border border-dashed p-3 text-center text-[11px] text-muted-foreground">
          {zh
            ? '当前项目暂无已归档的研究运行记录；执行 AI 分割或批量管线后可在此只读回放溯源。'
            : 'No archived research runs yet.'}
        </p>
      ) : (
        <div className="space-y-1.5">
          {runs.map(run => (
            <div
              className="flex items-center justify-between gap-2 rounded-md border bg-background p-2"
              data-testid={`ms-run-item-${run.runId}`}
              key={run.runId}
            >
              <div className="min-w-0">
                <div className="truncate font-medium text-foreground">{run.title}</div>
                <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                  <Badge className="h-4 px-1 text-[9px]" variant="outline">{run.status}</Badge>
                  <span className="truncate font-mono">{run.runId}</span>
                </div>
              </div>
              <Button
                data-testid={`ms-run-replay-btn-${run.runId}`}
                disabled={replayingRunId === run.runId}
                onClick={() => onReplayRun(run.runId)}
                size="xs"
                type="button"
                variant="outline"
              >
                {replayingRunId === run.runId ? (
                  <LoaderCircleIcon aria-hidden="true" className="size-3 animate-spin" />
                ) : (
                  <PlayIcon aria-hidden="true" className="size-3" />
                )}
                <span>{zh ? '回放' : 'Replay'}</span>
              </Button>
            </div>
          ))}
        </div>
      )}

      {/* Project Artifact Provenance Summary */}
      <div className="space-y-1.5 border-t pt-3">
        <div className="font-medium text-muted-foreground">
          {zh ? `项目工件版本溯源 (${artifacts.length})` : `Artifact Revisions (${artifacts.length})`}
        </div>
        <div className="space-y-1">
          {artifacts.map(art => (
            <div className="flex items-center justify-between gap-2 rounded bg-muted/25 px-2 py-1 text-[11px]" key={art.id}>
              <span className="truncate text-foreground">{art.name ?? art.id}</span>
              <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                {art.kind} · v{art.latestRevision}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
