import { Button } from '@clinmesh/ui/components/button'
import { CheckIcon, CopyIcon, SquareCheckIcon, SquareIcon } from 'lucide-react'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import type { Content, PhrasingContent, Root, TableCell } from 'mdast'
import { gfm } from 'micromark-extension-gfm'
import { Fragment, useMemo, useState, type ReactNode } from 'react'

function isSafeHref(url: string): boolean {
  try {
    const parsed = new URL(url, 'https://clinmesh.local')
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

type HighlightTokenKind = 'plain' | 'comment' | 'string' | 'number' | 'keyword' | 'key' | 'tag'

interface HighlightToken {
  kind: HighlightTokenKind
  text: string
}

const KEYWORD_SETS: Readonly<Record<string, ReadonlySet<string>>> = {
  js: new Set([
    'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default',
    'delete', 'else', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function',
    'if', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null', 'of', 'readonly',
    'return', 'static', 'switch', 'this', 'throw', 'true', 'try', 'type', 'typeof', 'undefined',
    'var', 'void', 'while',
  ]),
  py: new Set([
    'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'elif',
    'else', 'except', 'False', 'finally', 'for', 'from', 'if', 'import', 'in', 'is', 'lambda',
    'None', 'not', 'or', 'pass', 'raise', 'return', 'True', 'try', 'while', 'with', 'yield',
  ]),
  sql: new Set([
    'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'ON', 'AS', 'AND', 'OR',
    'NOT', 'IN', 'IS', 'NULL', 'ORDER', 'BY', 'GROUP', 'HAVING', 'LIMIT', 'INSERT', 'INTO',
    'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE', 'INDEX', 'DISTINCT', 'UNION',
    'select', 'from', 'where', 'join', 'left', 'right', 'inner', 'on', 'as', 'and', 'or',
    'not', 'in', 'is', 'null', 'order', 'by', 'group', 'having', 'limit', 'insert', 'into',
    'values', 'update', 'set', 'delete', 'create', 'table', 'index', 'distinct', 'union',
  ]),
  sh: new Set([
    'if', 'then', 'else', 'fi', 'for', 'do', 'done', 'case', 'esac', 'export', 'local',
    'return', 'exit', 'true', 'false', 'pnpm', 'npm', 'npx', 'git', 'curl', 'cd', 'ls',
  ]),
  json: new Set(['true', 'false', 'null']),
}

function normalizeLanguage(lang: string | null | undefined): string {
  const raw = (lang ?? '').trim().toLowerCase()
  if (raw === 'ts' || raw === 'tsx' || raw === 'typescript' || raw === 'jsx' || raw === 'javascript') return 'js'
  if (raw === 'python') return 'py'
  if (raw === 'bash' || raw === 'zsh' || raw === 'shell' || raw === 'powershell' || raw === 'ps1') return 'sh'
  if (raw === 'jsonc' || raw === 'fhir') return 'json'
  if (raw === 'xml' || raw === 'svg') return 'html'
  if (raw === 'yml') return 'yaml'
  return raw
}

/**
 * Linear-time, ReDoS-safe lightweight code tokenizer mapped exclusively to
 * ClinMesh semantic CSS classes so syntax colors stay harmonious across all themes.
 */
export function tokenizeCodeLine(line: string, rawLang: string | null | undefined): HighlightToken[] {
  const lang = normalizeLanguage(rawLang)
  if (line.length === 0 || lang === '' || lang === 'text' || lang === 'txt') {
    return [{ kind: 'plain', text: line }]
  }

  const keywords = KEYWORD_SETS[lang]
  const tokens: HighlightToken[] = []
  let i = 0
  const n = line.length

  const push = (kind: HighlightTokenKind, text: string) => {
    if (text.length === 0) return
    const prev = tokens[tokens.length - 1]
    if (prev && prev.kind === kind) {
      prev.text += text
    } else {
      tokens.push({ kind, text })
    }
  }

  while (i < n) {
    const ch = line[i]!
    const next = line[i + 1]

    // Line comments
    if ((lang === 'js' || lang === 'css' || lang === 'json') && ch === '/' && next === '/') {
      push('comment', line.slice(i))
      break
    }
    if ((lang === 'py' || lang === 'sh' || lang === 'yaml') && ch === '#') {
      push('comment', line.slice(i))
      break
    }
    if (lang === 'sql' && ch === '-' && next === '-') {
      push('comment', line.slice(i))
      break
    }

    // Quoted strings (and JSON object keys)
    if (ch === '"' || ch === '\'' || ch === '`') {
      let j = i + 1
      while (j < n) {
        if (line[j] === '\\' && j + 1 < n) {
          j += 2
          continue
        }
        if (line[j] === ch) {
          j += 1
          break
        }
        j += 1
      }
      const rawStr = line.slice(i, j)
      let lookahead = j
      while (lookahead < n && line[lookahead] === ' ') lookahead += 1
      const isObjectKey = (lang === 'json' || lang === 'yaml') && line[lookahead] === ':'
      push(isObjectKey ? 'key' : 'string', rawStr)
      i = j
      continue
    }

    // HTML / XML tags
    if (lang === 'html' && ch === '<') {
      let j = i + 1
      if (j < n && (line[j] === '/' || line[j] === '!')) j += 1
      while (j < n && /[a-zA-Z0-9:_-]/.test(line[j]!)) j += 1
      if (j > i + 1) {
        push('tag', line.slice(i, j))
        i = j
        continue
      }
    }

    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[a-zA-Z0-9_$]/.test(line[i - 1]!))) {
      let j = i + 1
      while (j < n && /[0-9._xXa-fA-F]/.test(line[j]!)) j += 1
      push('number', line.slice(i, j))
      i = j
      continue
    }

    // Identifiers / keywords / YAML keys
    if (/[a-zA-Z_$]/.test(ch)) {
      let j = i + 1
      while (j < n && /[a-zA-Z0-9_$-]/.test(line[j]!)) j += 1
      const word = line.slice(i, j)
      if (lang === 'yaml' && line[j] === ':') {
        push('key', word)
      } else if (keywords?.has(word)) {
        push('keyword', word)
      } else {
        push('plain', word)
      }
      i = j
      continue
    }

    push('plain', ch)
    i += 1
  }

  return tokens
}

