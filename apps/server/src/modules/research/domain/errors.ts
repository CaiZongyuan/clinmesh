export type ResearchErrorStatus = 400 | 401 | 403 | 404 | 409 | 422 | 502 | 503

export class ResearchError extends Error {
  readonly code: string
  readonly status: ResearchErrorStatus
  readonly details?: unknown

  constructor(code: string, message: string, status: ResearchErrorStatus, details?: unknown) {
    super(message)
    this.name = 'ResearchError'
    this.code = code
    this.status = status
    this.details = details
  }
}
