// Git access shared by the CLI and the hooks.
//
// This contract exists because the previous one was fail-open. `git()` caught
// everything and returned null, and callers coalesced that to '' — so "git
// could not answer" (a diff past the buffer limit, a ref that does not exist)
// was indistinguishable from "there is nothing here". A gate reporting
// "hazards: 0" because it never read the diff is worse than one that crashes:
// the verdict looks healthy while nothing was examined.
//
// So: absence is a legitimate answer only where it is returned explicitly
// (`fileAtRevision` says `present: false`), and every other failure throws.
// Callers that cannot tolerate a throw use `probe` and must surface `ok:false`
// as a hard error of their own — never as an empty result.
import { execFileSync } from 'node:child_process'
import { join, relative, resolve } from 'node:path'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs'

// Real diffs exceed Node's 1 MiB default routinely — a lockfile, a vendored
// asset, a generated bundle. The old code threw ENOBUFS past that and swallowed
// it, which turned any large commit into a clean verdict. The ceiling is high
// rather than absent so a runaway still fails loudly instead of exhausting memory.
const MAX_BUFFER = 1 << 30

export class GitError extends Error {
  constructor(args, reason, code) {
    super(`git ${args.join(' ')} — ${reason}`)
    this.name = 'GitError'
    this.args = args
    this.reason = reason
    this.code = code
  }
}

