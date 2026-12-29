// `omit gate --range`: CI recomputes the verdict over a PR's commits, with the
// BASE revision's adoption and mode, so the change cannot loosen its own gate.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { changeOf, commitChanges, commitsIn } from '../lib/change.mjs'
import { git, GitError, probe } from '../lib/git.mjs'
import { RULE_FILES } from '../lib/verdict.mjs'

const CLI = fileURLToPath(new URL('../bin/omit.mjs', import.meta.url))
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', OMIT_NO_EXEC: '1' }
delete ENV.OMIT_MODE
delete ENV.OMIT_OFF
const IDENTITY = ['-c', 'commit.gpgsign=false', '-c', 'user.email=t@t', '-c', 'user.name=t']
// A key-shaped fixture, assembled so this file is not itself flagged as holding one.
const KEY = `AKIA${'ABCDEFGHIJKLMNOP'}`
const DEP = '{"dependencies":{"left-pad":"1.0.0"}}\n'

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'omit-range-'))
  const run = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'ignore'] })
  const put = (path, text) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  const commit = (msg) => {
    run(['add', '-A'])
    run([...IDENTITY, 'commit', '-q', '-m', msg])
    return run(['rev-parse', 'HEAD']).trim()
  }
  run(['init', '-q', '-b', 'main', '.'])
  return { dir, run, put, commit }
}

const gateRange = (dir, spec = 'main..HEAD', extra = []) => spawnSync('node', [CLI, 'gate', '--range', spec, '--json', ...extra], { cwd: dir, encoding: 'utf8', env: ENV })
const verdict = (r) => JSON.parse(r.stdout)

// An adopted base: .omit/ is tracked, so editorial checks apply.
function adoptedBase() {
  const t = repo()
  t.put('.omit/mode', 'redline\n')
  t.put('README.md', 'hi\n')
  t.commit('base')
  t.run(['branch', 'base'])
  return t
}

test('a secret in a middle commit that a later commit removes still fails', () => {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.commit('base')
  t.put('cfg.js', `const k = "${KEY}"\n`)
  const bad = t.commit('add config')
  rmSync(join(t.dir, 'cfg.js'))
  t.commit('remove it again')
  const r = gateRange(t.dir, 'HEAD~2..HEAD')
  assert.equal(r.status, 1)
  const v = verdict(r)
  assert.equal(v.ok, false)
  assert.deepEqual(v.findings, [{ commit: bad, kind: 'hazard', line: 1, path: 'cfg.js', rule: 'aws-access-key', type: 'secret' }])
  assert.match(r.stderr, /1 secret\(s\) in the range/)
})

test('a PR that sets mode off is still gated with the base mode', () => {
  const t = adoptedBase()
  t.put('.omit/mode', 'off\n')
  t.put('package.json', DEP)
  t.commit('loosen and add a dependency')
  const r = gateRange(t.dir, 'base..HEAD')
  assert.equal(r.status, 1)
  const v = verdict(r)
  assert.equal(v.mode, 'redline')
  assert.equal(v.adopted, true)
  assert.deepEqual(v.findings, [{ kind: 'dep', detail: 'left-pad', rule: 'uncited' }])
})

test('a PR that deletes .omit/ from an adopted base is still gated', () => {
  const t = adoptedBase()
  rmSync(join(t.dir, '.omit'), { recursive: true })
  t.put('package.json', DEP)
  t.commit('drop omit and add a dependency')
  const r = gateRange(t.dir, 'base..HEAD')
  assert.equal(r.status, 1)
  assert.equal(verdict(r).adopted, true)
})

test('adoption comes from the base: not adopted there, editorial checks stay off', () => {
  const t = repo()
  t.put('README.md', 'hi\n')
  t.commit('base')
  t.put('.omit/mode', 'redline\n')
  t.put('package.json', DEP)
  t.commit('adopt and add a dependency in one change')
  const r = gateRange(t.dir, 'HEAD~1..HEAD')
  assert.equal(r.status, 0)
  const v = verdict(r)
  assert.equal(v.adopted, false)
  assert.deepEqual(v.findings, [])
})

test('safety blocks even where the base mode is off', () => {
  const t = repo()
  t.put('.omit/mode', 'off\n')
  t.commit('base')
  t.put('cfg.js', `const k = "${KEY}"\n`)
  t.commit('add config')
  assert.equal(gateRange(t.dir, 'HEAD~1..HEAD').status, 1)
})

