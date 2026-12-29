// CLI-level tests for `audit`/`gate`. These exist because the bugs they cover
// lived in bin/omit.mjs's git plumbing, not in any scanner — untracked files
// were invisible to the audit, and the verdict carried a fabricated score.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { untrackedFiles } from '../lib/git.mjs'

const CLI = fileURLToPath(new URL('../bin/omit.mjs', import.meta.url))
// No global config: a developer's commit signing must not leak into the fixture.
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }

// `omit-allow:` quiets an injection finding, never a secret one, and an
// allowlist entry would have to follow every edit. So a fixture that needs a
// key-shaped string builds it from fragments.
const KEY = `AKIA${'ABCDEFGHIJKLMNOP'}`

// The developer's global git signs commits, so every fixture commit carries its
// own identity and turns signing off explicitly.
const IDENTITY = ['-c', 'commit.gpgsign=false', '-c', 'user.email=t@t', '-c', 'user.name=t']

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'omit-audit-'))
  const run = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'ignore'] })
  run(['init', '-q', '.'])
  run([...IDENTITY, 'commit', '-q', '--allow-empty', '-m', 'base'])
  return { dir, run, commit: (msg) => run([...IDENTITY, 'commit', '-q', '-m', msg]) }
}

const omit = (dir, args, env = {}) => spawnSync('node', [CLI, ...args], { cwd: dir, encoding: 'utf8', env: { ...ENV, ...env } })

test('audit counts an untracked file, which git diff alone cannot see', () => {
  const { dir } = repo()
  writeFileSync(join(dir, 'new.js'), 'const a = 1\nconst b = 2\nconst c = 3\n')
  const r = omit(dir, ['audit'])
  assert.equal(r.status, 0)
  assert.match(r.stdout, /net: \+3 −0 lines across 1 file/)
})

test('audit reports hazards in an untracked file', () => {
  const { dir } = repo()
  writeFileSync(join(dir, 'new.js'), `const k = "${KEY}"\n`)
  const r = omit(dir, ['audit'])
  assert.match(r.stdout, /hazards: secret:aws-access-key/)
})

test('audit leaves omit\'s own ledger out of the change it measures', () => {
  const { dir } = repo()
  mkdirSync(join(dir, '.omit'), { recursive: true })
  writeFileSync(join(dir, '.omit', 'final-draft.md'), 'net: +0 -0\n')
  const r = omit(dir, ['audit'])
  assert.match(r.stdout, /net: \+0 −0 lines across 0 files/)
})

// A gate judges the commit; an untracked file is not in the commit.
test('gate ignores untracked files and judges only the staged diff', () => {
  const { dir } = repo()
  writeFileSync(join(dir, 'new.js'), `const k = "${KEY}"\n`)
  assert.equal(omit(dir, ['gate']).status, 0)
  assert.equal(omit(dir, ['audit']).status, 0) // same file, but the audit does report it
})

test('gate blocks a secret in a staged file', () => {
  const { dir, run } = repo()
  writeFileSync(join(dir, 'leak.js'), `const k = "${KEY}"\n`)
  run(['add', 'leak.js'])
  assert.equal(omit(dir, ['gate']).status, 1)
})

// The verdict used to end in a weighted score that footnotes could raise by
// adding lines — a fabricated number in a tool whose rule is "claims need
// receipts". Raw counts only now.
test('the verdict carries no score', () => {
  const { dir } = repo()
  writeFileSync(join(dir, 'a.js'), '// omitted: nothing worth recording\n// load-bearing: this line\n')
  const r = omit(dir, ['audit'])
  assert.doesNotMatch(r.stdout, /score/i)
  assert.match(r.stdout, /footnotes: 1 recorded · load-bearing: 1 marked/)
})

test('a new dependency in a new untracked manifest is reported', () => {
  const { dir } = repo()
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', dependencies: { 'left-pad': '^1.3.0' } }))
  const r = omit(dir, ['audit'])
  assert.match(r.stdout, /new deps: 1: left-pad/)
})

