// Enforces the architecture: which layer may import which, who may spawn processes, and no HTML injection sinks.
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')

/** What each layer may import, besides itself. The most specific directory wins. */
const LAYERS: Record<string, string[]> = {
  'bin/': ['server/'],
  'server/local-logs/': ['shared/'],
  'server/': ['shared/', 'server/local-logs/'],
  'shared/': [],
  'src/': ['src/ui/'],
  'src/ui/': ['src/store/', 'src/i18n/', 'shared/'],
  'src/store/': ['src/i18n/', 'shared/'],
  'src/i18n/': [],
}
const LOCAL_LOGS_SHARED = new Set(['shared/local-logs.ts', 'shared/contract.ts'])
const SERVER_LOCAL_LOGS_PUBLIC = new Set([
  'server/local-logs/service',
  'server/local-logs/client',
  'server/local-logs/errors',
  'server/local-logs/cache',
])
const PARENT_SAFE_LOCAL_LOGS = new Set([...SERVER_LOCAL_LOGS_PUBLIC, 'server/local-logs/paths'])
const ALLOWED_RUNTIME_DEPS = new Set(['sidelit'])
const isAllowedPackage = (spec: string): boolean => spec === 'sidelit' || spec.startsWith('sidelit/')
const SPAWNERS: Record<string, string> = {
  'server/sidelit.ts': 'runs sidelit',
  'server/local-logs/client.ts': 'runs the isolated local-logs scanner',
  'bin/sidelit-web.ts': 'opens the browser',
}
const HTML_SINKS = /\b(?:dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/
const DYNAMIC_CODE = /\b(?:eval\s*\(|new\s+Function\b)/

const errors: string[] = []
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8')
const layerOf = (file: string): string =>
  Object.keys(LAYERS)
    .filter((layer) => file.startsWith(layer))
    .sort((a, b) => b.length - a.length)[0] ?? ''

function importsOf(src: string): string[] {
  const specs = [
    /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"`]([^'"`${]+)['"`]/g,
    /\bgetBuiltinModule\s*\(\s*['"`]([^'"`${]+)['"`]/g,
  ].flatMap((pattern) => [...src.matchAll(pattern)].map((match) => match[1]))
  // A require() made at run time could load anything.
  return /\bcreateRequire\s*\(/.test(src) ? [...specs, 'child_process'] : specs
}

/** The repository path an import leads to, or null for a package. */
function resolve(file: string, spec: string): string | null {
  if (spec.startsWith('@shared/')) return spec.slice(1)
  return spec.startsWith('.') ? path.posix.join(path.posix.dirname(file), spec) : null
}

const files = ['bin', 'server', 'shared', 'src']
  .flatMap((dir) =>
    fs
      .readdirSync(path.join(ROOT, dir), { recursive: true, encoding: 'utf8' })
      .map((file) => path.posix.join(dir, file.replaceAll('\\', '/'))),
  )
  .filter((file) => /\.tsx?$/.test(file))

for (const file of files) {
  const src = read(file)
  const layer = layerOf(file)
  const isBrowser = layer === 'shared/' || layer.startsWith('src/')
  const fail = (message: string) => errors.push(`${file}: ${message}`)

  if (!src.replace(/^#!.*\r?\n/, '').startsWith('// '))
    fail('must start with a "// " comment naming its responsibility')
  if (HTML_SINKS.test(src)) fail('raw HTML sinks are forbidden')
  if (DYNAMIC_CODE.test(src)) fail('running code from strings is forbidden')
  if (/\bmeta\.json\b/.test(src)) fail("sidelit's internal meta.json is off limits; use its --json commands")

  for (const spec of importsOf(src)) {
    const target = resolve(file, spec)
    const fileBase = file.replace(/\.tsx?$/, '')
    const isParentLocalLog = PARENT_SAFE_LOCAL_LOGS.has(fileBase)
    if (/^(?:node:)?child_process$/.test(spec) && !(file in SPAWNERS))
      fail(`only allowlisted spawners (${Object.keys(SPAWNERS).join(', ')}) may spawn processes`)
    if (/^(?:node:)?sqlite$/.test(spec) && (layer !== 'server/local-logs/' || isParentLocalLog))
      fail('only child-only server/local-logs/ modules may import node:sqlite')
    if (file === 'server/sessions.ts' && target?.replace(/\.ts$/, '') === 'server/sidelit')
      fail('sessions must depend on SessionSource, leaving the CLI transport to server/sidelit.ts')
    if (target) {
      const allowed = [layer, ...LAYERS[layer]]
      if (!allowed.includes(layerOf(`${target}/`)) && !target.endsWith('.css'))
        fail(`${layer} must not import "${spec}"`)
      if (layer === 'server/' && target.startsWith('server/local-logs/')) {
        const normalized = target.replace(/\.ts$/, '')
        if (!SERVER_LOCAL_LOGS_PUBLIC.has(normalized)) {
          fail(
            `server/ may only import parent-safe server/local-logs/ modules (${[...SERVER_LOCAL_LOGS_PUBLIC].join(', ')}; got "${spec}")`,
          )
        }
      }
      if (isParentLocalLog && target.startsWith('server/local-logs/')) {
        const normalized = target.replace(/\.ts$/, '')
        if (!PARENT_SAFE_LOCAL_LOGS.has(normalized)) {
          fail(`parent-loaded ${file} must not import child-only local-logs module "${spec}"`)
        }
      }
      if (layer === 'server/local-logs/' && target.startsWith('shared/') && !LOCAL_LOGS_SHARED.has(target))
        fail(`server/local-logs/ may only import shared/local-logs.ts and shared/contract.ts (got "${spec}")`)
      if (layer === 'src/ui/' && (target === 'src/store/api' || target === 'src/store/api.ts'))
        fail('views act through the store, never the API client')
    } else if (isBrowser && (spec.startsWith('node:') || isAllowedPackage(spec))) {
      fail(`runs in the browser and cannot import "${spec}"`)
    } else if (
      !layer.startsWith('src/') &&
      !spec.startsWith('node:') &&
      !((layer === 'server/' || layer === 'bin/') && isAllowedPackage(spec))
    ) {
      fail(`ships without extra dependencies and cannot import "${spec}"`)
    }
  }
}

const { dependencies = {} } = JSON.parse(read('package.json')) as { dependencies?: Record<string, string> }
const forbiddenDeps = Object.keys(dependencies).filter((dep) => !ALLOWED_RUNTIME_DEPS.has(dep))
if (forbiddenDeps.length > 0) {
  errors.push(`package.json: extra runtime dependencies are forbidden (${forbiddenDeps.join(', ')})`)
}
const localDeps = Object.entries(dependencies).filter(([, spec]) => /^(?:file|link|workspace):/i.test(spec))
if (localDeps.length > 0) {
  errors.push(
    `package.json: local filesystem runtime dependencies are forbidden (${localDeps.map(([k, v]) => `${k}=${v}`).join(', ')})`,
  )
}
const lock = JSON.parse(read('package-lock.json')) as {
  packages?: Record<string, { resolved?: string; link?: boolean }>
}
for (const [pkgPath, entry] of Object.entries(lock.packages ?? {})) {
  if (pkgPath.startsWith('..') || entry.link || (entry.resolved && !/^https:\/\//.test(entry.resolved))) {
    errors.push(`package-lock.json: local or linked entry "${pkgPath}" (${entry.resolved ?? 'link'}) is forbidden`)
  }
}

const html = read('index.html')
if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(html) || /<style\b/i.test(html) || /\son[a-z]+\s*=/i.test(html)) {
  errors.push('index.html: inline scripts, styles, and event handlers violate the CSP')
}

for (const error of errors) console.error(`DEP ERROR: ${error}`)
if (errors.length > 0) process.exit(1)
console.log(`check-deps: ok (${files.length} source files verified)`)
