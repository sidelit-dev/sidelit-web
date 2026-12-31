// Contract tests for telling what a tool call did, and which line of a long command to show for it.
import assert from 'node:assert/strict'
import test from 'node:test'
import { describeCall } from '../shared/tool-calls.ts'

const PWSH = String.raw`"C:\\Users\\dev\\WindowsApps\\pwsh.exe" -NoProfile -Command `

test('a shell call counts as running something only when a command in it launches a program or a script', () => {
  const cases: Array<[string, string | undefined, string]> = [
    ['Bash', 'npm run check 2>&1 | tail -60', 'ran'],
    ['Bash', 'cd /repo && time npm test', 'ran'],
    ['Bash', 'CI=1 timeout 60 node --test', 'ran'],
    ['Bash', "node --input-type=module - <<'EOF'\nconsole.log(1)\nEOF", 'ran'],
    ['Bash', 'mkdir -p /tmp/x; python3 probe.py', 'ran'],
    ['Bash', './scripts/repro.sh', 'ran'],
    ['Bash', 'cp a b; bash /tmp/repro.sh fast', 'ran'],
    ['PowerShell', "@'\nconsole.log(1)\n'@ | node; git status", 'ran'],
    // Logs cut long commands off, which hides what a long inline script was piped into.
    ['commandExecution', `${PWSH}"@'\nimport fs from 'node:fs'\nfs.readFile`, 'ran'],
    ['Bash', "cat > probe.mjs <<'EOF'\nimport fs from 'node:fs'\nfs.readFile", 'ran'],
    ['commandExecution', `${PWSH}'npm test'`, 'ran'],
    ['commandExecution', `${PWSH}"$env:CI='1'; node probe.mjs"`, 'ran'],
    ['Bash', 'cat -n server/http.ts; sed -n 1,20p src/a.ts', 'read'],
    ['Bash', 'git diff HEAD~1 | head -40', 'read'],
    ['Bash', 'grep -rn "node " src; ls node_modules', 'read'],
    ['Bash', 'node --version', 'read'],
    ['commandExecution', `${PWSH}'Get-Content src/node.mjs -Tail 20'`, 'read'],
    ['Read', 'src/a.ts', 'read'],
    ['Grep', 'node -e', 'read'],
    ['Edit', 'src/a.ts', 'edit'],
    ['fileChange', 'src/a.ts', 'edit'],
    ['Agent', 'Check the parser', 'other'],
    ['Bash', undefined, 'other'],
    ['SomethingNew', 'npm test', 'other'],
  ]
  for (const [name, detail, kind] of cases) assert.equal(describeCall(name, detail).kind, kind, `${name}: ${detail}`)
})

test('the command is shown without the shell that carried it, and a call without details by its name', () => {
  const cases: Array<[string | undefined, string]> = [
    [`${PWSH}'npm test'`, 'npm test'],
    [`/bin/bash -lc "cat a.mjs"`, 'cat a.mjs'],
    ['git log --oneline', 'git log --oneline'],
    // Real logs chain differently quoted pieces into one argument, and cut long ones off before the closing quote.
    [`${PWSH}'$env:CI='"'1'; git status"`, "$env:CI='1'; git status"],
    [`${PWSH}"node -e \\"let a = 1`, 'node -e "let a = 1'],
    [undefined, 'Bash'],
  ]
  for (const [detail, command] of cases) assert.equal(describeCall('Bash', detail).command, command)
})

test('the headline points at what actually ran, not at the setup around it', () => {
  const headline = (detail: string) => describeCall('Bash', detail).headline
  assert.equal(headline('ls ~/x | sort > /tmp/a; npm run check 2>&1 | tail -5'), 'npm run check 2>&1 | tail -5')
  assert.equal(headline("cat > p.mjs <<'E'\nlet a = 1\nE\nCI=1 node p.mjs\necho done"), 'CI=1 node p.mjs')
  assert.equal(headline("@'\nimport fs from 'node:fs'\nfs.readFile"), "import fs from 'node:fs'")
  assert.equal(headline('git status\ngit diff'), 'git status')
})

