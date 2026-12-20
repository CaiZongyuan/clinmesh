// @vitest-environment jsdom
import type { EmbedArtifactOptions, EmbedSavedState, EmbeddedArtifact } from '@open-artifact/harness-kit/embed'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { destroySpies, embedArtifactMock, latestOptionsRef } = vi.hoisted(() => ({
  destroySpies: [] as Array<ReturnType<typeof vi.fn>>,
  embedArtifactMock: vi.fn(),
  latestOptionsRef: { current: null as EmbedArtifactOptions | null },
}))

vi.mock('@open-artifact/harness-kit/embed', () => ({
  embedArtifact: (target: HTMLIFrameElement, options: EmbedArtifactOptions): EmbeddedArtifact => {
    embedArtifactMock(target, options)
    latestOptionsRef.current = options
    const destroy = vi.fn()
    destroySpies.push(destroy)
    return {
      artifact: 'open-artifact://artifact/art-1',
      place: null,
      saved: null,
      ready: Promise.resolve({
        artifact: 'open-artifact://artifact/art-1',
        id: 'art-1',
        title: '查房汇报 PPT',
        type: 'slides',
        version: '1',
        protocol: 1,
      }),
      goto: vi.fn(),
      setTheme: vi.fn(),
      url: () => options.url ?? null,
      destroy,
    }
  },
}))

import { OpenArtifactFrame } from './open-artifact-frame.tsx'

