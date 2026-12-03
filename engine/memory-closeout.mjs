import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {isDirect, cleanGitEnv, porcelainEntries, memoryLocation, inRepoMemory, mainWorktree, pathKey, slash, atomicWrite, redact} from './lib.mjs';

// The same three conditions as handover.mjs SAFE_CONDITIONS; a test keeps the two lists equal, so this hook never loads
// the handover engine on every turn.
export const CONDITIONS = ['memory is updated', 'learning is added', 'the roadmap holds the current state'];
export const MAX_BLOCKS = 3;
const SCRIPT = 'scripts/memory/memory-closeout.mjs';
const FORMS = {memory: 'updated | covered (<reason>)', lessons: 'written: <file.md>[, <file.md>] | none (<reason>)', roadmap: 'updated | holds: <exact roadmap text>'};

class Unknown extends Error {}
const BOM = new RegExp('^' + String.fromCharCode(0xFEFF));
const sha1 = data => createHash('sha1').update(data).digest('hex');
const oneLine = text => String(text ?? '').replace(/\s+/g, ' ').trim();
const fold = p => process.platform === 'win32' ? slash(p).toLowerCase() : slash(p);
const short = (list, n = 8) => list.slice(0, n).join(', ') + (list.length > n ? ` (+${list.length - n} more)` : '');

// A hook must finish inside its own timeout, or Claude Code kills it and nobody sees why: past the budget the check is UNKNOWN.
const T0 = Date.now();
let budget = Infinity;
function git(cwd, argv, options = {}) {
  const left = budget - (Date.now() - T0);
  if (left <= 0) throw new Unknown(`the close-out check ran out of time (${Math.round(budget / 1000)} s); run node ${SCRIPT} report`);
  return spawnSync('git', ['--no-optional-locks', '-c', 'core.quotepath=off', '-C', cwd, ...argv],
    {encoding: 'utf8', timeout: Math.min(8000, Math.max(500, left)), windowsHide: true, env: cleanGitEnv(), maxBuffer: 64 << 20, ...options});
}
function gitOut(cwd, argv, options) {
  const r = git(cwd, argv, options);
  if (r.error || r.status !== 0) throw new Unknown(`git ${argv.find(a => !a.startsWith('-'))} failed in ${cwd}: ${oneLine(r.stderr || r.error?.message).slice(0, 200)}`);
  return r.stdout;
}
export function toplevel(dir) {
  let at = path.resolve(dir);
  while (!fs.existsSync(at) && path.dirname(at) !== at) at = path.dirname(at);
  const r = git(at, ['rev-parse', '--show-toplevel']);
  if (r.status === 0 && r.stdout.trim()) return path.resolve(r.stdout.trim());
  // Only "not a git repository" means there is nothing to check; git missing, a dubious owner or a broken HEAD is UNKNOWN.
  if (!r.error && /not a git repository/i.test(r.stderr ?? '')) return null;
  throw new Unknown(r.error ? `git could not run (${r.error.code ?? oneLine(r.error.message)})` : `git rev-parse failed in ${slash(at)}: ${oneLine(r.stderr).slice(0, 200)}`);
}

// Settings: memory.config.json `closeout` plus the paths the engine already knows (roadmap, log, in-repo memory).
export function settings(root) {
  const file = path.join(root, 'scripts/memory/memory.config.json');
  let config = {};
  if (fs.existsSync(file)) {
    try { config = JSON.parse(fs.readFileSync(file, 'utf8').replace(BOM, '')); }
    catch (error) { throw new Error(`cannot read ${slash(path.relative(root, file))}: ${oneLine(error.message)}`); }
  }
  const c = config.closeout ?? {};
  if (typeof c !== 'object' || Array.isArray(c)) throw new Error('closeout in memory.config.json must be an object');
  const list = key => {
    const value = c[key] ?? [];
    if (!Array.isArray(value) || value.some(v => typeof v !== 'string' || !v)) throw new Error(`closeout.${key} must be a list of paths`);
    return value;
  };
  const stop = c.stop ?? 'nudge';
  if (!['block', 'nudge', 'off'].includes(stop)) throw new Error('closeout.stop must be block, nudge or off');
  const require = list('require');
  if (require.some(r => !['commit', 'push'].includes(r))) throw new Error('closeout.require may hold only commit and push');
  if (c.pushRef !== undefined && (typeof c.pushRef !== 'string' || !c.pushRef)) throw new Error('closeout.pushRef must be a ref name');
  for (const key of ['blockManualCompact', 'ownerMessages']) if (c[key] !== undefined && typeof c[key] !== 'boolean') throw new Error(`closeout.${key} must be true or false`);
  let local = {};
  // KIT.local.json is gitignored, so a linked worktree reads the main checkout's copy, as memoryLocation does.
  // Only a linked worktree (its .git is a file) pays for finding the main checkout.
  try { local = JSON.parse(fs.readFileSync(path.join(fs.statSync(path.join(root, '.git')).isFile() ? mainWorktree(root) : root, 'scripts/memory/KIT.local.json'), 'utf8')); } catch {}
  const memory = memoryLocation(root, undefined, {list: false}).dir;
  const inRepo = memory && inRepoMemory(root, memory);
  const roadmap = [config.caps?.roadmap?.path, ...list('roadmap')].filter(Boolean);
  return {
    off: stop === 'off' || local.closeout === false || /^(?:off|0|false)$/i.test(process.env.MEMORY_CLOSEOUT ?? ''),
    stop, require, pushRef: c.pushRef ?? '@{upstream}', blockManualCompact: c.blockManualCompact ?? true, ownerMessages: c.ownerMessages ?? true,
    roadmap, memory, memoryRel: inRepo ? slash(path.relative(root, memory)) + '/' : null,
    records: [...new Set([inRepo ? slash(path.relative(root, memory)) + '/' : null, config.caps?.brainLog?.path, ...roadmap, ...list('records')].filter(Boolean))],
    ignore: ['.claude/', 'node_modules/', ...list('ignore')],
  };
}
function matcher(patterns) {
  const res = patterns.map(p => {
    const body = fold(p).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*');
    return new RegExp('^' + body + (p.endsWith('/') ? '' : '(?:/|$)'));
  });
  return file => res.some(re => re.test(fold(file)));
}

