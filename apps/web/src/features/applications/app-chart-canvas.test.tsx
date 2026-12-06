// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface MockChartRecord {
  readonly type: string
  data: { labels?: unknown[]; datasets: unknown[] }
  options: unknown
  readonly plugins: readonly { id?: string; afterDatasetsDraw?: (chart: unknown) => void }[]
  readonly updateCalls: unknown[]
  destroyed: boolean
}

const mockCharts: MockChartRecord[] = []

let throwOnNextUpdate = false

vi.mock('chart.js', () => {
  class MockChart {
    static register = vi.fn()
    readonly type: string
    data: { labels?: unknown[]; datasets: unknown[] }
    options: unknown
    readonly plugins: readonly { id?: string; afterDatasetsDraw?: (chart: unknown) => void }[]
    readonly updateCalls: unknown[] = []
    destroyed = false

    constructor(_ctx: unknown, config: {
      type: string
      data: { labels?: unknown[]; datasets: unknown[] }
      options: unknown
      plugins?: readonly { id?: string; afterDatasetsDraw?: (chart: unknown) => void }[]
    }) {
      this.type = config.type
      this.data = config.data
      this.options = config.options
      this.plugins = config.plugins ?? []
      mockCharts.push(this)
    }

    update(mode?: unknown): void {
      if (throwOnNextUpdate) {
        throwOnNextUpdate = false
        throw new Error('simulated chart.update failure')
      }
      this.updateCalls.push(mode)
    }

    destroy(): void {
      this.destroyed = true
    }
  }

  return {
    BarController: {},
    BarElement: {},
    CategoryScale: {},
    Chart: MockChart,
    Filler: {},
    Legend: {},
    LinearScale: {},
    LineController: {},
    LineElement: {},
    PointElement: {},
    Tooltip: {},
  }
})

import AppChartCanvas from './app-chart-canvas.tsx'

describe('AppChartCanvas instance reuse', () => {
  const originalGetContext = HTMLCanvasElement.prototype.getContext

  beforeEach(() => {
    mockCharts.length = 0
    throwOnNextUpdate = false
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
      return {
        save: vi.fn(),
        restore: vi.fn(),
        beginPath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        stroke: vi.fn(),
        setLineDash: vi.fn(),
        fillText: vi.fn(),
      } as unknown as CanvasRenderingContext2D
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    HTMLCanvasElement.prototype.getContext = originalGetContext
    document.documentElement.removeAttribute('data-theme')
  })

  it('reuses the Chart.js instance across data, option, referenceLine, and theme updates and recreates only when kind toggles', async () => {
    const { rerender, unmount } = render(
      <AppChartCanvas
        kind="bar"
        labels={['Q1', 'Q2']}
        referenceLines={[{ label: 'Target', value: 7.0, tone: 'warning' }]}
        series={[{ label: 'HbA1c', values: [7.2, 6.8], unit: '%' }]}
        yUnit="%"
      />,
    )

    expect(mockCharts).toHaveLength(1)
    const firstChart = mockCharts[0]!
    expect(firstChart.type).toBe('bar')
    expect(firstChart.destroyed).toBe(false)
    expect(firstChart.updateCalls).toHaveLength(0)

    // Update labels, series, yUnit, and referenceLines without changing kind
    rerender(
      <AppChartCanvas
        kind="bar"
        labels={['Q1', 'Q2', 'Q3']}
        referenceLines={[{ label: 'Strict Target', value: 6.5, tone: 'success' }]}
        series={[{ label: 'HbA1c', values: [7.2, 6.8, 6.4], unit: '%' }]}
        yUnit="mmol/L"
      />,
    )

    expect(mockCharts).toHaveLength(1)
    expect(firstChart.destroyed).toBe(false)
    expect(firstChart.updateCalls).toEqual(['none'])
    expect(firstChart.data.labels).toEqual(['Q1', 'Q2', 'Q3'])

    // Verify refLinePlugin reads latest referenceLines from ref without rebuilding Chart
    const fillText = vi.fn()
    const fakeDrawCtx = {
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      setLineDash: vi.fn(),
      fillText,
      strokeStyle: '',
      lineWidth: 1,
      fillStyle: '',
      font: '',
      textAlign: 'right',
    }
    firstChart.plugins[0]?.afterDatasetsDraw?.({
      ctx: fakeDrawCtx,
      scales: { y: { getPixelForValue: () => 50 } },
      chartArea: { top: 0, bottom: 100, left: 0, right: 200 },
    })
    expect(fillText).toHaveBeenCalledWith('Strict Target', 196, 46)

    // Trigger theme MutationObserver update
    await act(async () => {
      document.documentElement.setAttribute('data-theme', 'ocean')
      await Promise.resolve()
    })
    expect(mockCharts).toHaveLength(1)
    expect(firstChart.destroyed).toBe(false)
    expect(firstChart.updateCalls.length).toBeGreaterThanOrEqual(2)

    // Toggle kind from bar -> line: destroys first instance and constructs a new one
    rerender(
      <AppChartCanvas
        kind="line"
        labels={['Q1', 'Q2', 'Q3']}
        referenceLines={[{ label: 'Strict Target', value: 6.5, tone: 'success' }]}
        series={[{ label: 'HbA1c', values: [7.2, 6.8, 6.4], unit: '%' }]}
        yUnit="mmol/L"
      />,
    )

    expect(firstChart.destroyed).toBe(true)
    expect(mockCharts).toHaveLength(2)
    const secondChart = mockCharts[1]!
    expect(secondChart.type).toBe('line')
    expect(secondChart.destroyed).toBe(false)

    unmount()
    expect(secondChart.destroyed).toBe(true)
  })

  it('destroys broken Chart.js instance when update("none") throws, renders accessible canvas, and recovers on next render', () => {
    const { container, getByRole, getByText, queryByText, rerender } = render(
      <AppChartCanvas
        kind="line"
        labels={['D1', 'D2']}
        series={[{ label: 'CRP', values: [12, 8], unit: 'mg/L' }]}
        yUnit="mg/L"
      />,
    )

    const canvas = getByRole('img', { name: '折线图: CRP' })
    expect(canvas.tagName).toBe('CANVAS')
    expect(mockCharts).toHaveLength(1)
    const firstChart = mockCharts[0]!

    // Force update('none') to throw on next prop update
    throwOnNextUpdate = true
    rerender(
      <AppChartCanvas
        kind="line"
        labels={['D1', 'D2', 'D3']}
        series={[{ label: 'CRP', values: [12, 8, 5], unit: 'mg/L' }]}
        yUnit="mg/L"
      />,
    )

    expect(firstChart.destroyed).toBe(true)
    expect(getByText(/图表画布初始化失败/)).toBeTruthy()
    expect(container.querySelector('canvas')).toBeTruthy()

    // Subsequent valid render recovers cleanly by constructing a fresh Chart.js instance
    rerender(
      <AppChartCanvas
        kind="line"
        labels={['D1', 'D2', 'D3', 'D4']}
        series={[{ label: 'CRP', values: [12, 8, 5, 3], unit: 'mg/L' }]}
        yUnit="mg/L"
      />,
    )

    expect(mockCharts).toHaveLength(2)
    expect(mockCharts[1]!.destroyed).toBe(false)
    expect(queryByText(/图表画布初始化失败/)).toBeNull()
  })
})
