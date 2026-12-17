import type { ReactNode } from 'react'

interface PhoneMockupFrameProps {
  readonly children: ReactNode
  readonly statusBarTone?: 'light' | 'hero'
}

/**
 * Wraps the patient H5 view inside a desktop smartphone hardware bezel while
 * unwrapping edge-to-edge on actual mobile viewports via CSS media queries.
 */
export function PhoneMockupFrame({ children, statusBarTone = 'light' }: PhoneMockupFrameProps) {
  return (
    <div className="cm-device-frame">
      <span className="cm-device-btn cm-device-btn-mute" aria-hidden="true" />
      <span className="cm-device-btn cm-device-btn-vol-up" aria-hidden="true" />
      <span className="cm-device-btn cm-device-btn-vol-down" aria-hidden="true" />
      <span className="cm-device-btn cm-device-btn-power" aria-hidden="true" />

      <div className="cm-device-screen">
        <div className="cm-device-notch" aria-hidden="true">
          <span className="cm-device-speaker" />
          <span className="cm-device-camera" />
        </div>

        <div className="cm-device-status-bar" data-status-tone={statusBarTone} aria-hidden="true">
          <span className="cm-device-status-time">9:41</span>
          <span className="cm-device-status-icons">
            <svg
              className="cm-status-svg cm-status-signal"
              viewBox="0 0 18 12"
              fill="none"
              aria-hidden="true"
            >
              <rect x="1" y="8" width="2.8" height="3.5" rx="0.9" fill="currentColor" />
              <rect x="5.2" y="6" width="2.8" height="5.5" rx="0.9" fill="currentColor" />
              <rect x="9.4" y="3.5" width="2.8" height="8" rx="0.9" fill="currentColor" />
              <rect x="13.6" y="1" width="2.8" height="10.5" rx="0.9" fill="currentColor" />
            </svg>
            <svg
              className="cm-status-svg cm-status-wifi"
              viewBox="0 0 16 12"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M1.2 4.3a9.8 9.8 0 0 1 13.6 0"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
              <path
                d="M3.7 6.8a6.2 6.2 0 0 1 8.6 0"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
              <circle cx="8" cy="9.8" r="1.3" fill="currentColor" />
            </svg>
            <svg
              className="cm-status-svg cm-status-battery"
              viewBox="0 0 25 12"
              fill="none"
              aria-hidden="true"
            >
              <rect
                x="0.75"
                y="1.25"
                width="20.5"
                height="9.5"
                rx="2.6"
                stroke="currentColor"
                strokeOpacity="0.45"
                strokeWidth="1.2"
              />
              <rect x="2.2" y="2.7" width="17.6" height="6.6" rx="1.3" fill="currentColor" />
              <rect
                x="22.3"
                y="4.1"
                width="1.7"
                height="3.8"
                rx="0.85"
                fill="currentColor"
                fillOpacity="0.45"
              />
            </svg>
          </span>
        </div>

        <div className="cm-device-viewport">{children}</div>

        <div className="cm-device-home-bar" aria-hidden="true">
          <span className="cm-device-home-pill" />
        </div>
      </div>
    </div>
  )
}