test('audit says so plainly outside a git repository instead of crashing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'omit-nogit-'))
  const r = omit(dir, ['audit'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /not a git repository/)
})

// ---- receipts are checked, not taken on the agent's word ----

const withDep = (dir) => {
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'util.ts'), 'export const padTo = (s) => s\n')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', dependencies: { 'left-pad': '^1.3.0' } }))
}
const ledger = (dir, ...lines) => {
  mkdirSync(join(dir, '.omit'), { recursive: true })
  writeFileSync(join(dir, '.omit', 'receipts.jsonl'), lines.join('\n') + '\n')
}

test('a receipt that only names a dependency does not cite it', () => {
  const { dir, run } = repo()
  withDep(dir)
  ledger(dir, JSON.stringify({ claim: 'new-dep', rung: 7, dep: 'left-pad' })) // the old shape: an assertion and nothing more
  run(['add', '-A'])
  const r = omit(dir, ['gate'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /without a verified receipt: left-pad/)
})

test('a verified new-dep receipt cites the dependency and the gate passes', () => {
  const { dir, run } = repo()
  withDep(dir)
  // `absent` names a symbol the checker searches the whole tracked tree for, and
  // it is genuinely absent, so the omission really does not hold.
  ledger(dir, JSON.stringify({ claim: 'new-dep', rung: 7, dep: 'left-pad', tried: [{ rung: 2, absent: 'formatPad' }] }))
  run(['add', '-A'])
  assert.equal(omit(dir, ['gate']).status, 0)
})

test('a receipt whose own evidence refutes it is a fabricated citation, and the gate refuses it', () => {
  const { dir, run } = repo()
  withDep(dir)
  // Claims reuse does not apply, while searching for a symbol that IS in the tree.
  ledger(dir, JSON.stringify({ claim: 'new-dep', rung: 7, dep: 'left-pad', tried: [{ rung: 2, absent: 'padTo' }] }))
  run(['add', '-A'])
  const r = omit(dir, ['gate'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /did not survive their own check/)
  assert.match(r.stderr, /actually HOLDS/)
})

test('omit verify reports every claim, and passes only when all of them survived', () => {
  const { dir } = repo()
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'util.ts'), 'export const padTo = (s) => s\n')
  ledger(
    dir,
    JSON.stringify({ claim: 'reuse', rung: 2, file: 'src/util.ts', line: 1, symbol: 'padTo' }),
    // `run` evidence has to name its subject, and the argv has to mention it.
    JSON.stringify({ claim: 'stdlib', rung: 3, api: 'process.exit', run: ['node', '-e', 'process.exit(1)'] })
  )
  const r = omit(dir, ['verify'])
  assert.equal(r.status, 1)
  assert.match(r.stdout, /✅ line\s+1\s+verified/)
  assert.match(r.stdout, /⛔ line\s+2\s+failed/)
  assert.match(r.stdout, /1\/2 claims survived/)
})

test('omit verify says so plainly when nothing was claimed', () => {
  const { dir } = repo()
  const r = omit(dir, ['verify'])
  assert.equal(r.status, 0)
  assert.match(r.stdout, /nothing to check/)
})

// ---- a diff git could not read is an error, never an empty result ----
// Every test below failed before this suite's changes, and each one covers a
// different way the same substitution happened: "git could not answer" was
// coalesced to '', and '' reads exactly like "there is nothing here" — so the
// verdict stayed green while nothing had been examined.

