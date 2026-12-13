import { previsitQr } from './previsit-qr.ts'
import { PatientEntry } from './result-entry.tsx'

function Code({ link, zh }: { link: string; zh: boolean }) {
  const cells = previsitQr(link)
  if (!cells.length) return null
  const path = cells.flatMap((row, top) => row.map((dark, left) => dark ? `M${left} ${top}h1v1h-1z` : '')).join('')
  return <svg data-agent-secret="" role="img" aria-label={zh ? '诊前填写二维码' : 'Previsit QR code'} width="180" height="180"
    viewBox="-4 -4 45 45" shapeRendering="crispEdges"><rect x="-4" y="-4" width="45" height="45" fill="white" /><path fill="black" d={path} /></svg>
}

export function PrevisitEntry({ registrationId, role, zh }: { registrationId: string; role: string; zh: boolean }) {
  return <PatientEntry scopeKind="previsit" scopeId={registrationId} role={role} zh={zh} code={link => <Code link={link} zh={zh} />} />
}