function CodeFenceBlock({
  lang,
  value,
  zh,
}: {
  lang?: string | null | undefined
  value: string
  zh: boolean
}): React.JSX.Element {
  const [copied, setCopied] = useState(false)

  const highlightedLines = useMemo(() => {
    const lines = value.split('\n')
    // Cap syntax tokenization on huge dumps so scrolling stays instant
    if (lines.length > 400 || value.length > 32_000) {
      return null
    }
    return lines.map(line => tokenizeCodeLine(line, lang))
  }, [lang, value])

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(value)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard unavailable.
    }
  }

  return (
    <div className="cm-md-code-block" data-testid="markdown-code-block">
      <div className="cm-md-code-banner">
        <span className="font-mono uppercase">{lang || 'text'}</span>
        <Button
          aria-label={zh ? '复制代码块' : 'Copy code block'}
          className="h-5 gap-1 px-1.5 text-[0.6875rem]"
          onClick={() => void handleCopy()}
          size="xs"
          type="button"
          variant="ghost"
        >
          {copied ? (
            <>
              <CheckIcon aria-hidden="true" className="size-3 text-success" />
              <span>{zh ? '已复制' : 'Copied'}</span>
            </>
          ) : (
            <>
              <CopyIcon aria-hidden="true" className="size-3" />
              <span>{zh ? '复制' : 'Copy'}</span>
            </>
          )}
        </Button>
      </div>
      <pre className="cm-md-code-pre cm-assistant-scroll">
        <code>
          {highlightedLines === null ? value : highlightedLines.map((tokens, lineIdx) => (
            <Fragment key={lineIdx}>
              {tokens.map((tok, tokIdx) => (
                tok.kind === 'plain'
                  ? <Fragment key={tokIdx}>{tok.text}</Fragment>
                  : <span className={`cm-tok-${tok.kind}`} key={tokIdx}>{tok.text}</span>
              ))}
              {lineIdx < highlightedLines.length - 1 ? '\n' : null}
            </Fragment>
          ))}
        </code>
      </pre>
    </div>
  )
}

