// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it } from 'vitest'
import { OrderSetSelectorBar } from './order-set-selector.tsx'

afterEach(cleanup)
it('门诊专病组套默认收于二级入口且展开后可用', async () => {
  render(<QueryClientProvider client={new QueryClient()}><OrderSetSelectorBar locale="zh-CN" target={{ caseId: 'synthetic', scope: 'outpatient' }} onApply={() => ({ addedCount: 0, reviewCount: 0 })} /></QueryClientProvider>)
  expect(screen.getByRole('button', { name: '套用专病组套' }).closest('details')?.open).toBe(false)
  await userEvent.click(screen.getByText('专病组套', { selector: 'summary' }))
  expect(screen.getByRole('button', { name: '套用专病组套' }).closest('details')?.open).toBe(true)
})
