import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { allowFor, parseAllowlist } from '../lib/allowlist.mjs'
import { findHazards, KNOWN_PLACEHOLDER_SECRETS, SECRET_RULES } from '../lib/hazards.mjs'

const secretRules = (lines) => findHazards(lines).filter((f) => f.type === 'secret').map((f) => f.rule)
const injectionRules = (lines) => findHazards(lines).filter((f) => f.type === 'injection').map((f) => f.rule)

// Key-shaped fixtures are assembled from fragments at runtime. Secrets have no
// override (see the no-override test below), so a literal `AKIA…`/`ghp_…`
// written into this file would — correctly — be flagged by hazard-sentinel and
// block the repo's own commits: it scans the added lines of every file, this
// one included. The suite obeys the rule it tests instead of being exempted
// from it. Every assembled value still matches its rule; only the file text
// stops containing a key-shaped string.
const aws = 'AKIA' + 'ABCDEFGHIJKLMNOP'
const privateKey = '-----BEGIN ' + 'RSA PRIVATE KEY-----'
const github = 'ghp_' + 'abcdefghijklmnopqrstuvwxyz0123456789'
const slack = 'xoxb-' + '1234567890-abcdefghij'
const anthropic = 'sk-ant-' + 'api03-abcdefghijklmnopqrstuvwxyz'
const stripe = 'sk_live_' + 'abcdefghijklmnopqrstuv'
const openai = 'sk-' + 'abcdefghijklmnopqrstuvwxyz0123456789'
const google = 'AIza' + 'SyA' + 'b'.repeat(32)
const chitragupta = 'chg_' + 'abcdefghijklmnopqrstuvwx'
const credential = 'api_key: "' + 'abcdefghijklmnopqrstuvwx' + '"'

test('SECRET_RULES catches known key prefixes', () => {
  assert.ok(secretRules([`const k = "${aws}"`]).includes('aws-access-key'))
  assert.ok(secretRules([privateKey]).includes('private-key-block'))
  assert.ok(secretRules([`token = "${github}"`]).includes('github-token'))
  assert.ok(secretRules([`const t = "${slack}"`]).includes('slack-token'))
  assert.ok(secretRules([`key = "${anthropic}"`]).includes('anthropic-key'))
  assert.ok(secretRules([`const k = "${stripe}"`]).includes('stripe-live-key'))
  assert.ok(secretRules([`const k = "${google}"`]).includes('google-api-key'))
  assert.ok(secretRules([`const k = "${chitragupta}"`]).includes('chitragupta-key'))
})

test('chitragupta-key does not false-positive on unrelated strings', () => {
  assert.deepEqual(secretRules(['const msg = "not a secret at all"']), [])
  assert.deepEqual(secretRules(['const chg = "short"']), [])
})

test('hardcoded-credential catches quoted literal assignments, not variable refs', () => {
  assert.ok(secretRules([credential]).includes('hardcoded-credential'))
  assert.deepEqual(secretRules(['api_key: $API_KEY']), [])
  assert.deepEqual(secretRules(['const apiKey = process.env.API_KEY']), [])
})

test('injection patterns are caught', () => {
  assert.ok(injectionRules(['eval(userInput)']).includes('eval')) // omit-allow: test fixture, not real code
  assert.ok(injectionRules(['dangerouslySetInnerHTML={{__html: x}}']).includes('inner-html')) // omit-allow: test fixture, not real code
  assert.ok(injectionRules(['pickle.loads(data)']).includes('pickle-load')) // omit-allow: test fixture, not real code
  assert.ok(injectionRules(['yaml.load(raw)']).includes('yaml-unsafe-load')) // omit-allow: test fixture, not real code
  assert.deepEqual(injectionRules(['yaml.load(raw, Loader=yaml.SafeLoader)']), [])
})

