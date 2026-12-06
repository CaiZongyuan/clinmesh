export type AnalyticsErrorStatus = 400 | 401 | 403 | 404 | 408 | 409 | 422 | 500 | 503

export class AnalyticsError extends Error {
  readonly code: string
  readonly status: AnalyticsErrorStatus
  readonly details?: unknown

  constructor(
    code: string,
    message: string,
    status: AnalyticsErrorStatus = 400,
    details?: unknown,
  ) {
    super(message)
    this.name = 'AnalyticsError'
    this.code = code
    this.status = status
    if (details !== undefined) {
      this.details = details
    }
  }
}
