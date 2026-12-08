// @vitest-environment jsdom

import { createMemoryHistory } from '@tanstack/react-router'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebApp } from './web-app.tsx'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('StaffActivationPage (/activate)', () => {
  beforeEach(() => {
    window.localStorage.clear()
    window.history.replaceState({}, '', '/activate')
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('renders public /activate route without session, enforces >=12-char password without character-class limits, marks secrets with data-agent-secret, and completes activation', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/api/auth/staff-activation/complete') && init?.method === 'POST') {
        const parsed = JSON.parse(String(init.body)) as { activationCode: string; password: string }
        expect(parsed).toEqual({
          activationCode: 'cmact_0123456789abcdef',
          password: 'twelveletter',
        })
        return jsonResponse({
          activated: true,
          email: 'dr.li@hospital.example',
          displayName: '李医生',
          workspaceId: 'workspace-live',
          roles: [{
            practitionerRoleId: 'pr-1',
            roleCode: 'outpatient-doctor',
            departmentId: 'dept-cardiology',
            locationId: 'loc-org-1',
          }],
        })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const user = userEvent.setup()
    const history = createMemoryHistory({ initialEntries: ['/activate'] })
    render(<WebApp history={history} />)

    expect(await screen.findByRole('heading', { name: '职工账号首次激活' })).toBeTruthy()
    const codeInput = screen.getByLabelText('一次性激活码')
    const passwordInput = screen.getByLabelText('设置登录密码')
    const confirmInput = screen.getByLabelText('确认登录密码')

    // All secret inputs MUST carry data-agent-secret
    expect(codeInput.hasAttribute('data-agent-secret')).toBe(true)
    expect(passwordInput.hasAttribute('data-agent-secret')).toBe(true)
    expect(confirmInput.hasAttribute('data-agent-secret')).toBe(true)

    // Short password rejected client-side without calling backend and sets aria-invalid on password input
    await user.type(codeInput, 'cmact_0123456789abcdef')
    await user.type(passwordInput, 'short11char')
    await user.type(confirmInput, 'short11char')
    await user.click(screen.getByRole('button', { name: '设置密码并完成激活' }))

    expect(await screen.findByText(/不能少于 12 位/)).toBeTruthy()
    expect(passwordInput.getAttribute('aria-invalid')).toBe('true')
    expect(fetchSpy).not.toHaveBeenCalled()

    // Simple 12-char password (no uppercase/symbol requirement) succeeds
    await user.clear(passwordInput)
    await user.clear(confirmInput)
    await user.type(passwordInput, 'twelveletter')
    await user.type(confirmInput, 'twelveletter')
    await user.click(screen.getByRole('button', { name: '设置密码并完成激活' }))

    expect(await screen.findByTestId('staff-activation-success')).toBeTruthy()
    expect(screen.getByText(/李医生（dr\.li@hospital\.example）/)).toBeTruthy()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('surfaces distinct localized error messages for ACTIVATION_CODE_EXPIRED and ACTIVATION_CODE_INVALID', async () => {
    let attempt = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/api/auth/staff-activation/complete')) {
        attempt += 1
        if (attempt === 1) {
          return jsonResponse({
            error: {
              code: 'ACTIVATION_CODE_EXPIRED',
              message: 'Expired',
            },
          }, 410)
        }
        return jsonResponse({
          error: {
            code: 'ACTIVATION_CODE_INVALID',
            message: 'Invalid',
          },
        }, 400)
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const user = userEvent.setup()
    const history = createMemoryHistory({ initialEntries: ['/activate'] })
    render(<WebApp history={history} />)

    await user.type(await screen.findByLabelText('一次性激活码'), 'cmact_expired')
    await user.type(screen.getByLabelText('设置登录密码'), 'validpassword12')
    await user.type(screen.getByLabelText('确认登录密码'), 'validpassword12')
    await user.click(screen.getByRole('button', { name: '设置密码并完成激活' }))

    await waitFor(() => {
      expect(screen.getByText(/超过 24 小时有效期/)).toBeTruthy()
    })

    await user.click(screen.getByRole('button', { name: '设置密码并完成激活' }))
    await waitFor(() => {
      expect(screen.getByText(/激活码无效或已被使用/)).toBeTruthy()
      expect(screen.getByLabelText('一次性激活码').getAttribute('aria-invalid')).toBe('true')
    })
  })

  it('reads activation code from URL fragment (#code=...) and immediately scrubs it from the address bar via history.replaceState', async () => {
    window.history.replaceState({}, '', '/activate#code=cmact_fragment_secret_1234')
    const history = createMemoryHistory({ initialEntries: ['/activate'] })
    render(<WebApp history={history} />)

    const codeInput = await screen.findByLabelText('一次性激活码') as HTMLInputElement
    expect(codeInput.value).toBe('cmact_fragment_secret_1234')
    await waitFor(() => {
      expect(window.location.pathname).toBe('/activate')
      expect(window.location.hash).toBe('')
      expect(window.location.search).toBe('')
    })
  })

  it('remains backwards-compatible with legacy ?code=... links while immediately scrubbing the query string from the address bar', async () => {
    window.history.replaceState({}, '', '/activate?code=cmact_legacy_query_5678')
    const history = createMemoryHistory({ initialEntries: ['/activate'] })
    render(<WebApp history={history} />)

    const codeInput = await screen.findByLabelText('一次性激活码') as HTMLInputElement
    expect(codeInput.value).toBe('cmact_legacy_query_5678')
    await waitFor(() => {
      expect(window.location.pathname).toBe('/activate')
      expect(window.location.search).toBe('')
      expect(window.location.hash).toBe('')
    })
  })
})