test('sql-string-built fires only when built from untrusted interpolation', () => {
  assert.ok(
    findHazards(['db.execute(`SELECT * FROM users WHERE id = ${id}`)']).some((f) => f.rule === 'sql-string-built'), // omit-allow: test fixture, not real code
  )
  assert.deepEqual(
    findHazards(['db.execute("SELECT * FROM users WHERE id = ?", [id])']).filter((f) => f.rule === 'sql-string-built'),
    [],
  )
})

// A secret is not a style call, so there is nothing here for a reviewer to
// approve: the marker has to stay powerless over SECRET_RULES for the README's
// "Secrets have no override" to be a description of the code.
test('a secret is never suppressible, marker or not', () => {
  const lines = [
    `const k = "${aws}" // omit-allow:`,
    `const k = "${aws}" // omit-allow: reviewed with the user, it is a fixture`,
    `const k = "${aws}" # omit-allow: reviewed with the user, it is a fixture`,
    `const k = "${aws}" // the reviewer was sure`,
  ]
  for (const line of lines) {
    assert.ok(secretRules([line]).includes('aws-access-key'), `omit-allow: silenced a secret: ${line}`)
  }
})

test('injection findings are suppressed only by a trailing comment carrying a reason', () => {
  assert.deepEqual(findHazards(['eval(userInput) // omit-allow: reviewed with the user, input is a fixed map']), []) // omit-allow: test fixture, not real code
  // a bare token, a token in a string literal, and a token in ordinary text are
  // not reviews — the docs have always said `omit-allow: <reason>`
  assert.ok(injectionRules(['eval(userInput) // omit-allow:']).includes('eval')) // omit-allow: test fixture, not real code
  assert.ok(injectionRules(['eval(userInput) // omit-allow:   ']).includes('eval')) // omit-allow: test fixture, not real code
  assert.ok(injectionRules(['eval(userInput); const note = "// omit-allow: not a comment"']).includes('eval')) // omit-allow: test fixture, not real code
  assert.ok(injectionRules(['eval(userInput) && echo omit-allow: x']).includes('eval')) // omit-allow: test fixture, not real code
})

test('every SECRET_RULES entry actually matches a real sample of its own shape', () => {
  // Each rule's regex is tested against a sample of the value it's supposed
  // to catch — a typo'd regex that never matches anything real would fail
  // here (unlike `re instanceof RegExp`, which is true for any regex literal
  // regardless of whether it matches its own intended shape).
  const samples = {
    'aws-access-key': aws,
    'private-key-block': privateKey,
    'github-token': github,
    'slack-token': slack,
    'anthropic-key': anthropic,
    'stripe-live-key': stripe,
    'openai-style-key': openai,
    'google-api-key': google,
    'chitragupta-key': chitragupta,
    'hardcoded-credential': credential,
    'unquoted-credential': 'password: hunter2hunter2hunter2',
    'npm-token': 'npm_' + 'a1'.repeat(18),
    'gitlab-token': 'glpat-' + 'a1'.repeat(10),
    'url-credential': 'postgres://app:' + 'p4ss' + '@db.internal/app',
  }
  assert.deepEqual(
    Object.keys(samples).sort(),
    SECRET_RULES.map(([rule]) => rule).sort(),
    'a rule was added to SECRET_RULES without a sample here (or vice versa) — this test would otherwise silently stop covering it',
  )
  for (const [rule, re] of SECRET_RULES) {
    assert.ok(re.test(samples[rule]), `${rule} does not match its own intended sample: ${samples[rule]}`)
  }
})

// ---------- where a finding is, and what it may show ----------

// A finding is { type, rule, path, line, reason }: no part of its line.
const FIELDS = ['line', 'path', 'reason', 'rule', 'type']
const shows = (findings, ...values) => values.filter((v) => JSON.stringify(findings).includes(v))