test('a diff past the 1 MiB buffer is read, not reported as a clean change', () => {
  const { dir, run, commit } = repo()
  writeFileSync(join(dir, 'big.js'), 'const a = 1\n')
  run(['add', '-A'])
  commit('one')
  // The added side alone is past Node's default 1 MiB exec buffer: the numstat
  // half survives (small) while the patch half used to throw ENOBUFS and read as
  // an empty diff — correct-looking counts over a change nothing had scanned.
  const big = Array.from({ length: 70000 }, (_, i) => `const v${i} = ${i}`).join('\n')
  writeFileSync(join(dir, 'big.js'), `const a = 1\n${big}\nconst k = "${KEY}"\n`)
  const r = omit(dir, ['audit'])
  assert.equal(r.status, 0)
  assert.match(r.stdout, /net: \+70001 −0 lines across 1 file/)
  assert.match(r.stdout, /hazards: secret:aws-access-key/)
})

test('an added line that begins with ++ is scanned, not dropped as a diff header', () => {
  const { dir, run, commit } = repo()
  writeFileSync(join(dir, 'notes.md'), 'first\n')
  run(['add', '-A'])
  commit('notes')
  // In the patch this line is `+++ AKIA…` — indistinguishable from a post-image
  // header by prefix alone, which is how a secret on it went unscanned.
  writeFileSync(join(dir, 'notes.md'), `first\n++ ${KEY}\n`)
  const r = omit(dir, ['audit'])
  assert.match(r.stdout, /net: \+1 −0 lines across 1 file/)
  assert.match(r.stdout, /hazards: secret:aws-access-key/)
})

test('a dependency added in a rename commit is reported, not lost to the brace path', () => {
  const { dir, run, commit } = repo()
  mkdirSync(join(dir, 'cfg'), { recursive: true })
  // Long enough that adding one dependency does not stop git from recognising the
  // rename — the brace path below is the whole point, and a short manifest makes
  // git emit a plain delete/add pair instead.
  const manifest = (extra = {}) =>
    JSON.stringify(
      {
        name: 'x',
        version: '1.0.0',
        description: 'a fixture manifest long enough that adding a dependency does not stop git from seeing the rename',
        main: 'index.js',
        license: 'MIT',
        repository: { type: 'git', url: 'https://example.invalid/x.git' },
        keywords: ['a', 'b', 'c'],
        ...extra,
      },
      null,
      2
    ) + '\n'
  writeFileSync(join(dir, 'cfg', 'package.json'), manifest())
  run(['add', '-A'])
  commit('one')
  run(['mv', 'cfg', 'pkg'])
  writeFileSync(join(dir, 'pkg', 'package.json'), manifest({ dependencies: { 'left-pad': '^1.3.0' } }))
  run(['add', '-A'])
  commit('rename')
  // numstat prints this path as `{cfg => pkg}/package.json`, which is not a path:
  // both `git show` and the filesystem read fail on it, both revisions read as
  // empty, and the dependency goes uncited.
  const r = omit(dir, ['audit', '--base', 'HEAD~1'])
  assert.equal(r.status, 0)
  assert.match(r.stdout, /new deps: 1: left-pad/)
})

test('an unresolvable base is refused instead of rendering a clean empty verdict', () => {
  const { dir } = repo()
  const typo = omit(dir, ['audit', '--base', 'origin/main'])
  assert.equal(typo.status, 1)
  assert.match(typo.stderr, /origin\/main/)
  assert.doesNotMatch(typo.stdout, /net: /)

  // The dangerous shape: `src` is not a revision, but git reads an unresolvable
  // argument as a PATHSPEC, so it answers — with a diff of that directory,
  // rendered as a verdict about the change. A range that is not a revision has to
  // be refused before git gets to guess.
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'a.js'), 'const a = 1\n')
  const asPath = omit(dir, ['audit', '--base', 'src'])
  assert.equal(asPath.status, 1)
  assert.match(asPath.stderr, /not a revision/)
  assert.doesNotMatch(asPath.stdout, /net: /)
})

