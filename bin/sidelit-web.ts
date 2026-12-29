#!/usr/bin/env node
// Command-line entry: refuses unsupported or nested launches, finds sidelit, starts the server, and opens the browser.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { discoverSidelit } from '../server/discovery.ts'
import { createAppServer } from '../server/http.ts'
import { loadSettings, saveSettings } from '../server/settings.ts'
import { createSidelitRunner, EXTERNAL_SOURCE_NAME, externalCliSource } from '../server/sidelit.ts'

const PACKAGE_JSON =
  [path.join(import.meta.dirname, '../package.json'), path.join(import.meta.dirname, '../../package.json')].find(
    (file) => fs.existsSync(file),
  ) ?? path.join(import.meta.dirname, '../package.json')

const { version, engines } = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8')) as {
  version: string
  engines: { node: string }
}

const HELP = `sidelit-web v${version} — local dashboard for sidelit sessions and multi-agent usage (works standalone without sidelit)

Usage: sidelit-web [options]

Options:
  -p, --port <port>              Loopback port on 127.0.0.1 (default: random)
      --no-open                  Do not automatically open the browser
      --sidelit <path>           Path to sidelit.mjs (or installed sidelit skill folder)
      --wsl <distro[:agents]>    (Windows) Enable WSL sessions, usage logs, quota, and doctor target, e.g. Ubuntu-24.04:agy
      --source <name>=<path>     Read-only external CLI session source (repeatable)
      --no-local-logs            Disable local agent log & title scanning (hard lock)
  -v, --version                  Print version
  -h, --help                     Print help`

function exitWith(message: string): never {
  console.error(message)
  process.exit(1)
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

function readArgs() {
  try {
    const { values } = parseArgs({
      options: {
        port: { type: 'string', short: 'p', default: '0' },
        'no-open': { type: 'boolean' },
        sidelit: { type: 'string', default: process.env.SIDELIT_WEB_SIDELIT_PATH },
        wsl: { type: 'string', multiple: true, default: [] },
        source: { type: 'string', multiple: true, default: [] },
        'no-local-logs': { type: 'boolean' },
        version: { type: 'boolean', short: 'v' },
        help: { type: 'boolean', short: 'h' },
      },
    })
    return values
  } catch (err) {
    return exitWith(messageOf(err))
  }
}

function parseExternalSources(rawSources: string[]) {
  const seen = new Set<string>()
  return rawSources.map((raw) => {
    const eq = raw.indexOf('=')
    if (eq <= 0) exitWith(`Invalid --source "${raw}" (expected <name>=<path>).`)
    const name = raw.slice(0, eq).trim()
    const target = raw.slice(eq + 1).trim()
    if (!EXTERNAL_SOURCE_NAME.test(name)) {
      exitWith(`Invalid --source name "${name}" (expected 1-32 alphanumeric, hyphen, or underscore characters).`)
    }
    const lower = name.toLowerCase()
    if (seen.has(lower)) exitWith(`Duplicate --source name "${name}".`)
    seen.add(lower)
    if (!target) exitWith(`Missing path for --source "${name}".`)
    const resolved = path.resolve(target)
    try {
      if (!fs.statSync(resolved).isFile()) exitWith(`External source "${name}" is not a file: ${resolved}`)
    } catch {
      exitWith(`External source "${name}" does not exist: ${resolved}`)
    }
    return externalCliSource(name, resolved)
  })
}

/** Adds the targets to the saved ones; settings validation rejects unknown agents. */
function enableWslTargets(targets: string[]) {
  const { settings } = loadSettings()
  const wslDistros = settings.wslDistros.map(({ distro, agents }) => ({ distro, agents: agents.map(String) }))
  for (const target of targets) {
    const [distro, agentList = 'agy'] = target.split(':')
    const agents = agentList.toLowerCase().split(',')
    const known = wslDistros.find((entry) => entry.distro.toLowerCase() === distro.toLowerCase())
    if (known) known.agents.push(...agents)
    else wslDistros.push({ distro, agents })
  }
  saveSettings({ ...settings, wslDistros })
}

let launchDir: string | undefined

function removeLaunchFile() {
  if (launchDir) fs.rmSync(launchDir, { recursive: true, force: true })
  launchDir = undefined
}

/** Opens the URL through a private redirect file, so the bearer token never appears on a process command line. */
function openBrowser(url: string) {
  const openManually = () => console.log(`Could not open the browser. Open manually: ${url}`)
  try {
    launchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelit-web-open-'))
    fs.chmodSync(launchDir, 0o700)
    const page = path.join(launchDir, 'launch.html')
    const redirect = `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${url}">`
    fs.writeFileSync(page, redirect, { encoding: 'utf8', mode: 0o600 })
    setTimeout(removeLaunchFile, 60_000).unref()

    // Use rundll32 on Windows so %TEMP% paths with &, ^, or % never pass through cmd.exe.
    const openers: Record<string, string[]> = {
      darwin: ['open'],
      win32: ['rundll32.exe', 'url.dll,FileProtocolHandler'],
    }
    const [command, ...args] = openers[process.platform] ?? ['xdg-open']
    // A missing opener, such as xdg-open on a headless machine, is only reported through this event.
    spawn(command, [...args, page], { stdio: 'ignore', detached: true, windowsHide: true })
      .on('error', openManually)
      .unref()
  } catch {
    removeLaunchFile()
    openManually()
  }
}

const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 24 || (major === 24 && minor < 3)) {
  exitWith(`sidelit-web requires Node.js ${engines.node} (current: v${process.versions.node}).`)
}
if (process.env.SIDELIT_SESSION) {
  exitWith(`Refusing to start inside sidelit sub-session "${process.env.SIDELIT_SESSION}".`)
}