test('a finding names its file, line, rule and a reason, and none of its line', () => {
  const [f] = findHazards(['', `token = "${github}"`], 'src/x.js').filter((h) => h.rule === 'github-token')
  assert.deepEqual(Object.keys(f).sort(), FIELDS)
  assert.deepEqual([f.path, f.line, f.reason], ['src/x.js', 2, 'a GitHub token'])
  // Located entries keep their own path and post-image line.
  const [g] = findHazards([{ path: 'a.py', line: 40, text: `k = "${aws}"` }])
  assert.deepEqual([g.path, g.line, g.rule], ['a.py', 40, 'aws-access-key'])
  assert.deepEqual(shows([f, g], github, aws), [])
})

test('a value no rule matches on its own is not shown either', () => {
  // The URL's password reads as one only once the documented AWS placeholder in
  // its middle is cut out; the text that matched is not the text on the line.
  const [placeholder] = [...KNOWN_PLACEHOLDER_SECRETS].filter((k) => k.includes('/'))
  const url = findHazards([`const u = "x://u:abc.${placeholder}.def@host"`], 'u.js')
  assert.deepEqual(url.map((f) => f.rule), ['url-credential'])
  assert.deepEqual(shows(url, 'abc.', '.def@'), [])
  // A one-line PEM: the rule knows the header, not the body after it.
  const pem = findHazards([`const pem = "${privateKey}\\nFAKEBODYFAKEBODY\\n-----END RSA PRIVATE KEY-----"`], 'k.js')
  assert.deepEqual(pem.map((f) => f.rule), ['private-key-block'])
  assert.deepEqual(shows(pem, 'FAKEBODY'), [])
  // A key pair: the access key ID has a rule, the secret beside it has none.
  const pairSecret = 'fake'.repeat(10) // low-entropy stand-in for the 40-character secret
  const pair = findHazards([`AWS_ACCESS_KEY_ID=${aws} AWS_SECRET_ACCESS_KEY=${pairSecret}`], 'env.sh')
  assert.ok(pair.some((f) => f.rule === 'aws-access-key'))
  assert.deepEqual(shows(pair, aws, pairSecret), [])
})

test('a line with several secrets and an injection shows none of them', () => {
  const findings = findHazards([`eval(run("${openai}", "${slack}"))`], 'x.js') // omit-allow: test fixture, not real code
  assert.ok(findings.some((f) => f.type === 'injection'))
  for (const f of findings) assert.deepEqual(Object.keys(f).sort(), FIELDS)
  assert.deepEqual(shows(findings, openai, slack), [])
})

// ---------- a field copied from the same-named field of another object ----------

const copied = (line, path = 'src/client.ts') => findHazards([line], path).filter((f) => f.type === 'secret').map((f) => f.rule)

test('a credential field copied from the same-named field of another object is not a secret in code', () => {
  for (const line of ['  apiKey: input.apiKey,', 'password: cfg.password,', '\t\tapiKey: input?.apiKey', 'secret = this.secret;', 'api_key: this.props.apiKey', 'apiKey = opts.api_key;']) {
    assert.deepEqual(copied(line), [], line)
  }
  assert.deepEqual(copied('api_key = settings.API_KEY', 'app/settings.py'), [])
  assert.deepEqual(copied('token = opts.token'), [])
})

