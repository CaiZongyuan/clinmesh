import './shell/ui-agent-bridge.ts'
import '@clinmesh/ui/styles.css'
import './shell/workspace-card-layout.css'
import './shell/agent-action-feedback.css'
import './shell/agent-presence-overlay.css'
import './shell/clinical-document-updates.css'
import './shell/clinical-document-paper.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { WebApp } from './shell/web-app.tsx'

const root = document.getElementById('root')
if (root === null) throw new Error('ClinMesh web root element is missing.')

createRoot(root).render(
  <StrictMode>
    <WebApp />
  </StrictMode>,
)