const args = readArgs()
if (args.help || args.version) {
  console.log(args.help ? HELP : version)
  process.exit(0)
}
const port = Number(args.port)
if (!Number.isInteger(port) || port < 0 || port > 65535) exitWith('Invalid --port value (expected 0-65535).')

const { settings, path: settingsPath, loadError } = loadSettings()
if (loadError) {
  console.error(`Warning: failed to read ${settingsPath} (${loadError}). Using defaults without overwriting.`)
} else if (args.wsl.length > 0 && process.platform === 'win32') {
  try {
    enableWslTargets(args.wsl)
  } catch (err) {
    exitWith(`Invalid --wsl value: ${messageOf(err)}`)
  }
}

const envNoLocalLogs = (process.env.SIDELIT_WEB_NO_LOCAL_LOGS ?? '').trim().toLowerCase()
const disableLocalLogs = args['no-local-logs'] === true || envNoLocalLogs === '1' || envNoLocalLogs === 'true'
const externalSources = parseExternalSources(args.source)
const discover = (savedPath: string | null) =>
  discoverSidelit({ explicitPath: args.sidelit, savedPath, includeSibling: import.meta.filename.endsWith('.ts') })
const discovery = await discover(settings.sidelitPath)
const { selected } = discovery
const runner = createSidelitRunner({ sidelitPath: selected?.path ?? null, wslPath: selected?.wslPath })
const app = createAppServer({ runner, discovery, rediscover: discover, externalSources, disableLocalLogs })
const { url } = await app.start(port)

console.log(`sidelit-web v${version} listening on ${url}`)
console.log(
  selected
    ? `sidelit core: v${selected.version} (${selected.path})`
    : discovery.candidates.some((install) => install.ok)
      ? 'sidelit core: not selected — choose an install in Settings or pass --sidelit.'
      : 'mode: standalone Usage dashboard (sidelit core not installed; pass --sidelit to enable Sessions/Quotas/Doctor)',
)
if (externalSources.length > 0) {
  console.log(`external sources: ${externalSources.map((source) => source.env).join(', ')}`)
}
if (disableLocalLogs) {
  console.log('local logs: disabled (--no-local-logs)')
}
if (discovery.versionMismatch) {
  console.log('Warning: several sidelit installations with different versions were found:')
  for (const install of discovery.candidates) if (install.ok) console.log(`  v${install.version}  ${install.path}`)
}
console.log('Press Ctrl+C to stop.')
if (!args['no-open']) openBrowser(url)

let shuttingDown = false
const shutdown = () => {
  if (shuttingDown) return
  shuttingDown = true
  removeLaunchFile()
  void Promise.race([app.close(), new Promise<void>((resolve) => setTimeout(resolve, 2000).unref())]).finally(() =>
    process.exit(0),
  )
}
process.on('exit', removeLaunchFile)
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