test('an audit is refused in a repo whose HEAD has no commits yet', () => {
  const dir = mkdtempSync(join(tmpdir(), 'omit-unborn-'))
  execFileSync('git', ['init', '-q', '.'], { cwd: dir, env: ENV, stdio: 'ignore' })
  writeFileSync(join(dir, 'a.js'), 'const a = 1\n')
  const r = omit(dir, ['audit'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /not a revision/)
})

test('a path git calls binary is scanned by content, not erased from the change', () => {
  const { dir, run, commit } = repo()
  const file = join(dir, 'config.js')
  writeFileSync(file, 'const a = 1\n')
  run(['add', '-A'])
  commit('config')
  // A repo can tell git a file is binary. That is a representation choice, and it
  // must not decide what gets scanned: numstat reports `-` and the patch carries
  // no `+` line, so the secret below used to commit with `hazards: 0 ✅`.
  writeFileSync(join(dir, '.git', 'info', 'attributes'), 'config.js -diff\n')
  writeFileSync(file, `const a = 1\nconst k = "${KEY}"\n`)
  run(['add', '-A'])
  const r = omit(dir, ['gate'])
  assert.equal(r.status, 1)
  assert.match(r.stdout, /across 1 file/)
  assert.match(r.stdout, /hazards: secret:aws-access-key/)
})

test('a dependency-shaped file omit cannot parse is reported, not read as a clean zero', () => {
  const { dir } = repo()
  // `new deps: 0 ✅` is a claim about the whole change. Where a file omit cannot
  // read changed, that claim is one nothing backs.
  writeFileSync(join(dir, 'setup.py'), "from setuptools import setup\nsetup(install_requires=['paramiko'])\n")
  const r = omit(dir, ['audit'])
  assert.equal(r.status, 0)
  assert.doesNotMatch(r.stdout, /new deps: 0 ✅/)
  assert.match(r.stdout, /new deps: 0 \(1 dependency-shaped file not parsed\)/)
  assert.match(r.stdout, /unparsed deps: setup\.py/)
  assert.match(omit(dir, ['audit', '--markdown']).stdout, /unparsed deps: `setup\.py`/)
  assert.match(omit(dir, ['audit', '--json']).stdout, /"unparsed": \[\s*"setup\.py"\s*\]/)
})

// ---- the repo root, not the caller's cwd, is what git paths are relative to ----

test('auditing from a subdirectory reports the same change as auditing from the root', () => {
  const { dir } = repo()
  mkdirSync(join(dir, 'pkg'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', dependencies: { 'left-pad': '^1.3.0' } }))
  writeFileSync(join(dir, 'pkg', 'a.js'), 'const a = 1\nconst b = 2\n')
  const fromRoot = omit(dir, ['audit'])
  const fromSub = omit(join(dir, 'pkg'), ['audit'])
  assert.equal(fromSub.status, 0)
  assert.match(fromSub.stdout, /new deps: 1: left-pad/) // the root manifest, seen from inside pkg/
  assert.equal(fromSub.stdout, fromRoot.stdout)
})

// ---- the gate lints the commit, not a working tree that diverged from it ----

// The repo has adopted omit: editorial checks (lint among them) are enforced.
const adopt = (run) => run(['config', 'omit.enforce', 'true'])

// A stand-in eslint that fails on any file whose content says BAD, and names it.
// node_modules is ignored, as in a real repo: the gate links ignored paths into
// the snapshot it lints, which is how the linter binary is found there.
function withLinter(dir, run) {
  mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true })
  writeFileSync(
    join(dir, 'node_modules', '.bin', 'eslint'),
    '#!/bin/sh\nfor f in "$@"; do if grep -q BAD "$f"; then echo "bad: $f"; exit 1; fi; done\nexit 0\n',
    { mode: 0o755 }
  )
  writeFileSync(join(dir, 'eslint.config.js'), 'export default []\n')
  writeFileSync(join(dir, '.gitignore'), 'node_modules\n')
  run(['add', '.gitignore', 'eslint.config.js'])
}

test('partial staging with no linter installed is not blocked', () => {
  const { dir, run } = repo()
  adopt(run)
  writeFileSync(join(dir, 'eslint.config.js'), 'export default []\n') // configured, but nothing to run it with
  writeFileSync(join(dir, 'a.js'), 'const a = 1\n')
  run(['add', 'a.js', 'eslint.config.js'])
  writeFileSync(join(dir, 'a.js'), 'const a = 1\nconst c = 2\n') // the `git add -p` leftover
  const r = omit(dir, ['gate'])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /lint: .*unavailable/)
})

