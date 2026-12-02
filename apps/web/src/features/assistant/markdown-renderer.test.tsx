// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { MarkdownRenderer, tokenizeCodeLine } from './markdown-renderer.tsx'

afterEach(() => {
  cleanup()
})

describe('MarkdownRenderer (GFM + Editorial Typography + Semantic Code Highlight)', () => {
  it('renders GFM tables inside a keyboard-focusable scroll region with alignment', () => {
    const md = [
      '| 指标 | 当前值 | 参考范围 |',
      '| :--- | ---: | :---: |',
      '| hs-cTnI | 48.2 | <19.8 |',
      '| Cr | 112 | 57-97 |',
    ].join('\n')

    const { container } = render(<MarkdownRenderer content={md} zh />)
    const region = container.querySelector('.cm-md-table-scroll')
    expect(region).not.toBeNull()
    expect(region?.getAttribute('role')).toBe('region')
    expect(region?.getAttribute('tabindex')).toBe('0')

    const table = screen.getByTestId('markdown-gfm-table')
    expect(table.querySelectorAll('thead th')).toHaveLength(3)
    expect(table.querySelectorAll('tbody tr')).toHaveLength(2)
    expect(table.textContent).toContain('hs-cTnI')
    expect(table.textContent).toContain('48.2')
  })

  it('renders GFM strikethrough and accessible task lists without bare inputs', () => {
    const md = [
      '原方案 ~~阿莫西林~~ 已停用。',
      '',
      '- [x] 核查青霉素过敏史',
      '- [ ] 复查 3 小时高敏肌钙蛋白',
    ].join('\n')

    const { container } = render(<MarkdownRenderer content={md} zh />)
    const del = container.querySelector('del')
    expect(del?.textContent).toBe('阿莫西林')

    const taskItems = container.querySelectorAll('.cm-md-task-item')
    expect(taskItems).toHaveLength(2)
    expect(taskItems[0]?.getAttribute('data-checked')).toBe('true')
    expect(taskItems[1]?.getAttribute('data-checked')).toBe('false')
    // Must not render bare HTML <input type="checkbox">
    expect(container.querySelectorAll('input')).toHaveLength(0)
  })

  it('tokenizes code lines linearly into semantic CSS token kinds without ReDoS risk', () => {
    const tsTokens = tokenizeCodeLine('const dose = 500 // mg', 'ts')
    expect(tsTokens.some(t => t.kind === 'keyword' && t.text === 'const')).toBe(true)
    expect(tsTokens.some(t => t.kind === 'number' && t.text === '500')).toBe(true)
    expect(tsTokens.some(t => t.kind === 'comment' && t.text.includes('// mg'))).toBe(true)

    const jsonTokens = tokenizeCodeLine('  "resourceType": "Patient",', 'json')
    expect(jsonTokens.some(t => t.kind === 'key' && t.text === '"resourceType"')).toBe(true)
    expect(jsonTokens.some(t => t.kind === 'string' && t.text === '"Patient"')).toBe(true)
  })

  it('renders code blocks with semantic syntax spans and localized copy labels', () => {
    const md = '```json\n{"status": "active", "count": 3}\n```'
    const { container, rerender } = render(<MarkdownRenderer content={md} zh />)
    expect(screen.getByRole('button', { name: '复制代码块' })).toBeTruthy()
    expect(container.querySelector('.cm-tok-key')?.textContent).toBe('"status"')
    expect(container.querySelector('.cm-tok-string')?.textContent).toBe('"active"')
    expect(container.querySelector('.cm-tok-number')?.textContent).toBe('3')

    rerender(<MarkdownRenderer content={md} zh={false} />)
    expect(screen.getByRole('button', { name: 'Copy code block' })).toBeTruthy()
  })
})
