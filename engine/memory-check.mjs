import {validateConfigPaths, handoverFiles, mainWorktree} from './lib.mjs';
import {normalizeEol, writeText, lessonCases, regularFileOrAbsent} from './lib.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { validDate, rotateRoadmap } from './memory-rotate.mjs';
import { overviewFresh } from './roadmap-overview.mjs';
import { generateIndex, brainIndexPairs } from './brain-index.mjs';
import {generateMemoryIndex, isGenerated, lessonIdentity, lessonField, routes, routerFamilies, ladderWalk, hasTrigger, KINDS, REPEAT_ENTRY, gateCheckIds, enforceSentence, failSentence} from './memory-index.mjs';
import {loadRules} from './memory-guard.mjs';
import {scanChains, scanLines} from './memory-chains.mjs';
import {scanChars} from './memory-chars.mjs';
import {checkpointChecks} from './memory-session.mjs';
import {loadUpgrades} from './memory-fleet.mjs';
import { args, locations, requireMemory, isDirect, toolDir, loadConfig, memoryFiles,
  brainPaths, brainNamesFromNodes, walkMd, listMd, parseFrontmatter, fmGet, read, mdLinks, wikilinks, resolveWikilink, memoryWikilink, memoryNameIndex, roadmapOrder, utf8Bytes, pathKey, pathSpelling, inRepoMemory } from './lib.mjs';

