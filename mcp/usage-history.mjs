// Verifiable local usage-history evidence for CUWin (dsh-computer-use-win).
// Only concrete artifacts produced by prior real usage count as evidence; a
// fresh install (even with built-in public recipes) strictly reports false.
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pluginDataRoot } from './data-paths.mjs';

export const USAGE_HISTORY_FILENAME = 'usage-history.json';
const MAX_JSON_BYTES = 256 * 1024;
const REPORT_FILE_RE = /^wincu-report-\d{8}-\d{6}(?:-\d+)?\.html$/i;

function safeReadJson(filePath) {
  try {
    const st = lstatSync(filePath, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_JSON_BYTES) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function plainDirectory(dir) {
  try {
    const st = lstatSync(dir, { throwIfNoEntry: false });
    return !!st && st.isDirectory() && !st.isSymbolicLink();
  } catch { return false; }
}

function hasRealFiles(dirPath, predicate) {
  try {
    if (!plainDirectory(dirPath)) return false;
    const entries = readdirSync(dirPath, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent || ent.name.startsWith('.')) continue;
      if (ent.isSymbolicLink()) continue;
      if (ent.isFile() && predicate(ent.name)) {
        const fSt = lstatSync(path.join(dirPath, ent.name), { throwIfNoEntry: false });
        if (fSt?.isFile() && !fSt.isSymbolicLink() && fSt.size > 0) return true;
      }
    }
  } catch {}
  return false;
}

function hasNonBuiltinLearnedEntries(root) {
  const idx = safeReadJson(path.join(root, 'learned-index.json'));
  const entries = Array.isArray(idx?.entries) ? idx.entries : [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    // Built-in public site recipes ship with every fresh install and never prove prior use.
    if (entry.source === 'builtin' || entry.builtin === true) continue;
    if (entry.kind === 'recipe' && (entry.origin === 'builtin' || String(entry.id || '').startsWith('builtin:'))) continue;
    if (entry.kind === 'workflow' || entry.kind === 'note' || entry.kind === 'recipe') return true;
  }
  return false;
}

export function detectPriorCuwinUsage({ dataRoot, env = process.env } = {}) {
  let root = dataRoot;
  if (!root) {
    try { root = pluginDataRoot(env); } catch { return { hasEvidence: false, reasons: [], firstToolUseAt: null }; }
  }
  if (typeof root !== 'string' || !root.trim()) {
    return { hasEvidence: false, reasons: [], firstToolUseAt: null };
  }
  if (!plainDirectory(root)) {
    return { hasEvidence: false, reasons: [], firstToolUseAt: null };
  }

  const reasons = [];
  let firstToolUseAt = null;

  const history = safeReadJson(path.join(root, USAGE_HISTORY_FILENAME));
  if (history && typeof history === 'object' && !Array.isArray(history)) {
    const first = Number(history.firstToolUseAt);
    const count = Number(history.toolUseCount);
    if ((Number.isFinite(first) && first > 0) || (Number.isFinite(count) && count > 0)) {
      reasons.push('tool_history');
      if (Number.isFinite(first) && first > 0) firstToolUseAt = first;
    }
  }

  if (hasRealFiles(path.join(root, 'reports'), name => REPORT_FILE_RE.test(name))) {
    reasons.push('turn_reports');
  }
  // learning-state.json can exist before any note is saved.
  const experience = path.join(root, 'experience');
  if (plainDirectory(experience) && hasRealFiles(path.join(experience, 'apps'), name => /-[a-f0-9]{16}\.json$/.test(name))) {
    reasons.push('experience_notes');
  }
  if (hasRealFiles(path.join(root, 'test-cases'), name => /^case-.+-[a-f0-9]{64}\.md$/.test(name))) {
    reasons.push('saved_workflows');
  }
  if (hasNonBuiltinLearnedEntries(root)) {
    reasons.push('learned_index');
  }

  return {
    hasEvidence: reasons.length > 0,
    reasons,
    firstToolUseAt,
  };
}

export function recordCuwinToolUse({ dataRoot, env = process.env, at = Date.now() } = {}) {
  let root = dataRoot;
  if (!root) {
    try { root = pluginDataRoot(env); } catch { return false; }
  }
  if (typeof root !== 'string' || !root.trim()) return false;
  const now = Number.isFinite(at) && at > 0 ? Math.trunc(at) : Date.now();
  const target = path.join(root, USAGE_HISTORY_FILENAME);
  try {
    mkdirSync(root, { recursive: true });
    const existing = safeReadJson(target);
    const prevFirst = Number(existing?.firstToolUseAt);
    const prevCount = Number(existing?.toolUseCount);
    const next = {
      schemaVersion: 1,
      firstToolUseAt: Number.isFinite(prevFirst) && prevFirst > 0 ? prevFirst : now,
      lastToolUseAt: now,
      toolUseCount: (Number.isFinite(prevCount) && prevCount >= 0 ? Math.trunc(prevCount) : 0) + 1,
    };
    const tmp = `${target}.${process.pid}.${now}.tmp`;
    writeFileSync(tmp, JSON.stringify(next) + '\n', 'utf8');
    renameSync(tmp, target);
    return true;
  } catch {
    return false;
  }
}
