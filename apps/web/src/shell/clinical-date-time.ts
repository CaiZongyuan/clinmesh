import { useQuery } from '@tanstack/react-query'
import { getWorkspaceClock, workspaceClockQueryKey } from './api-client.ts'
import type { WorkspaceLocale } from './workspace-i18n.ts'

const timeZone = 'Asia/Shanghai'
const dayFormatter = new Intl.DateTimeFormat('zh-CN', { timeZone, dateStyle: 'short' })
const dateTimeFormatters = new Map<WorkspaceLocale, Intl.DateTimeFormat>()
const timeFormatters = new Map<WorkspaceLocale, Intl.DateTimeFormat>()

export function formatClinicalDateTime(value: string, locale: WorkspaceLocale): string {
  let formatter = dateTimeFormatters.get(locale)
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(locale, {
      timeZone,
      dateStyle: 'medium',
      timeStyle: 'short',
    })
    dateTimeFormatters.set(locale, formatter)
  }
  return formatter.format(new Date(value))
}

export function formatClinicalTime(value: string, locale: WorkspaceLocale, businessNow = new Date().toISOString()): string {
  if (dayFormatter.format(new Date(value)) !== dayFormatter.format(new Date(businessNow))) return formatClinicalDateTime(value, locale)
  let formatter = timeFormatters.get(locale)
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(locale, {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
    })
    timeFormatters.set(locale, formatter)
  }
  return formatter.format(new Date(value))
}

export function useClinicalNow() {
  return useQuery({
    queryKey: workspaceClockQueryKey,
    queryFn: ({ signal }) => getWorkspaceClock(signal),
    retry: false,
    refetchInterval: 60_000,
  }).data?.now
}
