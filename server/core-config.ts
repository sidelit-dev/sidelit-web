// Reads and edits sidelit's own config.json, leaving every judgment about its contents to sidelit itself.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { CoreConfig } from '../shared/contract.ts'
import { HttpError } from './errors.ts'
import { writePrivateFile } from './private-file.ts'
import type { SidelitRunner } from './sidelit.ts'

type Runner = Pick<SidelitRunner, 'help'>

/** An absent file reads as empty, so creating one is guarded by the same hash as changing one. */
function readText(file: string): { exists: boolean; raw: string; hash: string } {
  const exists = fs.existsSync(file)
  const raw = exists ? fs.readFileSync(file, 'utf8') : ''
  return { exists, raw, hash: crypto.hash('sha256', raw) }
}

export async function readCoreConfig(runner: Runner): Promise<CoreConfig> {
  const { configPath, configError } = await runner.help()
  return { configPath, ...readText(configPath), ...(configError && { configError }) }
}

/** Lets sidelit check a candidate in a throwaway home. */
async function validate(runner: Runner, raw: string): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelit-web-cfg-'))
  try {
    fs.writeFileSync(path.join(home, 'config.json'), raw, { encoding: 'utf8', mode: 0o600 })
    const { configError } = await runner.help({ SIDELIT_HOME: home })
    if (configError) throw new HttpError(400, configError)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}

/** Replaces the config unless it is invalid, or no longer the version that was loaded for editing. */
export async function writeCoreConfig(
  runner: Runner,
  { raw, expectedHash }: { raw?: unknown; expectedHash?: unknown },
): Promise<CoreConfig> {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new HttpError(400, 'Config JSON cannot be empty; use {} to clear overrides.')
  }
  if (typeof expectedHash !== 'string' || !expectedHash) {
    throw new HttpError(400, 'expectedHash is required to prevent blind config overwrites.')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new HttpError(400, 'Config must be valid JSON.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'Config must be a JSON object.')
  }
  const { configPath } = await runner.help()
  const refuseIfChanged = () => {
    if (readText(configPath).hash === expectedHash) return
    throw new HttpError(409, 'config.json changed on disk since you loaded it. Reload before saving.')
  }
  refuseIfChanged()
  await validate(runner, raw)
  // Validation takes long enough for someone else to save.
  refuseIfChanged()
  writePrivateFile(configPath, `${JSON.stringify(parsed, null, 2)}\n`)
  return readCoreConfig(runner)
}
