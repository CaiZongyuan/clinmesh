interface ScriptRequest {
  resourceType(): string
  url(): string
  response(): Promise<{ ok(): boolean; finished(): Promise<Error | null> } | null>
}

export function observeStaffScripts(origin: string) {
  const scripts: ScriptRequest[] = []
  let interrupt: (() => void) | undefined
  return {
    observe(request: ScriptRequest) {
      if (request.resourceType() !== 'script' && !/\.[cm]?js$/.test(new URL(request.url()).pathname)) return
      scripts.push(request)
      interrupt?.()
    },
    async settled() {
      let checked = 0
      do {
        while (checked < scripts.length) {
          const script = scripts[checked++]!
          const url = new URL(script.url())
          if (url.origin !== origin) throw new Error('Unexpected script origin')
          const response = await script.response()
          if (!response?.ok() || await response.finished() !== null) throw new Error('Script failed: ' + url.pathname)
        }
        // A new request cancels the quiet window. Restart only after its response body finishes.
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 500)
          interrupt = () => {
            clearTimeout(timer)
            resolve()
          }
        })
        interrupt = undefined
      } while (checked < scripts.length)
      return scripts.map(script => script.url())
    },
  }
}
