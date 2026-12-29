// Reviewed exceptions to the secret rules, one exact line each, in the scanned
// repo's own `.omit-allowlist`. The format is git-danger-hook's, so one review
// habit covers both guards:
//
//   PATH|SHA256|REASON
//     PATH    one file, relative to the repo root: letters, digits and . _ @ + - /
//             only, no leading /, no . or .. segment
//     SHA256  sha256 of that line with leading and trailing whitespace trimmed, no newline:
//               printf '%s' '<trimmed line>' | shasum -a 256
//     REASON  why this literal is safe, in words; required
//
// A finding is let through only when its path matches an entry exactly AND the
// hash of that exact trimmed line matches, so any edit to the line re-enables
// it. A malformed entry stops the gate rather than being skipped: a typo must not
// quietly widen or drop an exception. Every suppression is reported, never silent.
// Secrets only: injection and TLS lines already have `omit-allow: <reason>`.
import { createHash } from 'node:crypto'

export const ALLOWLIST = '.omit-allowlist'

export class AllowlistError extends Error {
  constructor(at, message) {
    super(`${ALLOWLIST} line ${at}: ${message}`)
    this.name = 'AllowlistError'
    this.at = at
  }
}

// Bash's [[:space:]], which is what git-danger-hook trims with. String#trim also
// strips Unicode spaces, and a line the two tools hash differently would be
// allowlisted by one and not the other.
const SPACE = ' \t\n\r\v\f'
export const trimLine = (s) => s.replace(new RegExp(`^[${SPACE}]+|[${SPACE}]+$`, 'g'), '')

export const lineHash = (text) => createHash('sha256').update(trimLine(text), 'utf8').digest('hex')

const ENTRY_RE = /^([^|]*)\|([^|]*)\|(.*)$/
const PATH_RE = /^[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/
const HASH_RE = /^[0-9a-f]{64}$/

// Every entry, or an AllowlistError naming the first bad line. Blank lines and
// lines starting with # are comments, as in git-danger-hook.
export function parseAllowlist(text) {
  const entries = []
  text.split('\n').forEach((raw, i) => {
    const at = i + 1
    const line = raw.replace(/\r$/, '')
    if (trimLine(line) === '' || line.startsWith('#')) return
    const m = ENTRY_RE.exec(line)
    if (!m) throw new AllowlistError(at, 'expected PATH|SHA256|REASON')
    const [path, hash, reason] = [m[1], m[2], m[3]].map(trimLine)
    if (!PATH_RE.test(path)) throw new AllowlistError(at, 'path must be one repo-relative file, no globs or leading /, and may hold only letters, digits and . _ @ + - / (a file whose name has spaces, brackets or other characters cannot be allowlisted)')
    if (path.split('/').some((seg) => seg === '.' || seg === '..')) throw new AllowlistError(at, 'path must not hold . or .. segments')
    if (!HASH_RE.test(hash)) throw new AllowlistError(at, 'SHA256 must be 64 lowercase hex characters')
    // A reason is read by a person, so it has to hold a letter or a digit. Spaces
    // of any kind, zero-width characters and a lone dot say nothing.
    if (!/[\p{L}\p{N}]/u.test(reason)) throw new AllowlistError(at, 'every entry needs a reason')
    entries.push({ path, hash, reason, at })
  })
  return entries
}

// The matcher findHazards consults for a secret finding: the entry that lets this
// exact line of this exact file through, or null. The hash is taken only when a
// path matches, so a repo without entries for a file never hashes its lines.
export function allowFor(entries) {
  if (!entries.length) return null
  return (path, text) => {
    if (typeof path !== 'string') return null
    const candidates = entries.filter((e) => e.path === path)
    if (!candidates.length) return null
    const hash = lineHash(text)
    return candidates.find((e) => e.hash === hash) ?? null
  }
}
