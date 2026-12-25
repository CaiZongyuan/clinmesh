// @vitest-environment jsdom

import { Button } from '@clinmesh/ui/components/button'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clinmeshUiAgentBridge } from '../../shell/ui-agent-bridge.ts'
import {
  InlineCatalogAddRow,
  InlineCellPillPopover,
  InlineOrderGridFrame,
  InlineOrderGridQuickStrip,
  type InlineCatalogOption,
} from './inline-order-grid.tsx'

afterEach(() => {
  cleanup()
})

interface MockCatalogItem {
  readonly id: string
  readonly name: string
  readonly code: string
}

const sampleOptions: readonly InlineCatalogOption<MockCatalogItem>[] = [
  { id: 'item-1', label: '冠状动脉粥样硬化性心脏病', code: 'I25.103', disabled: true, disabledReason: '已添加', item: { id: 'item-1', name: '冠状动脉粥样硬化性心脏病', code: 'I25.103' } },
  { id: 'item-2', label: '稳定型心绞痛', code: 'I20.800', item: { id: 'item-2', name: '稳定型心绞痛', code: 'I20.800' } },
  { id: 'item-3', label: '高脂血症', code: 'E78.500', item: { id: 'item-3', name: '高脂血症', code: 'E78.500' } },
]

function AddRowHarness({
  onSelect,
  topAction,
}: {
  onSelect: (item: MockCatalogItem) => void
  topAction?: { key: string; ariaLabel: string; onSelect: () => void } | undefined
}) {
  const [query, setQuery] = useState('')
  return (
    <InlineOrderGridFrame
      footer={<span>共 1 项</span>}
      header={<span>临床诊断</span>}
      quickStrip={
        <InlineOrderGridQuickStrip
          items={[{ id: 'item-2', label: '稳定型心绞痛' }]}
          label="高频补选："
          onPick={(id) => {
            const found = sampleOptions.find(opt => opt.id === id)
            if (found) onSelect(found.item)
          }}
        />
      }
    >
      <div className="p-2">
        <InlineCatalogAddRow
          catalogType="diagnosis"
          emptyText="无匹配诊断"
          headerHint="疾病目录"
          inputAriaLabel="新增诊断检索"
          items={sampleOptions.filter(opt => opt.label.includes(query) || opt.code?.includes(query))}
          onSelect={onSelect}
          onValueChange={setQuery}
          placeholder="输入诊断名称或编码"
          topAction={topAction === undefined ? undefined : {
            ...topAction,
            content: <span>速记直入</span>,
          }}
          value={query}
        />
      </div>
    </InlineOrderGridFrame>
  )
}

