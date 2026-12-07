import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import {
  APP_BRIDGE_CHANNEL,
  APP_BRIDGE_PROTOCOL_VERSION,
  APP_BUDGETS,
  type AppValidationIssue,
  type CompileAppTsxResponse,
} from '@clinmesh/contracts/applications'
import * as esbuild from 'esbuild'
import { scanSandboxTsxSourceFiles } from '../domain/app-validator.ts'

const REPOSITORY_ROOT = resolve(import.meta.dirname, '../../../../../..')

function resolveSandboxNodePaths(): string[] {
  const candidates = [
    resolve(REPOSITORY_ROOT, 'apps/web/node_modules'),
    resolve(REPOSITORY_ROOT, 'packages/ui/node_modules'),
    resolve(REPOSITORY_ROOT, 'node_modules'),
  ]
  return candidates.filter(p => existsSync(p))
}

/**
 * Built-in virtual `@clinmesh/app-sdk` bundled directly into the zero-external-link
 * React 19 sandbox bundle. Communicates strictly over a private MessageChannel using
 * MCP Apps (SEP-1865, `io.modelcontextprotocol/ui@sep-1865`) JSON-RPC messages.
 */
const CLINMESH_APP_SDK_SOURCE = `
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

const BRIDGE_CHANNEL = ${JSON.stringify(APP_BRIDGE_CHANNEL)};
const PROTOCOL_VERSION = ${JSON.stringify(APP_BRIDGE_PROTOCOL_VERSION)};

const AppBridgeContext = createContext(null);

function createRpcClient() {
  let port = null;
  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  const queue = [];

  const handleMessage = (event) => {
    const msg = event.data;
    if (!msg || msg.jsonrpc !== '2.0') return;
    if (msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message || 'App Bridge RPC error'));
      else entry.resolve(msg.result);
      return;
    }
    if (msg.method) {
      for (const fn of listeners) {
        try { fn(msg); } catch {}
      }
    }
  };

  const attachPort = (nextPort) => {
    port = nextPort;
    port.onmessage = handleMessage;
    port.start();
    while (queue.length > 0) {
      port.postMessage(queue.shift());
    }
  };

  const sendRaw = (payload) => {
    if (port) port.postMessage(payload);
    else queue.push(payload);
  };

  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    sendRaw({ jsonrpc: '2.0', id, method, params });
  });

  const notify = (method, params) => {
    sendRaw({ jsonrpc: '2.0', method, params });
  };

  const subscribe = (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };

  return { attachPort, request, notify, subscribe };
}

export function __ClinMeshSandboxProvider({ children, rpc }) {
  const [ctx, setCtx] = useState({
    workspaceId: 'workspace-demo',
    epoch: 'epoch-1',
    roleCode: 'outpatient-doctor',
    locale: 'zh-CN',
    themeMode: 'light',
    appId: '',
  });

  useEffect(() => {
    let active = true;
    rpc.request('ui/initialize', { protocolVersion: PROTOCOL_VERSION })
      .then((res) => {
        if (!active || !res) return;
        if (res.context) setCtx(res.context);
        if (res.themeVars) applyThemeVars(res.themeVars, res.themeMode);
      })
      .catch(() => {});

    const unsub = rpc.subscribe((msg) => {
      if (msg.method === 'ui/theme-change' && msg.params) {
        applyThemeVars(msg.params.themeVars, msg.params.themeMode);
        if (msg.params.themeMode) {
          setCtx(prev => ({ ...prev, themeMode: msg.params.themeMode }));
        }
      } else if (msg.method === 'ui/context-change' && msg.params) {
        setCtx(prev => ({ ...prev, ...msg.params }));
      }
    });
    return () => { active = false; unsub(); };
  }, [rpc]);

  const value = useMemo(() => ({ ctx, rpc }), [ctx, rpc]);
  return React.createElement(AppBridgeContext.Provider, { value }, children);
}

function applyThemeVars(vars, themeMode) {
  if (themeMode === 'dark') document.documentElement.classList.add('dark');
  else if (themeMode === 'light') document.documentElement.classList.remove('dark');
  if (vars && typeof vars === 'object') {
    for (const [k, v] of Object.entries(vars)) {
      if (k.startsWith('--') && typeof v === 'string') {
        document.documentElement.style.setProperty(k, v);
      }
    }
  }
}

export function useAppContext() {
  const bridge = useContext(AppBridgeContext);
  return bridge ? bridge.ctx : { workspaceId: '', epoch: '', roleCode: '', locale: 'zh-CN', themeMode: 'light', appId: '', capabilities: null, platformAvailability: null };
}

export function useAppAction() {
  const bridge = useContext(AppBridgeContext);
  return useMemo(() => ({
    navigateWorkspace: (path) => {
      if (!bridge) return;
      bridge.rpc.notify('clinmesh/navigate', { path: String(path || '/') });
    },
    openSpace: (target) => {
      if (!bridge) return;
      bridge.rpc.notify('clinmesh/openSpace', typeof target === 'string' ? { path: target } : (target || {}));
    },
    openAssistant: (prompt, extraContext) => {
      if (!bridge) return;
      bridge.rpc.notify('clinmesh/openAssistant', {
        prompt: String(prompt || ''),
        ...(extraContext !== undefined ? { context: extraContext } : {}),
      });
    },
    readPlaybook: (playbookId) => {
      if (!bridge) return;
      bridge.rpc.notify('clinmesh/readPlaybook', { playbookId: String(playbookId || '') });
    },
  }), [bridge]);
}

function useBridgeRequest(method, params, enabled = true) {
  const bridge = useContext(AppBridgeContext);
  const [state, setState] = useState({ data: null, loading: Boolean(enabled), error: null });
  const [nonce, setNonce] = useState(0);
  const serialized = JSON.stringify(params);
  const reload = useCallback(() => setNonce(n => n + 1), []);

  useEffect(() => {
    if (!bridge || !enabled) {
      if (!enabled) setState(prev => ({ ...prev, loading: false }));
      return;
    }
    let cancelled = false;
    setState(prev => ({ ...prev, loading: true, error: null }));
    bridge.rpc.request(method, JSON.parse(serialized))
      .then((result) => {
        if (!cancelled) setState({ data: result, loading: false, error: null });
      })
      .catch((err) => {
        if (!cancelled) setState({ data: null, loading: false, error: err instanceof Error ? err.message : String(err) });
      });
    return () => { cancelled = true; };
  }, [bridge, enabled, method, serialized, nonce]);

  return { ...state, reload };
}

export function useAppQuery(queryDef) {
  return useBridgeRequest('clinmesh/query', { query: queryDef, includeProfile: true }, Boolean(queryDef));
}

export function useDatasetQuery(operation, enabled = true) {
  return useBridgeRequest('clinmesh/datasetQuery', { operation }, enabled && Boolean(operation));
}

export function useResearchData(operation, enabled = true) {
  return useBridgeRequest('clinmesh/researchRead', { operation }, enabled && Boolean(operation));
}

export function useRetrievalSearch(operation, enabled = true) {
  return useBridgeRequest('clinmesh/retrievalSearch', { operation }, enabled && Boolean(operation));
}

export function useComputeJobs(operation, enabled = true) {
  return useBridgeRequest('clinmesh/computeRead', { operation }, enabled && Boolean(operation));
}

export function AppCard({ title, subtitle, badge, children }) {
  return React.createElement(
    'section',
    {
      style: {
        border: '1px solid var(--border, #e2e8f0)',
        borderRadius: 10,
        background: 'var(--card, #ffffff)',
        padding: 14,
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
      },
    },
    (title || badge)
      ? React.createElement(
          'div',
          { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 } },
          React.createElement(
            'div',
            null,
            title ? React.createElement('h3', { style: { margin: 0, fontSize: 14, fontWeight: 600, color: 'var(--foreground, #0f172a)' } }, title) : null,
            subtitle ? React.createElement('div', { style: { marginTop: 2, fontSize: 11, color: 'var(--muted-foreground, #64748b)' } }, subtitle) : null,
          ),
          badge || null,
        )
      : null,
    children,
  );
}

export function AppBadge({ children, tone = 'default' }) {
  const colors = {
    default: { bg: 'var(--muted, #f1f5f9)', fg: 'var(--foreground, #0f172a)' },
    info: { bg: 'rgba(14, 165, 233, 0.14)', fg: 'var(--info, #0284c7)' },
    success: { bg: 'rgba(16, 185, 129, 0.14)', fg: 'var(--success, #059669)' },
    warning: { bg: 'rgba(245, 158, 11, 0.16)', fg: 'var(--warning, #d97706)' },
    danger: { bg: 'rgba(239, 68, 68, 0.14)', fg: 'var(--destructive, #dc2626)' },
  }[tone] || { bg: 'var(--muted, #f1f5f9)', fg: 'var(--foreground, #0f172a)' };
  return React.createElement(
    'span',
    {
      style: {
        display: 'inline-flex',
        alignItems: 'center',
        borderRadius: 999,
        padding: '2px 8px',
        fontSize: 11,
        fontWeight: 600,
        background: colors.bg,
        color: colors.fg,
        whiteSpace: 'nowrap',
      },
    },
    children,
  );
}

export function AppStat({ label, value, unit, tone = 'default' }) {
  const accent = {
    default: 'var(--foreground, #0f172a)',
    info: 'var(--info, #0284c7)',
    success: 'var(--success, #059669)',
    warning: 'var(--warning, #d97706)',
    danger: 'var(--destructive, #dc2626)',
  }[tone] || 'var(--foreground, #0f172a)';
  return React.createElement(
    'div',
    {
      style: {
        border: '1px solid var(--border, #e2e8f0)',
        borderRadius: 10,
        background: 'var(--card, #ffffff)',
        padding: '10px 12px',
      },
    },
    React.createElement('div', { style: { fontSize: 11, color: 'var(--muted-foreground, #64748b)' } }, label),
    React.createElement(
      'div',
      { style: { marginTop: 4, display: 'flex', alignItems: 'baseline', gap: 4 } },
      React.createElement('span', { style: { fontSize: 20, fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: accent } }, value),
      unit ? React.createElement('span', { style: { fontSize: 11, color: 'var(--muted-foreground, #64748b)' } }, unit) : null,
    ),
  );
}

export function AppButton({ children, onClick, variant = 'default' }) {
  const styles = variant === 'secondary'
    ? { background: 'var(--secondary, #f1f5f9)', color: 'var(--secondary-foreground, #0f172a)', border: '1px solid var(--border, #e2e8f0)' }
    : variant === 'outline'
      ? { background: 'transparent', color: 'var(--foreground, #0f172a)', border: '1px solid var(--border, #cbd5e1)' }
      : { background: 'var(--primary, #0f766e)', color: 'var(--primary-foreground, #ffffff)', border: '1px solid transparent' };
  return React.createElement(
    'button',
    {
      type: 'button',
      onClick,
      style: {
        ...styles,
        borderRadius: 7,
        padding: '6px 12px',
        fontSize: 12,
        fontWeight: 500,
        cursor: 'pointer',
      },
    },
    children,
  );
}

export function AppSelect({ label, value, onChange, options }) {
  return React.createElement(
    'label',
    { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11, color: 'var(--muted-foreground, #64748b)' } },
    React.createElement('span', { style: { fontWeight: 500 } }, label),
    React.createElement(
      'select',
      {
        value,
        onChange: (e) => onChange(e.target.value),
        style: {
          borderRadius: 7,
          border: '1px solid var(--border, #cbd5e1)',
          background: 'var(--background, #ffffff)',
          color: 'var(--foreground, #0f172a)',
          padding: '6px 8px',
          fontSize: 12,
        },
      },
      (options || []).map((opt) => React.createElement('option', { key: opt.value, value: opt.value }, opt.label)),
    ),
  );
}

export function AppSlider({ label, value, min, max, step = 1, unit = '', onChange }) {
  return React.createElement(
    'label',
    { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11, color: 'var(--muted-foreground, #64748b)' } },
    React.createElement(
      'div',
      { style: { display: 'flex', justifyContent: 'space-between', fontWeight: 500 } },
      React.createElement('span', null, label),
      React.createElement('span', { style: { color: 'var(--foreground, #0f172a)', fontVariantNumeric: 'tabular-nums' } }, String(value) + (unit ? ' ' + unit : '')),
    ),
    React.createElement('input', {
      type: 'range',
      min,
      max,
      step,
      value,
      onChange: (e) => onChange(Number(e.target.value)),
      style: { width: '100%' },
    }),
  );
}

export function AppBarChart({ items = [], referenceValue, referenceLabel }) {
  const maxVal = Math.max(referenceValue || 0, ...items.map(i => Number(i.value) || 0), 1);
  return React.createElement(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
    items.map((item, idx) => {
      const pct = Math.max(0, Math.min(100, (Number(item.value || 0) / maxVal) * 100));
      return React.createElement(
        'div',
        { key: item.label + '-' + idx, style: { display: 'flex', flexDirection: 'column', gap: 3 } },
        React.createElement(
          'div',
          { style: { display: 'flex', justifyContent: 'space-between', fontSize: 12 } },
          React.createElement('span', { style: { color: 'var(--foreground, #0f172a)' } }, item.label),
          React.createElement('span', { style: { fontVariantNumeric: 'tabular-nums', fontWeight: 600 } }, String(item.value) + (item.unit ? ' ' + item.unit : '')),
        ),
        React.createElement(
          'div',
          { style: { height: 10, borderRadius: 999, background: 'var(--muted, #e2e8f0)', overflow: 'hidden', position: 'relative' } },
          React.createElement('div', {
            style: {
              width: pct.toFixed(1) + '%',
              height: '100%',
              borderRadius: 999,
              background: 'var(--primary, #0f766e)',
              transition: 'width 180ms ease',
            },
          }),
        ),
      );
    }),
    referenceValue !== undefined
      ? React.createElement('div', { style: { fontSize: 11, color: 'var(--muted-foreground, #64748b)' } }, '参考基线：' + (referenceLabel || String(referenceValue)))
      : null,
  );
}

export function AppTable({ columns = [], rows = [] }) {
  return React.createElement(
    'div',
    { style: { overflowX: 'auto' } },
    React.createElement(
      'table',
      { style: { width: '100%', borderCollapse: 'collapse', fontSize: 12 } },
      React.createElement(
        'thead',
        null,
        React.createElement(
          'tr',
          { style: { borderBottom: '1px solid var(--border, #e2e8f0)', background: 'var(--muted, #f8fafc)' } },
          columns.map(col => React.createElement('th', {
            key: col.key,
            style: { textAlign: col.numeric ? 'right' : 'left', padding: '7px 8px', fontWeight: 600, color: 'var(--muted-foreground, #475569)' },
          }, col.label)),
        ),
      ),
      React.createElement(
        'tbody',
        null,
        rows.length === 0
          ? React.createElement('tr', null, React.createElement('td', { colSpan: Math.max(1, columns.length), style: { padding: 16, textAlign: 'center', color: 'var(--muted-foreground, #64748b)' } }, '暂无记录'))
          : rows.map((row, rIdx) => React.createElement(
              'tr',
              { key: String(rIdx), style: { borderBottom: '1px solid var(--border, #f1f5f9)' } },
              columns.map(col => {
                const raw = row[col.key];
                const text = raw === null || raw === undefined || raw === '' ? '暂无记录' : String(raw);
                return React.createElement('td', {
                  key: col.key,
                  style: { textAlign: col.numeric ? 'right' : 'left', padding: '7px 8px', fontVariantNumeric: col.numeric ? 'tabular-nums' : undefined },
                }, text);
              }),
            )),
      ),
    ),
  );
}

export function AppDataNatureBadge({ nature = 'simulated' }) {
  const map = {
    observed: { tone: 'success', text: '真实脱敏观测 (observed)' },
    reference: { tone: 'info', text: '公开参考数据 (reference)' },
    mixed: { tone: 'warning', text: '混合演示数据 (mixed)' },
    simulated: { tone: 'default', text: '仿真教学数据 (simulated)' },
  };
  const item = map[nature] || map.simulated;
  return React.createElement(AppBadge, { tone: item.tone }, item.text);
}

export function AppTabs({ tabs = [], activeId, onChange }) {
  return React.createElement(
    'div',
    { role: 'tablist', style: { display: 'flex', flexWrap: 'wrap', gap: 6, borderBottom: '1px solid var(--border, #e2e8f0)', paddingBottom: 8 } },
    tabs.map((tab) => {
      const selected = tab.id === activeId;
      return React.createElement(
        'button',
        {
          key: tab.id,
          type: 'button',
          role: 'tab',
          'aria-selected': selected,
          onClick: () => onChange && onChange(tab.id),
          style: {
            borderRadius: 7,
            padding: '5px 10px',
            fontSize: 12,
            fontWeight: selected ? 600 : 500,
            cursor: 'pointer',
            border: selected ? '1px solid var(--primary, #0f766e)' : '1px solid var(--border, #e2e8f0)',
            background: selected ? 'var(--primary, #0f766e)' : 'transparent',
            color: selected ? 'var(--primary-foreground, #ffffff)' : 'var(--foreground, #0f172a)',
          },
        },
        tab.label,
      );
    }),
  );
}

export function AppMetricGrid({ items = [] }) {
  return React.createElement(
    'div',
    { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10 } },
    items.map((item, idx) => React.createElement(AppStat, {
      key: (item.label || 'm') + '-' + idx,
      label: item.label,
      value: item.value,
      unit: item.unit,
      tone: item.tone,
    })),
  );
}

export function AppLineChart({ points = [], unit = '' }) {
  if (!points || points.length === 0) {
    return React.createElement('div', { style: { fontSize: 12, color: 'var(--muted-foreground, #64748b)', padding: 12 } }, '暂无趋势数据');
  }
  const vals = points.map(p => Number(p.value) || 0);
  const minVal = Math.min(...vals);
  const maxVal = Math.max(...vals, minVal + 1);
  const w = 420;
  const h = 140;
  const pad = 18;
  const coords = points.map((p, i) => {
    const x = pad + (points.length === 1 ? (w - pad * 2) / 2 : (i / (points.length - 1)) * (w - pad * 2));
    const y = h - pad - (((Number(p.value) || 0) - minVal) / (maxVal - minVal || 1)) * (h - pad * 2);
    return { x, y, label: p.label, value: p.value };
  });
  const pathD = coords.map((c, i) => (i === 0 ? 'M' : 'L') + c.x.toFixed(1) + ' ' + c.y.toFixed(1)).join(' ');
  return React.createElement(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
    React.createElement(
      'svg',
      { viewBox: '0 0 ' + w + ' ' + h, style: { width: '100%', height: 140, display: 'block' } },
      React.createElement('path', { d: pathD, fill: 'none', stroke: 'var(--primary, #0f766e)', strokeWidth: 2 }),
      coords.map((c, idx) => React.createElement('circle', { key: idx, cx: c.x, cy: c.y, r: 3.2, fill: 'var(--primary, #0f766e)' })),
    ),
    React.createElement(
      'div',
      { style: { display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--muted-foreground, #64748b)' } },
      React.createElement('span', null, coords[0].label + ': ' + coords[0].value + (unit ? ' ' + unit : '')),
      React.createElement('span', null, coords[coords.length - 1].label + ': ' + coords[coords.length - 1].value + (unit ? ' ' + unit : '')),
    ),
  );
}

export function AppEvidenceList({ items = [], firewallNotice = '探索性科研与文献证据（与临床规则隔离）' }) {
  return React.createElement(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
    React.createElement('div', { style: { fontSize: 11, color: 'var(--warning, #d97706)', fontWeight: 500 } }, firewallNotice),
    items.length === 0
      ? React.createElement('div', { style: { fontSize: 12, color: 'var(--muted-foreground, #64748b)', padding: 10 } }, '暂无证据记录')
      : items.map((item, idx) => React.createElement(
          'div',
          {
            key: item.id || String(idx),
            style: { border: '1px solid var(--border, #e2e8f0)', borderRadius: 8, padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 4 },
          },
          React.createElement('div', { style: { fontSize: 12, fontWeight: 600, color: 'var(--foreground, #0f172a)' } }, item.title || item.claim || '未命名条目'),
          item.summary ? React.createElement('div', { style: { fontSize: 11, color: 'var(--muted-foreground, #64748b)' } }, item.summary) : null,
          item.source ? React.createElement('div', { style: { fontSize: 10, color: 'var(--muted-foreground, #64748b)' } }, item.source) : null,
        )),
  );
}

export function AppEmptyState({ title = '暂无数据', description = '' }) {
  return React.createElement(
    'div',
    { style: { padding: 20, textAlign: 'center', borderRadius: 8, border: '1px dashed var(--border, #cbd5e1)', color: 'var(--muted-foreground, #64748b)' } },
    React.createElement('div', { style: { fontSize: 13, fontWeight: 600, color: 'var(--foreground, #0f172a)' } }, title),
    description ? React.createElement('div', { style: { marginTop: 4, fontSize: 11 } }, description) : null,
  );
}

export function __bootClinMeshSandbox(AppComponent) {
  const rpc = createRpcClient();
  const nonce = (window.location.hash.match(/nonce=([^&]+)/) || [])[1] || '';
  const channel = new MessageChannel();
  rpc.attachPort(channel.port1);
  if (window.parent && window.parent !== window) {
    window.parent.postMessage(
      { channel: BRIDGE_CHANNEL, type: 'port-offer', nonce, protocolVersion: PROTOCOL_VERSION },
      '*',
      [channel.port2],
    );
  }

  class SandboxBoundary extends React.Component {
    constructor(props) { super(props); this.state = { err: null }; }
    static getDerivedStateFromError(err) { return { err: err instanceof Error ? err.message : String(err) }; }
    componentDidCatch(err) {
      rpc.notify('ui/error', { message: err instanceof Error ? err.message : String(err) });
    }
    render() {
      if (this.state.err) {
        return React.createElement('div', { style: { padding: 14, borderRadius: 8, border: '1px solid #ef4444', color: '#dc2626', fontSize: 12 } }, '沙箱 React 渲染异常（已安全隔离）：' + this.state.err);
      }
      return this.props.children;
    }
  }

  const rootEl = document.getElementById('cm-app-root');
  if (!rootEl) return;

  const reportHeight = () => {
    const h = Math.max(240, Math.min(2400, Math.ceil(rootEl.scrollHeight + 28)));
    rpc.notify('ui/resize', { height: h });
  };
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(reportHeight).observe(rootEl);
  }
  setTimeout(reportHeight, 120);

  return {
    rpc,
    element: React.createElement(
      SandboxBoundary,
      null,
      React.createElement(__ClinMeshSandboxProvider, { rpc }, React.createElement(AppComponent)),
    ),
  };
}
`