import {secretSources as secrets, redact, cleanGitEnv} from './lib.mjs';
export {redact} from './lib.mjs';
// Keep offsets while excluding literal code and URLs from prose citations.
function lessonCitations(text) {
  const mask = value => value.replace(/[^\n]/g, '\0');
  let fence = null;
  let prose = text.split('\n').map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
      return mask(line);
    }
    if (marker && (marker[1][0] !== '`' || !marker[2].includes('`'))) { fence = marker[1]; return mask(line); }
    return line;
  }).join('\n').replace(/(`+)([\s\S]*?)\1(?!`)/g, mask);
  const citations = [];
  prose = prose.replace(/\[([^\]\n]*)\]\(([^)\n]*)\)/g, (link, label, target, index) => {
    const number = /^#(\d+[a-z]*)$/.exec(label);
    if (number && text[index - 1] !== '!' && text[index - 1] !== '\\') citations.push({number: number[1], index, target});
    if (text[index - 1] === '!' || text[index - 1] === '\\') return mask(link);
    return '\0' + label + '\0' + mask(link.slice(label.length + 2));
  });
  prose = prose.replace(/(?:https?:\/\/|www\.)[^\s<>]+/gi, mask);
  for (const list of prose.matchAll(/\blessons?\s+#\d+[a-z]*\b(?:(?:\s*,\s*(?:and\s+)?|\s+and\s+)#\d+[a-z]*\b)*/gi)) {
    for (const number of list[0].matchAll(/#(\d+[a-z]*)\b/g)) citations.push({number: number[1], index: list.index + number.index});
  }
  return citations.sort((a, b) => a.index - b.index);
}
const citationId = number => number.replace(/^\d+/, n => n.padStart(3, '0'));
const edgeFields = ['supports', 'contradicts', 'depends_on', 'derived_from', 'related_to',
  'part_of', 'preceded_by', 'followed_by', 'authored_by', 'tagged_with'];
const stem = p => path.basename(p).replace(/\.md$/i, '');
const descriptionWords = value => String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const pinKey = (pins, file) => Object.keys(pins).find(key => pathKey(key) === pathKey(file));
const glob = s => new RegExp(`^${s.split('*').map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, process.platform === 'win32' ? 'i' : '');
const validAllow = entry => Boolean(entry && typeof entry.reason === 'string' && entry.reason.trim() &&
  /^\d{4}-\d{2}-\d{2}$/.test(entry.added ?? '') && typeof entry.check === 'string' && entry.check &&
  typeof entry.file === 'string' && (entry.ceiling === undefined || (Number.isFinite(entry.ceiling) && entry.ceiling >= 0)) &&
  entry.check !== 'secret' && !entry.check.startsWith('config.'));

// proposed (kit 3.3.5 E3.2): the staged or candidate link resolver. For in-repo memory a brain target is a
// project file, so it must exist in the proposed commit tree, never merely in the working folder or the real index.
function stubTargetExists(target, memoryDir, repo, config, proposed) {
  if (typeof target !== 'string' || !target.trim() || path.isAbsolute(target) || path.win32.isAbsolute(target)) return false;
  const prefix = (config.brain?.dir ?? 'brain').replaceAll('\\', '/') + '/';
  const brain = target.replaceAll('\\', '/').startsWith(prefix);
  const root = brain ? path.join(repo, config.brain?.dir ?? 'brain') : memoryDir;
  const absolute = path.resolve(root, brain ? target.slice(prefix.length) : target);
  const inside = (base, file) => {
    const rel = path.relative(base, file);
    return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
  };
  if (!inside(root, absolute)) return false;
  if (brain && proposed?.base && repo) {
    const known = proposed(path.relative(proposed.base, path.resolve(repo, target)).replaceAll('\\', '/'));
    if (known !== undefined) return known;
  }
  try {
    return fs.statSync(absolute).isFile() && inside(fs.realpathSync(root), fs.realpathSync(absolute));
  } catch { return false; }
}

export function gitState(dir, files, caps, now, add, hook, inRepo = false, {namePending = false} = {}) {
  // Kit 3.3.5 E2.8 (e): outside a git hook (the CLI, checkpoint, handover, classify) an inherited GIT_DIR or GIT_WORK_TREE
  // never points these calls at another repository; inside the hook git's own variables describe the commit checked.
  const env = hook ? process.env : cleanGitEnv();
  const git = (...argv) => {
    try { return childProcess.execFileSync('git', ['-C', dir, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, maxBuffer: 32 * 1024 * 1024, env }); }
    catch { return null; }
  };
  const top = git('rev-parse', '--show-toplevel')?.trim();
  const atTop = Boolean(top && pathKey(fs.realpathSync(dir)) === pathKey(fs.realpathSync(top)));
  if (git('rev-parse', '--is-inside-work-tree')?.trim() !== 'true' ||
      (!inRepo && !atTop && !git('ls-files', '--', '.')?.trim())) {
    add('WARN', 'repo.not-git', '.', null, 'memory dir is not a git repo');
    return;
  }
  if (!hook && !inRepo) {
    const remote = git('remote');
    if (remote !== null && !remote.trim()) add('WARN', 'repo.remote', '.', null, 'memory repo has no remote');
    const status = git('status', '--porcelain', ...(atTop ? [] : ['--', '.']));
    // Kit 3.3.5 E3.2: in candidate mode the warning names the pending work, which may be other sessions'; it never blocks.
    const pending = namePending && status ? status.split(/\r?\n/).filter(Boolean).map(line => line.slice(3)) : [];
    if (status?.trim()) add('WARN', 'repo.uncommitted', '.', null, 'memory repo has uncommitted changes' + (pending.length ? ': ' + pending.slice(0, 5).join(', ') + (pending.length > 5 ? ` (+${pending.length - 5} more)` : '') : ''));
    const ahead = git('rev-list', '--count', '@{upstream}..HEAD');
    if (ahead !== null && Number(ahead) >= caps.repoAhead.warn) add(Number(ahead) >= caps.repoAhead.fail ? 'FAIL' : 'WARN', 'repo.ahead', '.', null, `${Number(ahead)} commits ahead of upstream`, Number(ahead));
  }
  const subtree = fs.existsSync(path.join(dir, '.git')) ? [] : ['--relative', '--', '.'];
  const log = git('-c', 'core.quotepath=off', 'log', '--format=%x00%cs', '--name-only', ...subtree);
  if (log === null) return;
  const dates = new Map();
  let date = null;
  for (const line of log.split(/\r?\n/)) {
    if (line.startsWith('\0')) date = line.slice(1).trim();
    else if (date && line && !dates.has(pathKey(dir, line))) dates.set(pathKey(dir, line), date);
  }
  for (const f of files) {
    if (f.special || (!f.state && !(caps.stale?.types ?? ['project', 'reference']).includes(fmGet(f.data, 'type'))) || fmGet(f.data, 'stable') === true || !dates.has(pathKey(dir, f.file))) continue;
    const days = (new Date(now).getTime() - Date.parse(dates.get(pathKey(dir, f.file)))) / 86400000;
    if (days > caps.staleDays) add('WARN', 'stale', f.file, null, `last committed ${Math.floor(days)} days ago`, Math.floor(days));
  }
}

// A draft lesson keeps what was saved under **Draft:** until it is finished. The text must be at least this long to count as text;
// the lesson tool applies the same floor (and a word floor) when it writes one.
export const DRAFT_MIN_CHARS = 40;
export const DRAFT_MIN_WORDS = 6;
// The text of the **Draft:** paragraph of a lesson body, or null when there is none: the rest of its first line and any
// following lines up to a blank line or the next bold label.
export function draftParagraph(body) {
  const lines = String(body).split(/\r?\n/), at = lines.findIndex(line => /^\*\*Draft:\*\*/.test(line));
  if (at < 0) return null;
  const parts = [lines[at].replace(/^\*\*Draft:\*\*[ \t]*/, '').trim()];
  for (let i = at + 1; i < lines.length && lines[i].trim() && !/^\*\*[^*]+:\*\*/.test(lines[i]); i++) parts.push(lines[i].trim());
  return parts.join(' ').trim();
}
// An allow entry can only go stale for a check this run actually evaluated: memory scope skips the
// repo layer (repo checks and anything under brain/ or docs/), and --hook skips the remote/ahead/dirty checks.
function notEvaluated(entry, scope, hook, noGit = false, inRepo = false, quick = false) {
  if (quick && /^(?:split\.chain|topic\.line|chars\.)/.test(entry.check)) return true;
  if (inRepo && /^repo\.(?:remote|ahead|uncommitted)$/.test(entry.check)) return true;
  if (scope === 'memory' && entry.check === 'kit.manifest') return true;
  if (noGit && /^(?:stale|repo\.(?:not-git|remote|ahead|uncommitted))$/.test(entry.check)) return true;
  if (hook && /^repo\.(?:remote|ahead|uncommitted|skill-version)$/.test(entry.check)) return true;
  if (scope !== 'memory') return false;
  return /^(?:brain\.|repo\.(?:brain-log|brain-index|roadmap|roadmap-order|roadmap-overview|roadmap-no-rotation|roadmap-rotation|agents|skill-version)$)/.test(entry.check) || /^(?:brain|docs)\//.test(pathSpelling(entry.file));
}

// candidate (kit 3.3.5 E3.2): memoryDir is a materialised candidate tree; content checks read it, while git-health checks
// (repo.not-git, stale, repo.remote, repo.uncommitted, repo.ahead) run against the real holder candidate.gitDir.
export function runCheck({ memoryDir, repo, scope = 'all', config = loadConfig(), now = new Date(), today = new Date(now).toISOString().slice(0, 10), hook = false, noGit = false, quick = false, upgradesFile, stagedLinkExists, candidate }) {
  const started = performance.now();
  requireMemory(memoryDir);
  if (candidate) requireMemory(candidate.gitDir);
  const realDir = candidate ? candidate.gitDir : memoryDir;
  if (!['all', 'memory'].includes(scope)) throw new Error('scope must be all or memory');
  if (!validDate(today)) throw new Error('invalid --today date; expected YYYY-MM-DD');
  config = {...config, caps: structuredClone(config.caps)};
  const caps = config.caps, findings = [], externalEdges = [];
  const add = (severity, check, file, line, message, value) => findings.push({ severity, check, file, line,
    message: redact(message), ...(value === undefined ? {} : { value }), allowed: false, reason: null });
  try { if (repo) validateConfigPaths(repo, config); }
  catch (error) {
    add('FAIL', 'config.path', 'memory.config.json', null, error.message);
    return {version: config.engine_version, scope, hook, noGit, quick, inRepo: inRepoMemory(repo, realDir), findings, externalEdges,
      stats: {files: 0, inboxNotes: 0, bytes: 0, largest: {file: null, bytes: 0}, ms: Math.round(performance.now() - started)}};
  }
  // Fixed kit defaults: malformed host groups cannot supply their own fallback.
  const groupDefaults = {
    lesson: {"enforceAfterRepeats": 2, "failAfterRepeats": 4, "lessonOnlyReturns": true},
    guard: {"kitRules": "scripts/memory/enforce-rules.kit.json", "rules": "scripts/memory/enforce-rules.json"},
    router: {"warnBytes": 12288, "failBytes": 16384, "failLineChars": 600, "warnLines": 150, "failLines": 200, "targetBytes": 11264},
    index: {"pinSlackBytes": 1024, "pinWarnRoomBytes": 400, "warnLineChars": 300, "failLineChars": 450, "failBytesAbsolute": 24576, "hotBytes": 8192, "hotReserveBytes": 1024},
    archive: {"failLineChars": 300},
    topic: {"warnBytes": 8192, "failBytes": 20480, "warnLineChars": 2000},
    state: {"warnBytes": 4096, "failBytes": 8192, "maxStateHeadings": 1},
    handovers: {"warnBytes": 3072, "failBytes": 6144, "archiveWarnBytes": 102400, "keepNotes": 20, "windowHours": 24},
    hardRule: {"warnBytes": 2048, "failBytes": 4096},
    description: {"warnChars": 200, "failChars": 400},
    repoAhead: {"warn": 1, "fail": 10},
    brainLog: {"path": "brain/00-system/log.md", "warnBytes": 51200, "failBytes": 102400, "keepEntries": 20},
    brainIndex: {"path": "brain/00-system/index.md", "allPath": "brain/00-system/index-all.md", "maxBytes": 12288, "systemFiles": ["AGENTS.md", "schema.md", "edge-cases.md", "skills-index.md", "log.md", "index-all.md", "agents-background.md", "memory-ladder.md"]},
    roadmap: {"order": "newest-first", "path": "docs/ROADMAP.md", "warnBytes": 61440, "failBytes": 81920, "keepBlocks": 6},
    agents: {"path": "AGENTS.md", "warnBytes": 16384},
    brainNode: {"lengthChecks": false, "warnBodyWords": 350, "warnSummaryChars": 200},
    shelf: {"path": "docs/shelf", "reviewDays": 90},
    brainShared: {"paths": ["brain/_shared/"]},
    roadmapOverview: {"enabled": true, "path": "docs/ROADMAP-OVERVIEW.md"},
    roadmapHistory: {"path": "docs/ROADMAP-HISTORY.md"},
    stale: {"types": ["project", "reference"]},
    checkpoint: {"mode": "all"},
  };
  for (const [group, fallback] of Object.entries(groupDefaults)) {
    if (Object.hasOwn(caps, group) && (caps[group] === null || typeof caps[group] !== 'object' || Array.isArray(caps[group]))) {
      add('FAIL', 'config.caps', 'memory.config.json', null, `caps.${group} has invalid value ${JSON.stringify(caps[group])}; using defaults`);
      caps[group] = structuredClone(fallback);
    }
  }
  // caps.checkpoint.checks is a list, so it is validated here by the checkpoint's own validator (one definition), after the
  // group check above and never in the scalar defaults below: a malformed list is one FAIL and the run goes on.
  try { checkpointChecks(config); }
  catch (error) { add('FAIL', 'config.caps', 'memory.config.json', null, error.message); }
  const capDefaults = {
    handovers: groupDefaults.handovers,
    roadmapOverview: {enabled: true},
    topic: {warnLineChars: 2000},
    lesson: {enforceAfterRepeats: 2, failAfterRepeats: 4, lessonOnlyReturns: true},
    guard: {kitRules: 'scripts/memory/enforce-rules.kit.json', rules: 'scripts/memory/enforce-rules.json'},
    router: {warnLines: 150, failLines: 200, targetBytes: 11264},
    index: {hotReserveBytes: 1024},
  };
  for (const [group, entries] of Object.entries(capDefaults)) for (const [key, fallback] of Object.entries(entries)) {
    const value = caps[group]?.[key];
    if (value === undefined) continue;
    const valid = typeof fallback === 'number' ? Number.isInteger(value) && value > 0 : typeof fallback === 'boolean' ? typeof value === 'boolean' : typeof value === 'string' && value.trim().length > 0;
    if (!valid) {
      add('FAIL', 'config.caps', 'memory.config.json', null, `caps.${group}.${key} has invalid value ${JSON.stringify(value)}; using default ${JSON.stringify(fallback)}`);
      caps[group][key] = fallback;
    }
  }
  caps.handovers = {...groupDefaults.handovers, ...caps.handovers};
  // caps.roadmap.procedure is optional guidance text with no default; an invalid value is a WARN (guidance
  // never blocks a commit or an upgrade), reported once and ignored.
  if (caps.roadmap.procedure !== undefined && (typeof caps.roadmap.procedure !== 'string' || !caps.roadmap.procedure.trim())) {
    add('WARN', 'config.roadmap-procedure', 'memory.config.json', null, `caps.roadmap.procedure has invalid value ${JSON.stringify(caps.roadmap.procedure).slice(0, 80)}; ignoring it`);
    delete caps.roadmap.procedure;
  }
  try { loadUpgrades(upgradesFile); }
  catch (error) { add(error.code==='ENOENT'?'WARN':'FAIL', 'config.upgrades', 'upgrades.json', null, error.code==='ENOENT'?'missing deferred-upgrade ledger':'invalid deferred-upgrade ledger'); }
  let order;
  try { order = roadmapOrder(config); }
  catch (error) { add('FAIL', 'config.roadmap-order', 'memory.config.json', null, `${error.message}; got ${JSON.stringify(caps.roadmap.order)}`); }
  const parseCheck = f => {
    if (f.data.__error) add(f.inbox ? 'WARN' : 'FAIL', 'fm.parse', f.file, 1, 'unclosed frontmatter');
    else if (f.data.__warnings?.length) add('WARN', 'fm.parse', f.file, f.data.__warnings[0].line,
      `${f.data.__warnings.length} frontmatter line(s) not understood`, f.data.__warnings.length);
  };
  const scanSecrets = f => f.text.split(/\r?\n/).forEach((line, i) => {
    for (const [name, pattern] of Object.entries(secrets)) {
      if (pattern.test(line)) { add('FAIL', 'secret', f.file, i + 1, `${f.file}:${i + 1} secret pattern ${name}`); break; }
    }
  });
  // Returns the severity it emitted (null when none), so a check that depends on it reads what was actually done.
  const size = (id, file, bytes, cap) => {
    if (bytes > cap.failBytes) { add('FAIL', id, file, null, `${bytes} bytes (max ${cap.failBytes})`, bytes); return 'FAIL'; }
    if (bytes > cap.warnBytes) { add('WARN', id, file, null, `${bytes} bytes (warn ${cap.warnBytes})`, bytes); return 'WARN'; }
    return null;
  };
  const lineCaps = (f, id, cap) => f.text.split(/\r?\n/).forEach((line, i) => {
    if (line.length > cap.failLineChars) add('FAIL', id, f.file, i + 1, `line is ${line.length} chars (max ${cap.failLineChars})`, line.length);
    else if (line.length > cap.warnLineChars) add('WARN', id, f.file, i + 1, `line is ${line.length} chars (warn ${cap.warnLineChars})`, line.length);
  });
  const files = memoryFiles(memoryDir), memoryNames = memoryNameIndex(files);
  const knownChecks = gateCheckIds(read(path.join(toolDir, 'memory-check.mjs')));
  const guard = repo ? loadRules({repo, config}) : {rules: [], errors: []};
  const relativeRules = file => path.relative(repo, file).replaceAll('\\', '/');
  const ruleProblems = new Set();
  const ruleProblem = (severity, file, message) => {
    const relative = relativeRules(file), key = `${relative}\0${message}`;
    if (ruleProblems.has(key)) return;
    ruleProblems.add(key);
    add(severity, 'enforce.rules', relative, null, message);
  };
  for (const error of guard.errors) if (fs.existsSync(error.file)) {
    const relative = relativeRules(error.file);
    const reason = error.reason.replaceAll(error.file, relative);
    const message = reason === `rules file ${relative} is not valid JSON` ? reason : `rules file ${relative}: ${reason}`;
    ruleProblem('FAIL', error.file, message);
  }
  if (repo) {
    const kitFile = caps.guard?.kitRules ? path.resolve(repo, caps.guard.kitRules) : path.join(toolDir, 'enforce-rules.kit.json');
    let settings;
    try { settings = JSON.parse(read(path.join(repo, '.claude/settings.json'))); } catch {}
    const hasGuard = value => value && typeof value === 'object' && (typeof value.command === 'string' && value.command.includes('memory-guard.mjs') || Object.values(value).some(hasGuard));
    if (!fs.existsSync(kitFile) && hasGuard(settings?.hooks)) ruleProblem('WARN', kitFile, `rules file ${relativeRules(kitFile)} is missing; the command guard has no kit rules; run upgrade`);
    // Kit 3.4.0: an installed project shows at once when its close-out hooks are missing or point at a missing script.
    if (fs.existsSync(path.join(repo, 'scripts/memory/KIT.json'))) {
      const commands = [], collect = value => { if (value && typeof value === 'object') { if (typeof value.command === 'string') commands.push(value.command.trim()); Object.values(value).forEach(collect); } };
      collect(settings?.hooks);
      // Only a project whose Claude Code settings carry the kit's own hooks is expected to carry these; other agents have no settings.
      const kitWired = commands.some(c => /memory-(?:check|guard)\.mjs/.test(c));
      // Each hook must sit under its own event (and, for edits, the edit tools' matcher); the command alone is not enough.
      const wiredAt = (event, word, matcher) => [settings?.hooks?.[event]].flat().some(entry => entry && (matcher === undefined || entry.matcher === matcher) &&
        [entry.hooks].flat().some(h => typeof h?.command === 'string' && h.command.includes('memory-closeout.mjs') && h.command.trim().split(/\s+/).pop() === word));
      const places = [['SessionStart', 'session-start'], ['PreToolUse', 'edit', 'Edit|Write|MultiEdit|NotebookEdit'], ['UserPromptSubmit', 'prompt'], ['Stop', 'stop'], ['PreCompact', 'precompact']];
      const words = places.map(p => p[1]), missing = places.filter(([event, word, matcher]) => !wiredAt(event, word, matcher)).map(p => p[1]);
      const warn = kitWired && missing.length > 0, fail = missing.length < words.length && !fs.existsSync(path.join(repo, 'scripts/memory/memory-closeout.mjs'));
      // The opt-out is read only when there is something to report: finding the main checkout costs git processes on every gate run.
      let local = {};
      if (warn || fail) try { local = JSON.parse(read(path.join(fs.statSync(path.join(repo, '.git')).isFile() ? mainWorktree(repo) : repo, 'scripts/memory/KIT.local.json'))); } catch {}
      if (warn && local.closeout !== false) add('WARN', 'hooks.closeout', '.claude/settings.json', null, `close-out hooks not wired (${missing.join(', ')}); run the kit upgrade, or set closeout: false in scripts/memory/KIT.local.json`);
      if (fail && local.closeout !== false) add('FAIL', 'hooks.closeout', '.claude/settings.json', null, 'close-out hooks are wired but scripts/memory/memory-closeout.mjs is missing; run the kit upgrade');
    }
  }
  const lessonIds = new Set(files.map(f => lessonIdentity(f.file)).filter(Boolean));
  for (const rule of guard.rules) for (const id of [rule.lesson ?? []].flat()) if (!lessonIds.has(id))
    ruleProblem('FAIL', rule.file, `rules file ${relativeRules(rule.file)}: rule ${rule.id}: lesson #${id} not found`);
  if (!quick) {
    const problems = scanChains(memoryDir, files).problems;
    if (problems.length) add('WARN', 'split.chain', 'MEMORY.md', null, `${problems.length} split-chain problems (back links, numbering, parent order); run memory-chains.mjs scan, then repair --write`, problems.length);
    const max = caps.topic.warnLineChars ?? 2000;
    for (const f of scanLines(memoryDir, max, files)) if (f.long)
      add('WARN', 'topic.line', f.file, f.line, `${f.long} lines over ${max} characters (${f.repairable} repairable), first at line ${f.line}; memory-chains.mjs lines --write recuts paragraphs; list items and lines without a sentence end need a hand cut`, f.long);
    for (const f of files.filter(f => !isGenerated(f.text))) for (const hit of scanChars(f.text)) {
      if (hit.check === 'chars.replacement') add('WARN', 'chars.replacement', f.file, hit.line, hit.message, hit.value);
      if (hit.check === 'chars.mojibake') add('WARN', 'chars.mojibake', f.file, hit.line, hit.message, hit.value);
      if (hit.check === 'chars.lost-dash') add('WARN', 'chars.lost-dash', f.file, hit.line, hit.message, hit.value);
    }
  }
  const reachable = ladderWalk(memoryDir, files);
  const listed = new Set(files.filter(f => f.special === 'index').flatMap(f => mdLinks(f.text).map(link => pathKey(memoryDir, link))));
  for (const f of files) {
    if (f.special || f.stub || f.state || /(?:^|[-_.])notes(?:[-_.]|$)/i.test(f.file)) continue;
    const key = pathKey(memoryDir, f.file);
    if ((routes(f.data).length || listed.has(key)) && !reachable.has(key))
      add('WARN', 'index.unreachable', f.file, null, 'not reachable from MEMORY.md through index and catalog pages');
  }
  const memoryPaths = new Set(files.map(f => pathKey(memoryDir, f.file)));
  let brainFiles = [];
  try { if (repo) brainFiles = brainPaths(repo, config); }
  catch (error) { add('FAIL', 'config.path', 'memory.config.json', null, error.message); }
  const brains = brainFiles.map(file => {
    const text = read(path.join(repo, config.brain?.dir ?? 'brain', file));
    return { file: `${config.brain?.dir ?? 'brain'}/${file}`, inbox: pathSpelling(file).startsWith('99-inbox/'), text, ...parseFrontmatter(text) };
  });
  const untypedBrain = !brains.some(f => fmGet(f.data, 'id') && fmGet(f.data, 'type'));
  const brainNames = brainNamesFromNodes(brains);
  const brainSubjects = new Set(brains.map(f => fmGet(f.data, 'id')).filter(id => typeof id === 'string')
    .map(id => id.replace(/^[a-z]{3}-/, '').replace(/-\d{4}-\d{2}(?:-\d{2})?$/, '')));
  const names = new Map(), linked = new Set();
  for (const f of files) {
    const name = fmGet(f.data, 'name');
    if (name) {
      if (names.has(name)) add('FAIL', 'name.duplicate', f.file, null, `name also used by ${names.get(name)}`);
      else names.set(name, f.file);
      if (pathSpelling(String(name)) !== pathSpelling(stem(f.file))) add('WARN', 'name.mismatch', f.file, null, 'name differs from filename');
    }
    if (f.special) {
      for (const target of mdLinks(f.text)) {
        const absolute = pathKey(memoryDir, target);
        linked.add(absolute);
        const exists = stagedLinkExists?.(target) ?? (fs.existsSync(absolute) && fs.statSync(absolute).isFile());
        if (!memoryPaths.has(absolute) && !exists) {
          const line = f.text.split(/\r?\n/).findIndex(text => mdLinks(text).includes(target)) + 1;
          add('FAIL', 'link.dead', f.file, line || null, `missing target ${target}`);
        }
      }
    }
  }
  // Backgrounds are reached through their topic, not duplicated in ARCHIVE.
  // Walk only existing memory targets from the established navigation roots;
  // unrooted cycles must remain orphans.
  const byPath = new Map(files.map(f => [pathKey(memoryDir, f.file), f]));
  const queue = [...linked], visited = new Set();
  for (let i = 0; i < queue.length; i++) {
    const key = queue[i];
    if (visited.has(key)) continue;
    visited.add(key);
    const parent = byPath.get(key);
    if (!parent) continue;
    for (const target of mdLinks(parent.text)) {
      const absolute = pathKey(memoryDir, target);
      if (byPath.has(absolute)) {
        if (!linked.has(absolute)) { linked.add(absolute); queue.push(absolute); }
      } else if (/-background(?:-\d+)?\.md$/i.test(target)) {
        add('FAIL', 'link.dead', parent.file, null, `missing background target ${target}`);
      }
    }
  }
  if (!files.some(f => f.special === 'router')) add('FAIL', 'router.missing', 'MEMORY.md', null, 'router is missing');
  for (const f of files) {
    if (f.special === 'router') {
      const sized = size('router.size', f.file, f.bytes, caps.router); lineCaps(f, 'router.line', caps.router);
      // The target applies from just above targetBytes up to the point where router.size takes over.
      const target = caps.router.targetBytes ?? 11264, number = n => n.toLocaleString('en-US');
      // A group without a usable warn line (an older or partial configuration) has none to name: never print a missing value.
      const warnNote = Number.isFinite(caps.router.warnBytes) ? `, warn ${number(caps.router.warnBytes)}` : '';
      if (!sized && f.bytes > target) add('WARN', 'router.target', f.file, null, `${number(f.bytes)} bytes (target ${number(target)}${warnNote}); move detail down a layer into an index or topic, never raise the router limits`, f.bytes);
      const lines = f.text ? f.text.replace(/\r?\n$/, '').split(/\r?\n/).length : 0;
      if (lines > (caps.router.failLines ?? 200)) add('FAIL', 'router.lines', f.file, null, `${lines} lines (max ${caps.router.failLines ?? 200}; Claude Code loads only the first 200 lines of MEMORY.md)`, lines);
      else if (lines > (caps.router.warnLines ?? 150)) add('WARN', 'router.lines', f.file, null, `${lines} lines (warn ${caps.router.warnLines ?? 150}; Claude Code loads only the first 200 lines of MEMORY.md)`, lines);
    }
    if (f.special === 'index') {
      if (!isGenerated(f.text) && !f.stub) {
      const pin = config.pins[pinKey(config.pins, f.file)];
      if (pin === undefined) add('FAIL', 'index.missing-pin', f.file, null, 'index has no pin');
      else if (f.bytes > pin) add('FAIL', 'index.pin', f.file, null, `${f.bytes} bytes exceeds pin ${pin}`, f.bytes);
      else if (pin - f.bytes < caps.index.pinWarnRoomBytes) add('WARN', 'index.pin', f.file, null, `${pin - f.bytes} bytes of pin room remain`, f.bytes);
      }
      if ((!isGenerated(f.text) || /-all(?:-\d+)?\.md$/.test(f.file)) && f.bytes > caps.index.failBytesAbsolute) add('FAIL', 'index.size', f.file, null, `${f.bytes} bytes (max ${caps.index.failBytesAbsolute})`, f.bytes);
      lineCaps(f, 'index.line', caps.index);
    }
    if (f.special === 'archive') lineCaps(f, 'archive.line', caps.archive);
    if (f.topic) size('topic.size', f.file, f.bytes, caps.topic);
    if (f.state) {
      size('state.size', f.file, f.bytes, caps.state);
      const headings = f.text.split(/\r?\n/).filter(line => /^#{1,6}[ \t].*\b(RESUME|CURRENT)\b/i.test(line));
      if (headings.length > caps.state.maxStateHeadings) add('FAIL', 'state.headings', f.file, null, `${headings.length} state headings (max ${caps.state.maxStateHeadings})`, headings.length);
    }
    if (f.hardRule) size('hardrule.size', f.file, f.bytes, caps.hardRule);
    if (!f.special) {
      const desc = fmGet(f.data, 'description');
      if (!f.data.__error && (typeof desc !== 'string' || !desc.trim())) add('FAIL', 'desc.missing', f.file, null, 'description is missing');
      else if (typeof desc === 'string') {
        const words = descriptionWords(desc);
        if (words && ((' ' + descriptionWords(stem(f.file)) + ' ').includes(' ' + words + ' ') || words === descriptionWords(fmGet(f.data, 'name'))))
          add('WARN', 'desc.slug', f.file, null, 'description only restates the filename or name; add useful context');
        if (desc.length > caps.description.failChars) add('FAIL', 'desc.length', f.file, null, `description is ${desc.length} chars (max ${caps.description.failChars})`, desc.length);
        else if (desc.length > caps.description.warnChars) add('WARN', 'desc.length', f.file, null, `description is ${desc.length} chars (warn ${caps.description.warnChars})`, desc.length);
        if (/Newest:/i.test(desc)) add('FAIL', 'desc.changelog', f.file, null, 'description contains a changelog marker');
      }
      if (!f.stub && !linked.has(pathKey(memoryDir, f.file))) add('WARN', 'link.orphan', f.file, null, 'file is not reachable from router, index or archive');
    }
    if (f.stub) {
      const moved = fmGet(f.data, 'moved_to');
      for (const target of Array.isArray(moved) ? moved : [moved]) {
        if (!stubTargetExists(target, memoryDir, repo, config, stagedLinkExists)) add('FAIL', 'stub.target', f.file, null, `moved_to target is missing or invalid: ${String(target)}`);
      }
    }
    const pointer = fmGet(f.data, 'brain');
    if (pointer !== undefined) {
      if (typeof pointer !== 'string' || !pointer.replaceAll('\\', '/').startsWith((config.brain?.dir ?? 'brain').replaceAll('\\', '/') + '/') || !stubTargetExists(pointer, memoryDir, repo, config, stagedLinkExists))
        add('FAIL', 'brain.pointer', f.file, null, 'brain pointer target is missing or invalid');
    } else if (['project', 'reference'].includes(fmGet(f.data, 'type')) && brainSubjects.has(fmGet(f.data, 'name'))) {
      add('WARN', 'brain.pointer-missing', f.file, null, 'same-subject brain node exists; add a brain pointer');
    }
    for (const target of new Set(wikilinks(f.text))) {
      if (!memoryWikilink(target, memoryNames, brainNames)) add('WARN', 'wikilink.dead', f.file, null, `unresolved wikilink ${target}`);
    }
    parseCheck(f);
    scanSecrets(f);
  }
  const handovers = handoverFiles(memoryDir);
  for (const f of handovers) {
    scanSecrets(f);
    if (f.error) { add('FAIL', 'handover.read', f.file, null, f.error); continue; }
    if (f.kind === 'note') {
      size('handover.size', f.file, f.bytes, caps.handovers);
      if (!f.valid) add('FAIL', 'handover.frontmatter', f.file, null, 'invalid time, branch, sha or mode (or malformed note)');
    } else if (f.kind === 'archive') {
      if (f.bytes > caps.handovers.archiveWarnBytes) add('WARN', 'handover.archive-size', f.file, null, `${f.bytes} bytes (warn ${caps.handovers.archiveWarnBytes})`, f.bytes);
    } else add('WARN', 'handover.stray', f.file, null, 'unrecognised handover file');
  }
  const looseCount = handovers.filter(f => f.kind === 'note').length;
  if (looseCount > caps.handovers.keepNotes + 20) add('WARN', 'handover.count', 'handovers/', null, `${looseCount} loose notes; rotate handovers`, looseCount);
  const casebook = lessonCases();
  const generated = files.some(f => isGenerated(f.text));
  const families = routerFamilies(read(path.join(memoryDir, 'MEMORY.md')), memoryDir);
  for (const [family, trigger] of families) if (!hasTrigger(trigger)) add('FAIL', 'route.trigger', 'MEMORY.md', null, `family ${family} has no OPEN/trigger line; add OPEN BEFORE or WHEN to its routing row`);
  for (const f of files.filter(f => f.special === 'index' && isGenerated(f.text) && !/-all(?:-\d+)?\.md$/i.test(f.file)))
    if (!hasTrigger(f.text.split(/\r?\n/).slice(0,8).join('\n'))) add('FAIL', 'index.trigger', f.file, null, 'generated hot page has no trigger in its first 8 lines; fix its router row and regenerate');
  for (const f of files.filter(f => !f.special && !f.stub)) {
    const id = lessonIdentity(f.file) ?? f.file;
    const future = (field, value) => {
      if (typeof value !== 'string') return;
      const date = value.slice(0, 10);
      if (!validDate(date) || date <= today) return;
      const message = `${field} ${date} is later than today (${today})`;
      if ((Date.parse(date) - Date.parse(today)) / 86400000 > 1) add('FAIL', 'date.future', f.file, null, message);
      else add('WARN', 'date.future', f.file, null, message);
    };
    future('date', lessonField(f.data, 'date')); future('modified', lessonField(f.data, 'modified'));
    const rawRepeats = lessonField(f.data, 'repeats'), enforced = lessonField(f.data, 'enforced');
    const validRepeats = rawRepeats === undefined || (Array.isArray(rawRepeats) && rawRepeats.every(e => typeof e === 'string' && e.length <= 200 && REPEAT_ENTRY.test(e) && validDate(e.slice(0, 10))));
    if (!validRepeats) add('FAIL', 'lesson.repeats', f.file, null, 'repeat entries must read "YYYY-MM-DD <slip|not-recalled|rule-wrong|new-case|legacy>: note", at most 200 characters');
    const repeats = validRepeats ? rawRepeats ?? [] : [];
    for (const entry of Array.isArray(rawRepeats) ? rawRepeats : []) future('repeats', entry);
    future('enforced', enforced);
    let decision = typeof enforced === 'string' && !/[\r\n]/.test(enforced) && /^(\d{4}-\d{2}-\d{2}) (hard-rule|check|hook|lesson-only) (\S[^\r\n]*)$/.exec(enforced);
    let validDecision = enforced === undefined;
    if (decision && validDate(decision[1])) {
      const [, , kind, where] = decision;
      const repoFile = () => {
        if (!repo) return false;
        try {
          const target = fs.realpathSync(path.resolve(repo, where)), relative = path.relative(fs.realpathSync(repo), target);
          return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative) && fs.statSync(target).isFile();
        } catch { return false; }
      };
      validDecision = kind === 'lesson-only' ? where.trim().length >= 10 : kind === 'hard-rule' ? files.some(item => item.hardRule && pathKey(memoryDir, item.file) === pathKey(memoryDir, where)) : kind === 'hook' ? !repo || repoFile() : knownChecks.includes(where) || repoFile();
      const rulesPaths = repo ? [caps.guard?.kitRules ?? path.join(toolDir, 'enforce-rules.kit.json'), caps.guard?.rules ?? 'scripts/memory/enforce-rules.json'].map(p => pathKey(repo, p)) : [];
      if (repo && validDecision && kind === 'hook' && rulesPaths.includes(pathKey(repo, where)) && !guard.rules.some(r => [r.lesson ?? []].flat().includes(id)))
        ruleProblem('WARN', path.resolve(repo, where), `rules file ${relativeRules(path.resolve(repo, where))}: lesson enforced by hook ${relativeRules(path.resolve(repo, where))} but no rule names #${id}`);
    }
    if (!validDecision) add('WARN', 'lesson.enforced', f.file, null, 'enforced must name a valid date and hard-rule card, check, repo hook file or lesson-only reason of at least 10 characters');
    if (!validDecision) decision = null;
    if (validRepeats) {
      const count = decision ? repeats.filter(e => e.slice(0, 10) > decision[1]).length : repeats.length;
      const returns = !decision || decision[2] !== 'lesson-only' || (caps.lesson?.lessonOnlyReturns ?? true);
      if (returns && count >= Math.min(decision ? 1 : caps.lesson?.enforceAfterRepeats ?? 2, caps.lesson?.failAfterRepeats ?? 4)) {
        const fail = count >= (caps.lesson?.failAfterRepeats ?? 4);
        let message = decision ? decision[2] === 'lesson-only' ? `repeated ${count} times after the lesson-only decision on ${decision[1]}; decide again: enforce it or record lesson-only anew` : `repeated ${count} times after the decision on ${decision[1]} (${decision[2]} ${decision[3]}); decide again` : fail ? failSentence({count, id}) : enforceSentence({count, last: repeats.map(e => e.slice(0, 10)).sort().at(-1), id});
        if (!validDecision) message += '; the recorded decision is invalid: enforced must name a valid date and hard-rule card, check, repo hook file or lesson-only reason of at least 10 characters';
        if (fail) add('FAIL', 'lesson.enforce', f.file, null, message, count);
        else add('WARN', 'lesson.enforce', f.file, null, message, count);
      }
    }
    if (repeats.length && !String(lessonField(f.data, 'trigger') ?? '').trim()) add('WARN', 'lesson.trigger', f.file, null, 'repeated lesson has no trigger; add metadata.trigger ("before ..." or "when ...")');
    if (/^lesson-.*\.md$/.test(f.file)) {
      const takeaway = lessonField(f.data, 'takeaway');
      if (takeaway !== undefined && !['fix', 'method', 'know'].includes(takeaway)) add('WARN', 'lesson.takeaway', f.file, null, `takeaway ${JSON.stringify(takeaway)} must be fix, method or know`);
      const kindCase = lessonField(f.data, 'kind_case');
      if (kindCase !== undefined) {
        if (casebook.missing) add('WARN', 'kind.case', f.file, null, `LESSON-KINDS.md is missing; cannot validate kind case ${String(kindCase)}`);
        else if (!casebook.ids.has(kindCase)) add('WARN', 'kind.case', f.file, null, `unknown kind case ${String(kindCase)}; see LESSON-KINDS.md`);
        else if (casebook.superseded.has(kindCase)) add('WARN', 'kind.case-superseded', f.file, null, `kind case ${kindCase} is superseded by ${casebook.superseded.get(kindCase)}; relabel with classify --write`);
      }
      const kind = lessonField(f.data, 'kind');
      if (kind !== undefined && !KINDS.includes(kind)) add('FAIL', 'lesson.kind', f.file, null, `kind "${String(kind)}" is not mistake, practice or observation`);
      const body = f.body.replace(/^\s*\S[^\n]*(?:\n|$)/, ''), lines = body.split(/\r?\n/), prompts = [];
      for (let i = 0; i < lines.length; i++) if (/^\*\*(?:Why|How to apply):\*\*$/.test(lines[i].trim())) prompts.push(i);
      // A draft lesson (a `draft:` line under metadata) is a lesson saved for later: its empty prompts are the point of it, so it is
      // counted by one warning each, and it fails only when it has lost its date or its text.
      const draft = lessonField(f.data, 'draft');
      if (draft !== undefined) {
        add('WARN', 'lesson.draft', f.file, null, `draft since ${typeof draft === 'string' ? draft : 'an unknown date'}: fill Why and How to apply, then delete the draft line`);
        if (typeof draft !== 'string' || !validDate(draft)) add('FAIL', 'lesson.draft-text', f.file, null, 'the draft line must carry the date the draft was saved (YYYY-MM-DD)');
        else if ((draftParagraph(f.body) ?? '').length < DRAFT_MIN_CHARS) add('FAIL', 'lesson.draft-text', f.file, null, `the **Draft:** paragraph is missing or under ${DRAFT_MIN_CHARS} characters: a draft without its text is damaged; write the lesson in the file and delete the draft line`);
      } else if (prompts.some((at, i) => !lines.slice(at + 1, prompts[i + 1] ?? lines.length).join('\n').trim())) add('FAIL', 'lesson.unfilled-body', f.file, null, 'fill the empty **Why:** / **How to apply:** section');
      if (generated && !routes(f.data).length) add('FAIL', 'route.missing', f.file, null, 'lesson has no route');
      if (fmGet(f.data, 'description') === 'TODO') add('FAIL', 'lesson.unfilled', f.file, null, 'fill the TODO description');
    }
    for (const route of routes(f.data)) if (!families.has(route)) add('FAIL', 'route.unknown', f.file, null, `unknown route ${route}; known families: ${[...families.keys()].join(', ')}`);
    const hookText = lessonField(f.data, 'hook');
    if (hookText !== undefined && (typeof hookText !== 'string' || hookText.length > 200)) add('FAIL', 'lesson.hook', f.file, null, 'hook must be a string of at most 200 characters');
  }
  if (generated) {
    try {
      const expected = generateMemoryIndex({memoryDir, config});
      for (const [file, text] of Object.entries(expected.pages)) if (read(path.join(memoryDir, file)).replace(/\r\n/g, '\n') !== text)
        add('FAIL', 'index.stale', file, null, 'regenerate with memory-index.mjs --write');
      for (const file of expected.removed) add('FAIL', 'index.stale', file, null, 'obsolete generated page; run memory-index.mjs --write');
      for (const family of expected.overflow) {
        const split=expected.hotBudgets[family],number=n=>n.toLocaleString('en-US');
        add('WARN','index.hot-budget',`INDEX-${family}.md`,null,`INDEX-${family}.md topics ${number(split.topics)} + pins ${number(split.pins)} of ${number(split.budget)} bytes; topics never leave the hot page: number the lessons (LESSON-CONVERSION.md)`,split.total);
      }
      // The free bytes of each hot page before the recent-lesson fill (memory-index hotBudgets), per page.
      const reserve = caps.index.hotReserveBytes ?? 1024, number = n => n.toLocaleString('en-US');
      for (const [family, split] of Object.entries(expected.hotBudgets)) {
        const free = split.budget - split.total;
        if (free < reserve) add('WARN','index.hot-reserve',`INDEX-${family}.md`,null,`INDEX-${family}.md has ${number(free)} of ${number(split.budget)} hot bytes free before recent lessons (reserve ${number(reserve)}); move a topic or pin down a layer, never raise hotBytes`,split.total);
      }
    } catch (error) { add('FAIL', 'index.stale', 'MEMORY.md', null, error.message + '; run memory-index.mjs --write'); }
  }
  const lessons = files.filter(f => lessonIdentity(f.file));
  const missingKinds = lessons.filter(f => lessonField(f.data, 'kind') === undefined).length;
  if (missingKinds) add('WARN', 'lesson.kind-missing', 'MEMORY.md', null, `${missingKinds} lessons have no metadata.kind; classify them with memory-lesson.mjs classify FILE --write`, missingKinds);
  if (lessons.length) {
    const seen = new Set();
    for (const f of lessons) {
      const number = lessonIdentity(f.file);
      if (seen.has(number)) add('FAIL', 'lessons.duplicate', f.file, null, `duplicate lesson number ${number}`, lessons.filter(item => lessonIdentity(item.file) === number).length);
      seen.add(number);
    }
    for (const f of files.filter(f => ['router', 'index'].includes(f.special))) {
      if (f.special === 'router' || /^INDEX-craft-/.test(f.file)) {
        for (const citation of lessonCitations(f.text)) {
          const id = citationId(citation.number), line = f.text.slice(0, citation.index).split('\n').length;
          if (!seen.has(id)) add('FAIL', 'lessons.cite', f.file, line, `#${citation.number} has no matching lesson file`);
          const targetNumber = /(?:^|[/<])lesson-(\d+[a-z]*)-/.exec(citation.target ?? '')?.[1];
          if (targetNumber && citationId(targetNumber) !== id) add('FAIL', 'lessons.cite', f.file, line, `#${citation.number} links to lesson #${targetNumber}; numbers must match`);
        }
      }
    }
  }
  if (noGit) add('WARN', 'repo.git-skipped', '.', null, 'git health and committed-age checks skipped (--no-git)');
  else gitState(realDir, files, caps, today, add, hook, inRepoMemory(repo, realDir), {namePending: Boolean(candidate)});
  if (scope === 'all' && repo) {
    const receiptFile = path.join(repo, 'scripts/memory/KIT.json');
    const manifestFile = path.join(repo, 'scripts/memory/MANIFEST.json');
    if (fs.existsSync(receiptFile)) {
      const warn = (file, error) => add('WARN', 'kit.manifest', file, null,
        error.code === 'ENOENT' ? 'missing: ' + file : String(error.message).replace(/[\r\n]+/g, ' '));
      try {
      // Kit 3.3.6 item 8: a fifo, socket or device is refused before the read (one WARN below, as for any unreadable receipt).
      regularFileOrAbsent(receiptFile, 'scripts/memory/KIT.json'); regularFileOrAbsent(manifestFile, 'scripts/memory/MANIFEST.json');
      const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8')), manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      for (const [file, expected] of Object.entries(manifest.files)) {
        try {
        const absolute = path.resolve(repo, file), relative = path.relative(repo, absolute);
        if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('manifest path escapes repository');
        regularFileOrAbsent(absolute, file);
        const actual = createHash('sha256').update(fs.readFileSync(absolute, 'utf8').replace(/\r\n/g, '\n')).digest('hex');
        if (actual !== expected) {
          add('WARN', 'kit.manifest', file, null, 'edited locally: ' + file);
          if (receipt.version === manifest.version && /^scripts\/memory\/.*\.mjs$/.test(file)) add('FAIL', 'kit.version', file, null, 'same version, different engine');
        }
        } catch (error) { warn(file, error); }
      }
      for (const name of ['memory-ladder', 'memory-review']) {
        const file = '.claude/skills/' + name + '/SKILL.md';
        try {
        const version = fmGet(parseFrontmatter(read(path.join(repo, file))).data, 'engine_version');
        if (version !== receipt.version) add('WARN', 'kit.manifest', file, 1, 'kit version ' + receipt.version + ', skills ' + (version ?? 'missing'));
        } catch (error) { warn(file, error); }
      }
      } catch (error) { warn('scripts/memory/MANIFEST.json', error); }
    }
    if (!hook) for (const name of ['memory-ladder', 'memory-review']) {
      const file = `.claude/skills/${name}/SKILL.md`, absolute = path.join(repo, file);
      if (!fs.existsSync(absolute)) continue;
      let version;
      try { const data = parseFrontmatter(read(absolute)).data; version = data.metadata?.engine_version ?? data.engine_version;
        if (Object.hasOwn(data, 'engine_version')) add('WARN', 'repo.skill-version', file, 1, 'legacy top-level engine_version; upgrade the skill to metadata.engine_version'); }
      catch (error) { add('WARN', 'repo.skill-version', file, null, error.message); continue; }
      if (version !== config.engine_version) add('WARN', 'repo.skill-version', file, 1,
        `engine_version ${version ?? 'missing'}; expected ${config.engine_version}`);
    }
    const secretFiles = [
      ...walkMd(path.join(repo, config.brain?.dir ?? 'brain')).map(file => `${config.brain?.dir ?? 'brain'}/${file}`),
      'AGENTS.md', 'CLAUDE.md',
      ...listMd(path.join(repo, 'docs')).filter(file => /^ROADMAP.*\.md$/i.test(file)).map(file => `docs/${file}`),
    ];
    // Kit 3.3.6 item 8: a named file that is a fifo, socket or device is never read: the scan and the size check each say so
    // in one WARN under their own id, and the checks that need the roadmap's text are skipped.
    for (const file of secretFiles) {
      let text;
      try { text = read(path.join(repo, file)); }
      catch (error) { if (error.code !== 'ENOTFILE') throw error; add('WARN', 'secret', file, null, `${file} is not a regular file; not scanned`); continue; }
      scanSecrets({ file, text });
    }
    const repoText = {};
    for (const [key, id] of [['brainLog', 'repo.brain-log'], ['roadmap', 'repo.roadmap'], ['agents', 'repo.agents']]) {
      try { repoText[key] = read(path.join(repo, caps[key].path)); }
      catch (error) { if (error.code !== 'ENOTFILE') throw error; repoText[key] = null; add('WARN', id, caps[key].path, null, `${caps[key].path} is not a regular file`); continue; }
      size(id, caps[key].path, utf8Bytes(repoText[key]), caps[key]);
    }
    if (caps.brainIndex && !untypedBrain) {
    try {
      const generated = generateIndex({ repo, config });
      const {pairs} = brainIndexPairs(repo, config, generated);
      for (const [file, text] of pairs) if (normalizeEol(read(path.join(repo, file))) !== normalizeEol(text))
        add('WARN', 'repo.brain-index', file, null, 'generated index stale; regenerate with brain-index.mjs --write (hand-written index preserved)');
    } catch (error) { add('WARN', 'repo.brain-index', caps.brainIndex.path, null, error.message); }
    }
    const roadmap = repoText.roadmap, open = roadmap === null ? null : /^## Open work\b[^\r\n]*\r?\n/m.exec(roadmap);
    if (open) {
      const rest = roadmap.slice(open.index + open[0].length), end = /^#{1,3} /m.exec(rest);
      const dates = [...rest.slice(0, end?.index ?? rest.length).matchAll(/^\*\*(\d{4}-\d{2}-\d{2})[^\r\n]*(?:\r?\n|$)/gm)].map(m => m[1]).filter(validDate);
      if (order && dates.length > 1 && (order === 'newest-first' ? dates[0] < dates.at(-1) : dates[0] > dates.at(-1)))
        add('WARN', 'repo.roadmap-order', caps.roadmap.path, null, `Open work dates contradict ${order}: first ${dates[0]}, last ${dates.at(-1)}`);
    }
    // The no-rotation warning applies when the roadmap is over the warn line and the existing rotation planner (run here
    // without writes, with the configured order and limits) reports no removable bytes. An invalid order already has
    // config.roadmap-order; any other planner refusal (keepBlocks, a block date, an unreadable history) is
    // repo.roadmap-rotation, never this warning.
    const roadmapBytes = roadmap === null ? 0 : utf8Bytes(roadmap);
    if (order !== undefined && roadmapBytes > caps.roadmap.warnBytes) {
      try {
        const plan = rotateRoadmap({ repo, config, write: false, today });
        if (!(plan.bytesRemoved > 0)) {
          const procedure = typeof caps.roadmap.procedure === 'string' ? caps.roadmap.procedure.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
          add('WARN', 'repo.roadmap-no-rotation', caps.roadmap.path, null, `${roadmapBytes} bytes (warn ${caps.roadmap.warnBytes}); rotation has nothing it may move; ${procedure ? `follow this project's procedure: ${procedure}` : 'follow the procedure in ROADMAPS.md that fits this roadmap (never a restructure) and name it in caps.roadmap.procedure'}`, roadmapBytes);
        }
      } catch (error) { add('WARN', 'repo.roadmap-rotation', caps.roadmap.path, null, `rotation cannot be planned: ${String(error.message).replace(/[\r\n]+/g, ' ')}`); }
    }
    if (caps.roadmapOverview.enabled !== false && roadmap !== null && fs.existsSync(path.join(repo, caps.roadmap.path))) try {
      if (!overviewFresh({ repo, config }))
        add('WARN', 'repo.roadmap-overview', caps.roadmapOverview.path, null, 'stale or missing; regenerate with roadmap-overview.mjs --write');
    } catch (error) { add('WARN', 'repo.roadmap-overview', caps.roadmapOverview.path, null, error.message); }
    for (const rel of walkMd(path.join(repo, caps.shelf.path))) {
      const file = `${caps.shelf.path}/${rel}`, data = parseFrontmatter(read(path.join(repo, file))).data;
      for (const key of ['status', 'shelved', 'review']) {
        if (key === 'status' ? fmGet(data, key) !== 'shelved' : !validDate(fmGet(data, key))) add('FAIL', 'shelf.frontmatter', file, null, `missing or invalid ${key}`);
      }
      const shelved = fmGet(data, 'shelved'), review = fmGet(data, 'review');
      if (validDate(shelved) && validDate(review)) {
        if ((Date.parse(review) - Date.parse(shelved)) / 86400000 > caps.shelf.reviewDays)
          add('FAIL', 'shelf.frontmatter', file, null, `shelved ${shelved}, review ${review}: exceeds ${caps.shelf.reviewDays}-day limit`);
        if (today >= review) add('WARN', 'shelf.review-due', file, null, `review due ${review} (shelved ${shelved})`);
      }
    }
    const unresolved = (f, key, target, message) => {
      if (resolveWikilink(target, name => brainNames.has(pathSpelling(name)))) return;
      if (caps.brainShared.paths.some(prefix => pathSpelling(f.file).startsWith(pathSpelling(prefix.replace(/\/$/, '') + '/')))) externalEdges.push({ file: f.file, key, target });
      else add('WARN', 'brain.edge', f.file, null, message);
    };
    const ids = new Map();
    for (const f of brains) {
      parseCheck(f);
      const id = fmGet(f.data, 'id');
      const plainNote = untypedBrain && id === undefined && fmGet(f.data, 'type') === undefined;
      if (!f.inbox && !plainNote && (!id || !fmGet(f.data, 'type'))) add('FAIL', 'brain.frontmatter', f.file, null, 'node requires id and type');
      const idKey = `${pathSpelling(f.file).startsWith(pathSpelling(`${config.brain?.dir ?? 'brain'}/_shared/`)) ? 'shared' : 'project'}:${id}`;
      if (id && ids.has(idKey)) add('FAIL', 'brain.duplicate-id', f.file, null, `id also used by ${ids.get(idKey)}`);
      else if (id) ids.set(idKey, f.file);
      for (const key of edgeFields) {
        for (const target of wikilinks(JSON.stringify(fmGet(f.data, key) ?? ''))) {
          unresolved(f, key, target, `unresolved ${key} edge ${target}`);
        }
      }
      for (const edge of Array.isArray(f.data.edges) ? f.data.edges : []) {
        if (typeof edge?.target !== 'string') continue;
        const targets = wikilinks(edge.target);
        for (const target of targets.length ? targets : [edge.target]) {
          unresolved(f, 'edges', target, `unresolved edges target ${target}`);
        }
      }
      if (!plainNote && caps.brainNode.lengthChecks) {
        const words = f.body.trim().split(/\s+/).filter(Boolean).length;
        const summary = String(fmGet(f.data, 'summary') ?? '').length;
        if (words > caps.brainNode.warnBodyWords) add('WARN', 'brain.length', f.file, null, `${words} body words`, words);
        if (summary > caps.brainNode.warnSummaryChars) add('WARN', 'brain.length', f.file, null, `${summary} summary chars`, summary);
      }
    }
  }
  const originals = [...findings];
  const byCheck = new Map();
  for (const f of originals) {
    if (!byCheck.has(f.check)) byCheck.set(f.check, []);
    byCheck.get(f.check).push({ finding: f, file: pathSpelling(f.file) });
  }
  const ceilings = new Map();
  for (const entry of config.allow) {
    if (!validAllow(entry)) {
      add('FAIL', 'config.allow', 'memory.config.json', null, 'allow entry requires check, file, reason and added; secret and config.* cannot be allowed');
      continue;
    }
    if (notEvaluated(entry, scope, hook, noGit, inRepoMemory(repo, realDir), quick)) continue;
    const pattern = glob(pathSpelling(entry.file));
    const matches = (byCheck.get(entry.check) || []).filter(item => pattern.test(item.file)).map(item => item.finding);
    if (!matches.length) add('WARN', 'config.allow-stale', entry.file, null, `allow entry for ${entry.check} matches no finding`);
    for (const finding of matches) {
      if (finding.check === 'fm.parse' && finding.severity === 'FAIL') continue;
      if (entry.ceiling !== undefined && !(finding.value <= entry.ceiling)) {
        ceilings.set(finding, Math.max(ceilings.get(finding) ?? -Infinity, entry.ceiling));
      } else { finding.allowed = true; finding.reason = redact(entry.reason); }
    }
  }
  for (const [finding, ceiling] of ceilings) if (!finding.allowed) finding.message = redact(`${finding.message} (grew past allowed ceiling ${ceiling})`);
  // Filenames and reasons can themselves contain credential-shaped text.
  for (const finding of findings) finding.file = redact(finding.file);
  for (const edge of externalEdges) edge.file = redact(edge.file);
  findings.sort((a, b) => (a.severity === 'FAIL' ? 0 : 1) - (b.severity === 'FAIL' ? 0 : 1) || a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0) || a.check.localeCompare(b.check));
  const largest = files.reduce((max, f) => f.bytes > max.bytes ? { file: redact(f.file), bytes: f.bytes } : max, { file: null, bytes: 0 });
  // The checks this pass evaluated (kit 3.3.5 E12.1 gate.evaluated), by the same rule the allowlist uses.
  const evaluated = knownChecks.filter(check => !notEvaluated({check, file: ''}, scope, hook, noGit, inRepoMemory(repo, realDir), quick));
  return { version: config.engine_version, scope, hook, noGit, quick, inRepo: inRepoMemory(repo, realDir), findings, externalEdges, evaluated, stats: { files: files.length,
    inboxNotes: brains.filter(f => f.inbox).length,
    bytes: files.reduce((n, f) => n + f.bytes, 0), largest, ms: Math.round(performance.now() - started) } };
}

export function counts(result) {
  return { FAIL: result.findings.filter(f => !f.allowed && f.severity === 'FAIL').length,
    WARN: result.findings.filter(f => !f.allowed && f.severity === 'WARN').length,
    allowed: result.findings.filter(f => f.allowed).length };
}
export const findingLine = f => redact(`${f.severity} ${f.check} ${f.file}${f.line ? `:${f.line}` : ''} ${f.message}`);
export function ratchetPins({ memoryDir, config, configFile = path.join(toolDir, 'memory.config.json') }) {
  const changes = [], next = {};
  for (const f of memoryFiles(memoryDir).filter(f => f.special === 'index' && !isGenerated(f.text))) {
    const old = config.pins[pinKey(config.pins, f.file)], limit = f.bytes + config.caps.index.pinSlackBytes;
    next[f.file] = old === undefined ? limit : Math.min(old, limit);
    if (old !== next[f.file]) changes.push(`${f.file}: ${old ?? 'missing'} -> ${next[f.file]}`);
  }
  for (const file of Object.keys(config.pins)) if (pinKey(next, file) === undefined) changes.push(`${file}: removed`);
  config.pins = next;
  writeText(configFile, `${JSON.stringify(config, null, 2)}\n`);
  return changes;
}
export function writeAllowlist({ result, config, reason, configFile = path.join(toolDir, 'memory.config.json'), now = new Date() }) {
  if (result.findings.some(f => f.severity === 'FAIL' && f.check.startsWith('config.'))) throw new Error('cannot write allowlist while config checks fail');
  if (!reason?.trim()) throw new Error('allowlist reason must not be empty');
  const eligible = result.findings.filter(f => f.check !== 'secret' && !f.check.startsWith('config.') && !(f.check === 'fm.parse' && f.severity === 'FAIL'));
  const active = result.findings.filter(f => !f.check.startsWith('config.'));
  config.allow = config.allow.filter(entry => {
    if (!validAllow(entry)) return true;
    if (notEvaluated(entry, result.scope, result.hook, result.noGit, result.inRepo, result.quick)) return true;
    const pattern = glob(pathSpelling(entry.file));
    return active.some(f => f.check === entry.check && pattern.test(pathSpelling(f.file)));
  });
  const existing = config.allow.filter(validAllow).map(entry => ({ check: entry.check, pattern: glob(pathSpelling(entry.file)) }));
  const groups = new Map();
  for (const f of eligible) {
    const key = `${f.check}\0${f.file}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  let added = 0;
  for (const group of groups.values()) {
    if (existing.some(entry => entry.check === group[0].check && entry.pattern.test(pathSpelling(group[0].file))) || group.every(f => f.allowed)) continue;
    const f = group[0], values = group.map(item => item.value).filter(Number.isFinite);
    config.allow.push({ check: f.check, file: f.file, reason, added: new Date(now).toISOString().slice(0, 10),
      ...(values.length ? { ceiling: Math.max(...values) } : {}) });
    added++;
  }
  writeText(configFile, `${JSON.stringify(config, null, 2)}\n`);
  return added;
}
// Kit 3.3.5 E: Git runs a linked worktree's hook with GIT_DIR set and no GIT_WORK_TREE, so the work tree is the
// hook's starting folder. The gate's `git -C <memory>` calls would otherwise take the memory folder as the work tree.
export function pinHookGitEnv(env = process.env, cwd = process.cwd()) {
  if (!env.GIT_DIR) return;
  for (const name of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE', 'GIT_OBJECT_DIRECTORY'])
    if (env[name] && !path.isAbsolute(env[name])) env[name] = path.resolve(cwd, env[name]);
  env.GIT_WORK_TREE ??= cwd;
}
export function main(argv = process.argv.slice(2)) {
  const session = argv.includes('--session-start'), hook = argv.includes('--hook');
  // Kit 3.3.6: the effective hook mode, defined once. A session start run is never the hook, whatever flags came with it.
  const hookMode = hook && !session;
  let sessionRepo;
  try {
    if (hookMode) pinHookGitEnv();
    const opts = args(argv);
    if (opts.help) { console.log('Usage: node scripts/memory/memory-check.mjs [--memory-dir PATH] [--repo PATH] [--scope all|memory] [--json] [--session-start] [--hook] [--ratchet-pins] [--write-allowlist REASON] [--config FILE]'); return 0; }
    const loc = locations(opts, hookMode ? {} : {env: cleanGitEnv()});
    sessionRepo = loc.repo;
    if (loc.memorySource === 'KIT.local.json' && !fs.existsSync(loc.memoryDir))
      throw new Error('memory dir not found: ' + loc.memoryDir + '; run node scripts/memory/memory-init.mjs');
    requireMemory(loc.memoryDir);
    const configFile = opts.config ? path.resolve(opts.config) : path.join(toolDir, 'memory.config.json');
    const config = JSON.parse(read(configFile));
    if (opts['ratchet-pins'] && !session) {
      for (const change of ratchetPins({ ...loc, config, configFile })) console.log(change);
      return 0;
    }
    const options = {...loc, config, hook: hookMode, quick: session, today: opts.today, noGit: Boolean(opts['no-git']), scope: session ? 'all' : opts.scope || 'all'};
    const result = hookMode ? stagedCheck(options) : runCheck(options);
    if (opts['write-allowlist'] && !session) {
      console.log(`allowlist: ${writeAllowlist({ result, config, configFile, reason: opts['write-allowlist'] })} entries added`);
      return 0;
    }
    const c = counts(result), mode = inRepoMemory(loc.repo, loc.memoryDir) ? "; in-repo memory" : "";
    if (session) {
      if (c.FAIL) {
        result.findings.filter(f => !f.allowed && f.severity === 'FAIL').slice(0, 4).forEach(f => console.log(findingLine(f)));
        console.log(`memory gate: ${c.FAIL} FAIL${mode} - run: node scripts/memory/memory-check.mjs`);
      } else console.log(`memory gate: ok (${c.allowed} allowed, ${c.WARN} warn, engine ${result.version}${mode})`);
      const repeats = result.findings.filter(f => !f.allowed && f.check === 'lesson.enforce').sort((a, b) => (a.severity === 'FAIL' ? 0 : 1) - (b.severity === 'FAIL' ? 0 : 1) || b.value - a.value || a.file.localeCompare(b.file)).slice(0, 3);
      if (repeats.length) console.log('repeats: ' + repeats.map(f => `#${lessonIdentity(f.file) ?? f.file} (${f.value}, ${f.message.includes('after the') ? 'after decision' : 'no decision'}; ${f.severity})`).join(', '));
      return 0;
    }
    if (opts.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`memory: ${loc.memoryDir} (${loc.memorySource})`);
      result.findings.filter(f => !f.allowed).forEach(f => console.log(findingLine(f)));
      if (result.externalEdges.length) console.log(`${result.externalEdges.length} external edges in shared folders (owned by the shared core; see --json externalEdges)`);
      console.log(`memory-check ${result.version} [${result.scope}]: ${c.FAIL} FAIL, ${c.WARN} WARN, ${c.allowed} allowed, ${result.stats.files} files, ${result.stats.inboxNotes} inbox notes, ${Math.round(result.stats.bytes / 1024)} KB, ${result.stats.ms} ms${mode}`);
    }
    return c.FAIL ? 1 : 0;
  } catch (error) {
    const message = redact(String(error.message).replace(/[\r\n]+/g, ' '));
    if (hookMode) {
      const blocked = ['SNAPSHOT_EXTRACTION', 'STAGED_SECRET', 'SECRET_SCAN_FAILED'].includes(error.code);
      for (const finding of error.secretFindings ?? []) console.log(findingLine(finding));
      console.log(`memory gate: ${blocked ? 'commit blocked' : 'error'}: ${message}`); return blocked ? 1 : 0;
    }
    console.log(session ? (message === 'memory dir not found' ? 'memory gate: memory dir not found' + (sessionRepo && fs.existsSync(path.join(sessionRepo,'scripts/memory/KIT.json')) ? '; run node scripts/memory/memory-init.mjs' : '') : `memory gate: error ${message}`) : `memory-check: error ${message}`);
    return session ? 0 : 1;
  }
}
export function stagedCheck(options) {
  let temp;
  try { temp = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-stage-')); }
  catch (error) { throw Object.assign(new Error('staged snapshot extraction failed: ' + error.message), {code: 'SNAPSHOT_EXTRACTION'}); }
  let snapshot = temp;
  let stagedLinkExists;
  try {
    try {
      const memoryDir = fs.realpathSync(options.memoryDir);
      const root = fs.realpathSync(childProcess.execFileSync('git', ['-C', memoryDir, 'rev-parse', '--show-toplevel'], {encoding: 'utf8', stdio: 'pipe', timeout: 30000}).trim());
      const relative = path.relative(root, memoryDir);
      if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('memory directory outside git root');
      if (relative && inRepoMemory(options.repo, memoryDir)) {
        // Read index metadata only; sibling contents never enter the memory snapshot.
        const indexed = childProcess.execFileSync('git', ['-C', root, 'ls-files', '--cached', '--stage', '-z'], {encoding:'utf8', stdio:'pipe', timeout:30000, maxBuffer:32 * 1024 * 1024});
        const spellingKey = file => process.platform === 'win32' ? file.replaceAll('\\', '/').toLowerCase() : process.platform === 'darwin' ? file.toLowerCase() : file;
        const paths = new Set(indexed.split('\0').filter(row=>/^(?:100644|100755|120000) [0-9a-f]+ 0\t/.test(row)).map(row=>spellingKey(path.resolve(root,row.slice(row.indexOf('\t')+1)))));
        const within = (base, file) => { const rel=path.relative(base,file);return rel!== '..' && !rel.startsWith('..'+path.sep) && !path.isAbsolute(rel); };
        stagedLinkExists = target => {
          if(path.isAbsolute(target) || path.win32.isAbsolute(target)) return undefined;
          const absolute=path.resolve(memoryDir,target);
          if(within(memoryDir,absolute) || !within(root,absolute)) return undefined;
          return paths.has(spellingKey(absolute)) || paths.has(pathKey(absolute));
        };
        stagedLinkExists.base = memoryDir;
      }
      snapshot = path.join(temp, relative);
      const entries = childProcess.execFileSync('git', ['-C', memoryDir, 'ls-files', '--cached', '--full-name', '-z', '--', '.'], {stdio: 'pipe', timeout: 30000, maxBuffer: 32 * 1024 * 1024});
      childProcess.execFileSync('git', ['-C', root, 'checkout-index', '--force', '-z', '--stdin', '--prefix=' + temp.replace(/\\/g, '/') + '/'], {input: entries, stdio: 'pipe', timeout: 30000});
      fs.mkdirSync(snapshot, {recursive: true});
    } catch (error) { throw Object.assign(new Error('staged snapshot extraction failed: ' + error.message), {code: 'SNAPSHOT_EXTRACTION'}); }
    try {
      const result = runCheck({...options, memoryDir: snapshot, noGit: true, stagedLinkExists});
      result.findings = result.findings.filter(f => f.check !== 'repo.git-skipped');
      if (!options.noGit) gitState(fs.realpathSync(options.memoryDir), memoryFiles(snapshot), options.config.caps, options.today ?? options.now ?? new Date(), (severity, check, file, line, message, value) => result.findings.push({severity, check, file, line, message, value}), true);
      return result;
    } catch (error) {
      const secretFindings = [];
      try {
        const root = fs.realpathSync(snapshot);
        // listMd is the memoryFiles file set, without frontmatter or link processing.
        const handovers = handoverFiles(snapshot);
        if (handovers.some(f => f.error)) throw new Error('cannot read staged handovers');
        for (const file of [...listMd(snapshot), ...handovers.map(f => f.file)]) {
          const absolute = path.join(snapshot, file), relative = path.relative(root, fs.realpathSync(absolute));
          if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('memory file resolves outside staged snapshot');
          fs.readFileSync(absolute, 'utf8').split(/\r?\n/).forEach((line, i) => {
            for (const [name, pattern] of Object.entries(secrets)) if (pattern.test(line)) {
              secretFindings.push({severity: 'FAIL', check: 'secret', file, line: i + 1, message: `${file}:${i + 1} secret pattern ${name}`});
              break;
            }
          });
        }
      } catch (scanError) { throw Object.assign(new Error('secret scan could not run: ' + scanError.message), {code: 'SECRET_SCAN_FAILED'}); }
      if (secretFindings.length) throw Object.assign(new Error('gate error after a secret was found: ' + error.message), {code: 'STAGED_SECRET', secretFindings});
      throw error;
    }
  } finally {
    // A failed cleanup must never replace the check's result or block.
    try { fs.rmSync(temp, {recursive: true, force: true, maxRetries: 3}); }
    catch { console.error(`memory gate: could not remove the staged copy ${temp}; delete it by hand`); }
  }
}
if (isDirect(import.meta.url)) process.exitCode = main();