test('real literals are still flagged beside or in place of a copied field', () => {
  assert.deepEqual(copied(`apiKey: "${openai}",`), ['openai-style-key', 'hardcoded-credential'])
  assert.ok(copied(`apiKey: input.apiKey, token: "${github}"`).includes('github-token'))
  // A bare identifier is never exempt: a literal is written the same way.
  // That holds even for a bare word that reads as the field's own name.
  for (const line of ['password: Pass_word____,', 'apiKey: someLongIdentifierValue', 'apiKey: apiKeyFromCaller,', 'apiKey: OPENAI_API_KEY,', 'password: QmZpLrTvWnYsUeKaJdHgFx,', 'secret: correcthorsebattery,', 'api_key = abcdefghijklmnopqrs;']) {
    assert.deepEqual(copied(line), ['unquoted-credential'], line)
  }
  // A dotted value counts only when its last segment is the field's own name,
  // and no segment may look like a token.
  for (const line of ['apiKey: cfg.k9X2mQ7pL4rT8vW1,', 'password: Fake0Pass1Word2.Fake3Pass4Word5,', 'password: cfg.passwordValue,', 'password: k9X2mQ7pL4rT8vW1q.password,', 'password: 1hunter2.password,', 'password: hunter2??.password,']) {
    assert.deepEqual(copied(line), ['unquoted-credential'], line)
  }
  // The known edge of that rule: words with digits, then the field's own name.
  assert.deepEqual(copied('password: Hunter2Hunter2.password,'), [])
  // Outside code the same text is the value itself.
  assert.deepEqual(copied('api_key: input.apiKey', 'config.yml'), ['unquoted-credential'])
  assert.deepEqual(copied('API_KEY=input.apiKey', '.env'), ['unquoted-credential'])
  // With no path (a shell command's text) nothing is exempt.
  assert.deepEqual(findHazards(['apiKey: input.apiKey,']).map((f) => f.rule), ['unquoted-credential'])
})

test('a literal in code is flagged wherever the language puts it, multi-line strings included', () => {
  // Each line as it sits inside a multi-line string or in a file type whose bare
  // words are values: the reviews' bypasses of the first, looser exemption.
  for (const [line, path] of [
    ['Password=FakePwdValue12;', 'src/Db.cs'], // C# verbatim connection string
    ['password=FakePwdValue12;', 'src/conn.js'], // JS template literal
    ['password: fake.pass.wordvalue', 'db/seed.py'], // Python triple-quoted block
    ['password: hunter2hunter2;', 'deploy/values.yaml.ts'],
    ['  password: Secret2024Pass,', 'config/runtime.exs'], // an Elixir alias atom is a value
    ['password: Summer2024.Winter;', 'web/deploy.php'], // text outside <?php is emitted as is
    ['password: hunter2hunter2;', 'src/App.vue'],
    ['password: hunter2hunter2;', 'src/Page.svelte'],
    ['password: Fake0Pass1Word2.Fake3Pass4Word5,', 'lib/conn.ex'],
  ]) {
    assert.deepEqual(copied(line, path), ['unquoted-credential'], `${path}: ${line}`)
  }
})

// A file as omit gets it: its bytes read as UTF-8, whatever they were.
const utf16 = (text, swap) => {
  const bytes = Buffer.from(text, 'utf16le')
  return (swap ? bytes.swap16() : bytes).toString('utf8').split('\n')
}

test('a UTF-16 file is matched like any other, and allowlisted by the line as people read it', () => {
  for (const swap of [false, true]) {
    const lines = utf16(`\ufeffpassword: hunter2hunter2x\r\nconst k = "${aws}"\r\npassword: hunter2hunter2x\r\n# తెలుగు ${aws}`, swap)
    assert.deepEqual(findHazards(lines).map((f) => [f.line, f.rule]), [[1, 'unquoted-credential'], [2, 'aws-access-key'], [3, 'unquoted-credential'], [4, 'aws-access-key']])
    const hash = createHash('sha256').update(`const k = "${aws}"`).digest('hex')
    const suppressed = []
    const left = findHazards(lines, 'a.ps1', { allow: allowFor(parseAllowlist(`a.ps1|${hash}|a fixture`)), suppressed })
    assert.deepEqual([left.map((f) => f.line), suppressed.map((f) => f.line)], [[1, 3, 4], [2]])
  }
})

