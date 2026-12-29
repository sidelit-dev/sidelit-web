// Atomic writes for config files that only their owner may read.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** Replaces a file with private permissions (0o600, parent directory 0o700), keeping a symlink pointing at its target. */
export function writePrivateFile(file: string, content: string): void {
  const target = fs.existsSync(file) ? fs.realpathSync(file) : file
  const dir = path.dirname(target)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temp = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`)
  try {
    fs.writeFileSync(temp, content, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(temp, target)
  } catch (err) {
    fs.rmSync(temp, { force: true })
    throw err
  }
}
