import { useState } from 'react'
import { ChevronRightIcon, PrevisitCardIcon, SpecialistGroupIcon } from './icons.tsx'

export interface PrevisitHomeProps {
  readonly onEnterPrevisit: () => void
}

/**
 * Hospital assistant landing page presented inside `/p/previsit` before entering the previsit chat.
 * Preserves the zero-PHI greeting rule (never echoing patient names) and omits any bottom input bar.
 */
export function PrevisitHome({ onEnterPrevisit }: PrevisitHomeProps) {
  const [showExpertNotice, setShowExpertNotice] = useState(false)

  return (
    <section className="cm-phone cm-home-screen" aria-label="中山医院院内助手首页">
      <header className="cm-home-hero">
        <svg className="cm-home-hero-pattern" viewBox="0 0 200 180" fill="none" aria-hidden="true">
          <polygon points="150,8 176,23 176,53 150,68 124,53 124,23" fill="white" fillOpacity="0.08" />
          <polygon points="184,48 210,63 210,93 184,108 158,93 158,63" fill="white" fillOpacity="0.11" />
          <polygon points="132,76 158,91 158,121 132,136 106,121 106,91" fill="white" fillOpacity="0.07" />
          <polygon points="170,108 196,123 196,153 170,168 144,153 144,123" fill="white" fillOpacity="0.09" />
          <polygon points="102,22 124,35 124,61 102,74 80,61 80,35" fill="white" fillOpacity="0.05" />
        </svg>

        <p className="cm-home-org">中山医院院内助手</p>
        <div className="cm-home-divider" aria-hidden="true" />
        <h1 className="cm-home-greeting">您好！</h1>
        <p className="cm-home-subtitle">有什么想问的，有哪里不舒服，都可以直接说。</p>
      </header>

      <div className="cm-home-body">
        <div className="cm-home-section-head">
          <span className="cm-home-section-accent" aria-hidden="true" />
          <span>常见场景</span>
        </div>

        <div className="cm-home-card-list">
          <button
            type="button"
            className="cm-home-card"
            onClick={onEnterPrevisit}
          >
            <span className="cm-home-card-icon" aria-hidden="true">
              <PrevisitCardIcon />
            </span>
            <span className="cm-home-card-main">
              <span className="cm-home-card-title-row">
                <span className="cm-home-card-title">诊前助手</span>
              </span>
              <span className="cm-home-card-desc">就诊前梳理症状、既往检查和疑问</span>
            </span>
            <ChevronRightIcon className="cm-home-card-arrow" />
          </button>

          <button
            type="button"
            className="cm-home-card is-placeholder"
            aria-expanded={showExpertNotice}
            onClick={() => setShowExpertNotice(true)}
          >
            <span className="cm-home-card-icon" aria-hidden="true">
              <SpecialistGroupIcon />
            </span>
            <span className="cm-home-card-main">
              <span className="cm-home-card-title-row">
                <span className="cm-home-card-title">专家解答</span>
                <span className="cm-home-card-tag">敬请期待</span>
              </span>
              <span className="cm-home-card-desc">了解症状、检查报告和复诊安排</span>
            </span>
            <ChevronRightIcon className="cm-home-card-arrow" />
          </button>
        </div>

        {showExpertNotice && (
          <p className="cm-home-placeholder-note" role="status">
            「专家解答」功能建设中，敬请期待；您可先点击上方「诊前助手」梳理本次症状与检查资料。
          </p>
        )}
      </div>
    </section>
  )
}