function buildSandboxStandaloneHtml(bundledJs: string): string {
  const safeScript = bundledJs.replace(/<\/script/gi, '<\\/script')
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';" />
  <title>ClinMesh Isolated React 19 Sandbox</title>
  <style>
    :root {
      color-scheme: light dark;
      --background: #ffffff;
      --foreground: #0f172a;
      --card: #ffffff;
      --muted: #f1f5f9;
      --muted-foreground: #64748b;
      --border: #e2e8f0;
      --primary: #0f766e;
      --primary-foreground: #ffffff;
      --secondary: #f1f5f9;
      --secondary-foreground: #0f172a;
    }
    html.dark {
      --background: #0b1120;
      --foreground: #f8fafc;
      --card: #111827;
      --muted: #1e293b;
      --muted-foreground: #94a3b8;
      --border: #334155;
      --primary: #14b8a6;
      --primary-foreground: #042f2e;
      --secondary: #1e293b;
      --secondary-foreground: #f8fafc;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 12px;
      background: var(--background);
      color: var(--foreground);
      font-family: Inter, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      line-height: 1.5;
    }
  </style>
</head>
<body>
  <div id="cm-app-root"></div>
  <script>
    (function lockSandbox() {
      var blocked = function() { throw new Error('Direct network access is disabled inside ClinMesh App Sandbox. Use useAppQuery() over App Bridge.'); };
      try { Object.defineProperty(window, 'fetch', { value: blocked, configurable: false, writable: false }); } catch {}
      try { Object.defineProperty(window, 'XMLHttpRequest', { value: blocked, configurable: false, writable: false }); } catch {}
      try { Object.defineProperty(window, 'WebSocket', { value: blocked, configurable: false, writable: false }); } catch {}
      try { Object.defineProperty(window, 'EventSource', { value: blocked, configurable: false, writable: false }); } catch {}
      try { Object.defineProperty(window, 'open', { value: blocked, configurable: false, writable: false }); } catch {}
      try { if (navigator && navigator.sendBeacon) Object.defineProperty(navigator, 'sendBeacon', { value: blocked, configurable: false }); } catch {}
    })();
  </script>
  <script>
${safeScript}
  </script>
</body>
</html>`
}

/**
 * Compiles AI-authored React 19 TSX source files into a self-contained zero-external-link
 * HTML/JS sandbox bundle via `esbuild`, after running fail-closed static security scanning.
 */
export async function compileSandboxTsxApp(input: {
  readonly entryFile: string
  readonly sourceFiles: Readonly<Record<string, string>>
}): Promise<CompileAppTsxResponse> {
  const started = performance.now()
  const diagnostics: AppValidationIssue[] = scanSandboxTsxSourceFiles(input.sourceFiles)
  if (!(input.entryFile in input.sourceFiles)) {
    diagnostics.push({
      severity: 'error',
      category: 'tsx',
      code: 'missing-tsx-entry',
      message: `找不到入口 TSX 文件 "${input.entryFile}"。`,
      path: input.entryFile,
    })
  }
  if (diagnostics.some(d => d.severity === 'error')) {
    return {
      ok: false,
      bundleHtml: null,
      bundleBytes: 0,
      durationMs: Number((performance.now() - started).toFixed(2)),
      diagnostics,
    }
  }

  const bootstrapSource = `
import { createRoot } from 'react-dom/client';
import { __bootClinMeshSandbox } from '@clinmesh/app-sdk';
import UserApp from './${input.entryFile.replace(/^src\//, '')}';

const boot = __bootClinMeshSandbox(UserApp);
const rootEl = document.getElementById('cm-app-root');
if (boot && rootEl) {
  createRoot(rootEl).render(boot.element);
}
`

  const ALLOWED_RUNTIME_BARE_IMPORTS = new Set([
    'react',
    'react/jsx-runtime',
    'react/jsx-dev-runtime',
    'react-dom',
    'react-dom/client',
    'scheduler',
  ])
  const ALLOWED_USER_BARE_IMPORTS = new Set(['react', 'react/jsx-runtime', '@clinmesh/app-sdk'])
  const sandboxNodeDirs = resolveSandboxNodePaths()
  const primaryNodeModulesDir = sandboxNodeDirs[0] ?? REPOSITORY_ROOT

  const virtualPlugin: esbuild.Plugin = {
    name: 'clinmesh-sandbox-tsx-virtual',
    setup(build) {
      build.onResolve({ filter: /^@clinmesh\/app-sdk$/ }, () => ({
        path: '@clinmesh/app-sdk',
        namespace: 'cm-sdk',
      }))
      build.onLoad({ filter: /.*/, namespace: 'cm-sdk' }, () => ({
        contents: CLINMESH_APP_SDK_SOURCE,
        loader: 'js',
        resolveDir: primaryNodeModulesDir,
      }))
      build.onResolve({ filter: /^__cm_entry__$/ }, () => ({
        path: 'src/__entry__.tsx',
        namespace: 'cm-user',
      }))

      // Strict catch-all resolver for user virtual files (`cm-user`):
      // ONLY allows react, react/jsx-runtime, @clinmesh/app-sdk, and exact keys in `input.sourceFiles`.
      // Permanently blocks arbitrary filesystem imports, `export ... from`, `require()`, `..` traversal, and `node:*`.
      build.onResolve({ filter: /.*/, namespace: 'cm-user' }, async (args) => {
        if (args.path === '@clinmesh/app-sdk') {
          return { path: '@clinmesh/app-sdk', namespace: 'cm-sdk' }
        }
        // Bootstrap entry is trusted to import react-dom/client
        if (args.importer === 'src/__entry__.tsx' && ALLOWED_RUNTIME_BARE_IMPORTS.has(args.path)) {
          return build.resolve(args.path, {
            resolveDir: primaryNodeModulesDir,
            kind: args.kind,
          })
        }
        if (ALLOWED_USER_BARE_IMPORTS.has(args.path)) {
          return build.resolve(args.path, {
            resolveDir: primaryNodeModulesDir,
            kind: args.kind,
          })
        }
        if (args.path.startsWith('./') && !args.path.includes('..')) {
          const clean = args.path.replace(/^\.\//, '')
          const candidates = [
            `src/${clean}`,
            `src/${clean}.tsx`,
            `src/${clean}.ts`,
            `src/${clean}.css`,
          ]
          for (const cand of candidates) {
            if (cand in input.sourceFiles) {
              return { path: cand, namespace: 'cm-user' }
            }
          }
          return {
            errors: [{ text: `未找到虚拟源码模块 "${args.path}"` }],
          }
        }
        return {
          errors: [{ text: `安全拦截：沙箱禁止导入未授权模块或本地路径 "${args.path}"（仅允许 "react"、"@clinmesh/app-sdk" 或同目录虚拟文件）。` }],
        }
      })

      // Restrict `cm-sdk` imports exclusively to react/react-dom/scheduler from node_modules
      build.onResolve({ filter: /.*/, namespace: 'cm-sdk' }, async (args) => {
        if (ALLOWED_RUNTIME_BARE_IMPORTS.has(args.path)) {
          return build.resolve(args.path, {
            resolveDir: primaryNodeModulesDir,
            kind: args.kind,
          })
        }
        return {
          errors: [{ text: `安全拦截：SDK 禁止导入未授权模块 "${args.path}"。` }],
        }
      })

      build.onLoad({ filter: /.*/, namespace: 'cm-user' }, (args) => {
        if (args.path === 'src/__entry__.tsx') {
          return { contents: bootstrapSource, loader: 'tsx' }
        }
        const contents = input.sourceFiles[args.path]
        if (contents === undefined) {
          return { errors: [{ text: `未找到源码文件 "${args.path}"` }] }
        }
        const loader = args.path.endsWith('.css')
          ? 'css'
          : args.path.endsWith('.ts')
            ? 'ts'
            : 'tsx'
        return { contents, loader }
      })
    },
  }

  try {
    const result = await esbuild.build({
      stdin: {
        contents: `import '__cm_entry__';`,
        loader: 'ts',
        resolveDir: REPOSITORY_ROOT,
      },
      bundle: true,
      write: false,
      minify: true,
      format: 'iife',
      platform: 'browser',
      target: ['es2020'],
      jsx: 'automatic',
      define: {
        'process.env.NODE_ENV': '"production"',
      },
      nodePaths: resolveSandboxNodePaths(),
      plugins: [virtualPlugin],
      logLevel: 'silent',
    })

    const output = result.outputFiles?.[0]
    if (!output) {
      diagnostics.push({
        severity: 'error',
        category: 'tsx',
        code: 'esbuild-no-output',
        message: 'esbuild 未产出编译产物。',
      })
      return {
        ok: false,
        bundleHtml: null,
        bundleBytes: 0,
        durationMs: Number((performance.now() - started).toFixed(2)),
        diagnostics,
      }
    }

    const html = buildSandboxStandaloneHtml(output.text)
    const bundleBytes = Buffer.byteLength(html, 'utf8')
    if (bundleBytes > APP_BUDGETS.maxCompiledBundleBytes) {
      diagnostics.push({
        severity: 'error',
        category: 'tsx',
        code: 'bundle-too-large',
        message: `编译产物大小（${bundleBytes} B）超过上限（${APP_BUDGETS.maxCompiledBundleBytes} B）。`,
      })
      return {
        ok: false,
        bundleHtml: null,
        bundleBytes,
        durationMs: Number((performance.now() - started).toFixed(2)),
        diagnostics,
      }
    }

    return {
      ok: true,
      bundleHtml: html,
      bundleBytes,
      durationMs: Number((performance.now() - started).toFixed(2)),
      diagnostics,
    }
  } catch (error) {
    const buildErr = error as { errors?: Array<{ text: string; location?: { file?: string; line?: number; column?: number } | null }> }
    if (Array.isArray(buildErr.errors) && buildErr.errors.length > 0) {
      for (const e of buildErr.errors.slice(0, 8)) {
        const loc = e.location ? `${e.location.file ?? ''}:${e.location.line ?? 0}:${e.location.column ?? 0}` : undefined
        diagnostics.push({
          severity: 'error',
          category: 'tsx',
          code: 'tsx-compile-error',
          message: loc ? `${loc} — ${e.text}` : e.text,
          ...(e.location?.file ? { path: e.location.file } : {}),
        })
      }
    } else {
      diagnostics.push({
        severity: 'error',
        category: 'tsx',
        code: 'tsx-compile-error',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return {
      ok: false,
      bundleHtml: null,
      bundleBytes: 0,
      durationMs: Number((performance.now() - started).toFixed(2)),
      diagnostics,
    }
  }
}