describe('OpenArtifactFrame unsaved-close lifecycle', () => {
  afterEach(() => {
    cleanup()
    embedArtifactMock.mockReset()
    destroySpies.length = 0
    latestOptionsRef.current = null
  })

  it('keeps the embedded canvas alive across unsaved dirty state, close confirmation, and parent re-renders', () => {
    const onClose = vi.fn()
    const baseProps = {
      artifactId: 'art-1',
      artifactType: 'slides',
      embedOrigins: ['http://127.0.0.1:4890'] as readonly string[],
      title: '查房汇报 PPT',
      url: 'open-artifact://artifact/art-1',
      viewUrl: 'http://127.0.0.1:4890/a/art-1',
      zh: true,
    }

    const { rerender, unmount } = render(
      <OpenArtifactFrame
        {...baseProps}
        onClose={onClose}
        onCommentSent={() => undefined}
        onNewSession={() => undefined}
        onOpenSession={() => undefined}
      />,
    )

    expect(embedArtifactMock).toHaveBeenCalledTimes(1)
    expect(destroySpies[0]).not.toHaveBeenCalled()

    // 1. Canvas reports unsaved changes -> must NOT destroy or re-embed
    const dirtyState: EmbedSavedState = { state: null, leaveLosesWork: true }
    act(() => {
      latestOptionsRef.current?.onSaved?.(dirtyState)
    })
    expect(screen.getByText('未保存更改')).toBeTruthy()
    expect(embedArtifactMock).toHaveBeenCalledTimes(1)
    expect(destroySpies[0]).not.toHaveBeenCalled()

    // 2. Clicking close shows confirmation bar without closing OR destroying the canvas
    fireEvent.click(screen.getByRole('button', { name: '关闭编辑器面板' }))
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByText('当前文档存在未保存更改，确认关闭编辑面板？')).toBeTruthy()
    expect(embedArtifactMock).toHaveBeenCalledTimes(1)
    expect(destroySpies[0]).not.toHaveBeenCalled()

    // 3. Parent re-render with fresh inline callbacks must NOT destroy or re-embed
    rerender(
      <OpenArtifactFrame
        {...baseProps}
        onClose={onClose}
        onCommentSent={() => undefined}
        onNewSession={() => undefined}
        onOpenSession={() => undefined}
      />,
    )
    expect(embedArtifactMock).toHaveBeenCalledTimes(1)
    expect(destroySpies[0]).not.toHaveBeenCalled()

    // 4. Keep editing dismisses the confirmation bar without destroying the canvas
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }))
    expect(screen.queryByText('当前文档存在未保存更改，确认关闭编辑面板？')).toBeNull()
    expect(embedArtifactMock).toHaveBeenCalledTimes(1)
    expect(destroySpies[0]).not.toHaveBeenCalled()

    // 5. Shell-initiated close still respects latest unsaved state via ref
    act(() => {
      latestOptionsRef.current?.onClose?.()
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByText('当前文档存在未保存更改，确认关闭编辑面板？')).toBeTruthy()
    expect(embedArtifactMock).toHaveBeenCalledTimes(1)
    expect(destroySpies[0]).not.toHaveBeenCalled()

    // 6. Confirming "仍然关闭" invokes onClose
    fireEvent.click(screen.getByRole('button', { name: '仍然关闭' }))
    expect(onClose).toHaveBeenCalledTimes(1)

    // 7. Unmounting destroys the single embed instance cleanly
    unmount()
    expect(destroySpies[0]).toHaveBeenCalledTimes(1)
  })

  it('clears frameError and recreates the embedded canvas on manual refresh even when viewUrl is unchanged', () => {
    const onRefreshUrl = vi.fn()
    render(
      <OpenArtifactFrame
        artifactId="art-1"
        artifactType="slides"
        embedOrigins={['http://127.0.0.1:4890']}
        onClose={vi.fn()}
        onRefreshUrl={onRefreshUrl}
        title="查房汇报 PPT"
        url="open-artifact://artifact/art-1"
        viewUrl="http://127.0.0.1:4890/a/art-1"
        zh
      />,
    )

    expect(embedArtifactMock).toHaveBeenCalledTimes(1)
    const firstIframe = screen.getByTestId('open-artifact-iframe')

    act(() => {
      latestOptionsRef.current?.onError?.(new Error('Canvas shell disconnected'))
    })
    expect(screen.getByText('Canvas shell disconnected')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '刷新编辑器连接' }))
    expect(onRefreshUrl).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('Canvas shell disconnected')).toBeNull()
    expect(destroySpies[0]).toHaveBeenCalledTimes(1)
    expect(embedArtifactMock).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('open-artifact-iframe')).not.toBe(firstIframe)
  })

  it('requires confirmation before refreshing a canvas with unsaved edits', () => {
    const onRefreshUrl = vi.fn()
    render(
      <OpenArtifactFrame
        artifactId="art-dirty-refresh"
        artifactType="slides"
        embedOrigins={['http://127.0.0.1:4890']}
        onClose={vi.fn()}
        onRefreshUrl={onRefreshUrl}
        title="未保存画布"
        url="open-artifact://artifact/art-dirty-refresh"
        viewUrl="http://127.0.0.1:4890/a/art-dirty-refresh"
        zh
      />,
    )

    expect(embedArtifactMock).toHaveBeenCalledTimes(1)
    act(() => {
      latestOptionsRef.current?.onSaved?.({ state: null, leaveLosesWork: true })
    })

    // First click asks for confirmation instead of silently destroying edits
    fireEvent.click(screen.getByRole('button', { name: '刷新编辑器连接' }))
    expect(onRefreshUrl).not.toHaveBeenCalled()
    expect(destroySpies[0]).not.toHaveBeenCalled()
    expect(embedArtifactMock).toHaveBeenCalledTimes(1)
    expect(screen.getByText('当前文档存在未保存更改，确认刷新编辑器连接？')).toBeTruthy()

    // Keep editing preserves dirty state and current embed
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }))
    expect(screen.getByText('未保存更改')).toBeTruthy()
    expect(destroySpies[0]).not.toHaveBeenCalled()

    // Explicit confirm recreates the embed and calls onRefreshUrl
    fireEvent.click(screen.getByRole('button', { name: '刷新编辑器连接' }))
    fireEvent.click(screen.getByRole('button', { name: '仍然刷新' }))
    expect(onRefreshUrl).toHaveBeenCalledTimes(1)
    expect(destroySpies[0]).toHaveBeenCalledTimes(1)
    expect(embedArtifactMock).toHaveBeenCalledTimes(2)
  })

  it('rebinds embedArtifact to the replacement iframe and resets shell-overridden title/type when artifactId changes', () => {
    const { rerender } = render(
      <OpenArtifactFrame
        artifactId="art-1"
        artifactType="slides"
        embedOrigins={['http://127.0.0.1:4890']}
        onClose={vi.fn()}
        title="未命名画布"
        url="open-artifact://artifact/art-1"
        viewUrl="http://127.0.0.1:4890/a/shared"
        zh
      />,
    )

    expect(embedArtifactMock).toHaveBeenCalledTimes(1)
    const firstIframe = screen.getByTestId('open-artifact-iframe')

    // Shell updates resolvedTitle and resolvedType on artifact A
    act(() => {
      latestOptionsRef.current?.onReady?.({
        artifact: 'open-artifact://artifact/art-1',
        id: 'art-1',
        title: '产物 A 实际标题',
        type: 'docs',
        version: '1',
        protocol: 1,
      })
    })
    expect(screen.getByText('产物 A 实际标题')).toBeTruthy()

    // Switch to artifact B with the same initial title/type props and same viewUrl
    rerender(
      <OpenArtifactFrame
        artifactId="art-2"
        artifactType="slides"
        embedOrigins={['http://127.0.0.1:4890']}
        onClose={vi.fn()}
        title="未命名画布"
        url="open-artifact://artifact/art-2"
        viewUrl="http://127.0.0.1:4890/a/shared"
        zh
      />,
    )

    const secondIframe = screen.getByTestId('open-artifact-iframe')
    expect(secondIframe).not.toBe(firstIframe)
    expect(destroySpies[0]).toHaveBeenCalledTimes(1)
    expect(embedArtifactMock).toHaveBeenCalledTimes(2)
    expect(embedArtifactMock.mock.calls[1]?.[0]).toBe(secondIframe)
    expect(screen.queryByText('产物 A 实际标题')).toBeNull()
    expect(screen.getByText('未命名画布')).toBeTruthy()
    expect(screen.getByText('演示文稿')).toBeTruthy()
  })
})
