import type { Page } from '@playwright/test'
import type { ClinMeshUiAgentBridge } from '../src/shell/ui-agent-bridge.ts'
import { expect } from './fixtures.ts'

export async function assertAssistantCannotActivate(page: Page, label: string) {
  const result = await page.evaluate(async target => {
    const bridge = (window as Window & { __clinmeshAgent?: ClinMeshUiAgentBridge }).__clinmeshAgent
    if (bridge === undefined) throw new Error('Expected mounted UI bridge')
    bridge.setConfirmPolicy('allow')
    return (await bridge.act({ steps: [{ ref: target, action: 'press' }] })).result
  }, label)
  expect(result.ok).toBe(false)
  await expect(page.getByRole('button', { name: label, exact: true })).toHaveAttribute('data-agent-highlight', 'true')
}
