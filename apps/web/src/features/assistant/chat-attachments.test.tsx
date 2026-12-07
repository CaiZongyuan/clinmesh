// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentSessionMessage } from '@clinmesh/contracts/agent-sessions'
import { AssistantComposer } from './assistant-composer.tsx'
import { AssistantTurnView } from './assistant-turn-components.tsx'
import type { DraftChatAttachment } from './use-chat-attachments.ts'

afterEach(() => {
  cleanup()
})

function renderWithQueryClient(ui: ReactNode) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  })
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
}

function buildComposerProps(overrides: Partial<Parameters<typeof AssistantComposer>[0]> = {}) {
  return {
    value: '',
    onChange: vi.fn(),
    onSend: vi.fn(),
    onStop: vi.fn(),
    onOpenContextInspector: vi.fn(),
    onCompact: vi.fn(),
    onReset: vi.fn(),
    onOpenSideChat: vi.fn(),
    onOpenInstructions: vi.fn(),
    onExport: vi.fn(),
    contextInspectorOpen: false,
    latestContextCall: null,
    catalog: undefined,
    catalogFetching: false,
    onRefreshCatalog: vi.fn(),
    queuedInputs: [],
    onRecallQueuedInput: vi.fn(),
    recallPending: false,
    quotedText: null,
    onClearQuote: vi.fn(),
    clinicalEntities: [],
    attachedEntities: [],
    onAttachEntity: vi.fn(),
    onRemoveEntity: vi.fn(),
    isRunning: false,
    sendPending: false,
    stopPending: false,
    zh: true,
    ...overrides,
  }
}

describe('Chat image & file attachment composer and turn rendering', () => {
  it('renders paperclip upload trigger, attachment strip, non-vision warning, and enables sending attachment-only turns', () => {
    const onSend = vi.fn()
    const onRemoveAttachment = vi.fn()
    const readyImage: DraftChatAttachment = {
      localId: 'draft-att-1',
      name: 'lab-report.png',
      mimeType: 'image/png',
      sizeBytes: 24_576,
      isImage: true,
      previewUrl: 'blob:http://localhost/mock-img',
      status: 'ready',
      uploaded: {
        attachmentId: 'att-12345678',
        name: 'lab-report.png',
        mimeType: 'image/png',
        sizeBytes: 24_576,
        kind: 'image',
        url: '/api/agents/attachments/att-12345678',
        width: 800,
        height: 600,
        sha256: 'a'.repeat(64),
      },
    }
    const readyCsv: DraftChatAttachment = {
      localId: 'draft-att-2',
      name: 'cohort.csv',
      mimeType: 'text/csv',
      sizeBytes: 4_096,
      isImage: false,
      previewUrl: null,
      status: 'ready',
      uploaded: {
        attachmentId: 'att-87654321',
        name: 'cohort.csv',
        mimeType: 'text/csv',
        sizeBytes: 4_096,
        kind: 'table',
        url: '/api/agents/attachments/att-87654321',
        rowCount: 120,
        columnCount: 8,
        sha256: 'b'.repeat(64),
      },
    }

    renderWithQueryClient(
      <AssistantComposer
        {...buildComposerProps({
          attachments: [readyImage, readyCsv],
          onAddFiles: vi.fn(),
          onRemoveAttachment,
          onSend,
          selectedModelSupportsImages: false,
        })}
      />,
    )

    expect(screen.getByTestId('assistant-attach-trigger')).toBeTruthy()
    expect(screen.getByTestId('assistant-attachment-strip')).toBeTruthy()
    expect(screen.getByTestId('assistant-non-vision-warning')).toBeTruthy()
    expect(screen.getByText('lab-report.png')).toBeTruthy()
    expect(screen.getByText('cohort.csv')).toBeTruthy()
    expect(screen.getByText(/120 行/)).toBeTruthy()

    // Attachment-only turn enables Send button even with empty text
    const sendBtn = screen.getByRole('button', { name: '发送临床助手消息' })
    expect((sendBtn as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(sendBtn)
    expect(onSend).toHaveBeenCalledTimes(1)

    // Remove button invokes onRemoveAttachment
    fireEvent.click(screen.getByTestId('assistant-attachment-remove-draft-att-1'))
    expect(onRemoveAttachment).toHaveBeenCalledWith('draft-att-1')
  })

  it('disables Send while an attachment is still uploading', () => {
    const uploadingFile: DraftChatAttachment = {
      localId: 'draft-att-uploading',
      name: 'paper.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 102_400,
      isImage: false,
      previewUrl: null,
      status: 'uploading',
    }
    renderWithQueryClient(
      <AssistantComposer
        {...buildComposerProps({
          value: '帮我总结这篇 PDF',
          attachments: [uploadingFile],
          onAddFiles: vi.fn(),
        })}
      />,
    )
    const sendBtn = screen.getByRole('button', { name: '发送临床助手消息' })
    expect((sendBtn as HTMLButtonElement).disabled).toBe(true)
  })

  it('renders image thumbnails and file cards in user message bubbles with lightbox dialog preview', () => {
    const userMsg: AgentSessionMessage = {
      id: 'entry-7',
      entryId: 7,
      role: 'user',
      createdAt: '2026-12-07T12:00:00.000Z',
      blocks: [
        {
          type: 'attachment',
          attachmentId: 'att-img-1',
          name: 'chart-screenshot.png',
          mimeType: 'image/png',
          sizeBytes: 32_768,
          kind: 'image',
          url: '/api/agents/sessions/sess-1/entries/7/images/0',
          width: 640,
          height: 480,
        },
        {
          type: 'attachment',
          attachmentId: 'att-pdf-1',
          name: 'guideline-excerpt.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 256_000,
          kind: 'document',
          url: '/api/agents/attachments/att-pdf-1',
          pageCount: 6,
        },
        {
          type: 'text',
          text: '请对比这两份资料的血压控制目标。',
        },
      ],
      stopReason: null,
      errorMessage: null,
      streaming: false,
    }

    render(
      <AssistantTurnView
        canRetry={false}
        forkPending={false}
        isEditingBranch={false}
        isLatestAssistant={false}
        isRunning={false}
        message={userMsg}
        onForkAtEntry={vi.fn()}
        onInspectCall={vi.fn()}
        onQuoteText={vi.fn()}
        onRetry={vi.fn()}
        onSideChatQuote={vi.fn()}
        retryPending={false}
        showLiveThinking={false}
        zh={true}
      />,
    )

    expect(screen.getByTestId('assistant-user-attachments')).toBeTruthy()
    expect(screen.getByTestId('assistant-user-image-att-img-1')).toBeTruthy()
    expect(screen.getByTestId('assistant-user-file-att-pdf-1')).toBeTruthy()
    expect(screen.getByText('guideline-excerpt.pdf')).toBeTruthy()
    expect(screen.getByText(/6 页/)).toBeTruthy()
    expect(screen.getByText('请对比这两份资料的血压控制目标。')).toBeTruthy()

    // Click thumbnail opens lightbox dialog
    fireEvent.click(screen.getByTestId('assistant-user-image-att-img-1'))
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByText('chart-screenshot.png')).toBeTruthy()
  })
})
