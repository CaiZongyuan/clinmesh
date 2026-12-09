import { vi } from 'vitest'

/** Keep the public URL contract at the client boundary and use a local HTTP server for test traffic. */
export function routeSyntheticOpenAiEndpoint(port: number): { baseUrl: string; restore: () => void } {
  const origin = `https://synthetic-openai.example:${port}`
  const fetch = globalThis.fetch
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    if (url.origin !== origin) return fetch(input, init)
    return fetch(new URL(url.pathname + url.search, `http://127.0.0.1:${port}`), init)
  })
  return { baseUrl: `${origin}/v1`, restore: () => { spy.mockRestore() } }
}
