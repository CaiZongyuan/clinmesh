// @vitest-environment jsdom

import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import {
  visibleWaterfallRows,
  Waterfall,
  WaterfallBar,
  WaterfallCell,
  WaterfallRow,
  WaterfallRowHeader,
  type WaterfallData,
} from './waterfall.tsx'

afterEach(() => {
  cleanup()
})

const SPANS: WaterfallData = [
  { value: 'root', label: 'root', start: 0, duration: 1000 },
  { value: 'child', label: 'child', start: 250, duration: 500 },
]

describe('@clinmesh/ui WaterfallBar CSS variables', () => {
  it('binds default bar geometry to @ui-sdk/core percentage tokens (--waterfall-start / --waterfall-size)', () => {
    const rows = visibleWaterfallRows(SPANS, [])
    const { container } = render(
      <Waterfall aria-label="Latency trace" items={SPANS} value="root">
        {rows.map(row => (
          <WaterfallRow key={row.item.value} value={row.item.value}>
            <WaterfallRowHeader>{row.item.label}</WaterfallRowHeader>
            <WaterfallCell>{row.item.duration}ms</WaterfallCell>
            <WaterfallBar />
          </WaterfallRow>
        ))}
      </Waterfall>,
    )

    const gridRows = container.querySelectorAll('[role="row"]')
    expect(gridRows).toHaveLength(2)
    expect((gridRows[1] as HTMLElement).style.getPropertyValue('--waterfall-start')).toBe('25%')
    expect((gridRows[1] as HTMLElement).style.getPropertyValue('--waterfall-size')).toBe('50%')

    const bars = container.querySelectorAll('[role="gridcell"] > span[aria-hidden="true"]')
    expect(bars).toHaveLength(2)
    expect((bars[1] as HTMLElement).style.left).toBe('var(--waterfall-start, 0%)')
    expect((bars[1] as HTMLElement).style.width).toBe('max(4px, var(--waterfall-size, 0%))')
  })

  it('supports custom bar children for segmented spans', () => {
    const rows = visibleWaterfallRows(SPANS, [])
    const { getByTestId } = render(
      <Waterfall aria-label="Segmented trace" items={SPANS} value="root">
        {rows.slice(0, 1).map(row => (
          <WaterfallRow key={row.item.value} value={row.item.value}>
            <WaterfallRowHeader>{row.item.label}</WaterfallRowHeader>
            <WaterfallCell>{row.item.duration}ms</WaterfallCell>
            <WaterfallBar>
              <span data-testid="custom-segment" />
            </WaterfallBar>
          </WaterfallRow>
        ))}
      </Waterfall>,
    )

    expect(getByTestId('custom-segment')).toBeTruthy()
  })
})
