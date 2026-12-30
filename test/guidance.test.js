import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { formatStart, formatStatus, formatWiden, safeJson } from '../src/report.js';
import { CLI, append, baseFiles, cli, makeRepo, startPermit, write } from './helpers.js';

function widenLine(stdout) {
  return stdout.split('\n').map((line) => line.trim()).find((line) => line.startsWith('scopeleash widen'));
}

test('check shows budget usage and does not present an empty PASS as completed work', (t) => {
  const repo = makeRepo(t, baseFiles());
  startPermit(repo);

  const empty = cli(repo, ['check']);
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /Budget usage: 0\/6 files  ·  \+0\/200 -0\/120 lines  ·  0\/2 new files  ·  0\/0 new deps/);
  assert.match(empty.stdout, /no changes since the baseline; nothing to verify yet/);
  assert.doesNotMatch(empty.stdout, /every change is inside the permit/);

  append(repo, 'src/discount.js', '// reviewed edit\n');
  const edited = cli(repo, ['check']);
  assert.equal(edited.status, 0, edited.stderr);
  assert.match(edited.stdout, /Budget usage: 1\/6 files  ·  \+1\/200 -0\/120 lines  ·  0\/2 new files  ·  0\/0 new deps/);
  assert.match(edited.stdout, /every change is inside the permit/);
});

test('FAIL guidance gives a concrete widen command for leaks and budget breaches', (t) => {
  const repo = makeRepo(t, baseFiles());
  const started = cli(repo, [
    'start',
    'Review the module and its README together',
    '--allow',
    'src/discount.js',
    '--max-files',
    '1',
    '--max-added',
    '2',
  ]);
  assert.equal(started.status, 0, started.stderr);
  append(repo, 'src/discount.js', '// 1\n// 2\n// 3\n');
  append(repo, 'README.md', 'Reviewed together.\n');

  const checked = cli(repo, ['check']);
  assert.equal(checked.status, 1);
  assert.match(checked.stdout, /SCOPE LEAKS \(1\)/);
  assert.match(checked.stdout, /BUDGET EXCEEDED \(2\)/);
  assert.equal(
    widenLine(checked.stdout),
    "scopeleash widen --reason \"<why>\" --allow='README.md' --max-files 2 --max-added 4",
  );
  assert.doesNotMatch(checked.stdout, /--allow "<path>"/);

  // The proposed command (with a real reason and no other edits) is sufficient.
  const widened = cli(repo, [
    'widen',
    '--reason', 'the README note and extra validation lines belong to this review',
    '--allow', 'README.md',
    '--max-files', '2',
    '--max-added', '4',
  ]);
  assert.equal(widened.status, 0, widened.stderr);
  assert.match(widened.stdout, /Next: run scopeleash check for a verdict, or scopeleash close when done\./);
  const passed = cli(repo, ['check']);
  assert.equal(passed.status, 0, passed.stdout);
});

test('a budget-only FAIL suggests raising the breached budget, not adding an allow rule', (t) => {
  const repo = makeRepo(t, baseFiles());
  startPermit(repo, ['--max-added', '2']);
  append(repo, 'src/discount.js', '// 1\n// 2\n// 3\n');

  const checked = cli(repo, ['check']);
  assert.equal(checked.status, 1);
  assert.match(checked.stdout, /BUDGET EXCEEDED \(1\)/);
  const suggestion = widenLine(checked.stdout);
  assert.equal(suggestion, 'scopeleash widen --reason "<why>" --max-added 3');
  assert.doesNotMatch(suggestion, /--allow/);

  const widened = cli(repo, ['widen', '--reason', 'the validation needs three more lines', '--max-added', '3']);
  assert.equal(widened.status, 0, widened.stderr);
  const passed = cli(repo, ['check']);
  assert.equal(passed.status, 0, passed.stdout);
});