// { ok: true, out } | { ok: false, reason, code }, never throws. stderr is
// captured because git's message is what distinguishes "this path is not in that
// revision" from "that revision does not exist". `code` is Node's own, for a
// failure that is not git's (an answer too large to hold); git may have written a
// warning to stderr before it.
// load-bearing: every git omit runs goes through here. A local `git replace` or
// grafts file shows another commit, manifest or allowlist than a push sends. The
// grafts path is one that cannot exist: git prints a hint about any that does.
// GIT_DIFF_OPTS would change the context lines of a patch, not of the line count.
export function probe(cwd, args, env = process.env, input = undefined) {
  const { GIT_DIFF_OPTS: _, ...rest } = env
  try {
    const out = execFileSync('git', args, { cwd, env: { ...rest, GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null/none' }, input, encoding: 'utf8', stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], maxBuffer: MAX_BUFFER })
    return { ok: true, out }
  } catch (e) {
    const reason = String(e.stderr ?? '').trim() || e.code || e.message || 'failed'
    return { ok: false, reason, code: e.code }
  }
}

export function git(cwd, args, env, input) {
  const r = probe(cwd, args, env, input)
  if (!r.ok) throw new GitError(args, r.reason, r.code)
  return r.out
}

// The absolute repo root, or null when cwd is not inside a repository.
// Every path handed to a `rev:path` argument must be resolved against this,
// never against the caller's cwd: git reports and resolves those root-relative.
export function repoRoot(cwd) {
  const r = probe(cwd, ['rev-parse', '--show-toplevel'])
  return r.ok ? r.out.trim() : null
}

// The same question for a hook, where the two nulls want opposite exits: no
// repository means there is no history to compare against, while a git that
// cannot run at all (missing binary, dubious ownership, unreadable object
// store) means the check never happened. git's own message is the only thing
// that separates the two, so match on it and throw on everything else.
export function repoRootStrict(cwd) {
  const r = probe(cwd, ['rev-parse', '--show-toplevel'])
  if (r.ok) return r.out.trim()
  if (/not a git repository|must be run in a work tree/i.test(String(r.reason))) return null
  throw new Error(`git could not report the repository root (${r.reason})`)
}

// A path relative to the repo ROOT, or null when the file is outside the repo.
// Resolved, so a `..` cannot smuggle something past the caller's containment
// check by being lexically inside.
export function repoRelPath(root, file) {
  const abs = resolve(root, file)
  const rel = relative(root, abs)
  if (rel !== '' && !rel.startsWith('..')) return rel
  // The harness's file_path and git's `--show-toplevel` can disagree on a
  // symlinked prefix — macOS resolves /var to /private/var, so a repo under a
  // tmpdir yields a path that reads as outside itself. Retry once through
  // realpath before concluding the file is genuinely elsewhere; without this a
  // real manifest edit is waved through as "outside the repo".
  try {
    const real = relative(realpathSync(root), realpathSync(abs))
    if (real !== '' && !real.startsWith('..')) return real
  } catch {}
  return null
}

// Content of `file` at `rev`, where `rev` is any tree-ish: 'HEAD', an empty
// string for the staged (index) blob, or a branch/tag. Three outcomes:
//
//   { present: true, text }   it exists there
//   { present: false }        it legitimately does not — a new file has no
//                             earlier revision, and neither does anything in a
//                             repo whose HEAD has no commits yet
//   { failed: true, reason }  git could not answer, which is not the same as
//                             empty and must not be rendered as one
export function fileAtRevision(cwd, rev, path) {
  if (!path) return { present: false }
  // An unborn HEAD has no revision to look in — absence, not failure. Checked
  // separately because `git show HEAD:x` reports it as an invalid object name,
  // which is otherwise indistinguishable from a genuinely broken revision.
  if (rev === 'HEAD' && !probe(cwd, ['rev-parse', '--verify', 'HEAD']).ok) return { present: false }

  // An empty `rev` means the staged blob. Spelled `:0:<path>` rather than a bare
  // `:<path>` because git parses the latter as a malformed revision and refuses
  // it — an error indistinguishable from a refusal to answer, which made the
  // gate fail in every repo that had never used omit.
  const r = probe(cwd, ['show', rev === '' ? `:0:${path}` : `${rev}:${path}`])
  if (r.ok) return { present: true, text: r.out }
  // git words this differently per revision: a tree says "does not exist in
  // 'HEAD'", the index says "does not exist (neither on disk nor in the index)".
  // Matching only the first spelling turned an absent staged file into a hard
  // failure, which refuses a commit over a file that was never there.
  if (/does not exist|exists on disk, but not in/i.test(r.reason)) return { present: false }
  return { failed: true, reason: r.reason }
}

// numstat rows. `-z` because a renamed path is otherwise printed as the brace
// composite `{old => new}/package.json` — not a path at all: `git show` and a
// filesystem read both fail on it, so both revisions of a rename commit read as
// empty and a dependency added there goes uncited. With -z the pre-image and
// post-image names arrive as separate fields:
//   ordinary  `A\tD\t<path>\0`
//   rename    `A\tD\t\0<old>\0<new>\0`
// A field with no tab where a row should start is the commit id `diff-tree
// --stdin` prints before each commit's rows; `commit(id, rows so far)` hears it.
export function parseNumstat(out, commit = () => {}) {
  const fields = out.split('\0')
  const rows = []
  for (let i = 0; i < fields.length; i++) {
    const head = fields[i]
    if (!head) continue
    const [added, deleted, ...rest] = head.split('\t')
    const path = rest.join('\t') // a file name may hold a tab too
    if (!rest.length) {
      commit(head, rows.length)
    } else if (path === '') {
      const oldPath = fields[++i] ?? ''
      const newPath = fields[++i] ?? ''
      rows.push({ path: newPath, oldPath, added, deleted })
    } else {
      rows.push({ path, oldPath: path, added, deleted })
    }
  }
  return rows
}

// The added lines, which is the set every hazard rule reads — so it has to be all
// of them. A `startsWith('+++')` filter drops a real content line that begins
// with `++` (the patch prefixes it to `++++`), which hides a secret on that line
// and makes the count disagree with numstat. Skip the file header as a block.
// Shared by the audit, the hazard hook and the bench: three readers of one patch
// format, so the fix for this lives in one place.
// `keep(path)` narrows it to the files a rule reads; the post-image path comes
// from the `+++ b/<path>` header, and is null for a file with no such header.
export function addedLinesOf(patch, keep = () => true) {
  return addedEntriesOf(patch, keep).map((e) => e.text)
}

// The same lines, located: { path, line, text }, where `line` is the line's
// number in the post-image (the file as it now reads). This is what a finding's
// path:line and the allowlist's exact-line match are read from.
//
// Each hunk's header says how many lines of each side follow, and exactly that
// many are read. So nothing a file holds can pass for a header, a context line
// `diff.suppressBlankEmpty` left blank still counts, and a patch cut short is an
// error instead of a shorter list. `commit(id, entries so far)` hears each commit
// id `diff-tree --stdin` prints between patches.
export function addedEntriesOf(patch, keep = () => true, commit = () => {}) {
  const added = []
  let path = null
  let line = 0
  let before = 0
  let after = 0
  for (const l of patch.split('\n')) {
    if (before > 0 || after > 0) {
      if (l.startsWith('+')) {
        if (path === null || keep(path)) added.push({ path, line, text: l.slice(1) })
        line++
        after--
      } else if (l.startsWith('-')) before--
      else if (l.startsWith(' ') || l === '') {
        line++
        before--
        after--
      } else if (!l.startsWith('\\')) break // not a line of a patch: reported below
    } else if (l.startsWith('diff --git ')) path = null
    else if (l.startsWith('+++ ')) path = postImagePath(l.slice(4))
    else if (l.startsWith('@@ ')) {
      const m = HUNK_RE.exec(l)
      if (!m) throw new GitError(['diff'], `unreadable hunk header in the patch: ${l.slice(0, 40)}`)
      before = +(m[1] ?? 1)
      line = +m[2]
      after = +(m[3] ?? 1)
    } else if (COMMIT_RE.test(l)) commit(l, added.length)
  }
  if (before !== 0 || after !== 0) throw new GitError(['diff'], 'the patch ends in the middle of a hunk')
  return added
}

const HUNK_RE = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
const COMMIT_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

// `b/<path>` from a `+++ ` header, or null for /dev/null. git C-quotes a path
// holding a quote, a backslash, a control character or (by default) non-ASCII
// bytes: `"b/caf\303\251.txt"`.
function postImagePath(spec) {
  const s = spec.replace(/\t.*$/, '')
  if (s.startsWith('b/')) return s.slice(2)
  if (s.startsWith('"b/') && s.endsWith('"')) return unquoteC(s).slice(2)
  return null
}

// git's C-style quoting undone: octal byte escapes and the usual backslash pairs.
export function unquoteC(s) {
  if (!(s.startsWith('"') && s.endsWith('"'))) return s
  const bytes = []
  const body = s.slice(1, -1)
  const named = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (c !== '\\') {
      bytes.push(...Buffer.from(c, 'utf8'))
      continue
    }
    const oct = /^[0-7]{3}/.test(body.slice(i + 1, i + 4))
    if (oct) {
      bytes.push(parseInt(body.slice(i + 1, i + 4), 8))
      i += 3
    } else {
      bytes.push(named[body[i + 1]] ?? body.charCodeAt(i + 1))
      i++
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

// The untracked files, which `git diff` cannot see and which are most of a
// working tree mid-task: { path, text, binary }, or { path, error } for one that
// cannot be read. The text is what git would store: for a symlink its target, not
// the file behind it. A nested repository comes as a folder, of which git stores
// only a commit id: there is nothing in it to read. omit's own directory is not
// the change. `omit audit` and the Final Draft gate count with this one list.
// One file at a time: together, a folder of large ones does not fit in memory.
export function* untrackedFiles(root) {
  for (const path of git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0')) {
    if (!path || path.startsWith('.omit/')) continue
    const abs = join(root, path)
    try {
      const st = lstatSync(abs)
      if (st.isDirectory()) continue
      const text = st.isSymbolicLink() ? readlinkSync(abs) : readFileSync(abs, 'utf8')
      yield { path, text, binary: text.includes('\0') }
    } catch (e) {
      if (e.code === 'ENOENT') continue
      const tooLarge = e.code === 'ERR_STRING_TOO_LONG' || e.code === 'ERR_FS_FILE_TOO_LARGE'
      yield { path, error: tooLarge ? 'it is larger than about 512 MB, the most omit reads of one file. Move it out of the repository, or ignore it' : e.message }
    }
  }
}

// The whole working tree — tracked and untracked, minus ignored — as a git tree
// object, without touching the user's index: `git add -A` runs against a copy.
// Stored as a tree hash so the Stop gate can diff this session's edits against
// it and leave pre-existing dirt out of the count.
export function snapshotTree(root) {
  const real = resolve(root, git(root, ['rev-parse', '--git-path', 'index']).trim())
  const tmp = `${real}.omit-${process.pid}-${Date.now()}`
  try {
    if (existsSync(real)) copyFileSync(real, tmp)
    const env = { ...process.env, GIT_INDEX_FILE: tmp }
    git(root, ['add', '-A', '--', '.'], env)
    return git(root, ['write-tree'], env).trim()
  } finally {
    rmSync(tmp, { force: true })
  }
}

function baselineFile(root) {
  return resolve(root, git(root, ['rev-parse', '--git-path', 'omit/baseline.json']).trim())
}

export function writeBaseline(root, session) {
  const file = baselineFile(root)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, JSON.stringify({ session, tree: snapshotTree(root), at: new Date().toISOString() }) + '\n')
}

// { session, tree } or null. Anything unexpected — missing, a symlink, oversized,
// malformed, or a tree the object store no longer has — is null, and callers
// fall back to HEAD: a wrong baseline must never shrink the counted change.
export function readBaseline(root) {
  try {
    const file = baselineFile(root)
    const st = lstatSync(file)
    if (!st.isFile() || st.size > 4096) return null
    const { session, tree } = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof session !== 'string' || !/^[0-9a-f]{40,64}$/.test(tree)) return null
    if (!probe(root, ['cat-file', '-e', `${tree}^{tree}`]).ok) return null
    return { session, tree }
  } catch {
    return null
  }
}

// The options that make a patch say what changed and nothing else. A user's
// config or a repo's attributes can color it, rename its prefixes, run it
// through a converter or an external program, or call a file binary and show no
// lines at all; each of those has hidden a secret or lost its location. What a
// deleted file held is left out: it is never judged, and it can be large.
// load-bearing: three context lines, as numstatOf asks for. With none, git first
// trims the end two versions share, and can settle on another diff of the same
// two files, with another number of added lines.
export const PLAIN_DIFF = ['-M', '-U3', '--irreversible-delete', '--text', '--no-color', '--no-ext-diff', '--no-textconv', '--submodule=short', '--src-prefix=a/', '--dst-prefix=b/']

// The line counts of `git diff <range>`, the ones `git diff --stat` shows.
export const numstatOf = (root, range) => parseNumstat(git(root, ['-c', 'diff.context=3', 'diff', '--numstat', '-z', '-M', ...range]))