test('the strings of a compiled file are not joined into a key that is not there', () => {
  // FFmpeg's table of RIFF tags, a table of function names, and a translation file.
  assert.deepEqual(findHazards(['AK\0IART\0ICMT\0ICOP\0ICRD\0IGNR\0INAM\0IPRD', 'configchg_init\0_ares_event_thread_wake', 'ch\0g_socket_get_credentials_unsupported']), [])
  assert.deepEqual(findHazards(['A\0K\0I\0' + aws.slice(3)]), []) // three pairs are not a run
  // What is there is found, beside NULs and as UTF-16 between other bytes.
  assert.deepEqual(findHazards([`\0\0x\0${aws}\0y`]).map((f) => f.rule), ['aws-access-key'])
  assert.deepEqual(findHazards([`ELF\0\x01${utf16(aws)[0]}\0\0tail`]).map((f) => f.rule), ['aws-access-key'])
  assert.deepEqual(findHazards([`${utf16('ProductName')[0]}\x01${aws}\x02${utf16('FileVersion')[0]}`]).map((f) => f.rule), ['aws-access-key'])
  assert.deepEqual(injectionRules([utf16('ev' + 'al(')[0]]), ['eval']) // five letters are a run
})

test('a marker counts outside quotes only, wherever the quotes end', () => {
  const left = (tail) => injectionRules([`ev${'al'}(userInput); ${tail}`])
  for (const tail of ['a("\\\\") // omit-allow: seen', "a('\\') // omit-allow: seen", '"it\'s" // omit-allow: seen', "it's // omit-allow: seen", 'say "hi // omit-allow: seen', 'x+"y"// omit-allow: seen']) assert.deepEqual(left(tail), [], tail)
  for (const tail of ['a("\\" // omit-allow: no")', "a(' // omit-allow: no')", 'a("\\\n // omit-allow: no")', 'it\'s a(" // omit-allow: no")', "a('\\', ' // omit-allow: no')"]) assert.deepEqual(left(tail), ['eval'], tail)
})

test('a marker on an earlier line does not cover what follows, quotes or not', () => {
  const run = 'ev' + 'al(userInput)'
  for (const text of [`x # omit-allow: ok\n${run}`, `x # omit-allow: ok "\n${run} #"`, `x # omit-allow: ok "\\\n${run} #"`, `x # omit-allow: ok '\n${run} #'`]) assert.deepEqual(injectionRules([text]), ['eval'], text)
  for (const text of [`${run} "two\nlines" # omit-allow: seen`, `${run} # omit-allow: the "old" way`]) assert.deepEqual(injectionRules([text]), [], text)
})

test('no secret rule has an open-ended count', () => {
  for (const [rule, re] of SECRET_RULES) assert.doesNotMatch(re.source, /\{\d+,\}/, rule)
})

test('a very long line is scanned, and in reasonable time', () => {
  // First, so that a slow pattern fails here and does not hang on the lines below:
  // one token full of word boundaries took a second per 60 KB.
  const start = performance.now()
  assert.deepEqual(findHazards(['a.'.repeat(200_000)]), [])
  assert.deepEqual(findHazards([`"${'\\"'.repeat(200_000)} // omit-allow: seen`]), [])
  assert.ok(performance.now() - start < 2000)
  assert.deepEqual(secretRules(['see git+ssh:/' + '/user:hunter2hunter2@host.example/x']), ['url-credential'])
  const long = 'a'.repeat(20_000_000)
  assert.deepEqual(injectionRules([`x("${long}"); ev${'al'}(s)`]), ['eval'])
  assert.deepEqual(secretRules([utf16(long + aws)[0]]), ['aws-access-key'])
  assert.deepEqual(secretRules([`password: ${long}`]), ['unquoted-credential'])
  assert.deepEqual(secretRules([`password: "${long}"`]), ['hardcoded-credential'])
  assert.deepEqual(findHazards([`password: cfg${'.a'.repeat(10_000_000)}.password`], 'a.js'), [])
  for (const body of [long, '\\n'.repeat(10_000_000)]) assert.deepEqual(findHazards([`ev${'al'}(s("${body}")) // omit-allow: seen`]), [])
})