test('a linter failing on the staged content blocks, even when the disk copy was fixed', () => {
  const { dir, run } = repo()
  adopt(run)
  withLinter(dir, run)
  writeFileSync(join(dir, 'a.js'), 'const BAD = 1\n')
  run(['add', 'a.js'])
  writeFileSync(join(dir, 'a.js'), 'const a = 1\n') // fixed on disk, not restaged
  const r = omit(dir, ['gate'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /bad: a\.js/)
})

test('clean staged content is not blocked by a broken unstaged edit, and the snapshot is cleaned up', () => {
  const { dir, run } = repo()
  adopt(run)
  withLinter(dir, run)
  writeFileSync(join(dir, 'a.js'), 'const a = 1\n')
  run(['add', 'a.js'])
  writeFileSync(join(dir, 'a.js'), 'const BAD = 1\n') // unstaged, not in the commit
  const r = omit(dir, ['gate'])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /lint: eslint ✅/)
  // The snapshot symlinks node_modules in; removing it must not reach through.
  assert.ok(existsSync(join(dir, 'node_modules', '.bin', 'eslint')))
})

test('audit --fail-on turns the verdict into a CI gate', () => {
  const { dir } = repo()
  writeFileSync(join(dir, 'leak.js'), `const k = "${KEY}"\n`)
  assert.equal(omit(dir, ['audit']).status, 0)
  assert.equal(omit(dir, ['audit', '--fail-on', 'secret']).status, 1)
  assert.equal(omit(dir, ['audit', '--fail-on', 'hazard']).status, 1)
  assert.equal(omit(dir, ['audit', '--fail-on', 'none']).status, 0)
  assert.equal(omit(dir, ['audit', '--fail-on', 'loud']).status, 1)
  const clean = repo()
  writeFileSync(join(clean.dir, 'a.js'), 'const a = 1\n')
  assert.equal(omit(clean.dir, ['audit', '--fail-on', 'hazard']).status, 0)
})

// ---- the gate weighs the ledger the commit carries ----

