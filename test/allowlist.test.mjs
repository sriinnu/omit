// The reviewed-fixture allowlist's format, held to git-danger-hook's.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { allowFor, lineHash, parseAllowlist, trimLine } from '../lib/allowlist.mjs'

const sha = (s) => createHash('sha256').update(s).digest('hex')

test('the hash is sha256 of the line with ASCII whitespace trimmed, as printf | shasum takes it', () => {
  assert.equal(lineHash(' \t const x = 1 \r'), sha('const x = 1'))
  // Only what bash's [[:space:]] trims: a no-break space is part of the line.
  assert.equal(trimLine('\xa0x '), '\xa0x')
})

test('a valid file parses; comments and blank lines are skipped', () => {
  const h = sha('line')
  const entries = parseAllowlist(`# comment\n\n  src/a.ts | ${h} | reviewed fixture  \r\n`)
  assert.deepEqual(entries, [{ path: 'src/a.ts', hash: h, reason: 'reviewed fixture', at: 3 }])
  // As in git-danger-hook, the reason is the rest of the line and may hold a |.
  assert.equal(parseAllowlist(`a.ts|${h}|fixture | reviewed`)[0].reason, 'fixture | reviewed')
  assert.equal(parseAllowlist(`a.ts|${h}|పరీక్ష`)[0].reason, 'పరీక్ష') // a reason in any script
})

test('every malformed shape is an error naming its line, never a skip', () => {
  const h = sha('line')
  for (const [text, message] of [
    ['no pipes here', /expected PATH\|SHA256\|REASON/],
    [`src/*.ts|${h}|glob`, /no globs/],
    [`src/a?.ts|${h}|glob`, /no globs/],
    [`/abs.ts|${h}|leading slash`, /no globs or leading/],
    [`src//a.ts|${h}|empty segment`, /no globs or leading/],
    [`./a.ts|${h}|dot`, /\. or \.\. segments/],
    [`a/../b.ts|${h}|dotdot`, /\. or \.\. segments/],
    [`a.ts|${h.toUpperCase()}|upper`, /64 lowercase hex/],
    [`a.ts|${h.slice(1)}|short`, /64 lowercase hex/],
    [`a.ts|${h}|`, /needs a reason/],
    // Only no-break and ideographic spaces: blank to a reader, so no reason.
    [`a.ts|${h}| ${String.fromCharCode(0xa0, 0x3000)} `, /needs a reason/],
    [`a.ts|${h}|${String.fromCharCode(0x200b)}`, /needs a reason/],
    [`a.ts|${h}| - . `, /needs a reason/],
    [`my file.ts|${h}|a space`, /spaces, brackets or other characters cannot be allowlisted/],
    [`app/[id].ts|${h}|brackets`, /spaces, brackets or other characters cannot be allowlisted/],
  ]) {
    assert.throws(() => parseAllowlist(`# ok\n${text}`), (e) => e.name === 'AllowlistError' && message.test(e.message) && /line 2/.test(e.message), text)
  }
})

test('a line is let through only on an exact path and an exact line hash', () => {
  const allow = allowFor(parseAllowlist(`src/a.ts|${sha('k = 1')}|reviewed\n`))
  assert.equal(allow('src/a.ts', '   k = 1  ').reason, 'reviewed')
  assert.equal(allow('src/a.ts', 'k = 2'), null)
  assert.equal(allow('src/a.tsx', 'k = 1'), null)
  assert.equal(allow('a.ts', 'k = 1'), null)
  assert.equal(allow(null, 'k = 1'), null)
  assert.equal(allowFor([]), null)
})
