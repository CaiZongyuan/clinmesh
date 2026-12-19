import * as z from 'zod/mini'
import '@clinmesh/ui/styles.css'
import './style.css'
import './previsit.css'
import { createFollowupController } from './followup-app.tsx'
import { createPrevisitController } from './previsit-app.tsx'
import { createResultsController } from './results-app.tsx'
import { startRoleplay } from './roleplay.tsx'

// Strict CSP ('default-src self' without 'unsafe-eval') forbids Zod v4's Function() JIT compiler.
z.config({ jitless: true })

const main = document.querySelector('main')!
const resultsController = createResultsController(main)
const previsitController = createPrevisitController(main)
const followupController = createFollowupController(main)

type RouteKind = 'results' | 'followup' | 'previsit'

function resolveRouteKind(pathname: string): RouteKind {
  if (pathname === '/p/followup' || pathname.startsWith('/p/followup/')) return 'followup'
  if (pathname === '/p/previsit' || pathname.startsWith('/p/previsit/')) return 'previsit'
  return 'results'
}

let activeKind: RouteKind | undefined

function activeController() {
  if (activeKind === 'followup') return followupController
  if (activeKind === 'previsit') return previsitController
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
    previsitController.mount()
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

if (location.pathname === '/p/roleplay') {
  startRoleplay(main)
} else {
  window.addEventListener('popstate', navigate)
  // A fragment navigation may have already been consumed by popstate.
  window.addEventListener('hashchange', () => { if (location.hash) navigate() })
  window.addEventListener('pagehide', clear)
  window.addEventListener('pageshow', event => { if (event.persisted) restore() })
  document.addEventListener('visibilitychange', restore)
  navigate()
}
