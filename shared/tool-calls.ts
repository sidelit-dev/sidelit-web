// Tells what a tool call did, so a long trace can fold its reading and point at the commands that ran.

const SHELL = /^(?:bash|powershell|shell|local_?shell|command_?execution|run_?command|execute_?command|terminal)$/i
const EDIT = /^(?:edit|multi_?edit|write|notebook_?edit|file_?change|apply_?patch|replace)/i
const READ = /^(?:read|view|grep|glob|ls|list|search|find|web)/i
const WEB_SEARCH = /^(?:web_?search|search_?web)$/i
const WEB_FETCH =
  /^(?:web_?(?:fetch|browse|open)|fetch_?(?:url|web|page)|read_?url(?:_?content)?|open_?url|browse(?:_?web)?)$/i
const MCP = /^(?:mcp(?:__.+|[_:/-].+|_?tool_?call)|(?:list|read)_?(?:mcp_?)?resources?)$/i
const SUBAGENT =
  /^(?:agent|task|invoke_?subagent|browser_?subagent|sub_?agent|swarm(?:_?wait)?|collab_?agent(?:_?tool_?call)?|spawn_?agent)$/i
const PLAN =
  /^(?:todo_?(?:write|read|update)|(?:update|write|create|edit)_?(?:plan|steps)|(?:enter|exit)_?plan_?mode|plan|task_?(?:create|update|list))$/i
const SEARCH_NAME = /^(?:grep|glob|search|find)/i
const SEARCH_COMMAND = /^\s*(?:rg|grep|git\s+grep|find|fd|findstr|Select-String)\b/i
const READ_COMMAND = /^\s*(?:cat|bat|head|tail|less|nl|sed|type|Get-Content)\b/i

const LAUNCHER =
  'node|deno|bunx?|npx|npm|pnpm|yarn|tsx|ts-node|tsc|python3?|py|pytest|uv|ruby|php|java|javac|mvn|gradlew?|dotnet|msbuild|go|cargo|rustc|make|cmake|ctest|gcc|g\\+\\+|clang(?:\\+\\+)?|docker|wsl|vitest|jest|mocha|playwright|sqlite3|psql|curl'
const PREFIX = '(?:(?:time|sudo|exec|command|nohup|env|timeout\\s+\\S+)\\s+|[\\w$:]+=\\S*\\s+)*'
// Only the start of a command counts, so searching for the word "node" is still reading.
const LAUNCH = new RegExp(
  `(?:^|[\\n;|&({])[ \\t]*(${PREFIX}(?:(?:${LAUNCHER})(?:\\.exe|\\.cmd)?|(?:ba|z)?sh\\s+[^-\\s]\\S*|\\.{1,2}/[\\w./-]+)(?=[\\s;|&)]|$)(?!\\s+(?:-v|-V|--version)\\b).*)`,
)
// Logs cut long inline scripts off before the command that runs them, yet such scripts are written to be run.
const INLINE_SCRIPT = /<<-?[ \t]*['"]?\w|@['"]\r?\n/

const WRAPPERS = [
  /^"?[^"\n]*(?:pwsh|powershell)(?:\.exe)?"?\s[^'"]*?-Command\s+([\s\S]+)$/i,
  /^(?:\S*\/)?(?:ba|z|da)?sh\s+-l?c\s+([\s\S]+)$/,
]

const TARGET_MAX = 64
const URL_PATTERN = /\bhttps?:\/\/[^\s'"<>)]+/gi
const SCHEME_URI = /^[a-z][a-z0-9+.-]*:\/\//i
const SENSITIVE_TEXT =
  /(?:authorization\b|bearer\s+\S|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|x-api-key|password\s*[=:]|secret\s*[=:]|token\s*[=:]|sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9]{10,}|github_pat_[a-z0-9_]+|akia[0-9a-z]{16}|aiza[0-9a-z_-]{10,}|[a-z][a-z0-9+.-]*:\/\/[^/\s@]+:[^/\s@]*@)/i
