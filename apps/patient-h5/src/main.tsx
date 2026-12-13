import { render } from 'preact'
import { createFollowupController } from './followup-app.tsx'
import { createResultsController } from './results-app.tsx'
import './style.css'

const main = document.querySelector('main')!
const resultsController = createResultsController(main)
const followupController = createFollowupController(main)

type RouteKind = 'results' | 'followup' | 'previsit'

function resolveRouteKind(pathname: string): RouteKind {
  if (pathname === '/p/followup' || pathname.startsWith('/p/followup/')) return 'followup'
  if (pathname === '/p/previsit' || pathname.startsWith('/p/previsit/')) return 'previsit'
  return 'results'
}

let activeKind: RouteKind | undefined

function mountPrevisitPlaceholder() {
  if (location.hash) history.replaceState(null, '', location.pathname)
  render(<>
    <h1>诊前预问诊</h1>
    <section><p role="status">请通过医院诊前入口打开预问诊页面。</p></section>
  </>, main)
  main.hidden = false
}

function activeController() {
  if (activeKind === 'followup') return followupController
  if (activeKind === 'results') return resultsController
  return undefined
}

function navigate() {
  const nextKind = resolveRouteKind(location.pathname)
  if (activeKind && activeKind !== nextKind) {
    activeController()?.unmount()
  }
  activeKind = nextKind
  if (nextKind === 'followup') {
    followupController.mount(navigate)
  } else if (nextKind === 'previsit') {
    mountPrevisitPlaceholder()
  } else {
    resultsController.mount(navigate)
  }
}

function restore() {
  activeController()?.restore(navigate)
}

function clear() {
  activeController()?.clear()
}

window.addEventListener('popstate', navigate)
// A fragment navigation may have already been consumed by popstate.
window.addEventListener('hashchange', () => { if (location.hash) navigate() })
window.addEventListener('pagehide', clear)
window.addEventListener('pageshow', event => { if (event.persisted) restore() })
document.addEventListener('visibilitychange', restore)
navigate()
