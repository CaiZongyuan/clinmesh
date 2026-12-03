// @vitest-environment jsdom
import type { LlmProviderCatalogResponse } from '@clinmesh/contracts/agent-sessions'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_LLM_SETTINGS,
  readLlmSettings,
  writeLlmSettings,
} from '../../shell/llm-settings-storage.ts'
import {
  AssistantEffortSlider,
  computeRadiationOrigin,
  drawEffortRadiation,
} from './assistant-effort-slider.tsx'
import { AssistantThinkingPicker } from './assistant-thinking-picker.tsx'

function createMockCanvasContext() {
  const gradient = { addColorStop: vi.fn() }
  return {
    clearRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    fillRect: vi.fn(),
    setTransform: vi.fn(),
    createLinearGradient: vi.fn(() => gradient),
    createRadialGradient: vi.fn(() => gradient),
    fillStyle: '' as string | CanvasGradient,
  }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  document.documentElement.classList.remove('dark', 'theme-dark', 'theme-light')
  document.documentElement.removeAttribute('data-motion')
  writeLlmSettings(DEFAULT_LLM_SETTINGS)
})

describe('AssistantEffortSlider (DSH-style luminous radiation slider)', () => {
  it('computes radiation origin aligned to the 15px inset thumb center', () => {
    expect(computeRadiationOrigin(0, 280)).toBe(0)
    expect(computeRadiationOrigin(-0.2, 280)).toBe(0)
    expect(computeRadiationOrigin(0.5, 280)).toBe(140)
    expect(computeRadiationOrigin(1, 280)).toBe(265)
    expect(computeRadiationOrigin(1.5, 280)).toBe(265)
    expect(computeRadiationOrigin(0.5, 20)).toBe(10)
  })

  it('draws calm empty canvas at 0 progress and full radiation field in light & dark modes', () => {
    const ctx = createMockCanvasContext()

    drawEffortRadiation(ctx as unknown as CanvasRenderingContext2D, 260, 30, 1000, 0, false, false)
    expect(ctx.clearRect).toHaveBeenCalledWith(0, 0, 260, 30)
    expect(ctx.clip).not.toHaveBeenCalled()
    expect(ctx.fillRect).not.toHaveBeenCalled()

    drawEffortRadiation(ctx as unknown as CanvasRenderingContext2D, 260, 30, 1200, 0.75, false, false)
    expect(ctx.clip).toHaveBeenCalledTimes(1)
    expect(ctx.fillRect.mock.calls.length).toBeGreaterThan(20)
    expect(ctx.createRadialGradient).toHaveBeenCalledTimes(1)

    ctx.fillRect.mockClear()
    drawEffortRadiation(ctx as unknown as CanvasRenderingContext2D, 260, 30, 1200, 1, true, true)
    expect(ctx.fillRect.mock.calls.length).toBeGreaterThan(20)
  })

  it('supports keyboard stepping, aria-valuetext, empty/top state flags, and reduced-motion static draw', () => {
    const ctx = createMockCanvasContext()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D)
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame')

    document.documentElement.setAttribute('data-motion', 'reduced')

    const levels = [
      { value: 'off', label: '关' },
      { value: 'low', label: '低' },
      { value: 'medium', label: '中' },
      { value: 'high', label: '高' },
      { value: 'max', label: '最大' },
    ]
    const onChange = vi.fn()

    const { rerender } = render(
      <AssistantEffortSlider
        ariaLabel="思考强度滑块"
        levels={levels}
        onValueIndexChange={onChange}
        valueIndex={0}
      />,
    )

    const host = screen.getByTestId('assistant-thinking-slider')
    expect(host.getAttribute('data-empty')).toBe('true')
    expect(host.getAttribute('data-top')).toBe('false')
    expect(rafSpy).not.toHaveBeenCalled()

    const sliderInput = screen.getByRole('slider', { name: '思考强度滑块' })
    expect(sliderInput.getAttribute('aria-valuetext')).toBe('关')

    fireEvent.keyDown(sliderInput, { key: 'ArrowRight' })
    expect(onChange).toHaveBeenCalledWith(1)

    fireEvent.keyDown(sliderInput, { key: 'End' })
    expect(onChange).toHaveBeenCalledWith(4)

    rerender(
      <AssistantEffortSlider
        ariaLabel="思考强度滑块"
        levels={levels}
        onValueIndexChange={onChange}
        valueIndex={4}
      />,
    )
    expect(host.getAttribute('data-empty')).toBe('false')
    expect(host.getAttribute('data-top')).toBe('true')
    expect(sliderInput.getAttribute('aria-valuetext')).toBe('最大')
  })

  it('integrates into AssistantThinkingPicker for multi-level and non-reasoning models', () => {
    const ctx = createMockCanvasContext()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D)
    document.documentElement.setAttribute('data-motion', 'reduced')

    writeLlmSettings({
      ...DEFAULT_LLM_SETTINGS,
      assistant: {
        ...DEFAULT_LLM_SETTINGS.assistant,
        reasoningEffort: 'medium',
        thinkingMode: 'auto',
      },
    })

    const { rerender } = render(<AssistantThinkingPicker catalog={undefined} zh />)

    fireEvent.click(screen.getByTestId('assistant-thinking-picker-trigger'))
    expect(screen.getByTestId('assistant-thinking-picker-popover')).toBeTruthy()
    expect(screen.getByTestId('assistant-thinking-current-label').textContent).toBe('中')

    const sliderInput = screen.getByRole('slider', { name: '思考强度滑块' })
    fireEvent.keyDown(sliderInput, { key: 'ArrowRight' })
    expect(readLlmSettings().assistant.reasoningEffort).toBe('high')
    expect(screen.getByTestId('assistant-thinking-current-label').textContent).toBe('高')

    fireEvent.click(screen.getByTestId('assistant-thinking-level-max'))
    expect(readLlmSettings().assistant.reasoningEffort).toBe('max')
    expect(screen.getByTestId('assistant-thinking-slider').getAttribute('data-top')).toBe('true')

    // Non-reasoning model with only 'off' falls back cleanly without rendering a slider
    const nonReasoningCatalog: LlmProviderCatalogResponse = {
      discoveryEnabled: true,
      scannedAt: '2026-11-30T00:00:00.000Z',
      serverDefault: {
        serverDefaultConfigured: false,
        serverDefaultProvider: null,
        serverDefaultModel: null,
      },
      localProviders: [
        {
          id: 'pi:plain',
          source: 'pi',
          providerKey: 'plain',
          displayName: 'Plain Local',
          api: 'openai-completions',
          baseUrlHost: 'localhost',
          originPath: '~/.pi/agent/models.json',
          authReady: true,
          authKind: 'none',
          defaultModelId: 'plain-v1',
          defaultThinkingLevel: 'off',
          models: [
            {
              id: 'plain-v1',
              name: 'plain-v1',
              api: 'openai-completions',
              contextWindow: 64_000,
              maxTokens: 4_096,
              reasoning: false,
              supportedThinkingLevels: ['off'],
              supportsAdaptiveThinking: false,
            },
          ],
        },
      ],
    }

    writeLlmSettings({
      ...DEFAULT_LLM_SETTINGS,
      mockMode: false,
      assistant: {
        ...DEFAULT_LLM_SETTINGS.assistant,
        localProviderId: 'pi:plain',
        modelId: 'plain-v1',
        reasoningEffort: 'off',
      },
    })
    rerender(<AssistantThinkingPicker catalog={nonReasoningCatalog} zh />)
    expect(screen.queryByTestId('assistant-thinking-slider')).toBeNull()
    expect(screen.getByText('当前模型未提供思考强度档位')).toBeTruthy()
  })
})
