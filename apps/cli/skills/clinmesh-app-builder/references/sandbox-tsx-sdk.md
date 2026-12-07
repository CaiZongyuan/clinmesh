# React 19 TSX Sandbox & `@clinmesh/app-sdk` Guide

When declarative Host-Native blocks cannot express custom interactions (dynamic risk calculators, interactive cohort-evidence cross-filters, multi-step visualizers), set `runtimeMode: "sandbox-tsx"`, place `{ id: "tsx-main", type: "sandbox-tsx", title: "...", entryFile: "src/App.tsx", minHeightPx: 540 }` in `pages[0].blocks`, and author `sourceFiles["src/App.tsx"]`.

## Allowed Imports & Upgraded SDK Surface

Allow ONLY `"react"` and `"@clinmesh/app-sdk"`:

- **React Hooks**: `useState`, `useEffect`, `useMemo`, `useCallback`
- **Context & Actions**:
  - `useAppContext()` → `{ workspaceId, epoch, roleCode, locale, themeMode, appId, capabilities, platformAvailability }`
  - `useAppAction()` → `{ navigateWorkspace(path), openSpace(payload), openAssistant(prompt, context?), readPlaybook(playbookId) }`
- **Composable Platform Data Hooks** (all routed via SEP-1865 MessagePort App Bridge & subject to `manifest.capabilities`):
  - `useAppQuery(queryDef, options?)` — legacy semantic analytical query
  - `useDatasetQuery(operation, options?)` — `list-datasets` / `inspect-dataset` / `semantic` / `perspective` / `mosaic` (supports arbitrary Data Catalog `assetId@version`)
  - `useResearchData(operation, options?)` — read-only `projects.list` / `projects.detail` / `bundles.summary` / `evidence.list` / `wiki.list` / `wiki.get` / `radar.feed` / `radar.digests` (`exploratory-research-only`)
  - `useRetrievalSearch(operation, options?)` — PHI-sanitized `search` / `get-section`
  - `useComputeJobs(operation, options?)` — strictly read-only `jobs.list` / `jobs.detail` / `jobs.logs` (host paths redacted)
- **Zero-Dependency UI Components**:
  - `AppCard`, `AppStat`, `AppBadge`, `AppButton`, `AppSelect`, `AppSlider`, `AppTable`, `AppBarChart`
  - `AppTabs`, `AppMetricGrid`, `AppEvidenceList`, `AppLineChart`, `AppEmptyState`, `AppDataNatureBadge`

## Zero-Trust Sandbox Security Invariants

Static scanning and opaque-origin CSP block any violation before compilation or publication:

- Zero network primitives: no `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, or `navigator.sendBeacon`.
- Zero code execution or host escape: no `eval`, `new Function`, `dangerouslySetInnerHTML`, `document.cookie`, `window.top`, or `window.parent.location`.
- Zero external URLs or CDNs: no `http://` or `https://` string literals.
- Zero `Case Truth` / `scenario_hidden_fact` references; zero direct clinical writes (hand off to clinician approval via `useAppAction().openAssistant(prompt, context)`).

## Compilation & Self-Healing Loop

1. Ensure `manifest.capabilities` declares every platform bridge the TSX code invokes (e.g. `research.enabled: true` + `scopes`, `analytics.allowMosaicSql: true`).
2. Save draft via `app_upsert_draft` and run `app_compile_tsx({ entryFile: "src/App.tsx", sourceFiles })`.
3. Inspect `diagnostics` (line numbers and security/TS error codes), fix every issue, and re-compile until `ok: true` and `bundleBytes < 512 KB`.
4. Mature sandbox apps can graduate via `clinmesh apps export <appId> --format source` for human code review into first-party host modules.
