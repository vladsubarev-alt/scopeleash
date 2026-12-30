import { BUDGET_KEYS } from './lease.js';
import { hasGlobMagic, normalizePattern } from './glob.js';

const CODES = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
};

function paint(enabled, text, ...codes) {
  if (!enabled) return text;
  return `${codes.map((code) => CODES[code]).join('')}${text}${CODES.reset}`;
}

function utc(iso) {
  return `${safeText(iso.slice(0, 10))} ${safeText(iso.slice(11, 16))} UTC`;
}

function unicodeEscape(ch) {
  const code = ch.codePointAt(0);
  if (code <= 0xff) return `\\x${code.toString(16).padStart(2, '0')}`;
  if (code <= 0xffff) return `\\u${code.toString(16).padStart(4, '0')}`;
  return `\\u{${code.toString(16)}}`;
}

// C0/C1 controls, DEL, Unicode format characters (bidi overrides, zero-width
// characters, BOM) and line/paragraph separators must not reach a terminal
// raw: they can move the cursor, rewrite the receipt or disguise a path.
const UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** Quote unsafe characters in human-readable output without touching normal Unicode. */
export function safeText(value) {
  return String(value).replace(UNSAFE_TEXT, unicodeEscape);
}

const UNSAFE_JSON = /[\u007f-\u009f\u2028\u2029\p{Cf}]/gu;

/** Pretty JSON for a terminal: valid and parse-equivalent, but no raw C1/DEL/Cf. */
export function safeJson(value, space = 2) {
  return JSON.stringify(value, null, space).replace(UNSAFE_JSON, (ch) => {
    const code = ch.codePointAt(0);
    if (code <= 0xffff) return `\\u${code.toString(16).padStart(4, '0')}`;
    const offset = code - 0x10000;
    const high = 0xd800 + (offset >> 10);
    const low = 0xdc00 + (offset & 0x3ff);
    return `\\u${high.toString(16)}\\u${low.toString(16)}`;
  });
}

function shortTree(tree) {
  return tree.slice(0, 10);
}

function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