test('forbidden paths get an abandonment path, never a no-op widen hint', (t) => {
  const repo = makeRepo(t, baseFiles());
  startPermit(repo, ['--forbid', 'README.md']);
  append(repo, 'README.md', 'Unrequested rewrite.\n');

  const checked = cli(repo, ['check']);
  assert.equal(checked.status, 1);
  assert.match(checked.stdout, /Forbidden paths cannot be widened: revert those changes\./);
  assert.match(checked.stdout, /Widen cannot remove a forbid rule or resolve an unverified manifest\./);
  assert.match(checked.stdout, /scopeleash close --abandon --note "<why>"/);
  assert.doesNotMatch(checked.stdout, /scopeleash widen --reason/);

  const abandoned = cli(repo, ['close', '--abandon', '--note', 'README rewrite is intentional']);
  assert.equal(abandoned.status, 0, abandoned.stderr);
});

test('an unverified manifest asks for a fix or abandonment, not for widening', (t) => {
  const repo = makeRepo(t, baseFiles());
  startPermit(repo, ['--allow', 'package.json']);
  write(repo, 'package.json', '{"dependencies": {"left-pad": "^1.3.0"}, oops\n');

  const checked = cli(repo, ['check']);
  assert.equal(checked.status, 1);
  assert.match(checked.stdout, /CANNOT VERIFY \(1\)/);
  assert.match(checked.stdout, /Fix the flagged dependency manifest\(s\) before checking again\./);
  assert.match(checked.stdout, /scopeleash close --abandon --note "<why>"/);
  assert.doesNotMatch(checked.stdout, /scopeleash widen --reason/);
});