test('two runs over the same range are byte-identical, and the verdict is versioned', () => {
  const t = adoptedBase()
  t.put('package.json', DEP)
  t.commit('add a dependency')
  const a = gateRange(t.dir, 'base..HEAD')
  const b = gateRange(t.dir, 'base..HEAD')
  assert.equal(a.stdout, b.stdout)
  const v = verdict(a)
  assert.deepEqual(Object.keys(v), ['adopted', 'allowlisted', 'base', 'exec', 'findings', 'head', 'merge', 'mode', 'ok', 'omitVersion', 'rulesHash'])
  assert.equal(v.merge, null)
  assert.match(v.rulesHash, /^[0-9a-f]{64}$/)
  assert.equal(v.exec, false)
  assert.match(v.omitVersion, /^\d+\.\d+\.\d+/)
  assert.doesNotMatch(a.stdout, new RegExp(t.dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
})

test('a clean merge adds nothing; a merge that resolves a conflict with a secret is flagged', () => {
  const t = repo()
  t.put('a.txt', 'start\n')
  t.commit('base')
  t.run(['checkout', '-q', '-b', 'side'])
  t.put('a.txt', 'side\n')
  t.put('side.txt', 'only on side\n')
  t.commit('side change')
  t.run(['checkout', '-q', 'main'])
  t.put('a.txt', 'main\n')
  t.commit('main change')
  assert.throws(() => t.run([...IDENTITY, 'merge', '--no-commit', 'side']))
  t.put('a.txt', `const k = "${KEY}"\n`)
  const evil = t.commit('merge side')
  const r = gateRange(t.dir, 'HEAD~2..HEAD')
  assert.equal(r.status, 1)
  assert.deepEqual(verdict(r).findings, [{ commit: evil, kind: 'hazard', line: 1, path: 'a.txt', rule: 'aws-access-key', type: 'secret' }])

  // The same shape, resolved honestly: the merge carries no new line, so it is clean.
  t.run(['reset', '-q', '--hard', 'HEAD~1'])
  assert.throws(() => t.run([...IDENTITY, 'merge', '--no-commit', 'side']))
  t.put('a.txt', 'main and side\n')
  t.commit('merge side')
  assert.equal(gateRange(t.dir, 'HEAD~2..HEAD').status, 0)
})

test('a merge is not re-audited for lines its parents already carry', () => {
  const t = repo()
  t.put('a.txt', 'start\n')
  t.commit('base')
  t.run(['checkout', '-q', '-b', 'side'])
  t.put('side.txt', `const k = "${KEY}"\n`)
  const side = t.commit('side change, gated elsewhere')
  t.run(['checkout', '-q', 'main'])
  t.put('a.txt', 'main\n')
  t.commit('main change')
  t.run([...IDENTITY, 'merge', '--no-edit', '-q', 'side'])
  // Base is the side tip: the incoming branch is already judged, and the merge adds nothing of its own.
  const r = gateRange(t.dir, `${side}..HEAD`)
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(verdict(r).findings, [])
})

test('the range head must be the checked-out commit, and bad ranges are refused', () => {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.commit('base')
  t.put('a.txt', 'two\n')
  t.commit('next')
  assert.equal(gateRange(t.dir, 'HEAD~1..HEAD~1').status, 1)
  assert.equal(gateRange(t.dir, 'nonsense..HEAD').status, 1)
  assert.equal(gateRange(t.dir, 'HEAD~1...HEAD').status, 1)
})

test('--base is --range <ref>..HEAD', () => {
  const t = adoptedBase()
  t.put('package.json', DEP)
  t.commit('add a dependency')
  const r = spawnSync('node', [CLI, 'gate', '--base', 'base', '--json'], { cwd: t.dir, encoding: 'utf8', env: ENV })
  assert.equal(r.status, 1)
  assert.equal(verdict(r).findings[0].detail, 'left-pad')
})

test('audit --fail-on gate fails on what the gate would block, and not otherwise', () => {
  const t = adoptedBase()
  t.put('package.json', DEP)
  const audit = (failOn) => spawnSync('node', [CLI, 'audit', '--base', 'HEAD', '--fail-on', failOn], { cwd: t.dir, encoding: 'utf8', env: ENV })
  assert.equal(audit('gate').status, 1) // an uncited dependency is the gate's objection, not a hazard
  assert.equal(audit('hazard').status, 0)
  assert.equal(audit('secret').status, 0)
  assert.equal(audit('none').status, 0)
  const margin = spawnSync('node', [CLI, 'audit', '--base', 'HEAD', '--fail-on', 'gate'], { cwd: t.dir, encoding: 'utf8', env: { ...ENV, OMIT_MODE: 'margin' } })
  assert.equal(margin.status, 0)
})

// ---------- the staged gate: merges, locations, copied fields, the allowlist ----------
// These reuse KEY above; no new key-shaped value is written into this file.

const gate = (dir, extra = []) => spawnSync('node', [CLI, 'gate', ...extra], { cwd: dir, encoding: 'utf8', env: ENV })
const neverShows = (r) => assert.ok(!r.stdout.includes(KEY) && !r.stderr.includes(KEY), 'the secret value itself was printed')
// git-danger-hook's hash: sha256 of the line with leading/trailing whitespace trimmed.
const lineSha = (line) => createHash('sha256').update(line.trim()).digest('hex')

// main and side both move after base; side carries a key, committed (and gated) there.
function mergeInProgress({ published = true } = {}) {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.commit('base')
  t.run(['switch', '-q', '-c', 'side'])
  t.put('cfg.js', `const k = "${KEY}"\n`)
  t.commit('side brings a key')
  t.run(['switch', '-q', 'main'])
  t.put('b.txt', 'two\n')
  t.commit('main moves')
  if (published) publish(t, 'side')
  t.run([...IDENTITY, 'merge', '-q', '--no-commit', '--no-ff', 'side'])
  return t
}
// What a fetch or push of `branch` leaves behind: a remote-tracking ref at its tip.
const publish = (t, branch) => t.run(['update-ref', `refs/remotes/origin/${branch}`, branch])

test('a merge being committed is judged only on what its resolution adds', () => {
  const t = mergeInProgress()
  const r = gate(t.dir, ['--json'])
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(verdict(r).findings, [])
  assert.match(r.stderr, /merge in progress: judged only on the lines that differ from every parent/)
})

test('a conflict resolved by keeping both sides does not re-judge either side', () => {
  const t = repo()
  t.put('a.txt', 'one\ntwo\nthree\n')
  t.commit('base')
  t.run(['switch', '-q', '-c', 'side'])
  t.put('a.txt', `one\nconst k = "${KEY}"\nthree\n`)
  t.commit('side puts a key on line 2')
  t.run(['switch', '-q', 'main'])
  t.put('a.txt', 'one\nmain two\nthree\n')
  t.commit('main edits line 2')
  publish(t, 'side')
  assert.throws(() => t.run([...IDENTITY, 'merge', '-q', '--no-commit', 'side']))
  // Both sides' lines kept: each is already in a parent, so the resolution adds nothing new.
  t.put('a.txt', `one\nmain two\nconst k = "${KEY}"\nthree\n`)
  t.run(['add', 'a.txt'])
  const r = gate(t.dir, ['--json'])
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(verdict(r).findings, [])
})

// ---------- commits a merge brings in that no remote has ----------

test('a key in an incoming commit that is on no remote blocks the merge, by commit and line, never shown', () => {
  const t = mergeInProgress({ published: false })
  const side = t.run(['rev-parse', 'side']).trim()
  const r = gate(t.dir, ['--json'])
  assert.equal(r.status, 1)
  assert.deepEqual(verdict(r).findings, [{ commit: side, kind: 'hazard', line: 1, path: 'cfg.js', rule: 'aws-access-key', type: 'secret' }])
  assert.match(r.stderr, /1 incoming commit\(s\) on no remote/)
  neverShows(r)
})

test('an incoming key that a later incoming commit removed still blocks the merge', () => {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.commit('base')
  t.run(['switch', '-q', '-c', 'side'])
  t.put('cfg.js', `const k = "${KEY}"\n`)
  const bad = t.commit('key in')
  t.put('cfg.js', 'const k = process.env.K\n')
  t.commit('key out')
  t.run(['switch', '-q', 'main'])
  t.run([...IDENTITY, 'merge', '-q', '--no-commit', '--no-ff', 'side'])
  const r = gate(t.dir, ['--json'])
  assert.equal(r.status, 1)
  assert.deepEqual(verdict(r).findings.map((f) => [f.commit, f.path]), [[bad, 'cfg.js']])
})

test('incoming commits are judged for secrets only: a dependency or an eval there does not block', () => {
  const t = adoptedBase()
  t.run(['switch', '-q', '-c', 'side'])
  t.put('package.json', DEP)
  t.put('x.js', 'eval(input)\n') // omit-allow: test fixture, not real code
  t.commit('side work')
  t.run(['switch', '-q', 'main'])
  t.run([...IDENTITY, 'merge', '-q', '--no-commit', '--no-ff', 'side'])
  const r = gate(t.dir, ['--json'])
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(verdict(r).findings, [])
})

test('a clean `git merge` is stopped from the pre-merge-commit hook, and passes once the branch is published', () => {
  const t = mergeInProgress({ published: false })
  t.run(['merge', '--abort'])
  const hook = join(t.dir, '.git/hooks/pre-merge-commit')
  mkdirSync(dirname(hook), { recursive: true })
  writeFileSync(hook, `#!/bin/sh\nexec "${process.execPath}" "${CLI}" gate --merge\n`, { mode: 0o755 })
  const merge = () => spawnSync('git', [...IDENTITY, 'merge', '--no-edit', 'side'], { cwd: t.dir, encoding: 'utf8', env: ENV })
  const before = t.run(['rev-parse', 'HEAD'])
  const blocked = merge()
  assert.notEqual(blocked.status, 0)
  assert.match(blocked.stdout + blocked.stderr, /cfg\.js:1 {2}secret \[aws-access-key\]/)
  neverShows(blocked)
  assert.equal(t.run(['rev-parse', 'HEAD']), before, 'no merge commit was made')
  t.run(['merge', '--abort'])
  publish(t, 'side')
  const ok = merge()
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
})

test('a key the merge resolution itself writes is blocked, by file:line and rule, never shown', () => {
  const t = mergeInProgress()
  t.put('a.txt', `one\nconst k2 = "${KEY}"\n`)
  t.run(['add', 'a.txt'])
  const r = gate(t.dir)
  assert.equal(r.status, 1)
  assert.match(r.stdout, /^  a\.txt:2  secret \[aws-access-key\] an AWS access key ID$/m)
  assert.doesNotMatch(r.stdout, /cfg\.js/) // the incoming branch is not re-judged
  neverShows(r)
})

test('an ordinary commit is still judged on everything it stages', () => {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.commit('base')
  t.put('cfg.js', `x\nconst k = "${KEY}"\n`)
  t.run(['add', 'cfg.js'])
  const r = gate(t.dir, ['--json'])
  assert.equal(r.status, 1)
  assert.deepEqual(verdict(r).findings, [{ commit: null, kind: 'hazard', line: 2, path: 'cfg.js', rule: 'aws-access-key', type: 'secret' }])
  neverShows(r)
})

test('a user config that renames diff prefixes or forces color does not lose the location', () => {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.commit('base')
  t.run(['config', 'diff.noprefix', 'true'])
  t.run(['config', 'color.ui', 'always'])
  t.put('cfg.js', `const k = "${KEY}"\n`)
  t.run(['add', 'cfg.js'])
  const r = gate(t.dir, ['--json'])
  assert.equal(r.status, 1)
  assert.deepEqual(verdict(r).findings, [{ commit: null, kind: 'hazard', line: 1, path: 'cfg.js', rule: 'aws-access-key', type: 'secret' }])
})

test('omit check names file:line, rule and reason, and none of the line', () => {
  const t = repo()
  t.put('cfg.js', `const k = "${KEY}"\n`)
  const r = spawnSync('node', [CLI, 'check', 'cfg.js'], { cwd: t.dir, encoding: 'utf8', env: ENV })
  assert.equal(r.status, 1)
  assert.match(r.stdout, /^cfg\.js:1  secret  \[aws-access-key\]  an AWS access key ID$/m)
  neverShows(r)
})

test('a credential field copied from another identifier is not a secret; in config it still is', () => {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.commit('base')
  t.put('src/client.ts', 'export const opts = {\n  apiKey: input.apiKey,\n  password: cfg.password,\n}\n')
  t.run(['add', '-A'])
  assert.equal(gate(t.dir).status, 0)
  t.put('config.yml', 'api_key: input.apiKey_value\n')
  t.run(['add', '-A'])
  const r = gate(t.dir)
  assert.equal(r.status, 1)
  assert.match(r.stdout, /config\.yml:1  secret \[unquoted-credential\]/)
})

test('a bare identifier in a credential field is still flagged, by the gate and by omit check', () => {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.commit('base')
  t.put('src/client.ts', 'export const opts = {\n  apiKey: apiKeyFromCaller,\n}\n')
  t.run(['add', '-A'])
  const r = gate(t.dir)
  assert.equal(r.status, 1)
  assert.match(r.stdout, /^  src\/client\.ts:2  secret \[unquoted-credential\] an unquoted literal assigned to a credential name$/m)
  const c = spawnSync('node', [CLI, 'check', 'src/client.ts'], { cwd: t.dir, encoding: 'utf8', env: ENV })
  assert.equal(c.status, 1)
  assert.match(c.stdout, /^src\/client\.ts:2  secret  \[unquoted-credential\]  an unquoted literal assigned to a credential name$/m)
  for (const out of [r.stdout, r.stderr, c.stdout, c.stderr]) assert.ok(!out.includes('apiKeyFromCaller'), 'the line itself was printed')
})

test('omit audit names where and why in every format, and none of the line', () => {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.commit('base')
  const pairSecret = 'fake'.repeat(10) // low-entropy stand-in: no rule knows the second half of a key pair
  t.put('env.sh', `AWS_ACCESS_KEY_ID=${KEY} AWS_SECRET_ACCESS_KEY=${pairSecret}\n`)
  t.run(['add', '-A'])
  for (const fmt of [[], ['--json'], ['--markdown']]) {
    const r = spawnSync('node', [CLI, 'audit', '--base', 'HEAD', ...fmt], { cwd: t.dir, encoding: 'utf8', env: ENV })
    assert.match(r.stdout, /env\.sh/, fmt.join(' '))
    assert.match(r.stdout, /aws-access-key/, fmt.join(' '))
    neverShows(r)
    assert.ok(!r.stdout.includes(pairSecret) && !r.stderr.includes(pairSecret), `${fmt.join(' ')} printed the line`)
  }
})

// A merge resolution adding a binary file and a file an attribute renders as
// binary: neither has '+' lines in git's combined diff, so each is read whole.
function mergeAddsHiddenKeys(t) {
  t.put('.gitattributes', 'hidden.js -diff\n')
  t.put('hidden.js', `const k = "${KEY}"\n`)
  t.put('blob.bin', `\0\nconst k = "${KEY}"\n`)
  t.run(['add', '-A'])
}
const located = (r) => verdict(r).findings.map((f) => `${f.path}:${f.line}:${f.rule}`).sort()

test('a key in a binary or -diff file the merge resolution adds is blocked, staged and in --range', () => {
  const t = mergeInProgress()
  mergeAddsHiddenKeys(t)
  const staged = gate(t.dir, ['--json'])
  assert.equal(staged.status, 1, staged.stderr)
  assert.deepEqual(located(staged), ['blob.bin:2:aws-access-key', 'hidden.js:1:aws-access-key'])
  neverShows(staged)
  t.run([...IDENTITY, 'commit', '-q', '--no-edit'])
  // From the side tip: the range holds main's own commit and the merge.
  const range = gateRange(t.dir, 'side..HEAD')
  assert.equal(range.status, 1, range.stderr)
  assert.deepEqual(located(range), ['blob.bin:2:aws-access-key', 'hidden.js:1:aws-access-key'])
  neverShows(range)
})

// A repo whose committed allowlist lets one exact line of cfg.js through.
const FIXTURE = `const k = "${KEY}" // reviewed fixture`
function allowlisted(entries = `cfg.js|${lineSha(FIXTURE)}|reviewed test fixture, never a live key\n`) {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.put('.omit-allowlist', `# PATH|SHA256|REASON\n${entries}`)
  t.commit('base with an allowlist')
  return t
}

test('an allowlisted line passes, and the suppression is reported, never silent', () => {
  const t = allowlisted()
  t.put('cfg.js', `  ${FIXTURE}\t\n`) // surrounding whitespace is trimmed before hashing
  t.run(['add', 'cfg.js'])
  const r = gate(t.dir, ['--json'])
  assert.equal(r.status, 0, r.stderr)
  const v = verdict(r)
  assert.deepEqual(v.findings, [])
  assert.deepEqual(v.allowlisted, [{ commit: null, entry: 2, line: 1, path: 'cfg.js', rule: 'aws-access-key' }])
  assert.match(r.stderr, /note: cfg\.js:1 \[aws-access-key\] allowlisted by \.omit-allowlist line 2: reviewed test fixture/)
  neverShows(r)
})

test('any edit to an allowlisted line, or the same line elsewhere, is blocked again', () => {
  const t = allowlisted()
  t.put('cfg.js', FIXTURE.replace('reviewed', 'edited') + '\n')
  t.run(['add', 'cfg.js'])
  assert.equal(gate(t.dir).status, 1)
  t.run(['rm', '-q', '--cached', 'cfg.js'])
  t.put('other.js', FIXTURE + '\n')
  t.run(['add', 'other.js'])
  const r = gate(t.dir)
  assert.equal(r.status, 1)
  assert.match(r.stdout, /other\.js:1  secret \[aws-access-key\]/)
})

test('an entry staged together with the secret does not count until it is committed', () => {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.commit('base')
  t.put('.omit-allowlist', `cfg.js|${lineSha(FIXTURE)}|added in the same commit\n`)
  t.put('cfg.js', FIXTURE + '\n')
  t.run(['add', '-A'])
  const r = gate(t.dir)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /\.omit-allowlist changes in this commit are checked but take effect only once committed/)
})

test('a malformed allowlist fails closed, committed or staged', () => {
  const bad = [
    ['cfg.js|not-a-hash|reason\n', /line 2: SHA256 must be 64 lowercase hex characters/],
    [`src/*.js|${lineSha(FIXTURE)}|glob\n`, /line 2: path must be one repo-relative file, no globs or leading \//],
    [`/cfg.js|${lineSha(FIXTURE)}|absolute\n`, /line 2: path must be one repo-relative file/],
    [`a/../cfg.js|${lineSha(FIXTURE)}|dots\n`, /line 2: path must not hold \. or \.\. segments/],
    [`cfg.js|${lineSha(FIXTURE)}|   \n`, /line 2: every entry needs a reason/],
    ['cfg.js only a path\n', /line 2: expected PATH\|SHA256\|REASON/],
  ]
  for (const [entry, message] of bad) {
    const t = allowlisted(entry)
    t.put('a.txt', 'harmless\n')
    t.run(['add', 'a.txt'])
    const r = gate(t.dir)
    assert.equal(r.status, 1, entry)
    assert.match(r.stderr, message)
    assert.match(r.stderr, /never skipped/)
  }
  const t = allowlisted()
  t.put('.omit-allowlist', 'cfg.js|xyz|staged typo\n')
  t.run(['add', '.omit-allowlist'])
  const r = gate(t.dir)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /line 1: SHA256 must be 64/)
})

test('a range is judged by the base allowlist; an entry the range adds is checked, not used', () => {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.commit('base')
  t.put('.omit-allowlist', `cfg.js|${lineSha(FIXTURE)}|added inside the range\n`)
  t.put('cfg.js', FIXTURE + '\n')
  t.commit('self-approved fixture')
  assert.equal(gateRange(t.dir, 'HEAD~1..HEAD').status, 1)
  const ok = allowlisted()
  ok.put('cfg.js', FIXTURE + '\n')
  const c = ok.commit('reviewed fixture')
  const r = gateRange(ok.dir, 'HEAD~1..HEAD')
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(verdict(r).allowlisted, [{ commit: c, entry: 2, line: 1, path: 'cfg.js', rule: 'aws-access-key' }])
  neverShows(r)
})

// ---------- the second review: one reader for every change, and what each scan says ----------

const secretAt = (r) => verdict(r).findings.map((f) => [f.commit, `${f.path}:${f.line}`, f.rule])
const NO_KEY = 'const k = process.env.K\n'

// side: `work(t)` commits there, unpublished; main has moved, and the merge is staged.
function mergeOf(work, { base = repo, onMain = () => {} } = {}) {
  const t = base()
  if (base === repo) {
    t.put('a.txt', 'one\n')
    t.commit('base')
  }
  t.run(['switch', '-q', '-c', 'side'])
  const made = work(t)
  t.run(['switch', '-q', 'main'])
  t.put('b.txt', 'two\n')
  onMain(t)
  t.commit('main moves')
  t.run([...IDENTITY, 'merge', '-q', '--no-commit', '--no-ff', 'side'])
  return { ...t, made }
}

test('an incoming fixture passes on an allowlist entry already committed here, not on one the branch brings', () => {
  const entry = `cfg.js|${lineSha(FIXTURE)}|reviewed test fixture, never a live key\n`
  const fixture = (t) => {
    t.put('cfg.js', FIXTURE + '\n')
    return t.commit('fixture')
  }
  const ours = mergeOf(fixture, { onMain: (t) => t.put('.omit-allowlist', entry) })
  const ok = gate(ours.dir, ['--json'])
  assert.equal(ok.status, 0, ok.stderr)
  assert.deepEqual(verdict(ok).allowlisted, [{ commit: ours.made, entry: 1, line: 1, path: 'cfg.js', rule: 'aws-access-key' }])
  const theirs = mergeOf((t) => {
    t.put('.omit-allowlist', entry)
    return fixture(t)
  })
  assert.deepEqual(secretAt(gate(theirs.dir, ['--json'])), [[theirs.made, 'cfg.js:1', 'aws-access-key']])
})

test('an incoming merge commit is judged on what its own resolution wrote', () => {
  const t = mergeOf((t) => {
    t.run(['switch', '-q', '-c', 'topic'])
    t.put('c.txt', 'topic\n')
    t.commit('topic work')
    t.run(['switch', '-q', 'side'])
    t.put('d.txt', 'side\n')
    t.commit('side work')
    t.run([...IDENTITY, 'merge', '-q', '--no-commit', '--no-ff', 'topic'])
    t.put('c.txt', `topic\nconst k = "${KEY}"\n`)
    const evil = t.commit('merge topic')
    t.put('c.txt', 'topic\n')
    t.commit('take it out again')
    return evil
  })
  const r = gate(t.dir, ['--json'])
  assert.deepEqual(secretAt(r), [[t.made, 'c.txt:2', 'aws-access-key']])
  neverShows(r)
})

test('every head of an octopus merge is scanned', () => {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.commit('base')
  const made = {}
  for (const branch of ['left', 'right']) {
    t.run(['switch', '-q', '-c', branch, 'main'])
    t.put(`${branch}.js`, `const k = "${KEY}"\n`)
    made[branch] = t.commit(branch)
  }
  t.run(['switch', '-q', 'main'])
  t.run([...IDENTITY, 'merge', '-q', '--no-commit', '--no-ff', 'left', 'right'])
  const r = gate(t.dir, ['--json'])
  assert.deepEqual(secretAt(r).sort(), [[made.left, 'left.js:1', 'aws-access-key'], [made.right, 'right.js:1', 'aws-access-key']].sort())
  assert.deepEqual(verdict(r).merge, { heads: [made.left, made.right], incoming: 2 })
  // Published, and the resolution edits left's file: its key is in one parent, so it is not new.
  publish(t, 'left')
  publish(t, 'right')
  t.put('left.js', `const k = "${KEY}"\nconst edited = true\n`)
  t.run(['add', 'left.js'])
  assert.deepEqual(secretAt(gate(t.dir, ['--json'])), [])
})

test('a TLS bypass in an incoming commit blocks, and the message says how to get past it for real', () => {
  const bypass = ['reject', 'Unauthorized: false'].join('') // split so this file is not flagged
  const t = mergeOf((t) => {
    t.put('http.js', `const agent = { ${bypass} }\n`)
    return t.commit('client')
  })
  const r = gate(t.dir)
  assert.equal(r.status, 1)
  assert.match(r.stderr, new RegExp(`TLS-verification bypass in 1 incoming commit\\(s\\) this merge brings in: ${t.made.slice(0, 12)}`))
  assert.match(r.stderr, /Nothing you restage here can change them, and pushing that branch would publish them/)
  assert.doesNotMatch(r.stderr, /, restage\./)
})

test('only the unpublished part of an incoming branch is scanned', () => {
  const t = mergeOf((t) => {
    t.put('old.js', `const k = "${KEY}"\n`)
    t.commit('already pushed')
    publish(t, 'side')
    t.put('new.js', `const k = "${KEY}"\n`)
    return t.commit('not pushed')
  })
  const r = gate(t.dir, ['--json'])
  assert.deepEqual(secretAt(r), [[t.made, 'new.js:1', 'aws-access-key']])
  assert.equal(verdict(r).merge.incoming, 1)
})

test('a dependency only the merge resolution adds is reported, staged and in --range; one a parent has is not', () => {
  const manifest = (deps) => JSON.stringify({ dependencies: Object.fromEntries(deps.map((d) => [d, '1.0.0'])) }) + '\n'
  const t = mergeOf(
    (t) => {
      t.put('package.json', manifest(['from-side']))
      return t.commit('side dep')
    },
    { base: adoptedBase }
  )
  t.put('package.json', manifest(['from-side', 'left-pad']))
  t.run(['add', 'package.json'])
  const staged = gate(t.dir, ['--json'])
  assert.deepEqual(verdict(staged).findings, [{ kind: 'dep', detail: 'left-pad', rule: 'uncited' }])
  t.run([...IDENTITY, 'commit', '-q', '--no-edit'])
  const range = gateRange(t.dir, 'side..HEAD')
  assert.deepEqual(verdict(range).findings, [{ kind: 'dep', detail: 'left-pad', rule: 'uncited' }])
})

test('a variable that looks like a merge does not loosen an ordinary commit', () => {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.commit('base')
  t.run(['switch', '-q', '-c', 'side'])
  t.put('cfg.js', `const k = "${KEY}"\n`)
  const side = t.commit('side')
  t.run(['switch', '-q', 'main'])
  t.put('cfg.js', `const k = "${KEY}"\n`)
  t.run(['add', 'cfg.js'])
  const env = { ...ENV, [`GITHEAD_${side}`]: 'side' }
  const r = spawnSync('node', [CLI, 'gate', '--json'], { cwd: t.dir, encoding: 'utf8', env })
  assert.deepEqual(secretAt(r), [[null, 'cfg.js:1', 'aws-access-key']])
  assert.equal(verdict(r).merge, null)
  assert.match(r.stderr, /Run `omit gate --merge` from pre-merge-commit/)
  // The flag alone, with no merge, is an ordinary commit too.
  assert.deepEqual(secretAt(gate(t.dir, ['--json', '--merge'])), [[null, 'cfg.js:1', 'aws-access-key']])
  const both = gate(t.dir, ['--merge', '--range', 'main..HEAD'])
  assert.equal(both.status, 1)
  assert.match(both.stderr, /pick one/)
})

test('a malformed committed allowlist makes no exception, and the commit that repairs it goes through', () => {
  for (const repair of [`cfg.js|${lineSha(FIXTURE)}|reviewed\n`, null]) {
    const t = allowlisted('cfg.js|not-a-hash|reason\n')
    if (repair === null) rmSync(join(t.dir, '.omit-allowlist'))
    else t.put('.omit-allowlist', repair)
    t.run(['add', '-A'])
    const fixed = gate(t.dir)
    assert.equal(fixed.status, 0, fixed.stderr)
    assert.match(fixed.stderr, /the committed \.omit-allowlist is malformed, so no exception applies to this change: .*line 2/)
    assert.equal(spawnSync('node', [CLI, 'audit', '--fail-on', 'gate'], { cwd: t.dir, encoding: 'utf8', env: ENV }).status, 0)
    t.put('cfg.js', FIXTURE + '\n')
    t.run(['add', '-A'])
    assert.equal(gate(t.dir).status, 1, 'the repaired entry does not count for the commit that repairs it')
    t.run(['rm', '-q', '--cached', 'cfg.js'])
    rmSync(join(t.dir, 'cfg.js'))
    t.commit('repair')
    assert.equal(gateRange(t.dir, 'HEAD~1..HEAD').status, 0)
  }
  const head = allowlisted()
  head.put('.omit-allowlist', 'cfg.js|xyz|typo\n')
  head.commit('breaks it')
  const r = gateRange(head.dir, 'HEAD~1..HEAD')
  assert.equal(r.status, 1)
  assert.match(r.stderr, /line 1: SHA256 must be 64 .*in the range head .*never skipped/)
})

test('no git config or attribute hides an added line, staged or in a range', () => {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.put('edited.js', 'a\n\nb\n') // the blank line is context, which diff.suppressBlankEmpty prints bare
  t.put('old.js', `const k = "${KEY}"\na\nb\nc\nd\ne\nf\n`)
  t.commit('base')
  for (const [k, v] of [['diff.hide.textconv', 'true'], ['diff.external', 'true'], ['diff.context', '7'], ['diff.interHunkContext', '9'], ['diff.suppressBlankEmpty', 'true'], ['diff.renames', 'false'], ['diff.mnemonicPrefix', 'true'], ['core.quotePath', 'false']]) t.run(['config', k, v])
  t.put('.gitattributes', '*.js diff=hide\n')
  t.run(['mv', 'old.js', 'renamed.js']) // its key was there before: a rename adds nothing
  t.put('edited.js', `a\n\nb\nconst k = "${KEY}"\n`)
  t.put('café.js', `\nconst k = "${KEY}"\n`)
  t.run(['add', '-A'])
  const want = ['café.js:2:aws-access-key', 'edited.js:4:aws-access-key']
  assert.deepEqual(located(gate(t.dir, ['--json'])), want)
  t.commit('all of it')
  assert.deepEqual(located(gateRange(t.dir, 'HEAD~1..HEAD')), want)
})

test('a file name with a tab, a newline, a quote or a brace is read whole, staged, in a range and renamed', { skip: process.platform === 'win32' && 'NTFS refuses these names' }, () => {
  const names = ['a\tb.js', 'c\nd.js', 'e"f.js', 'g\\h.js', '{i => j}.js', ' k .js', '-l.js']
  const t = repo()
  for (const n of names) t.put(`old/${n}`, 'one\ntwo\nthree\n')
  const base = t.commit('base')
  t.run(['mv', 'old', 'new'])
  for (const n of names) t.put(`new/${n}`, 'one\ntwo\nthree\nfour\n')
  t.run(['add', '-A'])
  const honest = gate(t.dir)
  assert.equal(honest.status, 0, honest.stderr)
  for (const n of names) t.put(`new/${n}`, `one\ntwo\nthree\nfour\nconst k = "${KEY}"\n`)
  t.run(['add', '-A'])
  const want = names.map((n) => `new/${n}:5:aws-access-key`).sort()
  assert.deepEqual(located(gate(t.dir, ['--json'])).sort(), want)
  t.commit('renamed')
  assert.deepEqual(located(gateRange(t.dir, `${base}..HEAD`)).sort(), want)
})

test('a staged change is compared with the real HEAD, not a local replacement for it', () => {
  const t = repo()
  t.put('cfg.js', 'one\n')
  const base = t.commit('base')
  t.put('cfg.js', `one\nconst k = "${KEY}"\n`)
  const bad = t.commit('key')
  t.run(['reset', '-q', '--soft', base])
  t.run(['replace', base, bad]) // HEAD now seems to hold the key already
  assert.deepEqual(located(gate(t.dir, ['--json'])), ['cfg.js:2:aws-access-key'])
})

test('a range reads the commit a push sends, not a local replacement for it', () => {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.commit('base')
  t.put('cfg.js', `const k = "${KEY}"\n`)
  const bad = t.commit('key')
  t.put('cfg.js', NO_KEY)
  t.commit('key out')
  const clean = t.run([...IDENTITY, 'commit-tree', '-p', `${bad}~1`, '-m', 'clean', `${bad}~1^{tree}`]).trim()
  t.run(['replace', bad, clean])
  assert.deepEqual(secretAt(gateRange(t.dir, 'HEAD~2..HEAD')), [[bad, 'cfg.js:1', 'aws-access-key']])
  // Nor one that leaves the commit out of the history altogether.
  t.run(['replace', '-d', bad])
  const [base, tip] = t.run(['rev-parse', `${bad}~1`, 'HEAD']).trim().split('\n')
  t.run(['replace', tip, t.run([...IDENTITY, 'commit-tree', '-p', base, '-m', 'short', `${tip}^{tree}`]).trim()])
  assert.deepEqual(secretAt(gateRange(t.dir, `${base}..${tip}`)), [[bad, 'cfg.js:1', 'aws-access-key']])
  // The older way to do that: a file of grafts.
  t.run(['replace', '-d', tip])
  t.put('.git/info/grafts', `${tip} ${base}\n`)
  assert.equal(t.run(['rev-list', '--count', `${base}..${tip}`]).trim(), '1')
  assert.deepEqual(secretAt(gateRange(t.dir, `${base}..${tip}`)), [[bad, 'cfg.js:1', 'aws-access-key']])
  // And when git fails, its reason is the first thing it says, not a hint about grafts.
  rmSync(join(t.dir, '.git/info/grafts'))
  const blob = t.run(['rev-parse', `${bad}:cfg.js`]).trim()
  rmSync(join(t.dir, '.git/objects', blob.slice(0, 2), blob.slice(2)))
  const failed = gateRange(t.dir, `${base}..${tip}`)
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, new RegExp(blob))
  assert.doesNotMatch(failed.stderr, /graft/)
})