test('O4 classifies shell read/search operands, separates webFetch from webSearch, and strips sensitive URLs and auth headers', () => {
  const catCall = describeCall('Bash', 'cat src/args.ts')
  assert.equal(catCall.activity, 'read')
  assert.equal(catCall.target.includes('cat '), false)
  assert.ok(catCall.target.endsWith('args.ts'), `got ${catCall.target}`)

  const rgCall = describeCall('Bash', 'rg foo src')
  assert.equal(rgCall.activity, 'search')
  assert.equal(rgCall.target, 'foo')

  const grepCall = describeCall('Bash', 'grep -rn "needle" server/')
  assert.equal(grepCall.activity, 'search')
  assert.equal(grepCall.target, 'needle')

  const psRead = describeCall('PowerShell', 'Get-Content server/http.ts -Tail 20')
  assert.equal(psRead.activity, 'read')
  assert.equal(psRead.target.includes('Get-Content'), false)
  assert.ok(psRead.target.endsWith('http.ts'), `got ${psRead.target}`)

  // Web search vs web fetch must be distinct activities.
  assert.equal(describeCall('WebSearch', 'node sqlite wal mode').activity, 'webSearch')
  assert.equal(describeCall('search_web', 'iana timezone offsets').activity, 'webSearch')
  const fetchCall = describeCall('WebFetch', 'https://user:pass@api.example.com/v1/items?token=supersecret#frag')
  assert.equal(fetchCall.activity, 'webFetch')
  assert.equal(fetchCall.target, 'api.example.com')
  for (const leak of ['user', 'pass', 'token', 'supersecret', 'frag', '/v1/items']) {
    assert.equal(fetchCall.target.includes(leak), false, `fetch target leaked ${leak}: ${fetchCall.target}`)
  }

  // Collapsed shell targets must never expose Authorization/Bearer headers, API keys, or secret query strings.
  const curlBearer = describeCall(
    'Bash',
    'curl -H "Authorization: Bearer eyJhbGciOi.secret.sig" https://api.example.com/private?api_key=sk-1234567890abcdef',
  )
  for (const leak of ['Authorization', 'Bearer', 'eyJhbGciOi', 'secret', 'api_key', 'sk-1234567890abcdef']) {
    assert.equal(curlBearer.target.includes(leak), false, `curl target leaked ${leak}: ${curlBearer.target}`)
  }

  const curlApiKey = describeCall('Bash', 'curl -H "X-API-Key: ghp_0123456789abcdef" https://hooks.example.com/run')
  for (const leak of ['X-API-Key', 'ghp_0123456789abcdef']) {
    assert.equal(curlApiKey.target.includes(leak), false, `api-key target leaked ${leak}: ${curlApiKey.target}`)
  }

  // Other O4 activity buckets.
  assert.equal(describeCall('mcp__github__list_issues', '{}').activity, 'mcp')
  assert.equal(describeCall('Agent', 'Audit local-logs scanner').activity, 'subagent')
  assert.equal(describeCall('TodoWrite', 'Update checklist').activity, 'plan')
})

test('inline-code runners never leak positional secrets and secret tokens or URI credentials are redacted', () => {
  const pyInline = describeCall('Bash', 'python -c "import sys; p=sys.argv[1]" SECRET_VAL')
  assert.equal(pyInline.target, 'python')
  assert.equal(pyInline.target.includes('SECRET_VAL'), false)

  const nodeInline = describeCall('Bash', 'node -e "const t=process.argv[1]" SECRET_VAL')
  assert.equal(nodeInline.target, 'node')
  assert.equal(nodeInline.target.includes('SECRET_VAL'), false)

  const rubyInline = describeCall('Bash', 'ruby -e "puts ARGV[0]" SECRET_VAL')
  assert.equal(rubyInline.target, 'ruby')
  assert.equal(rubyInline.target.includes('SECRET_VAL'), false)

  const bashInline = describeCall('Bash', 'bash -c "echo $1" SECRET_VAL')
  assert.equal(bashInline.target.includes('SECRET_VAL'), false)

  const cases: Array<[string, string, string[]]> = [
    ['Bash', 'node deploy.mjs github_pat_11ABCDEF0123456789', ['github_pat_11ABCDEF0123456789']],
    ['Bash', 'node deploy.mjs AKIAIOSFODNN7EXAMPLE', ['AKIAIOSFODNN7EXAMPLE']],
    ['Bash', 'node deploy.mjs AIza0000000000000000test', ['AIza0000000000000000test']],
    ['Bash', 'psql postgres://admin:superpass@db.example.com:5432/prod', ['admin', 'superpass']],
    ['Bash', 'npx https://user:secret@pkg.example.com/tool?token=abc', ['user', 'secret', 'token=abc']],
  ]
  for (const [tool, cmd, forbidden] of cases) {
    const { target } = describeCall(tool, cmd)
    for (const leak of forbidden) {
      assert.equal(target.includes(leak), false, `${cmd} leaked ${leak} in target: ${target}`)
    }
  }
})
