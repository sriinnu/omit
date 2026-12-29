// The one definition of "does this change fail the gate", and the verdict object
// CI recomputes where the agent cannot write. `omit gate`, `omit gate --range` and
// `omit audit --fail-on gate` all decide here, so they cannot drift apart.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ALLOWLIST } from './allowlist.mjs'
import { LEDGER } from './receipts.mjs'
import { oneLine } from './show.mjs'

// Every file whose contents decide a verdict: the patterns, the parsers, the git
// plumbing the diff is read through, the receipt and lint checks, the mode rules
// and this file. Named one by one: a glob would let an unrelated file change the
// hash, and a new rule file added to the verdict path has to be listed to count.
export const RULE_FILES = ['allowlist', 'change', 'deps', 'exec', 'git', 'hazards', 'lint', 'mode', 'receipts', 'tls', 'verdict'].map((n) => `${n}.mjs`)

// Line endings are normalized so a CRLF checkout hashes like an LF one.
export function rulesHash() {
  const h = createHash('sha256')
  for (const f of RULE_FILES) h.update(`${f}\0${readFileSync(join(fileURLToPath(import.meta.url), '..', f), 'utf8').replace(/\r\n/g, '\n')}\0`)
  return h.digest('hex')
}

// Safety blocks in every repo and every mode; editorial objections only where
// `editorial` says the repo adopted omit, and margin reports them without blocking.
// load-bearing: this is the only place a verdict turns into pass or fail.
export function decide(r, { mode, editorial, scope = 'staged' }) {
  const safety = []
  const of = (type, incoming) => r.hazards.filter((h) => h.type === type && Boolean(h.incoming) === incoming)
  const secrets = of('secret', false)
  // Restaging changes what a commit will hold. It cannot reach a commit already made.
  // An audit counts both what is committed and what is not.
  const rewrite = 'rewrite the commits that hold it: a later removal leaves it in the history'
  const remedy = scope === 'staged' ? 'restage' : scope === 'in this change' ? `take it out; if it is already committed, ${rewrite}` : rewrite
  if (secrets.length) safety.push(`${secrets.length} secret(s) ${scope}. Move to env/secrets manager, rotate if real, ${remedy}.`)
  if (of('tls', false).length) {
    safety.push(`TLS-verification bypass ${scope}. Point TLS at the CA bundle instead of switching verification off, or mark a reviewed line with omit-allow: <reason>.`)
  }
  // A merge's incoming commits. Pushing that branch would make this block go away,
  // because its commits would then be on a remote, and it would publish the secret.
  const arriving = [...of('secret', true), ...of('tls', true)]
  if (arriving.length) {
    const commits = [...new Set(arriving.map((h) => h.commit.slice(0, 12)))]
    const kinds = [of('secret', true).length && `${of('secret', true).length} secret(s)`, of('tls', true).length && 'TLS-verification bypass'].filter(Boolean).join(' and ')
    safety.push(
      `${kinds} in ${commits.length} incoming commit(s) this merge brings in: ${commits.slice(0, 10).join(', ')}${commits.length > 10 ? ', …' : ''}. Nothing you restage here can change them, and pushing that branch would publish them.\n` +
        `Rewrite those commits on their own branch and rotate any real key, then merge again. For a reviewed fixture, first commit an ${ALLOWLIST} entry here for its path and line.`
    )
  }
  const objections = []
  if (editorial) {
    if (r.receiptFailures.length) {
      objections.push(
        `${r.receiptFailures.length} receipt(s) in ${LEDGER} did not survive their own check — a refuted claim is a fabricated citation:\n` +
          r.receiptFailures.map((f) => `  line ${f.at} (${f.claim ?? 'no claim'}): ${f.checks.filter((c) => c.ok === false).map((c) => c.detail).join('; ')}`).join('\n') +
          `\nFix the receipt or the code it cites, then re-run.`
      )
    }
    if (r.uncitedDeps.length) {
      objections.push(
        `new dep(s) without a verified receipt: ${r.uncitedDeps.map((d) => oneLine(d.dep)).join(', ')}.` +
          (r.ledgerInChange
            ? ''
            : `\n   ${LEDGER} is not part of this commit — receipts are read from the index, so a ledger that is not being committed cites nothing.`) +
          `\nAdd one line to ${LEDGER} naming the dep and the omission you tried (each entry is re-checked, and must NOT hold):\n` +
          // The printed line has to be a receipt that verifies: a template whose
          // shape the checker rejects leaves an agent that followed it verbatim
          // blocked on its own instructions. `absent` names a symbol the checker
          // searches the whole tracked tree for, and the claim survives only if the
          // search comes back empty — so replace it with the symbol you actually
          // looked for.
          `  {"claim":"new-dep","rung":7,"dep":${JSON.stringify(r.uncitedDeps[0].dep)},"tried":[{"rung":2,"absent":"<symbol you searched for>"}]}\n` +
          `Run \`omit verify\` to check it before committing.`
      )
    }
    if (r.hazards.some((h) => h.type === 'injection')) {
      objections.push(`injection-prone lines ${scope}. Parameterize, use safe APIs, or mark reviewed lines with omit-allow: <reason>.`)
    }
    const lintFails = (r.lint ?? []).filter((l) => !l.ok)
    if (lintFails.length) objections.push(`the repo's own linter is failing on ${scope} files.\n${lintFails.map((l) => `[${l.linter}]\n${l.output}`).join('\n')}`)
  }
  return { ok: safety.length === 0 && (objections.length === 0 || mode === 'margin'), safety, objections }
}

// What the verdict names, as plain rows: where (path:line) and which rule, no
// line text (a secret must not be echoed into a log) and nothing that varies
// between machines.
export function findingsOf(r, editorial) {
  const rows = r.hazards.filter((h) => editorial || h.type !== 'injection').map((h) => ({ kind: 'hazard', type: h.type, rule: h.rule, path: h.path ?? null, line: h.line ?? null, commit: h.commit ?? null }))
  if (editorial) {
    for (const f of r.receiptFailures) rows.push({ kind: 'receipt', rule: 'refuted', detail: `line ${f.at}` })
    for (const d of r.uncitedDeps) rows.push({ kind: 'dep', rule: 'uncited', detail: d.dep })
    for (const l of r.lint ?? []) if (!l.ok) rows.push({ kind: 'lint', rule: l.linter })
  }
  return rows.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1))
}

// Same inputs, byte-identical output: keys sorted at every depth, and the object
// carries no timestamp and no absolute path. `exec: false` marks a verdict made
// without running receipts or lint, so two runs are only comparable like for like.
export const canonical = (v) =>
  JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x), 2)

export const verdictOf = ({ version, base, head, adopted, mode, exec, r, editorial }, decision) => ({
  omitVersion: version,
  rulesHash: rulesHash(),
  base,
  head,
  adopted,
  mode,
  exec,
  ok: decision.ok,
  findings: findingsOf(r, editorial),
  // Secrets the committed .omit-allowlist let through: reported, never silent.
  allowlisted: (r.allowlisted ?? [])
    .map((s) => ({ path: s.path, line: s.line, rule: s.rule, entry: s.allowlist.at, commit: s.commit ?? null }))
    .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)),
  // The other parents of a merge being committed, and how many of the commits it
  // brings in were scanned. null for any other commit, and for a range.
  merge: r.merge ?? null,
})
