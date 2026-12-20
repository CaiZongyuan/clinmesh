import type { AgentContentBlock } from '@clinmesh/contracts/agent-sessions'
import { useMemo, useRef } from 'react'
import { SectionErrorBoundary } from '../../shell/runtime-error-boundary.tsx'
import { MarkdownRenderer } from './markdown-renderer.tsx'
import { useStreamingTextReveal } from './assistant-stream-motion.ts'
import type { AssistantReasoningDisplay } from './assistant-ux-storage.ts'
import { WorkProcessBlock } from './work-process-block.tsx'

type ThinkingBlock = Extract<AgentContentBlock, { type: 'thinking' }>
type ToolCallBlock = Extract<AgentContentBlock, { type: 'tool-call' }>

type ContentSegment =
  | {
      kind: 'process'
      key: string
      thinkingBlocks: ThinkingBlock[]
      toolBlocks: ToolCallBlock[]
    }
  | {
      kind: 'text'
      key: string
      text: string
    }
  | {
      kind: 'other'
      key: string
      block: AgentContentBlock
    }

function groupOrderedSegments(
  messageId: string,
  blocks: readonly AgentContentBlock[],
): ContentSegment[] {
  const segments: ContentSegment[] = []
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index]!
    if (block.type === 'thinking' || block.type === 'tool-call') {
      const prev = segments[segments.length - 1]
      if (prev && prev.kind === 'process') {
        if (block.type === 'thinking') prev.thinkingBlocks.push(block)
        else prev.toolBlocks.push(block)
      } else {
        segments.push({
          kind: 'process',
          key: `${messageId}-proc-${index}`,
          thinkingBlocks: block.type === 'thinking' ? [block] : [],
          toolBlocks: block.type === 'tool-call' ? [block] : [],
        })
      }
      continue
    }
    if (block.type === 'text') {
      if (block.text.length === 0) continue
      const prev = segments[segments.length - 1]
      if (prev && prev.kind === 'text') {
        prev.text = `${prev.text}\n\n${block.text}`
      } else {
        segments.push({
          kind: 'text',
          key: `${messageId}-text-${index}`,
          text: block.text,
        })
      }
      continue
    }
    segments.push({
      kind: 'other',
      key: `${messageId}-other-${index}`,
      block,
    })
  }
  return segments
}

function StreamingMarkdownSegment({
  content,
  streaming,
  streamReveal,
  firstProse,
  onMouseUp,
  zh,
}: {
  content: string
  streaming: boolean
  streamReveal: boolean
  firstProse: boolean
  onMouseUp?: (() => void) | undefined
  zh: boolean
}): React.JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null)
  useStreamingTextReveal(containerRef, content.length, streaming, streamReveal)

  return (
    <div
      className="cm-assistant-prose"
      data-cm-first-prose={firstProse ? 'true' : undefined}
      data-streaming={streaming ? 'true' : 'false'}
      onMouseUp={onMouseUp}
      ref={containerRef}
    >
      <MarkdownRenderer content={content} zh={zh} />
    </div>
  )
}

export interface AgentContentRendererProps {
  messageId: string
  blocks: readonly AgentContentBlock[]
  streaming: boolean
  startedAtIso: string
  durationMs?: number | null | undefined
  reasoningDisplay: AssistantReasoningDisplay
  showLiveThinking: boolean
  streamReveal: boolean
  onProseMouseUp?: (() => void) | undefined
  renderExtensionBlock?: ((block: AgentContentBlock) => React.ReactNode) | undefined
  zh: boolean
}

/**
 * Shared ordered content block renderer for both the right-side Clinician Assistant drawer
 * and full-screen /chat. Preserves exact block ordering (process -> text -> widget/artifact -> text)
 * while coalescing contiguous thinking/tool-call sequences into WorkProcessBlock disclosures.
 */
export function AgentContentRenderer({
  messageId,
  blocks,
  streaming,
  startedAtIso,
  durationMs,
  reasoningDisplay,
  showLiveThinking,
  streamReveal,
  onProseMouseUp,
  renderExtensionBlock,
  zh,
}: AgentContentRendererProps): React.JSX.Element {
  const segments = useMemo(
    () => groupOrderedSegments(messageId, blocks),
    [blocks, messageId],
  )
  const lastSegmentIndex = segments.length - 1

  const firstTextSegmentIndex = segments.findIndex(seg => seg.kind === 'text')

  const locale = zh ? 'zh-CN' : 'en-US'

  return (
    <>
      {segments.map((segment, index) => {
        const isLastSegment = index === lastSegmentIndex
        if (segment.kind === 'process') {
          return (
            <SectionErrorBoundary
              key={segment.key}
              locale={locale}
              resetKey={segment.key}
              sectionLabel={zh ? '思考与工具过程' : 'Reasoning & tools'}
              variant="inline"
            >
              <WorkProcessBlock
                defaultOpenWhenStreaming={showLiveThinking}
                durationMs={isLastSegment ? durationMs : null}
                reasoningDisplay={reasoningDisplay}
                startedAtIso={startedAtIso}
                streaming={streaming && isLastSegment}
                thinkingBlocks={segment.thinkingBlocks}
                toolBlocks={segment.toolBlocks}
                zh={zh}
              />
              {segment.toolBlocks.map(block => block.name === 'ask_patient' && block.status === 'done' && !block.isError && block.output
                ? <p className="whitespace-pre-wrap rounded-md bg-muted px-3 py-2 text-sm" key={block.callId}>{block.output}</p>
                : null)}
            </SectionErrorBoundary>
          )
        }
        if (segment.kind === 'text') {
          return (
            <StreamingMarkdownSegment
              content={segment.text}
              firstProse={index === firstTextSegmentIndex}
              key={segment.key}
              onMouseUp={onProseMouseUp}
              streamReveal={streamReveal}
              streaming={streaming && isLastSegment}
              zh={zh}
            />
          )
        }
        if (renderExtensionBlock !== undefined) {
          return (
            <div className="min-w-0" key={segment.key}>
              <SectionErrorBoundary
                locale={locale}
                resetKey={segment.key}
                sectionLabel={zh ? '交互视图组件' : 'Interactive block'}
                testId="assistant-extension-error-boundary"
                variant="inline"
              >
                {renderExtensionBlock(segment.block)}
              </SectionErrorBoundary>
            </div>
          )
        }
        return null
      })}
    </>
  )
}
