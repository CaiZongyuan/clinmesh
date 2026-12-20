export const AGENT_RESPONSIBILITY_ATTR = 'data-agent-responsibility'

export function responsibilityTarget(element: Element | null): HTMLElement | null {
  return element?.closest<HTMLElement>(`[${AGENT_RESPONSIBILITY_ATTR}], [data-agent-confirm], button[type="submit"], input[type="submit"]`) ?? null
}

export function highlightAgentTarget(element: HTMLElement | null): void {
  if (element === null) return
  element.setAttribute('data-agent-highlight', 'true')
  element.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
  setTimeout(() => element.removeAttribute('data-agent-highlight'), 1800)
}
