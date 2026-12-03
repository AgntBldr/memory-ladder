// Kit 3.4.0: the close-out hooks. A session's work is measured from its own start or from its last receipt, by content;
// the Stop hook asks for a close-out (bounded), PreCompact refuses a manual compaction with unrecorded work and keeps the
// owner's messages across an automatic one, and install, upgrade and the gate wire and watch the hooks.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {kitRoot, fixture, ok, json, put} from './helpers.mjs';
import {CONDITIONS, MAX_BLOCKS} from '../engine/memory-closeout.mjs';
import {SAFE_CONDITIONS} from '../engine/handover.mjs';
import {mergeCloseoutHooks} from '../scripts/install.mjs';

const SCRIPT = path.join(kitRoot, 'engine/memory-closeout.mjs');
const template = json(path.join(kitRoot, 'templates/settings.closeout.json'));

function repo(t, closeout = {stop: 'block'}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'closeout-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const dir = path.join(root, 'p'), home = path.join(root, 'home');
  const env = {...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig')};
  for (const key of ['CLAUDE_MEMORY_DIR', 'CLAUDE_CODE_SESSION_ID', 'MEMORY_CLOSEOUT', 'CLAUDE_PROJECT_DIR']) delete env[key];
  put(env.GIT_CONFIG_GLOBAL, '[user]\n name = t\n email = t@example.invalid\n[core]\n autocrlf = false\n');
  const git = (...argv) => { const r = spawnSync('git', ['-C', dir, ...argv], {encoding: 'utf8', env}); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  fs.mkdirSync(dir, {recursive: true});
  git('init', '-q', '-b', 'main');
  put(path.join(dir, 'scripts/memory/memory.config.json'), JSON.stringify({memory: {inRepoDir: 'memory'}, caps: {roadmap: {path: 'docs/ROADMAP.md'}, brainLog: {path: 'brain/log.md'}}, closeout}));
  put(path.join(dir, 'docs/ROADMAP.md'), '# Roadmap\n- [ ] Blue FX proposal ready for the owner\n');
  put(path.join(dir, 'memory/MEMORY.md'), '# Memory\n');
  put(path.join(dir, 'app.txt'), 'a\n');
  put(path.join(dir, 'owner-draft.pptx'), 'v1\n');
  git('add', '-A'); git('commit', '-q', '-m', 'init');
  const hook = (command, input, extra = {}) => {
    const r = spawnSync(process.execPath, [SCRIPT, command], {input: JSON.stringify({session_id: 's1', cwd: dir, ...input}), encoding: 'utf8', env: {...env, CLAUDE_PROJECT_DIR: dir, ...extra}});
    return {...r, json: r.stdout.trim().startsWith('{') ? JSON.parse(r.stdout) : null};
  };
  const cli = (...argv) => spawnSync(process.execPath, [SCRIPT, ...argv, '--repo', dir], {encoding: 'utf8', env: {...env, CLAUDE_CODE_SESSION_ID: 's1'}});
  const config = value => put(path.join(dir, 'scripts/memory/memory.config.json'), JSON.stringify({memory: {inRepoDir: 'memory'}, caps: {roadmap: {path: 'docs/ROADMAP.md'}}, closeout: value}));
  return {root, dir, env, git, hook, cli, config, write: (file, text) => put(path.join(dir, file), text)};
}

test('the three close-out conditions are the handover verdict conditions', () => {
  assert.deepEqual(CONDITIONS, SAFE_CONDITIONS);
});

test('work is measured from the session start: files dirty before it never count, new work blocks once per change', t => {
  const r = repo(t);
  r.write('owner-draft.pptx', 'owner edit before the session\n');
  assert.equal(r.hook('session-start', {source: 'startup'}).stdout, '');
  assert.equal(r.hook('stop', {stop_hook_active: false}).stdout, '', 'the owner\'s own dirty file is not this session\'s work');
  r.write('app.txt', 'b\n');
  const first = r.hook('stop', {stop_hook_active: false});
  assert.equal(first.json?.decision, 'block');
  assert.match(first.json.reason, /1 work file changed .* app\.txt/);
  assert.match(first.json.reason, /memory-closeout\.mjs done --repo/);
  assert.doesNotMatch(first.json.reason, /owner-draft/);
  const again = r.hook('stop', {stop_hook_active: true});
  assert.equal(again.json?.decision, undefined, 'the same debt is not blocked twice');
  assert.match(again.json.systemMessage, /Close-out pending/);
  assert.equal(r.hook('stop', {stop_hook_active: false}).stdout, '', 'the owner is told once per debt');
});

test('a chain of stop-hook continuations blocks at most MAX_BLOCKS times', t => {
  const r = repo(t);
  r.hook('session-start', {source: 'startup'});
  let blocks = 0;
  for (let i = 0; i < MAX_BLOCKS + 3; i++) {
    r.write('app.txt', `change ${i}\n`);
    if (r.hook('stop', {stop_hook_active: i > 0}).json?.decision === 'block') blocks++;
  }
  assert.equal(blocks, MAX_BLOCKS);
});

test('nudge, the kit default, blocks only work this session edited and committed without a receipt', t => {
  const r = repo(t, {});
  r.hook('session-start', {source: 'startup'});
  r.write('owner-draft.pptx', 'changed by someone else\n');
  r.git('commit', '-q', '-am', 'another session');
  const foreign = r.hook('stop', {stop_hook_active: false});
  assert.equal(foreign.json?.decision, undefined, 'a commit of a file this session never edited is only reported');
  assert.match(foreign.json.systemMessage, /Close-out pending/);
  r.hook('edit', {tool_name: 'Edit', tool_input: {file_path: path.join(r.dir, 'app.txt')}});
  r.write('app.txt', 'b\n');
  assert.equal(r.hook('stop', {stop_hook_active: false}).json?.decision, undefined, 'uncommitted work is only reported');
  r.git('commit', '-q', '-am', 'b');
  assert.equal(r.hook('stop', {stop_hook_active: false}).json?.decision, 'block');
});

test('done checks each statement against the tree and then clears the debt', t => {
  const r = repo(t);
  r.hook('session-start', {source: 'startup'});
  r.write('app.txt', 'b\n');
  const refused = r.cli('done', '--memory', 'updated', '--lessons', 'written: lesson-001-x.md', '--roadmap', 'updated');
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /^CLOSE-OUT REFUSED - --memory updated: no record changed.*lesson-001-x\.md not found.*docs\/ROADMAP\.md did not change/);
  assert.match(r.cli('done', '--memory', 'updated', '--lessons', 'none', '--roadmap', 'updated').stdout, /--lessons must be/);
  r.write('memory/lesson-001-x.md', 'lesson\n');
  const holds = r.cli('done', '--memory', 'updated', '--lessons', 'written: lesson-001-x.md', '--roadmap', 'holds: "Blue FX proposal ready"');
  assert.equal(holds.status, 0, holds.stdout);
  assert.match(holds.stdout, /^CLOSED OUT - memory updated \(memory\/lesson-001-x\.md\); lessons written \(lesson-001-x\.md\); roadmap already holds the state\./);
  assert.equal(r.hook('stop', {stop_hook_active: false}).stdout, '');
  assert.match(r.cli('report').stdout, /safe to compact: YES - nothing changed since the last close-out \(memory is updated; learning is added; the roadmap holds the current state\)/);
  r.write('app.txt', 'c\n');
  assert.match(r.cli('report').stdout, /safe to compact: NO - close out first/);
  assert.match(r.cli('done', '--memory', 'updated', '--lessons', 'none (nothing new this round)', '--roadmap', 'holds: not in the roadmap at all').stdout, /no record changed.*that text is not in docs\/ROADMAP\.md/);
});

test('a manual compaction with unrecorded work is refused unless the instructions start with --force; auto is never refused', t => {
  const r = repo(t);
  r.hook('session-start', {source: 'startup'});
  r.write('app.txt', 'b\n');
  const transcript = path.join(r.root, 't.jsonl'), now = new Date(Date.now() + 1000).toISOString();
  fs.writeFileSync(transcript, [
    {type: 'user', message: {role: 'user', content: 'from before the session'}, timestamp: '2020-01-01T00:00:00.000Z'},
    {type: 'user', message: {role: 'user', content: 'Rename the page to Blue Fx Devices'}, timestamp: now},
    {type: 'user', message: {role: 'user', content: [{type: 'tool_result', content: 'tool output'}]}, timestamp: now},
    {type: 'user', message: {role: 'user', content: '<system-reminder>noise</system-reminder>'}, timestamp: now},
  ].map(e => JSON.stringify(e)).join('\n') + '\n');
  for (const custom of ['', 'forceful', 'please --force']) {
    const refused = r.hook('precompact', {trigger: 'manual', custom_instructions: custom, transcript_path: transcript});
    assert.equal(refused.status, 2, custom);
    assert.match(refused.stderr, /^Not safe to compact: 1 work file/);
  }
  const forced = r.hook('precompact', {trigger: 'manual', custom_instructions: '--force keep it short', transcript_path: transcript});
  assert.equal(forced.status, 0);
  const auto = r.hook('precompact', {trigger: 'auto', transcript_path: transcript});
  assert.equal(auto.status, 0);
  assert.match(auto.stdout, /^Close-out is pending at this compaction\. In the summary, keep verbatim/);
  const after = r.hook('session-start', {source: 'compact'});
  assert.match(after.stdout, /^memory-closeout after compact: 1 work file/);
  assert.match(after.stdout, /- \d\d:\d\d UTC Rename the page to Blue Fx Devices/);
  assert.doesNotMatch(after.stdout, /from before the session|tool output|noise/);
  r.write('docs/ROADMAP.md', '# Roadmap\n- [x] renamed\n');
  ok(r.cli('done', '--memory', 'updated', '--lessons', 'none (a rename, nothing to learn)', '--roadmap', 'updated'));
  assert.equal(r.hook('session-start', {source: 'compact'}).stdout, '', 'the receipt clears the saved recovery');
  assert.equal(r.hook('precompact', {trigger: 'manual', custom_instructions: ''}).status, 0);
});

test('the push rule is checked against the configured ref and kept apart from the close-out', t => {
  const r = repo(t, {stop: 'block', require: ['push'], pushRef: 'origin/main'});
  const remote = path.join(r.root, 'remote.git');
  assert.equal(spawnSync('git', ['clone', '-q', '--bare', r.dir, remote], {env: r.env}).status, 0);
  r.git('remote', 'add', 'origin', remote); r.git('fetch', '-q', 'origin');
  r.hook('session-start', {source: 'startup'});
  r.write('app.txt', 'b\n'); r.write('docs/ROADMAP.md', '# Roadmap\n- [x] b\n');
  r.git('commit', '-q', '-am', 'b');
  const done = ok(r.cli('done', '--memory', 'updated', '--lessons', 'none (nothing new this round)', '--roadmap', 'updated'));
  assert.match(done.stdout, /\nhost rule \(push, not part of the close-out\): HEAD [0-9a-f]{7} is not on origin\/main/);
  assert.match(r.cli('report').stdout, /safe to compact: NOT YET - records are closed out; host rule unmet/);
  assert.match(r.hook('stop', {stop_hook_active: false}).json.reason, /Host rule \(push as this repo allows\)/);
  r.git('push', '-q', 'origin', 'main');
  assert.match(r.cli('report').stdout, /host rule \(push\): met\nsafe to compact: YES/);
});

test('an edit in another checkout is watched from before the edit', t => {
  const r = repo(t);
  const other = path.join(r.root, 'wt');
  r.git('worktree', 'add', '-q', other, '-b', 'feat');
  r.hook('session-start', {source: 'startup'});
  assert.equal(r.hook('edit', {tool_name: 'Edit', tool_input: {file_path: path.join(other, 'app.txt')}}).status, 0);
  put(path.join(other, 'app.txt'), 'edited in the worktree\n');
  assert.match(r.hook('stop', {stop_hook_active: false}).json.reason, /wt\/app\.txt/);
});

test('failures are visible and never block; the off switch and a non-repository stay silent', t => {
  const r = repo(t);
  r.hook('session-start', {source: 'startup'});
  r.write('app.txt', 'b\n');
  assert.equal(r.hook('stop', {stop_hook_active: false}, {MEMORY_CLOSEOUT: 'off'}).stdout, '');
  r.write('scripts/memory/memory.config.json', '{broken');
  const broken = r.hook('stop', {stop_hook_active: false});
  assert.equal(broken.status, 0);
  assert.match(broken.json.systemMessage, /^memory-closeout stop could not check the close-out: cannot read scripts\/memory\/memory\.config\.json/);
  assert.equal(broken.json.decision, undefined);
  r.config({stop: 'sometimes'});
  assert.match(r.hook('stop', {}).json.systemMessage, /closeout\.stop must be block, nudge or off/);
  const outside = spawnSync(process.execPath, [SCRIPT, 'stop'], {input: '{}', encoding: 'utf8', env: {...r.env, CLAUDE_PROJECT_DIR: r.root}});
  assert.equal(outside.status, 0); assert.equal(outside.stdout, '');
  const bad = spawnSync(process.execPath, [SCRIPT, 'stop'], {input: 'not json', encoding: 'utf8', env: {...r.env, CLAUDE_PROJECT_DIR: r.dir}});
  assert.match(JSON.parse(bad.stdout).systemMessage, /hook input is not JSON/);
});

test('a commit gone from the repository makes the close-out UNKNOWN, and restart measures from now', t => {
  const r = repo(t);
  r.hook('session-start', {source: 'startup'});
  const dir = path.join(r.dir, '.git/memory-closeout'), file = path.join(dir, 's1.json'), state = json(file);
  for (const c of Object.values(state.checkouts)) c.base.head = '0'.repeat(40);
  fs.writeFileSync(file, JSON.stringify(state));
  assert.match(r.hook('stop', {stop_hook_active: false}).json.systemMessage, /\(UNKNOWN\): commit 0000000 from the last close-out is gone/);
  assert.match(r.cli('report').stdout, /^close-out: UNKNOWN - .*\nsafe to compact: UNKNOWN/);
  ok(r.cli('restart'));
  assert.match(r.cli('report').stdout, /safe to compact: YES/);
});

test('a new session hears once about work another session left without a receipt', t => {
  const r = repo(t);
  r.hook('session-start', {source: 'startup'});
  r.write('app.txt', 'left behind\n');
  const next = r.hook('session-start', {source: 'startup', session_id: 's2'});
  assert.match(next.stdout, /^memory-closeout: another session \(s1, last active .*\) has 1 work file .* app\.txt/);
  assert.equal(r.hook('stop', {stop_hook_active: false, session_id: 's2'}).stdout, '', 'the new session starts from its own baseline');
});

test('install and upgrade add every close-out hook once, keep other hooks, and honor --no-closeout', t => {
  const settings = {hooks: {Stop: [{hooks: [{type: 'command', command: 'notify-me'}]}]}};
  assert.equal(mergeCloseoutHooks(settings, template), true);
  assert.equal(mergeCloseoutHooks(settings, template), false);
  assert.deepEqual(settings.hooks.Stop.map(e => e.hooks[0].command.split(/\s+/).pop()), ['notify-me', 'stop']);
  for (const event of Object.keys(template.hooks)) assert.equal(settings.hooks[event].filter(e => e.hooks[0].command.includes('memory-closeout.mjs')).length, 1, event);
  const f = fixture(t);
  ok(f.install());
  const installed = json(path.join(f.target, '.claude/settings.json'));
  assert.deepEqual(installed.unrelated, {keep: true});
  for (const [event, entries] of Object.entries(template.hooks)) assert.ok(installed.hooks[event].some(e => JSON.stringify(e) === JSON.stringify(entries[0])), event);
  assert.ok(fs.existsSync(path.join(f.target, 'scripts/memory/memory-closeout.mjs')));
  const skipped = fixture(t);
  assert.match(ok(skipped.install(['--no-closeout'])).stdout, /close-out hooks: skipped \(--no-closeout\)/);
  assert.ok(!JSON.stringify(json(path.join(skipped.target, '.claude/settings.json'))).includes('memory-closeout'));
  assert.equal(json(path.join(skipped.target, 'scripts/memory/KIT.local.json')).closeout, false);
});

test('the gate warns when the close-out hooks are not wired and fails when they point at a missing script', t => {
  const f = fixture(t);
  ok(f.install());
  const gate = () => f.cli('scripts/memory/memory-check.mjs', ['--json'], f.target);
  const findings = () => JSON.parse(gate().stdout).findings.filter(x => x.check === 'hooks.closeout');
  assert.deepEqual(findings(), []);
  const file = path.join(f.target, '.claude/settings.json'), settings = json(file);
  delete settings.hooks.PreCompact;
  fs.writeFileSync(file, JSON.stringify(settings));
  assert.deepEqual(findings().map(x => [x.severity, x.message]), [['WARN', 'close-out hooks not wired (precompact); run the kit upgrade, or set closeout: false in scripts/memory/KIT.local.json']]);
  fs.rmSync(path.join(f.target, 'scripts/memory/memory-closeout.mjs'));
  assert.ok(findings().some(x => x.severity === 'FAIL' && /memory-closeout\.mjs is missing/.test(x.message)));
});

const hasTag = spawnSync('git', ['-C', kitRoot, 'rev-parse', '--verify', '-q', 'v3.3.10^{commit}']).status === 0;
test('3.4.0 adds exactly one gate check id since 3.3.10: hooks.closeout', {skip: hasTag ? false : 'kit tags unavailable'}, async () => {
  const {gateCheckIds} = await import('../engine/memory-index.mjs');
  const at = ref => new Set(gateCheckIds(spawnSync('git', ['-C', kitRoot, 'show', ref + ':engine/memory-check.mjs'], {encoding: 'utf8', maxBuffer: 1 << 26}).stdout));
  const tip = new Set(gateCheckIds(fs.readFileSync(path.join(kitRoot, 'engine/memory-check.mjs'), 'utf8')));
  assert.deepEqual([...tip].filter(id => !at('v3.3.10').has(id)).sort(), ['hooks.closeout']);
});

test('review fixes: nested worktree, late start, deleted roadmap, empty lesson list, session id, redaction', t => {
  const r = repo(t);
  const nested = path.join(r.dir, '.claude/worktrees/lane');
  r.git('worktree', 'add', '-q', nested, '-b', 'lane');
  // No SessionStart: the first hook starts late and says so once.
  r.hook('edit', {tool_name: 'Write', tool_input: {file_path: path.join(nested, 'app.txt')}});
  put(path.join(nested, 'app.txt'), 'edited in a worktree nested under .claude/\n');
  const late = r.hook('stop', {stop_hook_active: false});
  assert.equal(late.json.decision, 'block');
  assert.match(late.json.reason, /lane\/app\.txt/);
  assert.match(late.json.systemMessage, /no session-start baseline/);
  assert.match(r.cli('report').stdout, /note: this session had no session-start baseline/);
  r.write('docs/ROADMAP.md', '# Roadmap\n- [x] lane work\n');
  fs.rmSync(path.join(r.dir, 'docs/ROADMAP.md'));
  const deleted = r.cli('done', '--memory', 'updated', '--lessons', 'written: ,', '--roadmap', 'updated');
  assert.match(deleted.stdout, /name at least one lesson file.*docs\/ROADMAP\.md did not change/);
  const noSession = spawnSync(process.execPath, [SCRIPT, 'done', '--repo', r.dir, '--memory', 'updated', '--lessons', 'none (nothing to learn here)', '--roadmap', 'updated'], {encoding: 'utf8', env: r.env});
  assert.equal(noSession.status, 1);
  assert.match(noSession.stdout, /no session id/);
  assert.match(spawnSync(process.execPath, [SCRIPT, 'report', '--repo', r.dir], {encoding: 'utf8', env: r.env}).stdout, /^close-out: session s1,/);
  const transcript = path.join(r.root, 't.jsonl'), token = 'gh' + 'p_' + 'B'.repeat(36);
  fs.writeFileSync(transcript, JSON.stringify({type: 'user', message: {role: 'user', content: `use the key ${token} for the deploy`}, timestamp: new Date(Date.now() + 1000).toISOString()}) + '\n');
  r.hook('precompact', {trigger: 'auto', transcript_path: transcript});
  const after = r.hook('session-start', {source: 'compact'}).stdout;
  assert.match(after, /use the key \[REDACTED/);
  assert.ok(!after.includes(token) && !fs.readFileSync(path.join(r.dir, '.git/memory-closeout/s1.json'), 'utf8').includes(token));
});

test('parallel edit hooks of one session keep every checkout they add', async t => {
  const r = repo(t);
  r.hook('session-start', {source: 'startup'});
  const dirs = [1, 2, 3, 4].map(i => path.join(r.root, 'wt' + i));
  for (const [i, dir] of dirs.entries()) r.git('worktree', 'add', '-q', dir, '-b', 'b' + i);
  const {spawn} = await import('node:child_process');
  await Promise.all(dirs.map(dir => new Promise(resolve => {
    const p = spawn(process.execPath, [SCRIPT, 'edit'], {env: {...r.env, CLAUDE_PROJECT_DIR: r.dir}});
    p.on('close', resolve);
    p.stdin.end(JSON.stringify({session_id: 's1', cwd: r.dir, tool_name: 'Edit', tool_input: {file_path: path.join(dir, 'app.txt')}}));
  })));
  const state = json(path.join(r.dir, '.git/memory-closeout/s1.json'));
  assert.equal(Object.keys(state.checkouts).length, 5);
});

test('a PreCompact failure goes to stderr with exit 1 and never blocks', t => {
  const r = repo(t);
  r.hook('session-start', {source: 'startup'});
  r.write('scripts/memory/memory.config.json', '{broken');
  const failed = r.hook('precompact', {trigger: 'auto'});
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /^memory-closeout precompact could not check the close-out: cannot read/);
});

test('install and upgrade add a missing close-out hook, and an edit hook under another matcher does not count', t => {
  const settings = {hooks: {PreToolUse: [{matcher: 'Read', hooks: [{type: 'command', command: 'node "${CLAUDE_PROJECT_DIR:-.}/scripts/memory/memory-closeout.mjs" edit'}]}]}};
  assert.equal(mergeCloseoutHooks(settings, template), true);
  assert.deepEqual(settings.hooks.PreToolUse.map(e => e.matcher), ['Read', 'Edit|Write|MultiEdit|NotebookEdit']);
  const f = fixture(t);
  ok(f.install());
  const file = path.join(f.target, '.claude/settings.json'), installed = json(file);
  delete installed.hooks.Stop;
  fs.writeFileSync(file, JSON.stringify(installed, null, 2) + '\n');
  const upgraded = ok(f.cli('scripts/upgrade.mjs', ['--target', f.target]));
  assert.match(upgraded.stdout, /close-out hooks: added/);
  assert.ok(json(file).hooks.Stop.some(e => e.hooks[0].command.endsWith('memory-closeout.mjs" stop')));
});

test('a pulled commit by someone else is not this session\'s work, even in block mode', t => {
  const r = repo(t);
  const remote = path.join(r.root, 'remote.git'), other = path.join(r.root, 'other');
  assert.equal(spawnSync('git', ['clone', '-q', '--bare', r.dir, remote], {env: r.env}).status, 0);
  r.git('remote', 'add', 'origin', remote); r.git('fetch', '-q', 'origin'); r.git('branch', '-q', '--set-upstream-to', 'origin/main');
  assert.equal(spawnSync('git', ['clone', '-q', remote, other], {env: r.env}).status, 0);
  r.hook('session-start', {source: 'startup'});
  put(path.join(other, 'teammate.txt'), 'theirs\n');
  const theirs = (...argv) => assert.equal(spawnSync('git', ['-C', other, '-c', 'user.email=teammate@example.invalid', '-c', 'user.name=mate', ...argv], {env: r.env}).status, 0);
  theirs('add', 'teammate.txt'); theirs('commit', '-q', '-m', 'theirs'); theirs('push', '-q', 'origin', 'main');
  r.git('pull', '-q', '--ff-only');
  assert.equal(r.hook('stop', {stop_hook_active: false}).stdout, '');
  r.write('app.txt', 'mine\n'); r.git('commit', '-q', '-am', 'mine');
  assert.match(r.hook('stop', {stop_hook_active: false}).json.reason, /1 work file changed .* app\.txt/);
});

test('a lesson in a separate memory repository is a record, never work', t => {
  const r = repo(t), memory = path.join(r.root, 'memory-repo');
  fs.mkdirSync(memory); spawnSync('git', ['-C', memory, 'init', '-q'], {env: r.env});
  put(path.join(memory, 'MEMORY.md'), '# Memory\n');
  r.write('scripts/memory/memory.config.json', JSON.stringify({caps: {roadmap: {path: 'docs/ROADMAP.md'}}, closeout: {stop: 'block'}}));
  r.git('commit', '-q', '-am', 'external memory');
  const env = {CLAUDE_MEMORY_DIR: memory};
  r.hook('session-start', {source: 'startup'}, env);
  r.hook('edit', {tool_name: 'Write', tool_input: {file_path: path.join(memory, 'lesson-001-x.md')}}, env);
  put(path.join(memory, 'lesson-001-x.md'), 'a lesson\n');
  assert.equal(r.hook('stop', {stop_hook_active: false}, env).stdout, '', 'a memory file is not work');
  r.write('app.txt', 'b\n'); r.write('docs/ROADMAP.md', '# Roadmap\n- [x] b\n');
  const done = spawnSync(process.execPath, [SCRIPT, 'done', '--repo', r.dir, '--session', 's1', '--memory', 'updated', '--lessons', 'written: lesson-001-x.md', '--roadmap', 'updated'], {encoding: 'utf8', env: {...r.env, ...env}});
  assert.equal(done.status, 0, done.stdout);
  assert.match(done.stdout, /lessons written \(lesson-001-x\.md\)/);
});

test('git that cannot run is UNKNOWN and visible, a corrupt state starts again, and the opt-out reaches linked worktrees', t => {
  const r = repo(t);
  r.hook('session-start', {source: 'startup'});
  const noGit = r.hook('stop', {stop_hook_active: false}, {PATH: path.join(r.root, 'empty-bin')});
  assert.match(noGit.json.systemMessage, /\(UNKNOWN\): git could not run/);
  const file = path.join(r.dir, '.git/memory-closeout/s1.json');
  fs.writeFileSync(file, '{not json');
  r.write('app.txt', 'b\n');
  const fresh = r.hook('stop', {stop_hook_active: false});
  assert.match(fresh.json.systemMessage, /the state was unreadable and was moved to .*s1\.json\.bad-\d+/);
  assert.ok(fs.readdirSync(path.dirname(file)).some(n => /^s1\.json\.bad-\d+$/.test(n)));
  const linked = path.join(r.root, 'linked');
  r.git('worktree', 'add', '-q', linked, '-b', 'linked');
  put(path.join(r.dir, 'scripts/memory/KIT.local.json'), JSON.stringify({closeout: false}));
  const hookIn = (dir, command, input) => spawnSync(process.execPath, [SCRIPT, command], {input: JSON.stringify({session_id: 's9', cwd: dir, ...input}), encoding: 'utf8', env: {...r.env, CLAUDE_PROJECT_DIR: dir}});
  hookIn(linked, 'session-start', {source: 'startup'});
  put(path.join(linked, 'app.txt'), 'work in the linked worktree\n');
  assert.equal(hookIn(linked, 'stop', {stop_hook_active: false}).stdout, '');
});

test('more commits on a branch that is not pushed yet do not block again', t => {
  const r = repo(t, {stop: 'block', require: ['push'], pushRef: 'origin/main'});
  const remote = path.join(r.root, 'remote.git');
  assert.equal(spawnSync('git', ['clone', '-q', '--bare', r.dir, remote], {env: r.env}).status, 0);
  r.git('remote', 'add', 'origin', remote); r.git('fetch', '-q', 'origin');
  r.hook('session-start', {source: 'startup'});
  const close = () => ok(r.cli('done', '--memory', 'covered (records already hold this test round)', '--lessons', 'none (a test round with no owner)', '--roadmap', 'holds: Blue FX proposal ready'));
  r.write('app.txt', 'one\n'); r.git('commit', '-q', '-am', 'one'); close();
  assert.match(r.hook('stop', {stop_hook_active: false}).json.reason, /is not on origin\/main/);
  r.write('app.txt', 'two\n'); r.git('commit', '-q', '-am', 'two'); close();
  const again = r.hook('stop', {stop_hook_active: false});
  assert.equal(again.json?.decision, undefined, 'the same unpushed branch is one open item');
});

test('another repository the session edits is checked against its own upstream, not the project push target', t => {
  const r = repo(t, {stop: 'block', require: ['push'], pushRef: 'origin/main'});
  const other = path.join(r.root, 'notes-repo'), remote = path.join(r.root, 'notes.git');
  const og = (...argv) => { const x = spawnSync('git', ['-C', other, ...argv], {encoding: 'utf8', env: r.env}); assert.equal(x.status, 0, x.stderr); return x.stdout.trim(); };
  fs.mkdirSync(other); og('init', '-q', '-b', 'notes'); put(path.join(other, 'a.md'), 'a\n'); og('add', '-A'); og('commit', '-q', '-m', 'a');
  assert.equal(spawnSync('git', ['clone', '-q', '--bare', other, remote], {env: r.env}).status, 0);
  og('remote', 'add', 'origin', remote); og('fetch', '-q', 'origin'); og('branch', '-q', '--set-upstream-to', 'origin/notes');
  r.hook('session-start', {source: 'startup'});
  r.hook('edit', {tool_name: 'Edit', tool_input: {file_path: path.join(other, 'a.md')}});
  put(path.join(other, 'a.md'), 'b\n'); og('commit', '-q', '-am', 'b');
  assert.match(r.cli('report').stdout, /is not on its upstream/);
  og('push', '-q', 'origin', 'notes');
  const after = r.cli('report').stdout;
  assert.doesNotMatch(after, /origin\/main|its upstream/);
});