function budgetFlag(key) {
  return `--${key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
}

function shellQuote(value) {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * A changed path can be suggested as an allow rule only if the glob dialect
 * treats it as the same literal path. There is no escape syntax for glob
 * metacharacters, and normalizePattern trims, rewrites backslashes and turns
 * an existing directory into a recursive rule. Keep such paths out of
 * copy-paste commands.
 */
function literalAllowArg(filePath) {
  if (safeText(filePath) !== filePath || hasGlobMagic(filePath)) return null;
  try {
    if (normalizePattern(filePath) !== filePath) return null;
  } catch {
    return null;
  }
  return `--allow=${shellQuote(filePath)}`;
}

function statusLabel(change) {
  switch (change.status) {
    case 'modified':
      return 'modified';
    case 'added':
      return 'added';
    case 'deleted':
      return 'deleted';
    case 'renamed':
      return 'renamed';
    case 'typechange':
      return 'type chg';
    default:
      return change.status;
  }
}

/** Human-readable confirmation after `start`. */
export function formatStart(lease, { color = false } = {}) {
  const lines = [];
  lines.push(`${paint(color, 'ScopeLeash', 'bold', 'cyan')}  ${paint(color, `permit ${safeText(lease.id)}`, 'dim')}  ${paint(color, 'ACTIVE', 'green', 'bold')}`);
  lines.push(`${paint(color, 'Intent', 'dim')}      ${safeText(lease.intent)}`);
  lines.push(`${paint(color, 'Allowed', 'dim')}     ${lease.allow.map(safeText).join('\n            ')}`);
  lines.push(`${paint(color, 'Forbidden', 'dim')}   ${lease.forbid.length > 0 ? lease.forbid.map(safeText).join('\n            ') : paint(color, '(none — only the allow rules apply)', 'dim')}`);
  const b = lease.budget;
  lines.push(
    `${paint(color, 'Budgets', 'dim')}     ${b.maxFiles} files  ·  +${b.maxAdded} / -${b.maxDeleted} lines  ·  ${b.maxNewFiles} new files  ·  ${b.maxNewDeps} new deps`,
  );
  const dirty =
    lease.baselineDirtyCount > 0
      ? `  (${plural(lease.baselineDirtyCount, 'pre-existing change')} included in the baseline)`
      : '';
  lines.push(`${paint(color, 'Baseline', 'dim')}    ${shortTree(lease.baselineTree)}  ${utc(lease.createdAt)}${dirty}`);
  lines.push('');
  lines.push(`Work now. Then run ${paint(color, 'scopeleash check', 'bold')} for a verdict, or ${paint(color, 'scopeleash close', 'bold')} when done.`);
  return lines.join('\n');
}

/** Human-readable receipt after `check`. */
export function formatReport(report, { color = false, footer = null } = {}) {
  const lines = [];
  const pass = report.verdict === 'pass';
  lines.push(`${paint(color, 'ScopeLeash', 'bold', 'cyan')}  ${paint(color, safeText(report.permit.id), 'dim')}  ${paint(color, pass ? 'PASS' : 'FAIL', 'bold', pass ? 'green' : 'red')}`);
  lines.push(`Intent: ${safeText(report.permit.intent)}`);
  lines.push('');

  if (report.changes.length === 0) {
    lines.push(paint(color, 'No files changed since the baseline.', 'dim'));
  } else {
    for (const change of report.changes) {
      const mark = change.inScope ? paint(color, '✓', 'green') : paint(color, '✗', 'red');
      const label = change.oldPath ? `${safeText(change.oldPath)} -> ${safeText(change.path)}` : safeText(change.path);
      const counts = change.binary ? 'binary' : `+${change.added ?? 0} -${change.deleted ?? 0}`;
      lines.push(`  ${mark} ${statusLabel(change).padEnd(9)} ${String(counts).padStart(11)}  ${label}`);
    }
  }
  lines.push('');

  const s = report.stats;
  const summary = [
    plural(s.files, 'file') + ' changed',
    `+${s.added} / -${s.deleted} lines`,
    plural(s.newFiles, 'new file'),
    plural(s.newDependencies, 'new dep', 'new deps'),
  ];
  if (s.binaryFiles > 0) summary.push(plural(s.binaryFiles, 'binary file'));
  lines.push(paint(color, summary.join('  ·  '), 'dim'));
  const budget = report.permit.budget;
  const usage = [
    `${s.files}/${budget.maxFiles} files`,
    `+${s.added}/${budget.maxAdded} -${s.deleted}/${budget.maxDeleted} lines`,
    `${s.newFiles}/${budget.maxNewFiles} new files`,
    `${s.newDependencies}/${budget.maxNewDeps} new deps`,
  ];
  lines.push(paint(color, `Budget usage: ${usage.join('  ·  ')}`, 'dim'));

  if (report.newDependencies.length > 0) {
    lines.push('');
    lines.push(paint(color, 'NEW DEPENDENCIES', 'bold'));
    for (const dep of report.newDependencies) {
      lines.push(`  • ${safeText(dep.name)}${safeText(dep.spec)}  (${safeText(dep.section)})  via ${safeText(dep.manifest)}`);
    }
  }

  if (report.scopeViolations.length > 0) {
    lines.push('');
    lines.push(paint(color, `SCOPE LEAKS (${report.scopeViolations.length})`, 'red', 'bold'));
    for (const v of report.scopeViolations) {
      let where;
      if (v.role === 'rename-source') where = `${safeText(v.path)} (renamed to ${safeText(v.relatedPath)}; source)`;
      else if (v.role === 'rename-destination') where = `${safeText(v.oldPath)} -> ${safeText(v.path)} (destination)`;
      else where = safeText(v.path);
      let why;
      if (v.reason === 'forbidden') why = `matches the forbidden rule "${safeText(v.rule)}"`;
      else why = 'no --allow rule covers this path';
      lines.push(`  ${paint(color, '✗', 'red')} ${where} — ${why}`);
    }
  }

  if (report.budgetViolations.length > 0) {
    lines.push('');
    lines.push(paint(color, `BUDGET EXCEEDED (${report.budgetViolations.length})`, 'red', 'bold'));
    for (const b of report.budgetViolations) {
      let detail = '';
      if (b.metric === 'maxNewDeps' && report.newDependencies.length > 0) {
        detail = ` (${report.newDependencies.map((d) => `${safeText(d.name)}${safeText(d.spec)}`).join(', ')})`;
      }
      lines.push(`  ${paint(color, '✗', 'red')} ${b.label}: ${b.actual} > ${b.limit}${detail}`);
    }
  }

  if (report.unverified.length > 0) {
    lines.push('');
    lines.push(paint(color, `CANNOT VERIFY (${report.unverified.length})`, 'yellow', 'bold'));
    for (const issue of report.unverified) {
      lines.push(`  ${paint(color, '!', 'yellow')} ${safeText(issue)}`);
    }
  }

  if (pass) {
    lines.push('');
    lines.push(
      paint(
        color,
        s.files === 0
          ? 'Verdict: PASS — no changes since the baseline; nothing to verify yet.'
          : 'Verdict: PASS — every change is inside the permit.',
        'green',
        'bold',
      ),
    );
  } else {
    const leaks = report.scopeViolations.length;
    const over = report.budgetViolations.length;
    const unverified = report.unverified.length;
    const counts = [
      leaks > 0 ? plural(leaks, 'scope leak') : null,
      over > 0 ? plural(over, 'budget breach', 'budget breaches') : null,
      unverified > 0 ? plural(unverified, 'unverified item') : null,
    ].filter(Boolean);
    lines.push('');
    lines.push(paint(color, `Verdict: FAIL — ${counts.join(', ')}.`, 'red', 'bold'));
    lines.push(...remedyLines(report, color));
  }
  if (report.permit.amendmentCount > 0) {
    lines.push(paint(color, `  ${plural(report.permit.amendmentCount, 'amendment')} on record (see scopeleash status).`, 'yellow'));
  }
  if (footer) {
    lines.push('');
    lines.push(footer);
  }
  return lines.join('\n');
}

/**
 * Next steps that match the violation kind. Only changes that `widen` can
 * actually accept are turned into a widen command: forbid rules always win,
 * and unverified manifests need a fix rather than a larger budget.
 */
function remedyLines(report, color) {
  const forbidden = report.scopeViolations.filter((v) => v.reason === 'forbidden');
  const outsideAllow = [...new Set(report.scopeViolations.filter((v) => v.reason === 'outside-allow').map((v) => v.path))];
  const literalArgs = [];
  const literalOnlyPaths = [];
  for (const changedPath of outsideAllow) {
    const arg = literalAllowArg(changedPath);
    if (arg) literalArgs.push(arg);
    else literalOnlyPaths.push(changedPath);
  }
  const budgets = report.budgetViolations;
  const unverified = report.unverified.length > 0;
  const blocked = forbidden.length > 0 || unverified;
  const widenable = outsideAllow.length > 0 || budgets.length > 0;
  const lines = [];

  if (forbidden.length > 0) {
    lines.push(paint(color, '  Forbidden paths cannot be widened: revert those changes.', 'dim'));
  }
  if (unverified) {
    lines.push(paint(color, '  Fix the flagged dependency manifest(s) before checking again.', 'dim'));
  }
  if (literalOnlyPaths.length > 0) {
    lines.push(paint(color, '  These paths cannot be named literally in an --allow rule (glob syntax, backslashes, control or edge whitespace):', 'dim'));
    for (const changedPath of literalOnlyPaths) lines.push(`    ${JSON.stringify(safeText(changedPath))}`);
    lines.push(paint(color, '  Revert them, or widen manually with a deliberate glob that covers them.', 'dim'));
  }
  if (blocked) {
    lines.push(paint(color, '  Widen cannot remove a forbid rule or resolve an unverified manifest.', 'dim'));
    lines.push(paint(color, '  If the changes are intentional or cannot be verified, record an abandonment:', 'dim'));
    lines.push('    scopeleash close --abandon --note "<why>"');
  }
  if (widenable && !blocked) {
    if (literalOnlyPaths.length === 0) {
      lines.push(paint(color, '  Widen the permit with a recorded reason:', 'dim'));
      const args = ['scopeleash widen --reason "<why>"', ...literalArgs];
      for (const breach of budgets) args.push(`${budgetFlag(breach.metric)} ${breach.actual}`);
      lines.push(`    ${args.join(' ')}`);
    } else if (budgets.length > 0) {
      lines.push(paint(color, '  Breached budgets still need explicit --max-... values in that manual widen command.', 'dim'));
    }
  } else if (widenable && blocked) {
    lines.push(paint(color, '  Resolve the items above, then run scopeleash check again for any remaining items that can be widened.', 'dim'));
  }
  return lines;
}

/** Human-readable confirmation after `widen`. */
export function formatWiden(amendment, { color = false } = {}) {
  const lines = [];
  lines.push(paint(color, 'Permit widened', 'yellow', 'bold'));
  lines.push(`Reason: ${safeText(amendment.reason)}`);
  for (const pattern of amendment.addedAllow) lines.push(`  + allow  ${safeText(pattern)}`);
  for (const [key, change] of Object.entries(amendment.raised)) {
    lines.push(`  + ${key}  ${change.from} -> ${change.to}`);
  }
  lines.push(paint(color, 'Recorded in .scopeleash/ledger.jsonl.', 'dim'));
  lines.push('');
  lines.push('Next: run scopeleash check for a verdict, or scopeleash close when done.');
  return lines.join('\n');
}

/** Human-readable summary for `status`. */
export function formatStatus(lease, { color = false } = {}) {
  const lines = [formatStart(lease, { color })];
  if ((lease.amendments ?? []).length > 0) {
    lines.push('');
    lines.push(paint(color, `AMENDMENTS (${lease.amendments.length})`, 'yellow', 'bold'));
    lease.amendments.forEach((amendment, index) => {
      lines.push(`  ${index + 1}. ${utc(amendment.at)} — "${safeText(amendment.reason)}"`);
      if (amendment.addedAllow.length > 0) lines.push(`     + allow ${amendment.addedAllow.map(safeText).join(', ')}`);
      for (const [key, change] of Object.entries(amendment.raised)) {
        lines.push(`     + ${key} ${change.from} -> ${change.to}`);
      }
    });
  }
  return lines.join('\n');
}

/** JSON summary for `status --json`. */
export function statusSummary(lease) {
  return {
    active: true,
    id: lease.id,
    intent: lease.intent,
    createdAt: lease.createdAt,
    allow: lease.allow,
    forbid: lease.forbid,
    budget: lease.budget,
    baselineTree: lease.baselineTree,
    baselineDirtyCount: lease.baselineDirtyCount,
    amendments: lease.amendments,
  };
}

/** Labels for budget flags, shared by CLI help. */
export const BUDGET_FLAG_NAMES = BUDGET_KEYS.map((key) => `--${key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`);
