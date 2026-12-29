// Hazard scanning: hardcoded secrets and injection-prone patterns in added lines.
// Heuristics raise objections, not verdicts: a reviewed *injection* line is
// suppressed with `omit-allow: <reason>`. A secret has no inline override; its
// one exception is an exact line in a committed `.omit-allowlist`
// (allowlist.mjs), which the caller hands to findHazards as `allow`.
import { basename } from 'node:path'
import { findTls } from './tls.mjs'
import { isLockfile } from './deps.mjs'

// Widely-published placeholder values from AWS's own documentation (the IAM
// "access keys" and credentials-file examples) — never real credentials.
// Exact-match only, so a genuine key sharing the same prefix still gets caught.
// Assembled rather than written literally: these are key-shaped strings, and the
// scanner would flag the tool's own source.
export const KNOWN_PLACEHOLDER_SECRETS = new Set(['AKIA' + 'IOSFODNN7EXAMPLE', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCY' + 'EXAMPLEKEY'])
// A placeholder counts only as a whole token: one followed by more key
// characters is a different, possibly real, string.
const PLACEHOLDER_RE = new RegExp(`(?<![A-Za-z0-9_-])(?:${[...KNOWN_PLACEHOLDER_SECRETS].map((k) => k.replace(/[/+]/g, '\\$&')).join('|')})(?![A-Za-z0-9/+_-])`, 'g')

// Paths the injection rules do not read: prose that names a banned call, vendored
// and minified code nobody here authored, and generated lockfiles. Secrets and
// TLS bypass are still scanned there.
export const isInjectionExempt = (path) =>
  /\.(?:md|mdx|rst|txt)$/i.test(path) || /(?:^|\/)(?:docs|vendor|third_party)\//.test(path) || /\.min\.(?:js|css)$/i.test(path) || isLockfile(basename(path))

// load-bearing: no open-ended count (`{16,}`) here. On a value of some 5.6 million
// characters it overflows the stack, where `{16}` and then `*` does not. A test
// reads this table for it.
export const SECRET_RULES = [
  ['aws-access-key', /AKIA[0-9A-Z]{16}/],
  ['private-key-block', /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----/],
  ['github-token', /gh[pousr]_[A-Za-z0-9]{36}/],
  ['slack-token', /xox[baprs]-[A-Za-z0-9-]{10}/],
  ['anthropic-key', /sk-ant-[A-Za-z0-9_-]{20}/],
  ['stripe-live-key', /sk_live_[A-Za-z0-9]{20}/],
  ['openai-style-key', /\bsk-[A-Za-z0-9_-]{32}/],
  ['google-api-key', /AIza[0-9A-Za-z_-]{35}/],
  ['npm-token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ['gitlab-token', /\bglpat-[A-Za-z0-9_-]{20}/],
  ['url-credential', /[a-z0-9+.-]:\/\/[^\s:/@'"]+:[^\s/@'"$<{]{3}[^\s/@'"$<{]*@[\w.-]+/i],
  ['chitragupta-key', /chg_[A-Za-z0-9_-]{20}/],
  ['hardcoded-credential', /(?:api[_-]?key|secret|token|password|passwd)["']?\s*[:=]\s*["'][A-Za-z0-9+/_-]{16}[A-Za-z0-9+/_-]*["']/i],
  // Unquoted, as YAML and .env files write it.
  ['unquoted-credential', /^\s*(?:password|passwd|secret|api[_-]?key)\s*[:=][ \t]*[^\s'"$<{][^\s#]{11}[^\s#]*\s*$/im],
]

const INJECTION_RULES = [
  ['eval', /\beval\s*\(/],
  ['new-function', /(?:new\s+|\b)Function\s*\(\s*["'`]/],
  // Both shapes of a string built for a shell: a template with ${…}, or a literal joined with +.
  ['shell-concat', /\bexec(?:Sync)?\s*\(\s*(?:`[^`]*\$\{|[^)]*["'`]?\s*\+)/],
  ['subprocess-shell-true', /subprocess\.(?:run|call|Popen)\s*\(.*shell\s*=\s*True/],
  ['os-system-dynamic', /os\.system\s*\(\s*(?:f["']|[^)]*\+)/],
  // The character class is not decoration: spelled literally, this pattern
  // matches its own source text and the scanner reports the rule table.
  ['inner-html', /\.innerHTML\s*=(?!\s*(?:''|""|``)\s*(?:[;)\n]|$))|dangerouslySet[A-Za-z]*HTML/],
  ['pickle-load', /\b(?:pickle|marshal)\.loads?\s*\(/],
  ['yaml-unsafe-load', /yaml\.load\s*\((?![^)]*SafeLoader)/],
]

// The one-line reason a finding prints beside its rule id. A finding names where
// it is and why, never what it found (see findHazards).
const REASONS = {
  'aws-access-key': 'an AWS access key ID',
  'private-key-block': 'a private key block',
  'github-token': 'a GitHub token',
  'slack-token': 'a Slack token',
  'anthropic-key': 'an Anthropic API key',
  'stripe-live-key': 'a live Stripe secret key',
  'openai-style-key': 'an sk- style API key',
  'google-api-key': 'a Google API key',
  'npm-token': 'an npm token',
  'gitlab-token': 'a GitLab token',
  'url-credential': 'a password inside a URL',
  'chitragupta-key': 'a Chitragupta key',
  'hardcoded-credential': 'a quoted literal assigned to a credential name',
  'unquoted-credential': 'an unquoted literal assigned to a credential name',
  eval: 'eval of a runtime string',
  'new-function': 'a function built from a string',
  'shell-concat': 'a shell command built from a string',
  'subprocess-shell-true': 'a subprocess run through the shell',
  'os-system-dynamic': 'os.system with a built string',
  'inner-html': 'raw HTML assignment',
  'pickle-load': 'deserializing untrusted data',
  'yaml-unsafe-load': 'yaml.load without SafeLoader',
  'sql-string-built': 'SQL built from interpolated input',
}
export const reasonOf = (type, rule) => REASONS[rule] ?? (type === 'tls' ? 'TLS certificate verification switched off' : rule)

// A credential-named field copied from the same-named field of another object —
// `apiKey: input.apiKey,`, `password: cfg.password`, `api_key = settings.API_KEY`
// — names a value, it does not hold one. Only `unquoted-credential` can match
// that shape (every other rule needs quotes or a key prefix), and only there is
// it let through, when all of these hold:
//   - the file is code, by extension: in YAML or .env the same text IS the value;
//   - the value is a member expression whose last segment is the field's own
//     name, compared case-insensitively and ignoring `_` and `-`. A bare
//     identifier is never exempt: `password: Secret2024Pass,` is written exactly
//     like one, and so is a literal in a language where a bare word is a value;
//   - no segment looks random (a 16+ character segment mixing letters and
//     digits, or a long high-entropy one).
// Limit: the match is per line, so it cannot tell that a line sits inside a
// multi-line string (a template literal, a Python triple-quoted block, a C#
// verbatim string). Requiring the value to repeat the field's name is what keeps
// that harmless: such a line still holds a name, not a password.
const CODE_FILE_RE = /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kts?|swift|scala|cs|php|dart|lua|exs?|vue|svelte)$/i
const COPIED_RE = /^\s*(password|passwd|secret|api[_-]?key)\s*[:=][ \t]*([\w$?.]+)[,;]?\s*$/i
const entropy = (s) => {
  const counts = new Map()
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1)
  let bits = 0
  for (const n of counts.values()) bits -= (n / s.length) * Math.log2(n / s.length)
  return bits
}
const looksRandom = (seg) => (seg.length >= 16 && /\d/.test(seg) && /[A-Za-z]/.test(seg)) || (seg.length >= 20 && entropy(seg) >= 4)
const fieldKey = (name) => name.toLowerCase().replace(/[_-]/g, '')
export function copiesIdentifier(text, path) {
  if (typeof path !== 'string' || !CODE_FILE_RE.test(path)) return false
  const m = COPIED_RE.exec(text)
  if (!m) return false
  const segments = m[2].split(/\??\./)
  return segments.length > 1 && segments.every((s) => /^[A-Za-z_$][\w$]*$/.test(s)) && fieldKey(segments.at(-1)) === fieldKey(m[1]) && !segments.some(looksRandom)
}

const sqlInjection = (line) =>
  /\b(?:execute|query|raw)\s*\(/i.test(line) &&
  /\b(?:SELECT|INSERT|UPDATE|DELETE)\b/i.test(line) &&
  (/\$\{/.test(line) || /["'`]\s*\+/.test(line) || /f["']/.test(line) || /%\s*\(/.test(line))

// The reviewed-line marker, shared with danger.mjs and leaks.mjs so one form
// means one thing everywhere. Three properties turn it from free text into a
// review:
//   - it must be a comment, not a substring: quoted spans are blanked first, so
//     `echo "omit-allow:"` and `const s = "// omit-allow: nope"` don't count;
//   - it must carry a reason — the docs have always said `omit-allow: <reason>`,
//     and a bare token costs a reviewer nothing;
//   - it must be the trailing comment, so what it covers is what precedes it;
//     a marker buried mid-command (or on an earlier line of a multi-line
//     command) reads as text, not as the documented `append: # omit-allow: …`.
// It is deliberately NOT wired to SECRET_RULES — see findHazards.
const ALLOW_MARKER_RE = /(?:^|[\s;&|])(?:\/\/|#)[ \t]*omit-allow:[ \t]*\S[^\n]*$/

// Some of the sentinels' patterns go quadratic on a word repeated all through a
// command (`git `, `echo `), and a hook that outlives the harness's timeout lets
// the command through. No command an agent means to run is this long, so a longer
// one is blocked as unreadable.
// load-bearing: the bound keeps a hostile command from timing the sentinels out.
export const MAX_COMMAND = 64_000
export const TOO_LONG = `omit blocks this command: it is over ${MAX_COMMAND} characters, too long to check in time. Write long content with the Write tool, then run it.`

// A loop, because a pattern overflows the stack on a long enough span. When nothing
// closes a quote, each later one of its kind is an escaped one inside it, and is not
// closed either: skipping those keeps this linear. A span over several lines leaves a
// line break, so a marker above it does not become the last line's.
function blankQuoted(text) {
  let out = ''
  let kept = 0
  let unclosed = ''
  for (let i = 0; i < text.length; i++) {
    const quote = text[i]
    if ((quote !== '"' && quote !== "'") || unclosed.includes(quote)) continue
    let end = i + 1
    while (end < text.length && text[end] !== quote) end += quote === '"' && text[end] === '\\' ? 2 : 1
    if (end >= text.length) {
      unclosed += quote
      continue
    }
    out += text.slice(kept, i) + (text.slice(i, end).includes('\n') ? '\n' : ' ')
    kept = end + 1
    i = end
  }
  return out + text.slice(kept)
}

export const isAllowSuppressed = (text) => text.includes('omit-allow:') && ALLOW_MARKER_RE.test(blankQuoted(text.trimEnd()))

// UTF-16, read as UTF-8, is ASCII with a NUL beside each letter. Four or more such
// pairs in a row are read as text, with the byte-order mark or the NUL a line
// starts with. Other NULs stay: a compiled file keeps its strings apart with
// single ones, and joining those would spell keys that are not in it.
// A loop, because a pattern overflows the stack on a long enough run.
export function fromUtf16(line) {
  if (!line.includes('\0')) return line
  const lead = /^(?:\ufffd\ufffd)?\0?/.exec(line)[0].length
  let out = ''
  let kept = 0
  for (let i = lead; i < line.length; i++) {
    let end = i
    while (end + 1 < line.length && line[end] !== '\0' && line[end + 1] === '\0') end += 2
    if (end === i) continue
    if (end - i >= 8) {
      out += (i === lead ? '' : line.slice(kept, i)) + line.slice(i, end).replaceAll('\0', '')
      kept = end
    }
    i = end - 1
  }
  return out + line.slice(kept)
}

// Lines are strings (numbered from 1, all in `path`) or located entries
// { path, line, text } from a diff. A finding carries where it is (path:line),
// the rule and a short reason, and no part of the line. A mask would have to
// find every value to hide it, and the rules do not: a line can match only once a
// known placeholder is cut out of it, a PEM body follows its header, a second
// key sits beside one no rule knows. A finding with no text cannot leak any.
// `allow(path, text)` is the reviewed-fixture allowlist (allowlist.mjs): a
// secret it lets through goes to `suppressed` instead, so the caller reports it.
export function findHazards(lines, path = null, { allow = null, suppressed = null } = {}) {
  const findings = []
  lines.forEach((entry, i) => {
    const located = typeof entry !== 'string'
    const text = fromUtf16(located ? entry.text : entry)
    const at = { path: located ? entry.path ?? path : path, line: located ? entry.line ?? i + 1 : i + 1 }
    const hit = (type, rule) => ({ type, rule, path: at.path, line: at.line, reason: reasonOf(type, rule) })
    const bare = text.replace(PLACEHOLDER_RE, '')
    let allowed
    for (const [rule, re] of SECRET_RULES) {
      if (!re.test(bare)) continue
      if (rule === 'unquoted-credential' && copiesIdentifier(text, at.path)) continue
      if (allow && allowed === undefined) allowed = allow(at.path, text)
      if (allowed) suppressed?.push({ ...hit('secret', rule), allowlist: { at: allowed.at, reason: allowed.reason } })
      else findings.push(hit('secret', rule))
    }
    // Secrets are scanned before the marker runs, on purpose: `omit-allow:`
    // restores a reviewed judgement call, and a hardcoded key is not one. A
    // secret's only exception is the reviewed allowlist entry passed in as
    // `allow`, checked in the loop above. Keep this line below that loop.
    if (isAllowSuppressed(text)) return
    for (const [rule, re] of INJECTION_RULES) {
      if (re.test(text)) findings.push(hit('injection', rule))
    }
    if (sqlInjection(text)) findings.push(hit('injection', 'sql-string-built'))
    for (const rule of findTls(text)) findings.push(hit('tls', rule))
  })
  return findings
}
