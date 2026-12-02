import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from '@rspress/core'
import {
  INTERACTIVE_PORTAL_PAGES,
  PUBLIC_DOC_PAGES,
  routeToUrlPath,
  type DocsNavSection,
} from './public-manifest.ts'

const docsRoot = fileURLToPath(new URL('.', import.meta.url))
const repoRoot = resolve(docsRoot, '../..')

function buildSidebarForSection(section: DocsNavSection) {
  const entries = [
    ...INTERACTIVE_PORTAL_PAGES.filter(page => page.nav === section).map(page => ({
      text: page.title,
      link: routeToUrlPath(page.route),
      group: page.group ?? '总览',
      order: page.order,
    })),
    ...PUBLIC_DOC_PAGES.filter(page => page.nav === section).map(page => ({
      text: page.title,
      link: routeToUrlPath(page.route),
      group: page.group,
      order: page.order,
    })),
  ].sort((a, b) => a.order - b.order)

  const grouped = new Map<string, { text: string; link: string }[]>()
  for (const item of entries) {
    const bucket = grouped.get(item.group) ?? []
    bucket.push({ text: item.text, link: item.link })
    grouped.set(item.group, bucket)
  }

  return [...grouped.entries()].map(([text, items]) => ({
    text,
    collapsed: false,
    items,
  }))
}

const docsBase = (process.env.DOCS_BASE ?? '/clinmesh/').replace(/\/?$/, '/')

export default defineConfig({
  root: resolve(docsRoot, '.generated/docs'),
  outDir: resolve(docsRoot, '.dist'),
  base: docsBase,
  title: 'ClinMesh',
  description: '面向 Agent 的中国公立医院仿真 HIS — 唯一事实源、医疗业务本体与交互式文档门户',
  lang: 'zh',
  icon: '/clinmesh-mark.webp',
  logo: `${docsBase}clinmesh-mark.webp`,
  logoText: 'ClinMesh',
  globalStyles: resolve(docsRoot, 'src/styles/docs.css'),
  themeConfig: {
    darkMode: true,
    nav: [
      { text: '文档指南', link: '/docs/', activeMatch: '^/docs/' },
      { text: '医疗工作流', link: '/workflows/', activeMatch: '^/workflows/' },
      { text: '业务本体', link: '/ontology/', activeMatch: '^/ontology/' },
      { text: '系统架构', link: '/architecture/', activeMatch: '^/architecture/' },
      { text: 'UI 与组件', link: '/ui/', activeMatch: '^/ui/' },
      { text: 'Agent 与操作面', link: '/agent/', activeMatch: '^/agent/' },
    ],
    sidebar: {
      '/docs/': buildSidebarForSection('docs'),
      '/workflows/': buildSidebarForSection('workflows'),
      '/ontology/': buildSidebarForSection('ontology'),
      '/architecture/': buildSidebarForSection('architecture'),
      '/ui/': buildSidebarForSection('ui'),
      '/agent/': buildSidebarForSection('agent'),
    },
    socialLinks: [
      {
        icon: 'github',
        mode: 'link',
        content: process.env.DOCS_REPOSITORY_URL ?? 'https://github.com/CaiZongyuan/clinmesh',
      },
    ],
    footer: {
      message: 'ClinMesh · 合成医院仿真与医疗 Agent 研究环境（公开白名单投影，非生产 HIS）',
    },
  },
  builderConfig: {
    resolve: {
      alias: {
        react: resolve(repoRoot, 'node_modules/react'),
        'react-dom': resolve(repoRoot, 'node_modules/react-dom'),
      },
    },
    tools: {
      rspack(config, { rspack }) {
        config.plugins = config.plugins ?? []
        config.plugins.push(
          new rspack.NormalModuleReplacementPlugin(
            /^virtual:clinmesh-(?:chart-umd|ui-sdk-web)-raw$/,
            resolve(docsRoot, 'src/components/sandbox/chart-umd-raw-stub.ts'),
          ),
        )
      },
    },
    source: {
      include: [
        resolve(repoRoot, 'packages/ui/src'),
        resolve(repoRoot, 'packages/contracts/src'),
        resolve(repoRoot, 'packages/core/src'),
        resolve(repoRoot, 'packages/ontology/src'),
        resolve(repoRoot, 'apps/web/src'),
        resolve(docsRoot, 'src'),
      ],
    },
  },
})