// A snapshot: HEAD plus the content hash of every dirty path. A path's hash is reused while its size and mtime match.
export function snapshot(root, prev) {
  const head = git(root, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']).stdout?.trim() || null;
  const raw = gitOut(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
  const dirty = {}, toHash = [];
  for (const file of new Set(porcelainEntries(raw).map(e => e.file))) {
    let st;
    try { st = fs.statSync(path.join(root, file)); } catch { dirty[file] = {h: '-'}; continue; }
    if (!st.isFile()) { dirty[file] = {h: 'not-a-file:' + (git(path.join(root, file), ['rev-parse', '-q', '--verify', 'HEAD']).stdout?.trim() || '') + ':' + sha1(git(path.join(root, file), ['status', '--porcelain=v1', '-z']).stdout ?? '')}; continue; }
    const old = prev?.dirty?.[file];
    if (old?.h && old.s === st.size && old.m === st.mtimeMs) dirty[file] = old;
    else { dirty[file] = {s: st.size, m: st.mtimeMs}; toHash.push(file); }
  }
  // --stdin-paths reads one name per line, so a name holding a line break or starting with a quote is hashed on its own.
  for (const file of toHash.filter(f => /[\r\n]|^"/.test(f))) dirty[file].h = gitOut(root, ['hash-object', '--', file]).trim() || '?';
  const listed = toHash.filter(f => !/[\r\n]|^"/.test(f));
  for (let i = 0; i < listed.length; i += 500) {
    const part = listed.slice(i, i + 500);
    const hashes = gitOut(root, ['hash-object', '--stdin-paths'], {input: part.join('\n') + '\n'}).trim().split(/\r?\n/);
    part.forEach((file, j) => { dirty[file].h = hashes[j] || '?'; });
  }
  return {head, dirty, at: new Date().toISOString()};
}
function blobs(root, rev, paths) {
  const map = new Map();
  if (!rev || !paths.length) return map;
  if (paths.length > 200) {
    const wanted = new Set(paths);
    for (const row of gitOut(root, ['ls-tree', '-r', '-z', '--full-tree', rev]).split('\0').filter(Boolean)) {
      const tab = row.indexOf('\t'), file = row.slice(tab + 1);
      if (wanted.has(file)) map.set(file, row.slice(0, tab).split(' ')[2]);
    }
    return map;
  }
  for (let i = 0; i < paths.length; i += 100) {
    const out = gitOut(root, ['--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', rev, '--', ...paths.slice(i, i + 100)]);
    for (const row of out.split('\0').filter(Boolean)) { const tab = row.indexOf('\t'); map.set(row.slice(tab + 1), row.slice(0, tab).split(' ')[2]); }
  }
  return map;
}
// The paths of the commits since `then` that this checkout's git user made after `then` (merges excluded); null when HEAD
// did not move. A pulled commit keeps its author's committer and date, so it is left out.
function ownCommitPaths(root, then, now) {
  if (!then.head || !now.head || then.head === now.head) return null;
  const email = (git(root, ['config', 'user.email']).stdout ?? '').trim().toLowerCase(), since = Math.floor(Date.parse(then.at) / 1000) - 120;
  const START = String.fromCharCode(1), SPLIT = String.fromCharCode(2), mine = new Set();
  let keep = false;
  for (const line of gitOut(root, ['log', '--no-merges', '--name-only', '--format=%x01%ce%x02%ct', `${then.head}..${now.head}`]).split(/\r?\n/)) {
    if (line.startsWith(START)) { const [who, when] = line.slice(1).split(SPLIT); keep = Number(when) >= since && (!email || who.toLowerCase() === email); }
    else if (line && keep) mine.add(line);
  }
  return mine;
}
// Paths whose content now differs from their content at `then`. `committed`: the change is in HEAD, not only on disk.
export function changedPaths(root, then, now) {
  if (then.head && then.head !== now.head && git(root, ['cat-file', '-e', then.head + '^{commit}']).status !== 0)
    throw new Unknown(`commit ${then.head.slice(0, 7)} from the last close-out is gone (rebase or gc); check the records cover your work, then run ${SCRIPT} restart to measure from now`);
  const candidates = new Set([...Object.keys(then.dirty), ...Object.keys(now.dirty)]);
  if (then.head !== now.head) {
    const out = then.head && now.head ? gitOut(root, ['diff', '--name-only', '-z', '--no-renames', then.head, now.head])
      : gitOut(root, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', now.head ?? then.head]);
    for (const file of out.split('\0').filter(Boolean)) candidates.add(file);
  }
  const list = [...candidates];
  const before = blobs(root, then.head, list.filter(p => !then.dirty[p])), after = blobs(root, now.head, list.filter(p => !now.dirty[p]));
  const mine = ownCommitPaths(root, then, now);
  const changed = [];
  for (const file of list) {
    const a = then.dirty[file]?.h ?? before.get(file) ?? '-', b = now.dirty[file]?.h ?? after.get(file) ?? '-';
    const committed = !now.dirty[file] && then.head !== now.head;
    // A change that only arrived in someone else's commit (a pull, merge or rebase onto theirs) is not this session's work.
    if (a !== b && !(committed && mine && !mine.has(file) && !then.dirty[file])) changed.push({path: file, hash: b, committed});
  }
  return changed.sort((x, y) => x.path.localeCompare(y.path));
}
function memorySnapshot(dir) {
  const out = {};
  const walk = at => {
    let entries = [];
    try { entries = fs.readdirSync(at, {withFileTypes: true}); } catch { return; }
    for (const e of entries) {
      if (e.name === '.git') continue;
      const full = path.join(at, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && /\.md$/i.test(e.name)) out[slash(path.relative(dir, full))] = sha1(fs.readFileSync(full));
    }
  };
  if (dir) walk(dir);
  return out;
}

// Session state lives in the repository's git directory, one file per Claude Code session, never in the work tree.
const safeId = id => /^[A-Za-z0-9_-]{1,80}$/.test(id) ? id : sha1(String(id)).slice(0, 32);
export const commonDir = root => path.resolve(gitOut(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim());
export function stateDir(root) { return path.join(commonDir(root), 'memory-closeout'); }
export const stateFile = (root, session) => path.join(stateDir(root), safeId(session) + '.json');
// One hook at a time per session: concurrent hooks (parallel edits) would otherwise lose each other's updates.
export function withLock(file, fn) {
  const lock = file + '.lock', deadline = Date.now() + 4000;
  fs.mkdirSync(path.dirname(file), {recursive: true});
  for (;;) {
    try { fs.mkdirSync(lock); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 15000) { fs.rmSync(lock, {recursive: true, force: true}); continue; } } catch {}
      if (Date.now() > deadline) throw new Unknown('the close-out state is locked by another hook of this session');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try { return fn(); } finally { fs.rmSync(lock, {recursive: true, force: true}); }
}
// An unreadable state file is moved aside (named in `recovered`) and the session starts again, never stuck on it.
export let recovered = null;
function readState(file) {
  try { return {...JSON.parse(fs.readFileSync(file, 'utf8')), file}; }
  catch {
    recovered = `${file}.bad-${Date.now()}`;
    fs.renameSync(file, recovered);
    return null;
  }
}
export function loadState(root, session) {
  if (session) {
    const file = stateFile(root, session);
    return fs.existsSync(file) ? readState(file) : null;
  }
  const newest = listStates(stateDir(root))[0];
  return newest ? readState(newest.file) : null;
}
function listStates(dir) {
  let names = [];
  try { names = fs.readdirSync(dir).filter(n => n.endsWith('.json') && !n.includes('.tmp')); } catch {}
  return names.map(n => ({file: path.join(dir, n), mtime: fs.statSync(path.join(dir, n)).mtimeMs})).sort((a, b) => b.mtime - a.mtime);
}
export function saveState(state) {
  fs.mkdirSync(path.dirname(state.file), {recursive: true});
  const {file, ...data} = state;
  atomicWrite(file, JSON.stringify(data) + '\n');
}
function freshState(root, session, cfg, extra = [], late = false) {
  const state = {v: 1, session: session ?? null, project: root, started: new Date().toISOString(), checkouts: {}, receipt: null, touched: [],
    file: stateFile(root, session ?? 'cli')};
  if (late) state.late = true;
  if (cfg.memory && !cfg.memoryRel) { const snap = memorySnapshot(cfg.memory); state.memory = {dir: cfg.memory, start: snap, base: snap}; }
  for (const dir of [root, ...extra]) watch(state, dir);
  return state;
}
// Watch a checkout from now on; its baseline is taken now, so earlier changes never count as this session's work. A separate
// memory repository is never a work checkout: its files are records, measured by the memory snapshot.
export function watch(state, dir) {
  const root = dir && toplevel(dir);
  if (!root || Object.values(state.checkouts).some(c => pathKey(c.root) === pathKey(root))) return false;
  if (state.memory) {
    const rel = path.relative(pathKey(root), pathKey(state.memory.dir)), back = path.relative(pathKey(state.memory.dir), pathKey(root));
    if (!rel.startsWith('..') && !path.isAbsolute(rel) || !back.startsWith('..') && !path.isAbsolute(back)) return false;
  }
  const snap = snapshot(root);
  state.checkouts[fold(root)] = {root, start: snap, base: snap};
  return true;
}

// The debt: work changed since the last receipt (or the session start), and the host rule items.
export function debt(state, cfg, {rehash = false} = {}) {
  const work = [], records = [], host = [], hostKeys = [], now = {}, gone = [];
  const isRecord = matcher(cfg.records), isIgnored = matcher(cfg.ignore);
  const many = Object.keys(state.checkouts).length > 1;
  for (const [key, co] of Object.entries(state.checkouts)) {
    if (!fs.existsSync(co.root)) { gone.push(slash(co.root)); continue; }
    const where = many ? ` in ${slash(co.root)}` : '';
    const snap = snapshot(co.root, rehash ? null : co.base);
    now[key] = snap;
    for (const c of changedPaths(co.root, co.base, snap)) {
      if (isIgnored(c.path)) continue;
      (isRecord(c.path) ? records : work).push({...c, root: co.root});
    }
    if (cfg.require.includes('commit')) {
      const mine = changedPaths(co.root, co.start, snap).filter(c => snap.dirty[c.path] && !isIgnored(c.path));
      if (mine.length) {
        host.push(`${mine.length} uncommitted file${mine.length > 1 ? 's' : ''}${where} (${short(mine.map(c => c.path), 4)})`);
        hostKeys.push(['commit', fold(co.root), mine.map(c => c.path + ':' + c.hash)]);
      }
    }
    if (cfg.require.includes('push') && snap.head && snap.head !== co.start.head) {
      // closeout.pushRef names the project's own target; another repository the session edits is pushed to its own upstream,
      // and one with no upstream has nowhere to push.
      co.common ??= commonDir(co.root);
      const own = pathKey(co.common) === pathKey(state.common ??= commonDir(state.project));
      const target = own ? cfg.pushRef : '@{upstream}';
      const ref = git(co.root, ['rev-parse', '--verify', '-q', target + '^{commit}']).stdout?.trim();
      if (!ref && own) { host.push(`UNKNOWN whether the work${where} is pushed: ${target} does not resolve`); hostKeys.push(['push?', fold(co.root)]); }
      else if (ref) {
        const r = git(co.root, ['merge-base', '--is-ancestor', snap.head, ref]);
        const label = own ? target : 'its upstream';
        // The key leaves out the commit id: more commits on a branch that is not pushed yet are the same open item, not a new one.
        if (r.status === 1) { host.push(`HEAD ${snap.head.slice(0, 7)}${where} is not on ${label}`); hostKeys.push(['push', fold(co.root)]); }
        else if (r.status !== 0) { host.push(`UNKNOWN whether the work${where} is pushed to ${label}`); hostKeys.push(['push?', fold(co.root)]); }
      }
    }
  }
  let memoryNow = null;
  if (state.memory) {
    memoryNow = memorySnapshot(state.memory.dir);
    for (const file of new Set([...Object.keys(state.memory.base), ...Object.keys(memoryNow)]))
      if (state.memory.base[file] !== memoryNow[file]) records.push({path: file, root: state.memory.dir, hash: memoryNow[file] ?? '-'});
  }
  const fp = sha1(JSON.stringify([work.map(c => [fold(c.root), c.path, c.hash]), hostKeys]));
  return {work, records, host, gone, now, memoryNow, fp, since: state.receipt?.at ?? state.started, clean: !work.length && !host.length};
}
const label = (state, c) => Object.keys(state.checkouts).length > 1 || fold(c.root) !== fold(state.project) ? `${path.basename(c.root)}/${c.path}` : c.path;
const doneCommand = (root, session) => `node ${SCRIPT} done --repo "${slash(root)}"${session ? ` --session ${session}` : ''} --memory "updated" --lessons "written: <lesson file> | none (<reason>)" --roadmap "updated | holds: <exact roadmap text>"`;
const workLine = (state, d) => `${d.work.length} work file${d.work.length > 1 ? 's' : ''} changed since ${d.since.slice(0, 16).replace('T', ' ')} UTC with no close-out receipt: ${short(d.work.map(c => label(state, c)))}`;

export function report(state, cfg, d) {
  if (!state) return 'close-out: UNKNOWN - no close-out state for this session yet (the SessionStart hook has not run here); run ' + SCRIPT + ' watch .\nsafe to compact: UNKNOWN';
  const lines = [`close-out: session ${state.session ?? 'cli'}, ${state.receipt ? 'last receipt ' + state.receipt.at.slice(0, 16).replace('T', ' ') + ' UTC' : 'no receipt yet; measured from the session start'}; watching ${Object.values(state.checkouts).map(c => slash(c.root)).join(', ')}`];
  if (state.late) lines.push(`note: this session had no session-start baseline; work is measured from ${state.started.slice(0, 16).replace('T', ' ')} UTC`);
  if (d.gone.length) lines.push(`note: watched checkout no longer exists, its work is not measured: ${d.gone.join(', ')}`);
  if (d.work.length) lines.push(workLine(state, d));
  if (d.records.length) lines.push(`records changed since then: ${short(d.records.map(c => label(state, c)))}`);
  lines.push(cfg.require.length ? (d.host.length ? 'host rule (' + cfg.require.join(' and ') + '): ' + d.host.join('; ') : `host rule (${cfg.require.join(' and ')}): met`) : 'host rule: none configured');
  if (d.work.length) lines.push(`safe to compact: NO - close out first: update the records, write lessons or decide none, then run: ${doneCommand(state.project, state.session)}`);
  else if (d.host.length) lines.push('safe to compact: NOT YET - records are closed out; host rule unmet: ' + d.host.join('; '));
  else lines.push(`safe to compact: YES - nothing changed since the last close-out (${CONDITIONS.join('; ')})`);
  return lines.join('\n');
}
function closeoutReason(state, cfg, d) {
  const lines = ['Close out before you stop (memory-closeout).'];
  if (d.work.length) {
    lines.push(workLine(state, d) + '.',
      `1. Record this round where it belongs: state or handoff, log, roadmap (${cfg.records.join(', ') || 'none configured: set closeout.records'}).`,
      '2. Learning: write a lesson for each correction or preference the owner gave this round, or decide none.',
      `3. Then run: ${doneCommand(state.project, state.session)}`);
  }
  if (d.host.length) lines.push(`Host rule (${cfg.require.join(' and ')} as this repo allows): ${d.host.join('; ')}.`);
  lines.push('If the work is unfinished and you are only asking the owner something, say so and stop; this check returns when the work changes.');
  return lines.join('\n');
}

// Owner messages since the receipt, read from the end of the transcript; best effort, null when unreadable.
export function ownerMessages(file, since, {max = 12, budget = 5000} = {}) {
  try {
    const size = fs.statSync(file).size, length = Math.min(size, 8 << 20), buffer = Buffer.alloc(length), fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, buffer, 0, length, size - length); } finally { fs.closeSync(fd); }
    const out = [];
    for (const line of buffer.toString('utf8').split('\n')) {
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e?.type !== 'user' || e.isMeta || e.isSidechain || e.isCompactSummary || (since && typeof e.timestamp === 'string' && e.timestamp < since)) continue;
      const content = e.message?.content;
      const text = typeof content === 'string' ? content : Array.isArray(content) ? content.filter(b => b?.type === 'text').map(b => b.text).join('\n') : '';
      if (!text.trim() || /^\s*<(?:command-|local-command|system-reminder|task-notification)/.test(text)) continue;
      out.push({at: typeof e.timestamp === 'string' ? e.timestamp : null, text: redact(oneLine(text)).slice(0, 800)});
    }
    const kept = [];
    let used = 0;
    for (const m of out.slice(-max).reverse()) { if (used + m.text.length > budget) break; used += m.text.length; kept.unshift(m); }
    return kept;
  } catch { return null; }
}
function recoveryText(state) {
  const r = state.recovery;
  if (!r) return '';
  const lines = [`Saved before the ${r.trigger} compaction at ${r.at.slice(0, 16).replace('T', ' ')} UTC.`];
  if (r.owner === false) lines.push('Owner messages: not kept (closeout.ownerMessages is false); check the conversation summary for instructions and corrections.');
  else if (r.owner === null) lines.push('Owner messages: UNKNOWN (the transcript could not be read); check the conversation summary for instructions and corrections.');
  else if (r.owner.length) lines.push('Owner messages since the last close-out (record any instruction, correction or preference among them):', ...r.owner.map(m => `- ${m.at ? m.at.slice(11, 16) + ' UTC ' : ''}${m.text}`));
  return lines.join('\n');
}

function readInput() {
  try { const text = fs.readFileSync(0, 'utf8').replace(BOM, ''); return text.trim() ? JSON.parse(text) : {}; }
  catch (error) { throw new Error('hook input is not JSON: ' + oneLine(error.message)); }
}
function parseOptions(argv) {
  const out = {_: []}, keys = new Set(['repo', 'session', 'memory', 'lessons', 'roadmap']);
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) { out._.push(argv[i]); continue; }
    const key = argv[i].slice(2);
    if (!keys.has(key) || out[key] !== undefined || argv[i + 1] === undefined) throw new Error(`invalid or missing option: ${argv[i]}`);
    out[key] = argv[++i];
  }
  return out;
}
const USAGE = `usage: memory-closeout.mjs report|restart|watch <dir>|done --memory "${FORMS.memory}" --lessons "${FORMS.lessons}" --roadmap "${FORMS.roadmap}" [--repo PATH] [--session ID]
hook commands (stdin JSON): session-start | stop | precompact | prompt | edit`;

// Verify the three close-out statements against the tree; returns problems, empty when all hold.
export function verify(state, cfg, d, statements) {
  const problems = [], said = {};
  const changedKeys = new Set([...d.work, ...d.records].map(c => fold(path.join(c.root, c.path))));
  const m = /^(?:updated|covered \((.{10,})\))$/s.exec(statements.memory ?? '');
  if (!m) problems.push(`--memory must be ${FORMS.memory} (reason at least ten characters)`);
  else if (!m[1] && !d.records.length) problems.push(`--memory updated: no record changed since the last close-out (records: ${cfg.records.join(', ')}${state.memory ? ', ' + slash(state.memory.dir) : ''}); update the state, log or handoff, or say --memory "covered (<reason>)"`);
  else said.memory = m[1] ? `memory covered (${m[1]})` : `memory updated (${short(d.records.map(c => label(state, c)), 4)})`;
  const lessons = statements.lessons ?? '';
  const none = /^none \((.{10,})\)$/s.exec(lessons), written = /^written: (.+)$/s.exec(lessons);
  if (none) said.lessons = `no new lesson (${none[1]})`;
  else if (written) {
    const names = written[1].split(',').map(s => s.trim()).filter(Boolean), missing = [];
    if (!names.length) problems.push('--lessons written: name at least one lesson file');
    for (const name of names) {
      const roots = [...Object.values(state.checkouts).flatMap(c => [c.root, cfg.memoryRel ? path.join(c.root, cfg.memoryRel) : null]), state.memory?.dir].filter(Boolean);
      const hits = path.isAbsolute(name) ? [name] : roots.map(r => path.join(r, name));
      if (!hits.some(file => fs.existsSync(file) && changedKeys.has(fold(file)))) missing.push(name);
    }
    if (missing.length) problems.push(`--lessons written: ${missing.join(', ')} not found among the files changed since the last close-out`);
    else if (names.length) said.lessons = `lessons written (${names.join(', ')})`;
  } else problems.push(`--lessons must be ${FORMS.lessons} (reason at least ten characters)`);
  const roadmap = statements.roadmap ?? '', holds = /^holds: (.{8,})$/s.exec(roadmap);
  const isRoadmap = matcher(cfg.roadmap);
  if (roadmap === 'updated') {
    const hit = d.records.find(c => isRoadmap(c.path) && c.hash !== '-' && fs.existsSync(path.join(c.root, c.path)));
    if (!cfg.roadmap.length) problems.push('--roadmap updated: no roadmap is configured (caps.roadmap.path or closeout.roadmap)');
    else if (!hit) problems.push(`--roadmap updated: ${cfg.roadmap.join(', ')} did not change since the last close-out; update it, or name the line that already holds the state with --roadmap "holds: <text>"`);
    else said.roadmap = `roadmap updated (${label(state, hit)})`;
  } else if (holds) {
    const want = oneLine(holds[1].replace(/^["'“]|["'”]$/g, ''));
    const found = Object.values(state.checkouts).some(c => cfg.roadmap.some(r => { try { return oneLine(fs.readFileSync(path.join(c.root, r), 'utf8')).includes(want); } catch { return false; } }));
    if (!found) problems.push(`--roadmap holds: that text is not in ${cfg.roadmap.join(', ') || 'any configured roadmap'}`);
    else said.roadmap = 'roadmap already holds the state';
  } else problems.push(`--roadmap must be ${FORMS.roadmap} (text at least eight characters)`);
  return {problems, said};
}

function emit(json) { process.stdout.write(JSON.stringify(json) + '\n'); }
export function main(argv = process.argv.slice(2), env = process.env) {
  const command = argv[0];
  const hook = ['session-start', 'stop', 'precompact', 'prompt', 'edit'].includes(command);
  try {
    if (!hook && !['report', 'done', 'watch', 'restart'].includes(command)) { console.error(USAGE); return 2; }
    const input = hook ? readInput() : {};
    const opts = hook ? {_: []} : parseOptions(argv.slice(1));
    const start = opts.repo ?? (hook ? env.CLAUDE_PROJECT_DIR || input.cwd : null) ?? process.cwd();
    const root = toplevel(start);
    if (!root) {
      if (hook) return 0;
      console.log(`close-out: UNKNOWN - ${start} is not inside a git repository; close-out checks need git\nsafe to compact: UNKNOWN`); return 0;
    }
    const cfg = settings(root);
    if (hook && cfg.off) return 0;
    const session = opts.session ?? input.session_id ?? env.CLAUDE_CODE_SESSION_ID ?? null;
    if (!session && command !== 'report') {
      if (hook) return 0;
      throw new Error('no session id: run this from the Claude Code session (it sets CLAUDE_CODE_SESSION_ID) or pass --session <id> as the report shows');
    }
    budget = hook ? 10000 : 120000;
    const run = () => dispatch({command, hook, input, opts, root, cfg, session});
    return session ? withLock(stateFile(root, session), run) : run();
  } catch (error) {
    const reason = oneLine(error.message).slice(0, 300), unknown = error instanceof Unknown ? ' (UNKNOWN)' : '';
    // PreCompact ignores systemMessage: its failure goes to stderr with exit 1, which never blocks a compaction.
    if (command === 'precompact') { process.stderr.write(`memory-closeout precompact could not check the close-out${unknown}: ${reason}. Run node ${SCRIPT} report.\n`); return 1; }
    if (hook) { emit({systemMessage: `memory-closeout ${command} could not check the close-out${unknown}: ${reason}. Run node ${SCRIPT} report.`}); return 0; }
    console.log(`close-out: ${unknown ? 'UNKNOWN' : 'ERROR'} - ${reason}${command === 'report' ? '\nsafe to compact: UNKNOWN' : ''}`);
    return command === 'report' ? 0 : 1;
  }
}
function dispatch({command, hook, input, opts, root, cfg, session}) {
  let state = loadState(root, session);
  const extra = input.cwd && toplevel(input.cwd);
  if (command === 'session-start') {
    const source = input.source ?? 'startup', out = [];
    if (source === 'startup' || !state) {
      const others = listStates(stateDir(root)).filter(s => !state || pathKey(s.file) !== pathKey(state.file));
      const last = others[0] && Date.now() - others[0].mtime < 7 * 864e5 ? readState(others[0].file) : null;
      if (last?.checkouts) {
        try {
          const d = debt(last, cfg);
          if (d.work.length) out.push(`memory-closeout: another session (${String(last.session).slice(0, 8)}, last active ${new Date(others[0].mtime).toISOString().slice(0, 16).replace('T', ' ')} UTC) has ${workLine(last, d)}. If that session has ended, check its records cover this work before you build on it.`);
        } catch {}
      }
      for (const s of others) if (Date.now() - s.mtime > 14 * 864e5) fs.rmSync(s.file, {force: true});
      state = freshState(root, session, cfg, extra ? [extra] : []);
      saveState(state);
    } else {
      if (watch(state, extra)) saveState(state);
      const d = debt(state, cfg);
      if (!d.clean || state.recovery) {
        out.push(`memory-closeout after ${source}: ${d.work.length ? workLine(state, d) : 'records are closed out'}${d.host.length ? '; host rule: ' + d.host.join('; ') : ''}.`);
        if (state.recovery) out.push(recoveryText(state));
        if (d.work.length) out.push(`Close out before new work: update the records, write lessons for the owner's corrections or decide none, then run: ${doneCommand(root, state.session)}`);
      }
    }
    if (out.length) process.stdout.write(out.join('\n').slice(0, 9000) + '\n');
    return 0;
  }
  // A hook that finds no state (SessionStart did not run, or the hooks were added mid-session) starts late; the next Stop says so once.
  if (!state && command !== 'restart') {
    if (['report', 'precompact', 'prompt'].includes(command)) { if (command === 'report') console.log(report(null, cfg)); return 0; }
    if (recovered && !hook) console.log(`note: the close-out state was unreadable and was moved to ${slash(recovered)}`);
    state = freshState(root, session, cfg, extra ? [extra] : [], hook);
    if (hook) state.lateUnseen = recovered ? slash(recovered) : true;
    saveState(state);
  }
  if (command === 'edit') {
    const file = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
    if (typeof file !== 'string' || !file) return 0;
    const abs = path.resolve(input.cwd ?? root, file), owner = toplevel(path.dirname(abs));
    // Compare the edited file's own checkout, never a path prefix: a worktree nested in a watched checkout is a checkout of its own.
    let changed = owner ? watch(state, owner) : false;
    const key = fold(abs);
    state.touched ??= [];
    if (!state.touched.includes(key)) { state.touched = [...state.touched, key].slice(-5000); changed = true; }
    if (changed) saveState(state);
    return 0;
  }
  if (command === 'restart') {
    const fresh = freshState(root, session, cfg, state ? Object.values(state.checkouts).map(c => c.root).filter(dir => fs.existsSync(dir)) : []);
    saveState(fresh);
    console.log(`close-out restarted: work is measured from now in ${Object.values(fresh.checkouts).map(c => slash(c.root)).join(', ')}`);
    return 0;
  }
  if (command === 'watch') {
    const added = watch(state, opts._[0] ?? '.');
    saveState(state);
    console.log(added ? `watching ${slash(toplevel(opts._[0] ?? '.'))} from now on` : 'already watched (or not a git checkout)');
    return 0;
  }
  if (command === 'prompt' && !/\b(?:compact\w*|close[- ]?out|handover|records?|roadmap)\b/i.test(String(input.prompt ?? ''))) return 0;
  if (hook && watch(state, extra)) saveState(state);
  // The receipt and the compaction decisions hash every changed file again; the per-turn Stop check may reuse unchanged hashes.
  const d = debt(state, cfg, {rehash: command === 'done' || command === 'precompact'});
  if (command === 'report') { console.log(report(state, cfg, d)); return 0; }
  if (command === 'prompt') { process.stdout.write(report(state, cfg, d) + '\n'); return 0; }
  if (command === 'done') {
    const {problems, said} = verify(state, cfg, d, opts);
    if (problems.length) { console.log('CLOSE-OUT REFUSED - ' + problems.join('; ') + '. Nothing was recorded.'); return 1; }
    for (const [key, co] of Object.entries(state.checkouts)) if (d.now[key]) co.base = d.now[key];
    if (state.memory) state.memory.base = d.memoryNow;
    state.receipt = {at: new Date().toISOString(), ...said};
    state.touched = [];
    delete state.recovery;
    saveState(state);
    console.log(`CLOSED OUT - ${said.memory}; ${said.lessons}; ${said.roadmap}.`);
    if (d.host.length) console.log(`host rule (${cfg.require.join(' and ')}, not part of the close-out): ${d.host.join('; ')}`);
    return 0;
  }
  if (command === 'stop') {
    const unseen = state.lateUnseen;
    const late = unseen ? `memory-closeout: no session-start baseline for this session (${unseen === true ? 'the SessionStart hook did not run' : `the state was unreadable and was moved to ${unseen}`}); close-out is measured from ${state.started.slice(0, 16).replace('T', ' ')} UTC. ` : '';
    delete state.lateUnseen;
    if (d.clean) {
      const had = state.block || state.notice;
      delete state.block; delete state.notice;
      if (had || late) saveState(state);
      if (late) emit({systemMessage: late.trim()});
      return 0;
    }
    // nudge blocks only committed work this session edited through its tools; block (the owner's choice) blocks any work.
    const touched = new Set(state.touched ?? []);
    const want = cfg.stop === 'block' ? true : cfg.stop === 'nudge' ? d.work.some(c => c.committed && touched.has(fold(path.join(c.root, c.path)))) : false;
    const block = state.block ?? {fp: null, count: 0};
    if (!input.stop_hook_active) block.count = 0;
    if (want && block.fp !== d.fp && block.count < MAX_BLOCKS) {
      state.block = {fp: d.fp, count: block.count + 1};
      saveState(state);
      emit({decision: 'block', reason: closeoutReason(state, cfg, d), ...(late ? {systemMessage: late.trim()} : {})});
      return 0;
    }
    state.block = block;
    if (state.notice !== d.fp || late) {
      state.notice = d.fp;
      emit({systemMessage: late + `Close-out pending: ${d.work.length ? workLine(state, d) : 'host rule: ' + d.host.join('; ')}. Ask "safe to compact?" or say "close out".`});
    }
    saveState(state);
    return 0;
  }
  if (command === 'precompact') {
    if (d.clean) return 0;
    const owner = cfg.ownerMessages ? ownerMessages(input.transcript_path ?? '', d.since) : false;
    const items = [d.work.length ? workLine(state, d) : null, d.host.length ? 'host rule: ' + d.host.join('; ') : null].filter(Boolean).join('; ');
    state.recovery = {at: new Date().toISOString(), trigger: input.trigger ?? 'unknown', items, owner};
    saveState(state);
    const forced = /^--force(?:\s|$)/.test(String(input.custom_instructions ?? '').trim());
    if (input.trigger === 'manual' && cfg.blockManualCompact && !forced && d.work.length) {
      process.stderr.write(`Not safe to compact: ${workLine(state, d)}. Tell Claude "close out" first, or run /compact --force to compact anyway (the list and your recent messages are kept and shown after compaction).\n`);
      return 2;
    }
    process.stdout.write([`Close-out is pending at this compaction. In the summary, keep verbatim: (1) this list: ${items}; (2) every instruction, correction or preference the owner gave since ${d.since.slice(0, 16).replace('T', ' ')} UTC, in their words; (3) the active task and the next step.`,
      'After compaction, the first job is to close out: update the records, capture lessons or decide none, then run memory-closeout.mjs done.'].join('\n').slice(0, 9000) + '\n');
    return 0;
  }
  return 0;
}
if (isDirect(import.meta.url)) process.exitCode = main();