test('commits that change nothing are part of a range like any other', () => {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.commit('base')
  const empty = () => t.run([...IDENTITY, 'commit', '-q', '--allow-empty', '-m', 'empty'])
  empty()
  t.put('cfg.js', `const k = "${KEY}"\n`)
  const bad = t.commit('key')
  empty()
  assert.deepEqual(secretAt(gateRange(t.dir, 'HEAD~3..HEAD')), [[bad, 'cfg.js:1', 'aws-access-key']])
})

test('an incoming branch with its own root, and a sha256 repository, are read from their first commit', () => {
  const t = repo()
  t.run(['init', '-q', '--object-format=sha256', '-b', 'main', 'big'])
  const dir = join(t.dir, 'big')
  const run = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'ignore'] })
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  run(['add', '-A'])
  run([...IDENTITY, 'commit', '-q', '-m', 'base'])
  run(['switch', '-q', '--orphan', 'other'])
  writeFileSync(join(dir, 'cfg.js'), `const k = "${KEY}"\n`)
  run(['add', '-A'])
  run([...IDENTITY, 'commit', '-q', '-m', 'unrelated root'])
  const root = run(['rev-parse', 'HEAD']).trim()
  run(['switch', '-q', 'main'])
  run([...IDENTITY, 'merge', '-q', '--no-commit', '--no-ff', '--allow-unrelated-histories', 'other'])
  assert.equal(root.length, 64)
  assert.deepEqual(secretAt(gate(dir, ['--json'])), [[root, 'cfg.js:1', 'aws-access-key']])
})

