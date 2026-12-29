// Text that came out of a repository, made safe to print. A file name may hold a
// newline, and a verdict is printed to terminals, CI logs and PR comments: a
// name that starts a line of its own can forge a heading or a `::command::`.

// Control, format and line-separator characters: what can move the cursor, end
// the line, or show text in another order than it is stored.
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu
const NAMED = { '\n': '\\n', '\t': '\\t', '\r': '\\r', '"': '\\"', '\\': '\\\\' }
const escape = (c) => NAMED[c] ?? [...Buffer.from(c, 'utf8')].map((b) => `\\${b.toString(8).padStart(3, '0')}`).join('')

// One line, whatever the text holds.
export const oneLine = (s) => String(s).replace(UNPRINTABLE, escape)

// A path as git prints one: bare when it is plain, C-quoted when it holds one of
// those characters or a quote. Non-ASCII letters stay readable, and so does a
// bare backslash, which is a separator on Windows. A leading `::` is quoted too,
// so that no path opens a line a CI runner reads as a command.
export const showPath = (path) => {
  const s = String(path)
  return s.search(UNPRINTABLE) !== -1 || /"|^::/.test(s) ? `"${s.replace(/["\\]/g, escape).replace(UNPRINTABLE, escape)}"` : s
}
