// Contract tests for loopback Host, Origin, and Bearer authentication guards.

import assert from 'node:assert/strict'
import test from 'node:test'
import { hasValidBearer, isAllowedHost, isAllowedOrigin } from '../server/security.ts'

test('isAllowedHost permits only exact loopback hosts on the bound port', () => {
  assert.equal(isAllowedHost('127.0.0.1:4321', 4321), true)
  assert.equal(isAllowedHost('localhost:4321', 4321), true)

  assert.equal(isAllowedHost('evil.com:4321', 4321), false)
  assert.equal(isAllowedHost('127.0.0.1.evil.com:4321', 4321), false)
  assert.equal(isAllowedHost('localhost.evil.com:4321', 4321), false)
  assert.equal(isAllowedHost('127.0.0.1:9999', 4321), false)
  assert.equal(isAllowedHost('localhost:9999', 4321), false)
  assert.equal(isAllowedHost('localhost', 4321), false)
  assert.equal(isAllowedHost(undefined, 4321), false)
  assert.equal(isAllowedHost('', 4321), false)

  // Browsers leave the default port out.
  assert.equal(isAllowedHost('localhost', 80), true)
  assert.equal(isAllowedHost('127.0.0.1', 80), true)
})

test('isAllowedOrigin permits only exact HTTP loopback origins on the bound port', () => {
  assert.equal(isAllowedOrigin('http://127.0.0.1:4321', 4321), true)
  assert.equal(isAllowedOrigin('http://localhost:4321', 4321), true)

  assert.equal(isAllowedOrigin('https://127.0.0.1:4321', 4321), false)
  assert.equal(isAllowedOrigin('https://localhost:4321', 4321), false)
  assert.equal(isAllowedOrigin('http://127.0.0.1:9999', 4321), false)
  assert.equal(isAllowedOrigin('http://localhost:9999', 4321), false)
  assert.equal(isAllowedOrigin('http://evil.com:4321', 4321), false)
  assert.equal(isAllowedOrigin('http://127.0.0.1:4321/path', 4321), false)
  assert.equal(isAllowedOrigin(undefined, 4321), false)
  assert.equal(isAllowedOrigin('', 4321), false)

  assert.equal(isAllowedOrigin('http://localhost', 80), true)
  assert.equal(isAllowedOrigin('http://127.0.0.1', 80), true)
})

test('hasValidBearer verifies exact Bearer tokens including length mismatches', () => {
  const token = 'secret-token-0123456789abcdef'

  assert.equal(hasValidBearer(`Bearer ${token}`, token), true)

  assert.equal(hasValidBearer(undefined, token), false)
  assert.equal(hasValidBearer('', token), false)
  assert.equal(hasValidBearer(token, token), false)
  assert.equal(hasValidBearer(`Basic ${token}`, token), false)
  assert.equal(hasValidBearer(`Bearer ${token.slice(0, -1)}x`, token), false)
  assert.equal(hasValidBearer('Bearer short', token), false)
  assert.equal(hasValidBearer(`Bearer ${token}extra`, token), false)
  assert.equal(hasValidBearer(undefined, ''), false)
  assert.equal(hasValidBearer('', ''), false)
})