describe('InlineOrderGrid primitives (#1112)', () => {
  it('supports keyboard navigation skipping disabled items, Enter selection, and prevents immediate reopen', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    render(<AddRowHarness onSelect={onSelect} />)

    const input = screen.getByRole('combobox', { name: '新增诊断检索' })
    await user.click(input)

    // Portal listbox mounts at document.body, outside table overflow containers.
    const listbox = screen.getByRole('listbox', { name: '新增诊断检索' })
    expect(listbox.parentElement).toBe(document.body)

    // First option is disabled; initial highlight skips to item-2 (稳定型心绞痛).
    await user.keyboard('{ArrowDown}')
    // Moves from item-2 to item-3 (高脂血症).
    await user.keyboard('{Enter}')

    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenCalledWith({ id: 'item-3', name: '高脂血症', code: 'E78.500' })
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('activates topAction on Enter when present and closes on Escape', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const onTopSelect = vi.fn()
    render(
      <AddRowHarness
        onSelect={onSelect}
        topAction={{ key: 'shorthand', ariaLabel: '速记直入', onSelect: onTopSelect }}
      />,
    )

    const input = screen.getByRole('combobox', { name: '新增诊断检索' })
    await user.click(input)
    expect(screen.getByRole('option', { name: '速记直入' })).toBeTruthy()

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('listbox')).toBeNull()

    await user.click(input)
    await user.keyboard('{Enter}')
    expect(onTopSelect).toHaveBeenCalledTimes(1)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('supports quick-strip one-click selection and InlineCellPillPopover selection', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const onStatusPick = vi.fn()

    render(
      <div>
        <AddRowHarness onSelect={onSelect} />
        <InlineCellPillPopover
          ariaLabel="切换诊断状态"
          label="初步诊断"
          title="诊断状态"
          tone="info"
        >
          {(close) => (
            <div className="flex gap-1">
              <Button
                onClick={() => {
                  onStatusPick('confirmed')
                  close()
                }}
                size="xs"
                type="button"
                variant="outline"
              >
                确诊
              </Button>
            </div>
          )}
        </InlineCellPillPopover>
      </div>,
    )

    await user.click(screen.getByRole('button', { name: '稳定型心绞痛' }))
    expect(onSelect).toHaveBeenCalledWith({ id: 'item-2', name: '稳定型心绞痛', code: 'I20.800' })

    const pillTrigger = screen.getByRole('button', { name: '切换诊断状态' })
    await user.click(pillTrigger)
    await user.click(await screen.findByRole('button', { name: '确诊' }))
    expect(onStatusPick).toHaveBeenCalledWith('confirmed')
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '确诊' })).toBeNull()
    })
  })

  it('allows agent to retry read-only catalog fetch but rejects clicking order-mutating options', async () => {
    const user = userEvent.setup()
    const onRetry = vi.fn()
    const onSelect = vi.fn()
    render(
      <InlineCatalogAddRow
        agentResponsibility
        catalogType="diagnosis"
        emptyText="无匹配诊断"
        errorMessage="目录加载失败"
        inputAriaLabel="新增诊断检索"
        items={sampleOptions}
        onRetry={onRetry}
        onSelect={onSelect}
        onValueChange={vi.fn()}
        placeholder="输入诊断"
        retryLabel="重试目录"
        value=""
      />,
    )

    await user.click(screen.getByRole('combobox', { name: '新增诊断检索' }))
    const retryBtn = await screen.findByRole('button', { name: '重试目录' })
    expect(retryBtn.hasAttribute('data-agent-responsibility')).toBe(false)
    const retryResult = await clinmeshUiAgentBridge.act({ steps: [{ ref: '重试目录', action: 'press' }] })
    expect(retryResult.result.ok).toBe(true)
    expect(onRetry).toHaveBeenCalledTimes(1)
    expect(onSelect).not.toHaveBeenCalled()

    const opt = screen.getByRole('option', { name: '稳定型心绞痛 I20.800' })
    expect(opt.hasAttribute('data-agent-responsibility')).toBe(true)
  })

  it('does not steal focus with global / shortcut when a modal dialog is open', async () => {
    const user = userEvent.setup()
    render(
      <div>
        <div role="dialog" aria-label="模态阅读器">
          <p>报告正文</p>
        </div>
        <InlineCatalogAddRow
          catalogType="diagnosis"
          emptyText="无匹配诊断"
          inputAriaLabel="新增诊断检索"
          items={sampleOptions}
          onSelect={vi.fn()}
          onValueChange={vi.fn()}
          placeholder="输入诊断"
          value=""
        />
      </div>,
    )

    const combobox = screen.getByRole('combobox', { name: '新增诊断检索' })
    await user.keyboard('/')
    expect(document.activeElement).not.toBe(combobox)
  })

  it('closes an open catalog menu on Escape even after the combobox input has blurred', async () => {
    const user = userEvent.setup()
    render(
      <InlineCatalogAddRow
        catalogType="diagnosis"
        emptyText="无匹配诊断"
        inputAriaLabel="新增诊断检索"
        items={sampleOptions}
        onSelect={vi.fn()}
        onValueChange={vi.fn()}
        placeholder="输入诊断"
        value=""
      />,
    )

    const combobox = screen.getByRole('combobox', { name: '新增诊断检索' })
    await user.click(combobox)
    expect(await screen.findByRole('listbox', { name: '新增诊断检索' })).toBeTruthy()
    combobox.blur()
    await user.keyboard('{Escape}')
    await waitFor(() => {
      expect(screen.queryByRole('listbox', { name: '新增诊断检索' })).toBeNull()
    })
  })

  it('collapses quick-add strip to a single row when chips wrap past one line and toggles expand/collapse', async () => {
    const callbacks: Array<() => void> = []
    class MockResizeObserver {
      readonly #cb: () => void
      constructor(cb: () => void) {
        this.#cb = cb
      }
      observe() {
        callbacks.push(this.#cb)
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver)
    try {
      const onPick = vi.fn()
      const user = userEvent.setup()
      render(
        <InlineOrderGridQuickStrip
          items={[
            { id: 'c1', label: '血常规' },
            { id: 'c2', label: '电解质' },
            { id: 'c3', label: '心电图' },
            { id: 'c4', label: '胸片' },
          ]}
          label="快捷补加："
          onPick={onPick}
        />,
      )

      const strip = document.querySelector('[data-inline-quick-strip]') as HTMLElement
      const chips = [...strip.querySelectorAll<HTMLElement>('[data-quick-chip-index]')]
      expect(chips).toHaveLength(4)
      // Simulate first 2 chips on row 1 (offsetTop=2) and last 2 chips wrapped to row 2 (offsetTop=32)
      chips.forEach((el, idx) => {
        Object.defineProperty(el, 'offsetTop', { configurable: true, value: idx < 2 ? 2 : 32 })
      })
      callbacks.forEach(cb => cb())

      const expandBtn = await screen.findByRole('button', { name: '展开其余 2 项快捷补选' })
      expect(expandBtn.getAttribute('aria-expanded')).toBe('false')
      expect(expandBtn.textContent).toContain('展开 +2')
      expect(strip.getAttribute('data-quick-strip-expanded')).toBe('false')
      expect(chips[2]!.getAttribute('aria-hidden')).toBe('true')
      expect(chips[2]!.tabIndex).toBe(-1)

      await user.click(expandBtn)
      const collapseBtn = screen.getByRole('button', { name: '收起快捷补选' })
      expect(collapseBtn.getAttribute('aria-expanded')).toBe('true')
      expect(strip.getAttribute('data-quick-strip-expanded')).toBe('true')
      expect(chips[2]!.getAttribute('aria-hidden')).toBeNull()
      expect(chips[2]!.tabIndex).toBe(0)

      await user.click(chips[3]!)
      expect(onPick).toHaveBeenCalledWith('c4')

      await user.click(collapseBtn)
      expect(screen.getByRole('button', { name: '展开其余 2 项快捷补选' }).getAttribute('aria-expanded')).toBe('false')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