test('a ledger that is not part of the commit cites nothing', () => {
  const { dir, run } = repo()
  adopt(run)
  withDep(dir)
  ledger(dir, JSON.stringify({ claim: 'new-dep', rung: 7, dep: 'left-pad', tried: [{ rung: 2, absent: 'formatPad' }] }))
  run(['add', 'package.json', 'src/util.ts']) // the ledger itself is left untracked, as an agent's scratch file is
  const r = omit(dir, ['gate'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /not part of this commit/)
})

test('a staged ledger that is not the one on disk is refused', () => {
  const { dir, run } = repo()
  withDep(dir)
  // The bogus one is staged and the good one is left on disk: verifying the disk
  // file passes, and the commit ships the other one.
  ledger(dir, JSON.stringify({ claim: 'new-dep', rung: 7, dep: 'left-pad', tried: [{ rung: 2, absent: 'ghost' }] }))
  run(['add', '-A'])
  ledger(dir, JSON.stringify({ claim: 'new-dep', rung: 7, dep: 'left-pad', tried: [{ rung: 2, absent: 'formatPad' }] }))
  const r = omit(dir, ['gate'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /is not the file on disk/)
})

// ---- nothing-to-check is not a pass ----

test('verify refuses to read "no ledger" as "nothing to check" when a manifest changed', () => {
  const { dir } = repo()
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', dependencies: { 'left-pad': '^1.3.0' } }))
  const r = omit(dir, ['verify'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /package\.json/)
})

test('a shadowed hooks path is reported, not turned into a false objection', () => {
  const { dir, run } = repo()
  writeFileSync(join(dir, 'a.js'), 'const a = 1\n')
  assert.equal(omit(dir, ['gate']).status, 0)
  // `git config core.hooksPath /tmp/empty` disarms the pre-commit gate and shows
  // up in no diff at all — the config is the only trace there is, so it belongs
  // in the verdict. It is not fatal: a global hooks directory is a legitimate
  // setup, and failing every commit over the user's own configuration is a false
  // objection. `hook install` writing where git actually looks is the real fix.
  run(['config', 'core.hooksPath', '/tmp/omit-empty-hooks'])
  const r = omit(dir, ['gate'])
  assert.equal(r.status, 0)
  assert.match(r.stdout, /core\.hooksPath/)
  assert.match(omit(dir, ['audit']).stdout, /hooks: core\.hooksPath/)
})

// ---- the gate's remediation template has to be a receipt that verifies ----

test('following the gate’s own remediation template verbatim unblocks the commit', () => {
  const { dir, run } = repo()
  adopt(run)
  withDep(dir)
  run(['add', '-A'])
  const blocked = omit(dir, ['gate'])
  assert.equal(blocked.status, 1)
  const template = blocked.stderr.match(/\{"claim":"new-dep".*\}/)
  assert.ok(template, `no receipt template in the gate output:\n${blocked.stderr}`)
  ledger(dir, template[0]) // copied out of the error message, unchanged
  run(['add', '-A'])
  assert.equal(omit(dir, ['verify']).status, 0, 'the printed receipt did not survive `omit verify`')
  assert.equal(omit(dir, ['gate']).status, 0, 'the printed receipt did not unblock the gate')
})

// ---- safety is enforced everywhere; editorial only where omit was adopted ----

// Built from fragments: a literal would trip the scanner on this very file.
const AWS_EXAMPLE_ID = 'AKIA' + 'IOSFODNN7EXAMPLE'
const AWS_EXAMPLE_KEY = ['wJalrXUtnFEMI', '/K7MDENG', '/bPxRfiCY', 'EXAMPLEKEY'].join('')
const EVAL_CALL = 'ev' + 'al(input)'
const INNER = '.inner' + 'HTML = html'

test('audit --fail-on survives a pipe: a verdict past 64KB parses whole', () => {
  const { dir } = repo()
  const rows = Array.from({ length: 1500 }, (_, i) => `const k${i} = "${KEY}"`)
  writeFileSync(join(dir, 'leaks.js'), rows.join('\n') + '\n')
  const r = omit(dir, ['audit', '--json', '--fail-on', 'secret'])
  assert.ok(r.stdout.length > 64 * 1024, `verdict is only ${r.stdout.length} bytes`)
  assert.equal(JSON.parse(r.stdout).hazards.length, 1500)
  assert.equal(r.status, 1)
})

test('a repo that never adopted omit: a new dep passes the gate, with one line saying why', () => {
  const { dir, run } = repo()
  withDep(dir)
  run(['add', '-A'])
  const r = omit(dir, ['gate'])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /editorial checks .* skipped .* omit\.enforce true/)
})

test('the same repo with .omit/ tracked, or omit.enforce set, blocks the uncited dep', () => {
  const tracked = repo()
  withDep(tracked.dir)
  mkdirSync(join(tracked.dir, '.omit'))
  writeFileSync(join(tracked.dir, '.omit', 'mode'), 'redline\n')
  tracked.run(['add', '-A'])
  assert.equal(omit(tracked.dir, ['gate']).status, 1)

  const flagged = repo()
  withDep(flagged.dir)
  adopt(flagged.run)
  flagged.run(['add', '-A'])
  assert.equal(omit(flagged.dir, ['gate']).status, 1)

  const optedOut = repo()
  withDep(optedOut.dir)
  mkdirSync(join(optedOut.dir, '.omit'))
  writeFileSync(join(optedOut.dir, '.omit', 'mode'), 'redline\n')
  optedOut.run(['config', 'omit.enforce', 'false'])
  optedOut.run(['add', '-A'])
  assert.equal(omit(optedOut.dir, ['gate']).status, 0)
})

test('injection rules skip docs, vendored and minified files, and read everything else', () => {
  const { dir, run } = repo()
  adopt(run)
  mkdirSync(join(dir, 'vendor'), { recursive: true })
  writeFileSync(join(dir, 'README.md'), `Never call ${EVAL_CALL} on user data.\n`)
  writeFileSync(join(dir, 'app.min.js'), `el${INNER}\n`)
  writeFileSync(join(dir, 'vendor', 'lib.js'), `el${INNER}\n`)
  run(['add', '-A'])
  const ok = omit(dir, ['gate'])
  assert.equal(ok.status, 0, ok.stderr)
  writeFileSync(join(dir, 'app.js'), `el${INNER}\n`)
  run(['add', '-A'])
  const bad = omit(dir, ['gate'])
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /injection-prone/)
})

test('secrets stay enforced in a repo that never adopted omit, but the documented AWS example is not a leak', () => {
  const { dir, run } = repo()
  writeFileSync(join(dir, 'docs.js'), `// aws_access_key_id = ${AWS_EXAMPLE_ID}\n// aws_secret_access_key = "${AWS_EXAMPLE_KEY}"\n`)
  run(['add', '-A'])
  assert.equal(omit(dir, ['gate']).status, 0)
  writeFileSync(join(dir, 'real.js'), `const k = "${KEY}"\n`)
  run(['add', '-A'])
  assert.equal(omit(dir, ['gate']).status, 1)
  // A real key that merely starts with the example's characters is still a key.
  writeFileSync(join(dir, 'real.js'), `const k = "${AWS_EXAMPLE_ID}Z"\n`)
  run(['add', '-A'])
  assert.equal(omit(dir, ['gate']).status, 1)
})

test('TLS bypass blocks even where omit was never adopted', () => {
  const { dir, run } = repo()
  writeFileSync(join(dir, 'a.sh'), 'curl -' + 'k https://example.com\n')
  run(['add', '-A'])
  assert.equal(omit(dir, ['gate']).status, 1)
})

test('margin reports an injection line without failing; a secret still fails; off skips editorial, not secrets', () => {
  const { dir, run } = repo()
  adopt(run)
  writeFileSync(join(dir, 'app.js'), `el${INNER}\n`)
  run(['add', '-A'])
  const margin = omit(dir, ['gate'], { OMIT_MODE: 'margin' })
  assert.equal(margin.status, 0, margin.stderr)
  assert.match(margin.stderr, /injection-prone/)
  assert.equal(omit(dir, ['gate'], { OMIT_MODE: 'off' }).status, 0)
  assert.equal(omit(dir, ['gate'], { OMIT_OFF: '1' }).status, 0)
  writeFileSync(join(dir, 'real.js'), `const k = "${KEY}"\n`)
  run(['add', '-A'])
  for (const env of [{ OMIT_MODE: 'margin' }, { OMIT_MODE: 'off' }, { OMIT_OFF: '1' }]) assert.equal(omit(dir, ['gate'], env).status, 1)
})

test('audit reads every untracked file as git would store it', () => {
  const { dir, run } = repo()
  mkdirSync(join(dir, 'folder'))
  writeFileSync(join(dir, 'folder', 'a.js'), 'one\n')
  run(['add', '-A'])
  run([...IDENTITY, 'commit', '-q', '-m', 'folder'])
  writeFileSync(join(dir, 'x.bin'), `\0\nconst k = "${KEY}"\n`)
  symlinkSync('folder', join(dir, 'to-folder'))
  symlinkSync('nowhere', join(dir, 'to-nothing'))
  mkdirSync(join(dir, 'nested'))
  execFileSync('git', ['init', '-q', '.'], { cwd: join(dir, 'nested'), env: ENV })
  writeFileSync(join(dir, 'nested', 'b.js'), 'two\n')
  execFileSync('git', ['add', '-A'], { cwd: join(dir, 'nested'), env: ENV })
  execFileSync('git', [...IDENTITY, 'commit', '-q', '-m', 'inner'], { cwd: join(dir, 'nested'), env: ENV })
  const r = omit(dir, ['audit', '--json', '--fail-on', 'gate'])
  assert.equal(r.status, 1, r.stderr)
  const v = JSON.parse(r.stdout)
  assert.deepEqual(v.hazards.map((h) => `${h.path}:${h.line}`), ['x.bin:2'])
  assert.deepEqual(v.files.map((f) => [f.path, f.added, f.binary ?? false]), [['to-folder', 1, false], ['to-nothing', 1, false], ['x.bin', 0, true]])
  // The key is in no commit, so the advice starts with taking it out.
  assert.match(r.stderr, /take it out; if it is already committed, rewrite the commits/)
})

test('a name in the markdown verdict is code, whatever it is made of', () => {
  const { dir } = repo()
  mkdirSync(join(dir, 'src', '__tests__'), { recursive: true })
  for (const name of ['src/__tests__/x.js', 'src/a`b.js', 'src/@someone.js']) writeFileSync(join(dir, name), `const k = "${KEY}"\n`)
  const md = omit(dir, ['audit', '--markdown']).stdout
  for (const shown of ['`src/__tests__/x.js:1`', '``src/a`b.js:1``', '`src/@someone.js:1`']) assert.ok(md.includes(shown), `${shown} not in:\n${md}`)
  assert.match(omit(dir, ['audit']).stdout, / src\/__tests__\/x\.js:1 /) // plain text stays plain
})

test('an untracked file nobody can read stops the audit, and is named', { skip: (process.platform === 'win32' || process.getuid() === 0) && 'every file is readable here' }, () => {
  const { dir } = repo()
  writeFileSync(join(dir, 'locked.js'), 'one\n')
  chmodSync(join(dir, 'locked.js'), 0)
  const r = omit(dir, ['audit'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /could not read locked\.js/)
  assert.equal(r.stdout, '')
})

test('untracked files are read one at a time, and one too large to read is named', () => {
  const { dir } = repo()
  for (const name of ['a.js', 'b.js', 'c.js']) writeFileSync(join(dir, name), `${name}\n`)
  const files = untrackedFiles(dir)
  assert.equal(files.next().value.text, 'a.js\n')
  rmSync(join(dir, 'b.js')) // not read yet, so it is simply gone
  assert.equal(files.next().value.path, 'c.js')
  assert.ok(files.next().done)
  writeFileSync(join(dir, 'model.bin'), '')
  truncateSync(join(dir, 'model.bin'), 540 * 2 ** 20) // takes no room on disk
  const r = omit(dir, ['audit'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /could not read model\.bin — it is larger than about 512 MB/)
})

test('a new dependency in a UTF-16 manifest is reported, and blocks an adopted repo', () => {
  const { dir, run } = repo()
  adopt(run)
  const utf16 = (text) => Buffer.from('\ufeff' + text, 'utf16le')
  writeFileSync(join(dir, 'requirements.txt'), utf16('flask==1.0\r\n'))
  run(['add', '-A'])
  run([...IDENTITY, 'commit', '-q', '-m', 'pins'])
  writeFileSync(join(dir, 'requirements.txt'), utf16('flask==1.0\r\nleft-pad==1.0\r\n'))
  assert.match(omit(dir, ['audit']).stdout, /new deps: 1/)
  run(['add', '-A'])
  const r = omit(dir, ['gate'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /left-pad/)
})