const ENV_ASSIGNMENT = /^[\w$:]+=/
const WRAPPER_CMD = /^(?:time|sudo|exec|command|nohup|env)$/i
const INLINE_CODE_FLAG = /^-(?:c|e|p|r|-eval|-print|-command|command|encodedcommand|ec)$/i
const SUBCOMMAND_RUNNERS = new Set([
  'npm',
  'pnpm',
  'yarn',
  'npx',
  'bun',
  'bunx',
  'git',
  'docker',
  'cargo',
  'go',
  'dotnet',
  'uv',
  'uvx',
])
const SCRIPT_RUNNERS = new Set([
  'node',
  'deno',
  'tsx',
  'ts-node',
  'python',
  'python3',
  'py',
  'ruby',
  'perl',
  'php',
  'pwsh',
  'powershell',
  'sh',
  'bash',
  'zsh',
])

const HEAD_TAIL_VALUE_FLAGS = new Set(['-n', '-c'])
const PWSH_READ_VALUE_FLAGS = new Set(['-tail', '-head', '-totalcount', '-first', '-last', '-encoding'])
const SEARCH_VALUE_FLAGS = new Set([
  '-a',
  '-b',
  '-c',
  '-m',
  '-g',
  '--glob',
  '-t',
  '--type',
  '-f',
  '--file',
  '-d',
  '--max-depth',
  '--exclude',
  '--include',
  '-path',
  '-literalpath',
  '-context',
])

export type ToolActivity =
  | 'edit'
  | 'read'
  | 'search'
  | 'webSearch'
  | 'webFetch'
  | 'ran'
  | 'mcp'
  | 'subagent'
  | 'plan'
  | 'other'

export interface CallDescription {
  kind: 'ran' | 'read' | 'edit' | 'other'
  activity: ToolActivity
  command: string
  headline: string
  /** Crisp, sanitized label for collapsed lone-call phrasing, or empty when unavailable. */
  target: string
}

/** Joins the quoted pieces of one shell argument; long arguments may be cut off before the closing quote. */
function unquote(word: string): string {
  let text = ''
  let quote = ''
  for (let i = 0; i < word.length; i++) {
    const ch = word[i]
    if (!quote && (ch === "'" || ch === '"')) quote = ch
    else if (ch === quote) quote = ''
    else if (ch === '\\' && quote === '"' && '"\\$`'.includes(word[i + 1] ?? ' ')) text += word[++i]
    else text += ch
  }
  return text
}