test('option parser never consumes the next option as a value', (t) => {
  const repo = makeRepo(t, baseFiles());
  const leaseFile = path.join(repo, '.scopeleash', 'lease.json');

  const badStart = cli(repo, ['start', 'Review dependencies', '--allow', '--max-added', '30']);
  assert.equal(badStart.status, 2);
  assert.match(badStart.stderr, /--allow needs a value/);
  assert.equal(existsSync(leaseFile), false);

  const shortOption = cli(repo, ['start', 'Review dependencies', '--allow', '-max-added', '30']);
  assert.equal(shortOption.status, 2);
  assert.match(shortOption.stderr, /--allow needs a value/);
  assert.equal(existsSync(leaseFile), false);

  startPermit(repo);
  const badNote = cli(repo, ['close', '--abandon', '--note', '--json']);
  assert.equal(badNote.status, 2);
  assert.match(badNote.stderr, /--note needs a value/);
  assert.equal(cli(repo, ['status', '--json']).status, 0);

  const shortNote = cli(repo, ['close', '--abandon', '--note', '-x']);
  assert.equal(shortNote.status, 2);
  assert.match(shortNote.stderr, /--note needs a value/);

  // An inline value remains available for notes that really start with a dash.
  const closed = cli(repo, ['close', '--abandon', '--note=--json']);
  assert.equal(closed.status, 0, closed.stderr);
  assert.match(closed.stdout, /ABANDONED/);
  const ledger = readFileSync(path.join(repo, '.scopeleash', 'ledger.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(ledger.at(-1).note, '--json');
});

test('suggested widen command is shell-quoted for hostile filenames', async (t) => {
  const cases = [
    { file: 'src/$(touch PWNED1).js', marker: 'PWNED1' },
    { file: 'src/`touch PWNED2`.js', marker: 'PWNED2' },
    { file: "src/o'brien.js", marker: null },
  ];
  for (const { file, marker } of cases) {
    await t.test(file, (t) => {
      const repo = makeRepo(t, baseFiles());
      startPermit(repo);
      write(repo, file, '// an unusual but valid Git path\n');

      const checked = cli(repo, ['check']);
      assert.equal(checked.status, 1);
      const suggestion = widenLine(checked.stdout);
      assert.ok(suggestion.startsWith('scopeleash widen --reason "<why>" --allow=\''));
      assert.ok(suggestion.endsWith("'"));
      if (marker) assert.equal(existsSync(path.join(repo, marker)), false);

      // Run the displayed command through a real POSIX shell, as a user copying it would.
      const command = suggestion
        .replace(/^scopeleash /, `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} `)
        .replace('"<why>"', "'the extra file belongs to this task'");
      const widened = spawnSync('sh', ['-c', command], {
        cwd: repo,
        encoding: 'utf8',
        env: { ...process.env, NO_COLOR: '1' },
      });
      assert.equal(widened.status, 0, widened.stderr);
      assert.match(widened.stdout, /Permit widened/);
      if (marker) {
        assert.equal(existsSync(path.join(repo, marker)), false, 'the quoted file name must not execute');
      }
      assert.equal(cli(repo, ['check']).status, 0);
    });
  }
});

test('paths that glob syntax or backslashes would rewrite get no automatic widen command', (t) => {
  const repo = makeRepo(t, baseFiles());
  startPermit(repo, ['--max-added', '1']);
  append(repo, 'src/discount.js', '// 1\n// 2\n// 3\n');
  write(repo, 'docs/[z-a].md', 'literal brackets\n');
  write(repo, 'src/odd\\name.js', 'literal backslash\n');

  const checked = cli(repo, ['check']);
  assert.equal(checked.status, 1);
  assert.equal(widenLine(checked.stdout), undefined);
  assert.match(checked.stdout, /These paths cannot be named literally in an --allow rule/);
  assert.match(checked.stdout, /"docs\/\[z-a\]\.md"/);
  assert.match(checked.stdout, /"src\/odd\\\\name\.js"/);
  assert.match(checked.stdout, /widen manually with a deliberate glob that covers them/);
  assert.match(checked.stdout, /Breached budgets still need explicit --max-\.\.\. values/);
  assert.doesNotMatch(checked.stdout, /--allow=/);
  assert.doesNotMatch(checked.stdout, /scopeleash widen --reason/);
});

test('Unicode controls and invisible formatting in paths are never written raw', (t) => {
  const repo = makeRepo(t, baseFiles());
  startPermit(repo);
  const files = [
    'src/esc\u001b31mred.js',
    'src/c1\u009b2Jred.js',
    'src/bidi\u202ered.js',
    'src/zero\u200bwidth.js',
    'src/line\u2028sep.js',
  ];
  for (const file of files) write(repo, file, '// unusual but valid Git path\n');

  const checked = cli(repo, ['check']);
  assert.equal(checked.status, 1);
  assert.equal(widenLine(checked.stdout), undefined);
  assert.doesNotMatch(checked.stdout, /--allow=/);
  for (const ch of ['\u001b', '\u009b', '\u202e', '\u200b', '\u2028']) {
    assert.equal(checked.stdout.includes(ch), false, `raw U+${ch.codePointAt(0).toString(16)} in receipt`);
  }
  for (const escaped of [
    'src/esc\\x1b31mred.js',
    'src/c1\\x9b2Jred.js',
    'src/bidi\\u202ered.js',
    'src/zero\\u200bwidth.js',
    'src/line\\u2028sep.js',
  ]) {
    assert.ok(checked.stdout.includes(escaped), `escaped path ${escaped} should be shown`);
  }

  const jsonResult = cli(repo, ['check', '--json']);
  assert.equal(jsonResult.status, 1);
  const report = JSON.parse(jsonResult.stdout);
  for (const file of files) {
    assert.ok(report.scopeViolations.some((v) => v.path === file), `JSON keeps the real path ${JSON.stringify(file)}`);
  }
  for (const ch of ['\u001b', '\u007f', '\u009b', '\u202e', '\u200b', '\u2028', '\u{e0001}']) {
    assert.equal(jsonResult.stdout.includes(ch), false, `raw U+${ch.codePointAt(0).toString(16)} in JSON output`);
  }
});

test('shape-valid lease ids and dates are escaped in human output but preserved in JSON', (t) => {
  const repo = makeRepo(t, baseFiles());
  startPermit(repo);
  const leaseFile = path.join(repo, '.scopeleash', 'lease.json');
  const lease = JSON.parse(readFileSync(leaseFile, 'utf8'));
  const unsafeDate = 'Wed, \u001b30 Dec 2026 00:00:00 GMT';
  const unsafeId = 'id-\u001b[31mRED\u009b2J\u202eEND';
  lease.id = unsafeId;
  lease.createdAt = unsafeDate;
  lease.amendments = [
    { at: unsafeDate, reason: 'why\u200b', addedAllow: ['src/'], raised: {} },
  ];
  write(repo, '.scopeleash/lease.json', JSON.stringify(lease, null, 2));

  const status = cli(repo, ['status']);
  assert.equal(status.status, 0, status.stderr);
  assert.ok(status.stdout.includes('permit id-\\x1b[31mRED\\x9b2J\\u202eEND'));
  assert.ok(status.stdout.includes('Wed, \\x1b30'));
  assert.ok(status.stdout.includes('why\\u200b'));

  const checked = cli(repo, ['check']);
  assert.equal(checked.status, 0, checked.stderr);
  assert.ok(checked.stdout.includes('id-\\x1b[31mRED\\x9b2J\\u202eEND'));
  for (const output of [status.stdout, checked.stdout]) {
    for (const ch of ['\u001b', '\u009b', '\u202e', '\u200b']) {
      assert.equal(output.includes(ch), false, `raw U+${ch.codePointAt(0).toString(16)} in human output`);
    }
  }

  const jsonResult = cli(repo, ['status', '--json']);
  assert.equal(jsonResult.status, 0, jsonResult.stderr);
  for (const ch of ['\u001b', '\u009b', '\u202e', '\u200b']) {
    assert.equal(jsonResult.stdout.includes(ch), false, `raw U+${ch.codePointAt(0).toString(16)} in JSON output`);
  }
  const parsed = JSON.parse(jsonResult.stdout);
  assert.equal(parsed.id, unsafeId);
  assert.equal(parsed.createdAt, unsafeDate);
  assert.equal(parsed.amendments[0].at, unsafeDate);
  assert.equal(parsed.amendments[0].reason, 'why\u200b');
});

test('all human receipt fields escape controls and safeJson stays parse-equivalent', () => {
  const lease = {
    id: '0123456789abcdef',
    intent: 'why\u009b2J',
    allow: ['src/\u202e*'],
    forbid: ['secret\u200b.txt'],
    budget: { maxFiles: 1, maxAdded: 1, maxDeleted: 1, maxNewFiles: 1, maxNewDeps: 1 },
    baselineTree: '0123456789abcdef0123456789abcdef01234567',
    baselineDirtyCount: 0,
    createdAt: '2026-12-30T00:00:00.000Z',
    amendments: [],
  };
  const outputs = [
    formatStart(lease),
    formatWiden({ reason: 'reason\u202e', addedAllow: ['src/\u009b*'], raised: {} }),
    formatStatus({
      ...lease,
      amendments: [
        { at: '2026-12-30T00:00:00.000Z', reason: 'amend\u2066', addedAllow: ['a\u2028b'], raised: {} },
      ],
    }),
  ];
  for (const output of outputs) {
    for (const ch of ['\u009b', '\u202e', '\u200b', '\u2028', '\u2066']) {
      assert.equal(output.includes(ch), false, `raw U+${ch.codePointAt(0).toString(16)} in human receipt`);
    }
  }
  assert.ok(outputs[0].includes('why\\x9b2J'));
  assert.ok(outputs[0].includes('src/\\u202e*'));
  assert.ok(outputs[1].includes('reason\\u202e'));
  assert.ok(outputs[2].includes('amend\\u2066'));

  const weird = { path: 'src/\u009b2J\u202e\u200b\u2028\u{1F600}\u007f\u{e0001}', raw: '\u001b' };
  const json = safeJson(weird);
  for (const ch of ['\u001b', '\u007f', '\u009b', '\u202e', '\u200b', '\u2028', '\u{e0001}']) {
    assert.equal(json.includes(ch), false, `raw U+${ch.codePointAt(0).toString(16)} in safeJson`);
  }
  assert.deepEqual(JSON.parse(json), weird);
});

test('widen explains missing flags and tells the user to check or close afterward', (t) => {
  const repo = makeRepo(t, baseFiles());
  startPermit(repo);

  const noFlags = cli(repo, ['widen', '--reason', 'need a wider scope']);
  assert.equal(noFlags.status, 2);
  assert.match(noFlags.stderr, /Nothing to widen: provide at least one --allow rule or --max-\.\.\. budget to raise\./);
  assert.match(noFlags.stderr, /Example: scopeleash widen --reason/);
  assert.equal(cli(repo, ['status', '--json']).json.amendments.length, 0);

  const widened = cli(repo, ['widen', '--reason', 'the changelog is part of this fix', '--allow', 'docs/**']);
  assert.equal(widened.status, 0, widened.stderr);
  assert.match(widened.stdout, /Next: run scopeleash check for a verdict, or scopeleash close when done\./);
});