function renderInline(nodes: readonly PhrasingContent[], keyPrefix: string): ReactNode {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`
    switch (node.type) {
      case 'text':
        return <Fragment key={key}>{node.value}</Fragment>
      case 'strong':
        return <strong className="font-semibold text-foreground" key={key}>{renderInline(node.children, key)}</strong>
      case 'emphasis':
        return <em className="italic" key={key}>{renderInline(node.children, key)}</em>
      case 'delete':
        return <del className="text-muted-foreground line-through" key={key}>{renderInline(node.children, key)}</del>
      case 'inlineCode':
        return (
          <code className="cm-md-inline-code" key={key}>
            {node.value}
          </code>
        )
      case 'break':
        return <br key={key} />
      case 'link':
        if (!isSafeHref(node.url)) {
          return <Fragment key={key}>{renderInline(node.children, key)}</Fragment>
        }
        return (
          <a
            className="cm-md-link"
            href={node.url}
            key={key}
            rel="noopener noreferrer"
            target="_blank"
          >
            {renderInline(node.children, key)}
          </a>
        )
      default:
        if ('value' in node && typeof node.value === 'string') {
          return <Fragment key={key}>{node.value}</Fragment>
        }
        if ('children' in node && Array.isArray(node.children)) {
          return <Fragment key={key}>{renderInline(node.children as PhrasingContent[], key)}</Fragment>
        }
        return null
    }
  })
}

function getAlignClass(align: 'left' | 'right' | 'center' | null | undefined): string {
  if (align === 'right') return 'text-right tabular-nums'
  if (align === 'center') return 'text-center'
  return 'text-left'
}

function renderTableCellContent(cell: TableCell, keyPrefix: string): ReactNode {
  return renderInline(cell.children, keyPrefix)
}

function renderBlocks(nodes: readonly Content[], keyPrefix: string, zh: boolean): ReactNode {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`
    switch (node.type) {
      case 'heading': {
        const content = renderInline(node.children, key)
        if (node.depth === 1) return <h2 className="cm-md-h1" key={key}>{content}</h2>
        if (node.depth === 2) return <h3 className="cm-md-h2" key={key}>{content}</h3>
        return <h4 className="cm-md-h3" key={key}>{content}</h4>
      }
      case 'paragraph':
        return <p className="cm-md-p" key={key}>{renderInline(node.children, key)}</p>
      case 'list': {
        const isTaskList = node.children.some(item => item.checked !== null && item.checked !== undefined)
        const ListTag = node.ordered ? 'ol' : 'ul'
        const listClass = isTaskList
          ? 'cm-md-task-list'
          : node.ordered
            ? 'cm-md-list list-decimal'
            : 'cm-md-list list-disc'
        return (
          <ListTag className={listClass} key={key}>
            {node.children.map((item, itemIdx) => {
              const isTaskItem = item.checked !== null && item.checked !== undefined
              return (
                <li
                  className={isTaskItem ? 'cm-md-task-item' : 'cm-md-list-item'}
                  data-checked={isTaskItem ? (item.checked ? 'true' : 'false') : undefined}
                  key={`${key}-li-${itemIdx}`}
                >
                  {isTaskItem ? (
                    <span
                      aria-label={item.checked ? (zh ? '已完成' : 'Completed') : (zh ? '未完成' : 'Incomplete')}
                      className="cm-md-task-check"
                      role="img"
                    >
                      {item.checked ? (
                        <SquareCheckIcon aria-hidden="true" className="size-3.5 text-success" />
                      ) : (
                        <SquareIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                      )}
                    </span>
                  ) : null}
                  <div className="min-w-0 flex-1">
                    {renderBlocks(item.children, `${key}-li-${itemIdx}`, zh)}
                  </div>
                </li>
              )
            })}
          </ListTag>
        )
      }
      case 'table': {
        const [headerRow, ...bodyRows] = node.children
        const alignments = node.align ?? []
        return (
          <div
            aria-label={zh ? 'Markdown 数据表' : 'Markdown data table'}
            className="cm-md-table-scroll cm-assistant-scroll"
            data-testid="markdown-gfm-table"
            key={key}
            role="region"
            tabIndex={0}
          >
            <table className="cm-md-table">
              {headerRow ? (
                <thead>
                  <tr>
                    {headerRow.children.map((cell, cellIdx) => (
                      <th
                        className={getAlignClass(alignments[cellIdx])}
                        key={`${key}-th-${cellIdx}`}
                        scope="col"
                      >
                        {renderTableCellContent(cell, `${key}-th-${cellIdx}`)}
                      </th>
                    ))}
                  </tr>
                </thead>
              ) : null}
              {bodyRows.length > 0 ? (
                <tbody>
                  {bodyRows.map((row, rowIdx) => (
                    <tr key={`${key}-tr-${rowIdx}`}>
                      {row.children.map((cell, cellIdx) => (
                        <td
                          className={getAlignClass(alignments[cellIdx])}
                          key={`${key}-td-${rowIdx}-${cellIdx}`}
                        >
                          {renderTableCellContent(cell, `${key}-td-${rowIdx}-${cellIdx}`)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              ) : null}
            </table>
          </div>
        )
      }
      case 'blockquote':
        return (
          <blockquote className="cm-md-blockquote" key={key}>
            {renderBlocks(node.children, key, zh)}
          </blockquote>
        )
      case 'code':
        return <CodeFenceBlock key={key} lang={node.lang} value={node.value} zh={zh} />
      case 'thematicBreak':
        return <hr className="cm-md-hr" key={key} />
      default:
        return null
    }
  })
}

export function MarkdownRenderer({
  content,
  zh = true,
}: {
  content: string
  zh?: boolean
}): React.JSX.Element {
  const tree = useMemo<Root>(
    () => fromMarkdown(content, {
      extensions: [gfm()],
      mdastExtensions: [gfmFromMarkdown()],
    }),
    [content],
  )
  return <div className="cm-md-prose min-w-0 text-sm">{renderBlocks(tree.children, 'md', zh)}</div>
}
