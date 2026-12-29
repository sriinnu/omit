// What a change adds, read from git one way for every caller: the index, a
// working tree, a session, each commit of a range, each commit a merge brings
// in, and a merge itself.
//
// A change is compared with each of its parents. A line, a file or a dependency
// counts as the change's own only when it is new relative to all of them. With
// one parent that is the plain diff. For a merge it is what the resolution
// introduced: the rest came from a parent, where it was already judged.
import { addedEntriesOf, git, GitError, numstatOf, parseNumstat, PLAIN_DIFF } from './git.mjs'
import { showPath } from './show.mjs'

// The change between two sides of `git diff`, one list of arguments per parent
// (`[['--cached']]`, `[[base]]`, `[['HEAD', tree], [mergeHead, tree]]`).
//   rows     numstat rows against the first parent, for the net count
//   files    what differs from every parent: { path, from }, `from` holding the
//            path in each parent, which a rename makes a different one
//   entries  the lines new relative to every parent: { path, line, text }
// `read` is `git`, a parameter so that a test can make it fail.
export function changeOf(root, ranges, read = git) {
  const rows = ranges.map((range) => numstatOf(root, range))
  const files = inEvery(rows)
  return { rows: rows[0], files, entries: files.length ? newToEvery(ranges.map((range, i) => patchOf(root, range, rows[i], files, read))) : [] }
}

// The lines a range adds, from one patch. Binaries are in it as text, so a commit
// of large assets can be more than one string holds. It is then read file by
// file, each with the path it was renamed from, so that git pairs the two as
// before, and only the change's own `files`: what a merge brings from a parent is
// not judged here, whatever its size.
function patchOf(root, range, rows, files, read) {
  try {
    return checked(rows, addedEntriesOf(read(root, ['diff', ...PLAIN_DIFF, ...range])))
  } catch (e) {
    if (!tooLarge(e)) throw e
    const sides = range.includes('--') ? range.slice(0, range.indexOf('--')) : range
    const own = new Set(files.map((f) => f.path))
    return rows.filter((r) => own.has(r.path)).flatMap((r) => {
      const args = ['--literal-pathspecs', 'diff', ...PLAIN_DIFF, ...sides, '--', r.oldPath, r.path]
      try {
        return checked([r], addedEntriesOf(read(root, args), (path) => path === r.path))
      } catch (e) {
        if (!tooLarge(e)) throw e
        throw new GitError(['diff'], `${showPath(r.path)} is too large to scan: one file's change can be about 512 MB, removed lines included, and git makes no diff of a file over 1 GB. Keep the file out of git, or track it with Git LFS`)
      }
    })
  }
}

// Node cannot hold the answer, or git will not diff a file over 1 GB.
const tooLarge = (e) => e.code === 'ENOBUFS' || e.code === 'ERR_STRING_TOO_LONG' || /unable to generate diff/.test(e.reason ?? '')

// The commits `git rev-list <args>` names, oldest first, with their parents.
export function commitsIn(root, args) {
  const out = git(root, ['rev-list', '--reverse', '--topo-order', '--parents', ...args])
  return out.split('\n').filter(Boolean).map((l) => {
    const [commit, ...parents] = l.split(' ')
    return { commit, parents }
  })
}

// Each commit's own change, { commit, parents, files, entries }, in the order
// given. Commits are read many to a process, because one process per commit
// made a long history take minutes. When that is too much for one process to
// hand over, it is read in halves, down to one commit read on its own.
const BATCH = 200
export function* commitChanges(root, commits, read = git) {
  for (let i = 0; i < commits.length; i += BATCH) yield* readCommits(root, commits.slice(i, i + BATCH), read)
}