/** Unwraps the shell invocation some CLIs record around the command itself. */
function unwrap(detail: string): string {
  const raw = detail.trim()
  for (const wrapper of WRAPPERS) {
    const inner = raw.match(wrapper)?.[1]
    if (inner) return /^['"]/.test(inner) ? unquote(inner) : inner
  }
  return raw
}

function truncateTarget(text: string): string {
  const clean = text.trim().replace(/\s+/g, ' ')
  if (clean.length <= TARGET_MAX) return clean
  return `${clean.slice(0, TARGET_MAX - 1).trimEnd()}…`
}

function baseNameOf(pathLike: string): string {
  const trimmed = pathLike.trim().replace(/[\\/]+$/, '')
  const parts = trimmed.split(/[\\/]/)
  return parts.at(-1) || trimmed
}

/** Extracts only the safe hostname from a URL, stripping credentials, path, query strings, and fragments. */
function safeUrlHost(raw: string): string {
  const trimmed = raw.trim().replace(/^['"`(]+|['"`),.;]+$/g, '')
  const embedded = trimmed.match(/https?:\/\/[^\s'"<>)]+/i)?.[0] ?? trimmed
  const candidate = /^https?:\/\//i.test(embedded) ? embedded : `https://${embedded}`
  try {
    return new URL(candidate).hostname
  } catch {
    return embedded
      .replace(/^https?:\/\//i, '')
      .replace(/^[^/@]+@/, '')
      .replace(/[/?#].*$/, '')
  }
}

/** Replaces embedded URLs with safe hostnames and drops strings containing auth headers or secrets. */
function sanitizeTarget(text: string, fallback = ''): string {
  const withoutUrls = text.replace(URL_PATTERN, (url) => safeUrlHost(url))
  if (SENSITIVE_TEXT.test(withoutUrls)) return fallback
  return truncateTarget(withoutUrls)
}

/** Tokenizes the first simple command before shell pipes/chains, unquoting single and double quotes. */
function tokenizeFirstCommand(line: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote = ''
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (!quote && (ch === '|' || ch === ';' || ch === '&' || ch === '>' || ch === '<' || ch === '\n')) {
      break
    }
    if (!quote && /\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    if (!quote && (ch === "'" || ch === '"')) {
      quote = ch
      continue
    }
    if (ch === quote) {
      quote = ''
      continue
    }
    if (ch === '\\' && quote !== "'" && i + 1 < line.length) {
      current += line[++i]
      continue
    }
    current += ch
  }
  if (current) tokens.push(current)
  return tokens
}

function stripCommandPrefixes(tokens: string[]): string[] {
  let i = 0
  while (i < tokens.length) {
    const tok = tokens[i]
    if (ENV_ASSIGNMENT.test(tok) || WRAPPER_CMD.test(tok)) {
      i += 1
      continue
    }
    if (tok.toLowerCase() === 'timeout' && i + 1 < tokens.length) {
      i += 2
      continue
    }
    break
  }
  return tokens.slice(i)
}

function extractReadOperand(headline: string): string {
  const tokens = stripCommandPrefixes(tokenizeFirstCommand(headline))
  if (tokens.length < 2) return ''
  const cmd = tokens[0].toLowerCase()
  const isSed = cmd === 'sed'
  const isHeadOrTail = cmd === 'head' || cmd === 'tail'
  let skippedSedExpr = false

  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]
    const lower = tok.toLowerCase()
    if (lower === '-path' || lower === '-literalpath') {
      return tokens[i + 1] ?? ''
    }
    if (isSed && (lower === '-e' || lower === '-f')) {
      skippedSedExpr = true
      i += 1
      continue
    }
    if ((isHeadOrTail && HEAD_TAIL_VALUE_FLAGS.has(lower)) || PWSH_READ_VALUE_FLAGS.has(lower)) {
      i += 1
      continue
    }
    if (tok.startsWith('-')) continue
    if (isSed && !skippedSedExpr) {
      skippedSedExpr = true
      continue
    }
    return tok
  }
  return ''
}

function extractSearchOperand(headline: string): string {
  const tokens = stripCommandPrefixes(tokenizeFirstCommand(headline))
  if (tokens.length < 2) return ''
  const cmd = tokens[0].toLowerCase()
  let start = 1
  if (cmd === 'git' && tokens[1]?.toLowerCase() === 'grep') start = 2

  for (let i = start; i < tokens.length; i++) {
    const tok = tokens[i]
    const lower = tok.toLowerCase()
    if (lower === '-e' || lower === '--regexp' || lower === '-pattern' || lower === '-name' || lower === '-iname') {
      return tokens[i + 1] ?? ''
    }
    if (SEARCH_VALUE_FLAGS.has(lower)) {
      i += 1
      continue
    }
    if (tok.startsWith('-')) continue
    return tok
  }
  return ''
}

/** Builds a safe collapsed summary for shell commands: executable + safe subcommand/script/host, zero flags or secrets. */
function safeShellTarget(headline: string): string {
  const tokens = stripCommandPrefixes(tokenizeFirstCommand(headline))
  if (tokens.length === 0) return ''
  const exe = baseNameOf(tokens[0]).replace(/\.(?:exe|cmd)$/i, '')
  const lowerExe = exe.toLowerCase()

  if (lowerExe === 'curl') {
    const urlTok = tokens.slice(1).find((tok) => /^https?:\/\//i.test(tok))
    const host = urlTok ? safeUrlHost(urlTok) : ''
    return host ? `curl ${host}` : 'curl'
  }

  if (SUBCOMMAND_RUNNERS.has(lowerExe)) {
    const parts = [exe]
    for (let i = 1; i < tokens.length && parts.length < 3; i++) {
      const tok = tokens[i]
      if (tok.startsWith('-') || tok.includes('=') || SCHEME_URI.test(tok) || SENSITIVE_TEXT.test(tok)) break
      if (parts.length === 2 && parts[1] !== 'run') break
      parts.push(tok)
    }
    return truncateTarget(parts.join(' '))
  }

  if (SCRIPT_RUNNERS.has(lowerExe)) {
    // Once an inline-code flag (-c/-e/-Command) appears, subsequent positional args can carry secrets; stop at exe.
    for (const tok of tokens.slice(1)) {
      if (INLINE_CODE_FLAG.test(tok) || /^-[a-z]*[ce]$/i.test(tok)) return exe
      if (tok.startsWith('-')) continue
      if (tok.includes('=') || SCHEME_URI.test(tok) || SENSITIVE_TEXT.test(tok)) return exe
      return truncateTarget(`${exe} ${baseNameOf(tok)}`)
    }
    return exe
  }

  return truncateTarget(exe)
}

function formatMcpName(name: string): string {
  const doubleUnder = name.match(/^mcp__([^_]+(?:_[^_]+)*)__(.+)$/i)
  if (doubleUnder) return `${doubleUnder[1]} / ${doubleUnder[2]}`
  return name.replace(/^mcp[_:/-]/i, '')
}

function shortTarget(activity: ToolActivity, name: string, detail: string, headline: string): string {
  if (activity === 'plan') return ''
  if (activity === 'mcp') {
    return truncateTarget(formatMcpName(name))
  }
  if (!detail.trim()) return ''
  if (activity === 'webFetch') {
    return truncateTarget(safeUrlHost(headline))
  }
  if (activity === 'webSearch') {
    return sanitizeTarget(headline)
  }
  if (SHELL.test(name)) {
    if (activity === 'read') {
      const operand = extractReadOperand(headline)
      return operand ? sanitizeTarget(operand) : ''
    }
    if (activity === 'search') {
      const operand = extractSearchOperand(headline)
      return operand ? sanitizeTarget(operand) : ''
    }
    return safeShellTarget(headline)
  }
  if (activity === 'read' || activity === 'edit') {
    return sanitizeTarget(baseNameOf(headline))
  }
  return sanitizeTarget(headline)
}

function activityOf(name: string, detail: string, kind: CallDescription['kind'], headline: string): ToolActivity {
  if (WEB_SEARCH.test(name)) return 'webSearch'
  if (WEB_FETCH.test(name)) return 'webFetch'
  if (MCP.test(name)) return 'mcp'
  if (SUBAGENT.test(name)) return 'subagent'
  if (PLAN.test(name)) return 'plan'
  if (kind === 'edit') return 'edit'
  if (SHELL.test(name)) {
    if (!detail) return 'other'
    if (kind === 'ran') return 'ran'
    if (SEARCH_COMMAND.test(headline)) return 'search'
    return READ_COMMAND.test(headline) ? 'read' : 'ran'
  }
  if (SEARCH_NAME.test(name)) return 'search'
  return kind
}

/** Classifies a tool call into its display activity bucket. */
export function classifyCall(name: string, detail = ''): ToolActivity {
  return describeCall(name, detail).activity
}

/** `headline` is the line that best says what happened: the launched command, or else the first one with words in it. */
export function describeCall(name: string, detail = ''): CallDescription {
  const command = unwrap(detail) || name
  const headline = command.split('\n').find((line) => /\w/.test(line)) ?? command
  let kind: CallDescription['kind']
  let finalHeadline = headline
  if (SHELL.test(name) && detail) {
    const launched = command.match(LAUNCH)?.[1]
    const ran = launched !== undefined || INLINE_SCRIPT.test(command)
    kind = ran ? 'ran' : 'read'
    finalHeadline = launched ?? headline
  } else {
    kind = EDIT.test(name) ? 'edit' : READ.test(name) ? 'read' : 'other'
  }
  const activity = activityOf(name, detail, kind, finalHeadline)
  const target = shortTarget(activity, name, detail, finalHeadline)
  return { kind, activity, command, headline: finalHeadline, target }
}
