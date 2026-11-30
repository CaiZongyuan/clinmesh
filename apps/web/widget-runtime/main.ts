import './styles.css'
import { applyWidgetTheme, initializeWidgetBridge } from './bridge.ts'
import {
  cleanupWidgetRuntimeResources,
  installTrackedTimers,
  renderFinalMarkup,
  renderPreviewMarkup,
} from './renderer.ts'

function boot(): void {
  const root = document.getElementById('cm-widget-root')
  if (!(root instanceof HTMLElement)) return

  installTrackedTimers()

  const bridge = initializeWidgetBridge((message) => {
    if (message.type === 'theme') {
      applyWidgetTheme(message.theme)
      return
    }
    if (message.type === 'preview') {
      renderPreviewMarkup(root, message.html, (errMessage, phase) => {
        bridge.send({ type: 'error', message: errMessage, phase })
      })
      const height = bridge.measureAndReportHeight(root, { silent: true })
      bridge.send({ type: 'rendered', mode: 'preview', height })
      return
    }
    if (message.type === 'render') {
      renderFinalMarkup(root, message.html, message.kind, (errMessage, phase) => {
        bridge.send({ type: 'error', message: errMessage, phase })
      })
      const height = bridge.measureAndReportHeight(root, { silent: true })
      bridge.send({ type: 'rendered', mode: 'final', height })
      return
    }
    if (message.type === 'destroy') {
      cleanupWidgetRuntimeResources()
      root.replaceChildren()
      bridge.dispose()
    }
  })

  bridge.observeHeight(root)
}

if (document.readyState === 'complete') {
  boot()
} else {
  window.addEventListener('load', boot, { once: true })
}