function readCommits(root, commits, read) {
  try {
    return readTogether(root, commits, read)
  } catch (e) {
    if (!tooLarge(e)) throw e
    const half = Math.ceil(commits.length / 2)
    if (commits.length > 1) return [commits.slice(0, half), commits.slice(half)].flatMap((some) => readCommits(root, some, read))
    const [{ commit, parents }] = commits
    const from = parents.length ? parents : [git(root, ['hash-object', '-t', 'tree', '--stdin'], undefined, '').trim()] // the empty tree
    const { files, entries } = changeOf(root, from.map((parent) => [parent, commit]), read)
    return [{ commit, parents, files, entries }]
  }
}

function readTogether(root, commits, read) {
  // A root commit has no parent and is compared with nothing at all.
  const pairsOf = ({ commit, parents }) => (parents.length ? parents : [null]).map((parent) => ({ commit, parent }))
  const rows = readPairs(root, commits.flatMap(pairsOf), ['--numstat', '-z', '-M'], parseNumstat, read)
  const changes = commits.map((c) => {
    const own = rows.splice(0, c.parents.length || 1)
    return { ...c, rows: own, files: inEvery(own) }
  })
  // A clean merge has no file of its own, so its two large diffs are never read.
  const toRead = changes.filter((c) => c.files.length)
  const patches = readPairs(root, toRead.flatMap(pairsOf), ['-p', ...PLAIN_DIFF], (text, commit) => addedEntriesOf(text, undefined, commit), read)
  const entries = new Map(toRead.map((c) => [c.commit, newToEvery(c.rows.map((r) => checked(r, patches.shift())))]))
  return changes.map(({ commit, parents, files }) => ({ commit, parents, files, entries: entries.get(commit) ?? [] }))
}

// `git diff-tree --stdin` answers every { commit, parent } pair in one process,
// each answer under the commit's own id. `parse` reads the whole output into one
// list and reports where each id stood in it. An answer that is missing or out
// of order would put a finding on the wrong commit, or lose it, so it stops here.
function readPairs(root, pairs, format, parse, read) {
  if (!pairs.length) return []
  const args = ['diff-tree', '--stdin', '-r', '--root', '--always', ...format]
  const out = read(root, args, undefined, pairs.map((p) => `${p.commit}${p.parent ? ` ${p.parent}` : ''}\n`).join(''))
  const starts = []
  const all = parse(out, (id, at) => starts.push({ id, at }))
  if (starts.length !== pairs.length || starts.some((s, i) => s.id !== pairs[i].commit)) throw new GitError(args, `answered for ${starts.length} of ${pairs.length} commits, or out of order`)
  return starts.map((s, i) => all.slice(s.at, starts[i + 1]?.at ?? all.length))
}

// numstat and the patch describe the same diff. If the patch gave fewer lines
// than numstat counted, part of the change went unread, and "scanned nothing"
// must not be able to render as "found nothing". It may give more: numstat counts
// no lines for a file it calls binary, and none for a file that became a symlink
// holding the same text, which the patch shows as one file gone and one new.
function checked(rows, entries) {
  const read = new Map(rows.map((r) => [r.path, 0]))
  for (const e of entries) {
    if (!read.has(e.path)) throw new GitError(['diff'], `the patch adds lines to ${e.path === null ? 'a file with no name' : showPath(e.path)}, which the line count does not list`)
    read.set(e.path, read.get(e.path) + 1)
  }
  for (const r of rows) {
    if (r.added !== '-' && +r.added > read.get(r.path)) throw new GitError(['diff'], `${showPath(r.path)} has ${r.added} added lines but only ${read.get(r.path)} could be read`)
  }
  return entries
}

const inEvery = ([first, ...rest]) => {
  const others = rest.map((rows) => new Map(rows.map((r) => [r.path, r.oldPath])))
  return first.filter((r) => others.every((o) => o.has(r.path))).map((r) => ({ path: r.path, from: [r.oldPath, ...others.map((o) => o.get(r.path))] }))
}

const newToEvery = ([first, ...rest]) => {
  const key = (e) => `${e.line}\0${e.path}`
  const others = rest.map((entries) => new Set(entries.map(key)))
  return first.filter((e) => others.every((o) => o.has(key(e))))
}