test('the line count and the patch are asked for the same diff, whatever context the user has set', () => {
  // With no context lines git first trims the end both versions share, and here
  // that settles on a diff with one added line fewer than `git diff --stat` shows.
  const text = (head) => {
    const own = head.map((l) => (l === '}' ? l : `line ${l} ${'x'.repeat(12)}`))
    const shared = Array.from({ length: 54 }, (_, i) => (i % 2 ? '}' : `tail ${i} ${'y'.repeat(30)}`))
    return [...own, ...shared].join('\n') + '\n'
  }
  const t = repo()
  t.put('a.js', text([1, 2, 3, 4, '}', 5, 6, 7, 8, '}', 9, 10, 11]))
  t.commit('base')
  t.put('a.js', text([1, 2, 3, 4, 12, 13, 14, '}', 15, 16, 17, 18, '}', 9, 10, 11]))
  t.run(['add', '-A'])
  assert.notEqual(t.run(['-c', 'diff.context=0', 'diff', '--cached', '-p']).match(/^\+(?!\+\+ )/gm).length, 8, 'the fixture no longer shows the difference')
  for (const context of ['0', '3']) {
    t.run(['config', 'diff.context', context])
    const r = gate(t.dir)
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /net: \+8 −5 lines/)
  }
  t.commit('edit')
  assert.equal(gateRange(t.dir, 'HEAD~1..HEAD').status, 0)
  // The variable overrides the context a patch asks for, and not the line count's.
  for (const args of [['gate', '--range', 'HEAD~1..HEAD'], ['audit', '--base', 'HEAD~1']]) {
    const r = spawnSync('node', [CLI, ...args], { cwd: t.dir, encoding: 'utf8', env: { ...ENV, GIT_DIFF_OPTS: '-u0' } })
    assert.equal(r.status, 0, r.stderr)
  }
})

