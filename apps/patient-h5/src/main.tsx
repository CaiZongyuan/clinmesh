import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { PrevisitApp } from './previsit-app.tsx'
import './style.css'

const container = document.getElementById('root')
if (container !== null) {
  createRoot(container).render(
    <StrictMode>
      <PrevisitApp />
    </StrictMode>,
  )
}