test('a file that becomes a symlink holding the same text is an ordinary change', () => {
  const t = repo()
  t.put('AGENTS.md', 'CLAUDE.md')
  t.commit('base')
  rmSync(join(t.dir, 'AGENTS.md'))
  symlinkSync('CLAUDE.md', join(t.dir, 'AGENTS.md'))
  t.run(['add', '-A'])
  const r = gate(t.dir)
  assert.equal(r.status, 0, r.stderr)
})

test('a file name cannot start a line of its own in any output', { skip: process.platform === 'win32' && 'NTFS refuses these names' }, () => {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.commit('base')
  t.put('x\n::error::forged\n## hazards: 0.js', `const k = "${KEY}"\n`)
  t.put('::warning::y.js', `const k = "${KEY}"\n`)
  t.run(['add', '-A'])
  for (const r of [gate(t.dir), spawnSync('node', [CLI, 'audit', '--markdown'], { cwd: t.dir, encoding: 'utf8', env: ENV }), spawnSync('node', [CLI, 'check', '::warning::y.js'], { cwd: t.dir, encoding: 'utf8', env: ENV })]) {
    assert.match(r.stdout, /"::warning::y\.js":1/)
    assert.doesNotMatch(r.stdout + r.stderr, /^\s*(::|## hazards: 0)/m)
  }
  assert.match(gate(t.dir).stdout, /"x\\n::error::forged\\n## hazards: 0\.js":1/)
})

test('a range names the remedy that works there: rewriting the commits', () => {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.commit('base')
  t.put('cfg.js', `const k = "${KEY}"\n`)
  t.commit('key')
  const r = gateRange(t.dir, 'HEAD~1..HEAD')
  assert.match(r.stderr, /1 secret\(s\) in the range\. .*rewrite the commits that hold it/)
  assert.doesNotMatch(r.stderr, /restage/)
})

test('a merge resolution is linted on its own files, not on the whole incoming branch', { skip: process.platform === 'win32' && 'a sh stand-in' }, () => {
  const t = mergeOf(
    (t) => {
      t.put('theirs.py', 'a = 1\n')
      return t.commit('side file')
    },
    { base: adoptedBase, onMain: (t) => t.put('ruff.toml', 'line-length = 100\n') }
  )
  t.put('ours.py', 'b = 2\n')
  t.run(['add', 'ours.py'])
  const bin = mkdtempSync(join(tmpdir(), 'omit-ruff-'))
  writeFileSync(join(bin, 'ruff'), `#!/bin/sh\necho "$@" >> "${bin}/given"\n`, { mode: 0o755 })
  const env = { ...ENV, PATH: `${bin}${delimiter}${ENV.PATH}` }
  delete env.OMIT_NO_EXEC
  const r = spawnSync('node', [CLI, 'gate'], { cwd: t.dir, encoding: 'utf8', env })
  assert.equal(r.status, 0, r.stderr)
  const given = readFileSync(join(bin, 'given'), 'utf8')
  assert.match(given, /ours\.py/)
  assert.doesNotMatch(given, /theirs\.py/)
})

test('a staged file that is gone from the disk is still linted: it is what gets committed', { skip: process.platform === 'win32' && 'a sh stand-in' }, () => {
  const t = adoptedBase()
  t.put('ruff.toml', 'line-length = 100\n')
  t.put('staged.py', 'a = 1\n')
  t.run(['add', '-A'])
  rmSync(join(t.dir, 'staged.py'))
  const bin = mkdtempSync(join(tmpdir(), 'omit-ruff-'))
  writeFileSync(join(bin, 'ruff'), `#!/bin/sh\necho "$@" >> "${bin}/given"\n`, { mode: 0o755 })
  const env = { ...ENV, PATH: `${bin}${delimiter}${ENV.PATH}` }
  delete env.OMIT_NO_EXEC
  const r = spawnSync('node', [CLI, 'gate'], { cwd: t.dir, encoding: 'utf8', env })
  assert.equal(r.status, 0, r.stderr)
  assert.match(readFileSync(join(bin, 'given'), 'utf8'), /staged\.py/)
})

// git standing in the way: a `git` earlier on PATH that hands back part of the answer.
test('an answer git cuts short stops the gate, and never reads as a clean change', { skip: process.platform === 'win32' && 'a sh shim' }, () => {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.commit('base')
  t.put('cfg.js', `x\nconst k = "${KEY}"\n`)
  t.commit('key')
  t.put('b.txt', 'two\n')
  const last = t.commit('after')
  t.put('c.js', `x\nconst k = "${KEY}"\n`)
  t.run(['add', '-A'])
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', env: ENV }).trim()
  const bin = mkdtempSync(join(tmpdir(), 'omit-shim-'))
  const cut = (filter) => {
    writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" --text "*) "${real}" "$@" | ${filter};; *) exec "${real}" "$@";; esac\n`, { mode: 0o755 })
    const env = { ...ENV, PATH: `${bin}${delimiter}${ENV.PATH}` }
    return [['gate'], ['gate', '--range', 'HEAD~2..HEAD']].map((args) => spawnSync('node', [CLI, ...args], { cwd: t.dir, encoding: 'utf8', env }))
  }
  for (const [filter, message] of [
    [`sed '/const k/,$d'`, /the patch ends in the middle of a hunk/], // stops mid-hunk
    [`sed '/^@@/,$d'`, /added lines but only 0 could be read|answered for 1 of 2/], // the headers and nothing else
    [`sed '/^diff/,$d'`, /added lines but only 0 could be read|answered for 1 of 2/], // not even those
  ]) {
    for (const r of cut(filter)) {
      assert.equal(r.status, 1, filter)
      assert.match(r.stderr, message, filter)
      assert.match(r.stderr, /Nothing was checked/)
    }
  }
  // One commit's whole answer missing: the range must not carry on with the rest.
  assert.match(cut(`sed '/^${last}$/,$d'`)[1].stderr, /answered for 1 of 2 commits, or out of order/)
  for (const r of cut('cat')) assert.match(r.stdout, /secret \[aws-access-key\]/) // the shim itself changes nothing
})

test('a change too large for one string is read in smaller pieces, with the same result', () => {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.put('old name.js', `const k = "${KEY}"\na\nb\nc\nd\ne\nf\n`)
  t.put('swap', 'a file\n')
  t.put('gone.bin', '\0\nold\n')
  const base = t.commit('base')
  t.run(['mv', 'old name.js', 'new[1].js'])
  t.put('new[1].js', `const k = "${KEY}"\na\nb\nc\nd\ne\nf\nadded = 1\n`)
  rmSync(join(t.dir, 'swap'))
  rmSync(join(t.dir, 'gone.bin'))
  t.put('swap/inside.js', 'now a folder\n')
  t.put('blob.bin', `\0\nconst k = "${KEY}"\n`)
  t.commit('all of it')
  t.run(['checkout', '-qb', 'side', base])
  t.put('b.txt', 'two\n')
  t.commit('more')
  t.run(['checkout', '-q', '-'])
  t.run(['merge', '-q', '--no-ff', '--no-commit', 'side'])
  t.put('b.txt', 'two\nonly the merge\n')
  t.commit('merged')
  // Fails the way Node does, on every patch of more than one commit or file.
  const cramped = (root, args, env, input = '') => {
    if (args.includes('--text') && !args.includes('--literal-pathspecs')) throw Object.assign(new Error('too big'), { reason: 'warning: from git', code: 'ERR_STRING_TOO_LONG' })
    return git(root, args, env, input)
  }
  const commits = commitsIn(t.dir, ['HEAD'])
  assert.equal(commits.length, 4)
  // What the deleted file held is never asked for.
  const seen = []
  const whole = [...commitChanges(t.dir, commits, (...args) => (seen.push(git(...args)), seen.at(-1)))]
  assert.ok(seen.some((out) => out.includes('deleted file mode')) && !seen.some((out) => out.includes('-old')))
  assert.deepEqual(whole.at(-1).entries, [{ path: 'b.txt', line: 2, text: 'only the merge' }])
  assert.deepEqual(whole.find((c) => c.files.some((f) => f.path === 'blob.bin') && c.parents.length === 1).entries.map((e) => `${e.path}:${e.line}`).sort(), ['blob.bin:1', 'blob.bin:2', 'new[1].js:8', 'swap/inside.js:1'])
  assert.deepEqual([...commitChanges(t.dir, commits, cramped)], whole)
  assert.deepEqual(changeOf(t.dir, [[base, '--', '.', ':(exclude).omit']], cramped), changeOf(t.dir, [[base, '--', '.', ':(exclude).omit']]))
  // One file that is too large on its own is named, and never skipped. The second
  // is git's own refusal, which says nothing of size.
  const tooLarge = (error) => (root, args, env, input) => {
    if (args.at(-1) === 'blob.bin' || (args.includes('--text') && !args.includes('--literal-pathspecs'))) throw error
    return git(root, args, env, input)
  }
  const oneTooLarge = tooLarge(Object.assign(new Error('too big'), { code: 'ERR_STRING_TOO_LONG' }))
  for (const read of [oneTooLarge, tooLarge(new GitError(['diff'], 'fatal: unable to generate diff for blob.bin'))]) {
    assert.throws(() => [...commitChanges(t.dir, commits, read)], /blob\.bin is too large to scan: .* Git LFS/)
  }
  // Nor is one whose answer comes back empty: the line count says otherwise.
  const oneEmpty = (root, args, env, input) => (args.at(-1) === 'new[1].js' ? '' : cramped(root, args, env, input))
  assert.throws(() => [...commitChanges(t.dir, commits, oneEmpty)], /new\[1\]\.js has 1 added lines but only 0 could be read/)
  // Unless the change is a merge that did not touch it: it came whole from a parent.
  const merge = commits.at(-1)
  assert.deepEqual(changeOf(t.dir, merge.parents.map((p) => [p, merge.commit]), oneTooLarge).entries, [{ path: 'b.txt', line: 2, text: 'only the merge' }])
  // Any other failure is not a matter of size, and is not retried into a smaller answer.
  assert.throws(() => [...commitChanges(t.dir, commits, () => { throw new GitError(['diff-tree'], 'bad object') })], /bad object/)
})

// ---------- the third review ----------

test('whether a file is still there is asked without reading it', { skip: process.platform === 'win32' && 'a sh shim' }, () => {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.put('gone.bin', '\0\nold\n')
  t.commit('base')
  rmSync(join(t.dir, 'gone.bin'))
  t.put('blob.bin', '\0\nfine\n')
  t.run(['add', '-A'])
  // A git that cannot hand over a whole file, as for one larger than a string.
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', env: ENV }).trim()
  const bin = mkdtempSync(join(tmpdir(), 'omit-shim-'))
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in show*.bin) echo "fatal: too large" >&2; exit 128;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 })
  const env = { ...ENV, PATH: `${bin}${delimiter}${ENV.PATH}` }
  const r = spawnSync('node', [CLI, 'gate', '--json'], { cwd: t.dir, encoding: 'utf8', env })
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(verdict(r).findings, [])
  // The deleted one is not counted as a file of the change, staged or not.
  assert.match(spawnSync('node', [CLI, 'gate'], { cwd: t.dir, encoding: 'utf8', env }).stdout, /across 1 file \(1 binary/)
  const audit = JSON.parse(spawnSync('node', [CLI, 'audit', '--json'], { cwd: t.dir, encoding: 'utf8', env }).stdout)
  assert.deepEqual(audit.files.map((f) => f.path), ['blob.bin'])
})

test('a local replacement changes neither a dependency nor an allowlist the gate reads', () => {
  // The base's manifest, replaced by one that already declares the new dependency.
  const deps = adoptedBase()
  deps.put('package.json', '{"dependencies":{}}\n')
  const base = deps.commit('manifest')
  deps.put('package.json', DEP)
  deps.commit('add a dependency')
  deps.run(['replace', `${base}:package.json`, 'HEAD:package.json'])
  const range = gateRange(deps.dir, `${base}..HEAD`)
  assert.equal(range.status, 1)
  assert.deepEqual(verdict(range).findings.map((f) => [f.kind, f.detail]), [['dep', 'left-pad']])
  // HEAD's allowlist, replaced by one that lets the line through.
  const t = repo()
  t.put('.omit-allowlist', '# none\n')
  t.commit('base')
  const forged = join(t.dir, 'forged')
  writeFileSync(forged, `cfg.js|${lineSha(FIXTURE)}|reviewed test fixture\n`)
  t.run(['replace', 'HEAD:.omit-allowlist', t.run(['hash-object', '-w', 'forged']).trim()])
  rmSync(forged)
  t.put('cfg.js', FIXTURE + '\n')
  t.run(['add', 'cfg.js'])
  assert.equal(gate(t.dir).status, 1)
})

test('a submodule update passes, however the user has git show submodules', () => {
  const inner = repo()
  inner.put('x', '1\n')
  inner.commit('one')
  const t = repo()
  t.run(['-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', inner.dir, 'lib'])
  t.commit('base')
  execFileSync('git', [...IDENTITY, 'commit', '-q', '--allow-empty', '-m', 'two'], { cwd: join(t.dir, 'lib'), env: ENV })
  t.run(['add', '-A'])
  t.run(['config', 'diff.submodule', 'log'])
  const r = gate(t.dir)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /net: \+1 −1 lines across 1 file/)
  t.commit('update')
  assert.equal(gateRange(t.dir, 'HEAD~1..HEAD').status, 0)
})

test('a failure that is not git’s keeps its own code, whatever git wrote to stderr', () => {
  const nowhere = join(tmpdir(), 'omit-no-such-folder')
  assert.equal(probe(nowhere, ['status']).code, 'ENOENT')
  assert.throws(() => git(nowhere, ['status']), (e) => e instanceof GitError && e.code === 'ENOENT')
  const t = repo()
  assert.equal(probe(t.dir, ['show', 'nothing']).code, undefined) // git's own refusal
})

test('an allowlist reason cannot write escape codes to the terminal', () => {
  const t = allowlisted(`cfg.js|${lineSha(FIXTURE)}|reviewed \u001b[2Kforged\n`)
  t.put('cfg.js', FIXTURE + '\n')
  t.run(['add', '-A'])
  const r = gate(t.dir)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stderr, /allowlisted by .* reviewed .*forged/)
  assert.ok(!r.stderr.includes('\u001b'))
})

test('the rules hash covers every file a verdict is computed with', () => {
  const lib = fileURLToPath(new URL('../lib/', import.meta.url))
  // show.mjs decides how a path is printed, not what is found.
  const printed = ['show.mjs']
  for (const f of RULE_FILES) {
    for (const [, dep] of readFileSync(join(lib, f), 'utf8').matchAll(/from '\.\/([\w-]+\.mjs)'/g)) {
      assert.ok(RULE_FILES.includes(dep) || printed.includes(dep), `${f} uses ${dep}, which RULE_FILES leaves out`)
    }
  }
  // Read by the CLI and by no other rule file.
  for (const f of ['allowlist.mjs', 'change.mjs', 'mode.mjs', 'lint.mjs']) assert.ok(RULE_FILES.includes(f), f)
  assert.ok(RULE_FILES.every((f) => readdirSync(lib).includes(f)))
})

test('a commit with more findings than a call can take arguments is reported, not a crash', () => {
  const t = repo()
  t.put('a.txt', 'one\n')
  t.commit('base')
  t.put('many.js', `const k = "${KEY}"\n`.repeat(150_000))
  t.commit('many')
  const r = spawnSync('node', [CLI, 'gate', '--range', 'HEAD~1..HEAD', '--json'], { cwd: t.dir, encoding: 'utf8', env: ENV, maxBuffer: 1 << 28 })
  assert.equal(verdict(r).findings.length, 150_000)
  assert.match(r.stderr, /150000 secret\(s\) in the range/)
})
