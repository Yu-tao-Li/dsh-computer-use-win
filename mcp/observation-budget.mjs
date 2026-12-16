// Cheaper observations (#97), all opt-in. A UI Automation tree can come back
// as a summary (ids, types, names and states only), within a byte budget, or
// as the change since an earlier read of the same window; an OCR result can be
// held to a byte budget. What a budget leaves out is saved to a file whose path
// the result gives. Byte counts are of the UTF-8 JSON the agent receives.
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const bytesOf = value => Buffer.byteLength(JSON.stringify(value), 'utf8');

function childrenOf(node) {
  const c = node?.children;
  return Array.isArray(c) ? c : (c && typeof c === 'object' ? [c] : []);
}

// A summary node: what identifies it and its state, no box or class.
export function summarizeTree(node, root = true) {
  if (!node || typeof node !== 'object') return node;
  const out = { id: node.id, controlType: node.controlType };
  if (node.source === 'vision' || node.source === 'ocr') out.source = node.source;
  if (node.name) out.name = node.name;
  if (node.isEnabled === false) out.disabled = true;
  if (node.hasKeyboardFocus === true) out.focused = true;
  if (node.isOffscreen === true) out.offscreen = true;
  if (root && node.nativeWindowHandle) out.nativeWindowHandle = node.nativeWindowHandle;
  const kids = childrenOf(node);
  if (kids.length) out.children = kids.map(child => summarizeTree(child, false));
  return out;
}

// Controls an agent acts on. Most of them sit deep in an app's tree (the
// report in #97 found 62 % below depth 8), so a budget keeps them and their
// ancestors rather than the top of the tree.
export const ACTIONABLE = new Set(['Button', 'SplitButton', 'MenuItem', 'MenuBar', 'Menu', 'Hyperlink', 'Edit', 'Document', 'CheckBox', 'RadioButton',
  'ComboBox', 'List', 'ListItem', 'Tab', 'TabItem', 'Tree', 'TreeItem', 'DataItem', 'Slider', 'Spinner', 'ScrollBar', 'Table', 'DataGrid', 'Window']);
export function keepActionable(node) {
  let omitted = 0;
  const walk = (current, root) => {
    if (!current || typeof current !== 'object') return null;
    const children = [];
    for (const child of childrenOf(current)) {
      const kept = walk(child, false);
      if (kept) children.push(kept);
    }
    if (!root && !children.length && !ACTIONABLE.has(current.controlType) && !current.focused && !current.hasKeyboardFocus && current.collapsed !== true && !isWarningBannerNode(current)) { omitted++; return null; }
    const copy = { ...current };
    if (children.length) copy.children = children; else delete copy.children;
    return copy;
  };
  return { tree: walk(node, true), omitted };
}

// Precompute BFS traversal order and parent index table once (O(N)) so binary
// search builds prefix trees linearly without rebuilding Maps on every probe.
function buildBfsIndex(root) {
  const order = [root];
  const parentIndices = [-1];
  for (let i = 0; i < order.length; i++) {
    const kids = childrenOf(order[i]);
    for (let j = 0; j < kids.length; j++) {
      order.push(kids[j]);
      parentIndices.push(i);
    }
  }
  return { order, parentIndices: Int32Array.from(parentIndices) };
}

function materializeBfsPrefix(order, parentIndices, count) {
  const limit = Math.min(count, order.length);
  if (limit <= 0) return null;
  const copies = new Array(limit);
  for (let i = 0; i < limit; i++) {
    const copy = { ...order[i] };
    delete copy.children;
    copies[i] = copy;
    const pIdx = parentIndices[i];
    if (pIdx >= 0) {
      const parentCopy = copies[pIdx];
      if (!parentCopy.children) parentCopy.children = [copy];
      else parentCopy.children.push(copy);
    }
  }
  return copies[0];
}

export function cutTree(result, maxBytes) {
  const full = result.tree;
  const { order, parentIndices } = buildBfsIndex(full);
  const total = order.length;
  let low = 1, high = total, best = 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (bytesOf({ ...result, tree: materializeBfsPrefix(order, parentIndices, mid) }) <= maxBytes) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return { tree: materializeBfsPrefix(order, parentIndices, best), kept: best, total };
}

const SPILL_DIR = path.join(os.tmpdir(), 'dsh-wcu-observations');
const SPILL_RE = /^[a-f0-9-]{36}\.(?:json|txt)$/;
const SPILL_TEXT_MAX_LINE_CHARS = 280;
export const SPILL_QUOTA_DEFAULTS = Object.freeze({
  maxFiles: 100,
  maxTotalBytes: 100 * 1024 * 1024,
  maxAgeMs: 30 * 60 * 1000,
  sweepIntervalMs: 5 * 60 * 1000,
  sweepWriteBatch: 16,
});
const spillDirState = new Map();
const MAX_TRACKED_SPILL_DIRS = 32;

function getSpillDirState(dir) {
  let state = spillDirState.get(dir);
  if (!state) {
    state = { nextSweep: 0, writesSinceSweep: 0 };
    spillDirState.set(dir, state);
    while (spillDirState.size > MAX_TRACKED_SPILL_DIRS) {
      spillDirState.delete(spillDirState.keys().next().value);
    }
  }
  return state;
}

/**
 * Enforce TTL, file-count, and total-byte quotas on a spill directory.
 * Removes expired files first, then oldest files by mtime until within limits.
 */
export async function sweepSpillDir(dir = SPILL_DIR, {
  maxFiles = SPILL_QUOTA_DEFAULTS.maxFiles,
  maxTotalBytes = SPILL_QUOTA_DEFAULTS.maxTotalBytes,
  maxAgeMs = SPILL_QUOTA_DEFAULTS.maxAgeMs,
  reserveFiles = 0,
  reserveBytes = 0,
  now = Date.now(),
} = {}) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const cutoff = now - Math.max(0, Number(maxAgeMs) || 0);
  const live = [];
  let removedCount = 0;

  for (const entry of entries) {
    if (!entry.isFile() || !SPILL_RE.test(entry.name)) continue;
    const file = path.join(dir, entry.name);
    try {
      const st = await stat(file);
      if (st.mtimeMs < cutoff) {
        await unlink(file);
        removedCount++;
      } else {
        live.push({ file, name: entry.name, mtimeMs: st.mtimeMs, size: st.size });
      }
    } catch {
      // Ignore concurrent removals.
    }
  }

  live.sort((a, b) => (a.mtimeMs - b.mtimeMs) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  let totalBytes = 0;
  for (const item of live) totalBytes += item.size;

  const fileLimit = Math.max(0, Math.floor(Number(maxFiles) || SPILL_QUOTA_DEFAULTS.maxFiles) - Math.max(0, reserveFiles));
  const byteLimit = Math.max(0, Math.floor(Number(maxTotalBytes) || SPILL_QUOTA_DEFAULTS.maxTotalBytes) - Math.max(0, reserveBytes));

  let cursor = 0;
  while (cursor < live.length && (live.length - cursor > fileLimit || totalBytes > byteLimit)) {
    const victim = live[cursor++];
    try {
      await unlink(victim.file);
      removedCount++;
    } catch {
      // Already deleted.
    }
    totalBytes = Math.max(0, totalBytes - victim.size);
  }

  return {
    removedCount,
    remainingCount: live.length - cursor,
    remainingBytes: totalBytes,
  };
}

const SPILL_PRETTY_MAX_BYTES = 2 * 1024 * 1024;

function wrapSpillLine(line, maxLineChars = SPILL_TEXT_MAX_LINE_CHARS) {
  const raw = String(line ?? '');
  if (raw.length <= maxLineChars) return [raw];
  const indentMatch = /^(\s*)/.exec(raw);
  const baseIndent = indentMatch ? indentMatch[1].slice(0, 24) : '';
  const contIndent = baseIndent + '  ';
  const out = [];
  let rest = raw;
  let first = true;
  while (rest.length > maxLineChars) {
    const prefix = first ? '' : contIndent;
    const avail = Math.max(32, maxLineChars - prefix.length);
    if (rest.length <= avail) break;
    let cut = rest.lastIndexOf(' ', avail);
    if (cut < Math.floor(avail * 0.45)) cut = avail;
    out.push(prefix + rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).replace(/^\s+/, '');
    first = false;
  }
  if (rest.length > 0 || out.length === 0) {
    out.push((first ? '' : contIndent) + rest);
  }
  return out;
}

function formatTextSpillDocument(text, headerMeta = {}) {
  const headerLines = ['# Observation Outline (plain text spill)'];
  const title = squashText(headerMeta?.title ?? '');
  const url = squashText(headerMeta?.url ?? '');
  if (title) headerLines.push(`# title: ${clipText(title, 220)}`);
  if (url) headerLines.push(`# url: ${clipText(url, 220)}`);
  const metaParts = [];
  if (Number.isFinite(Number(headerMeta?.totalLines))) {
    metaParts.push(`totalLines=${Math.max(0, Math.trunc(Number(headerMeta.totalLines)))}`);
  }
  metaParts.push(`savedAt=${new Date().toISOString()}`);
  headerLines.push(`# ${metaParts.join(' | ')}`);

  const bodyLines = [];
  const rawLines = String(text ?? '').split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i++) {
    const wrapped = wrapSpillLine(rawLines[i], SPILL_TEXT_MAX_LINE_CHARS);
    for (let j = 0; j < wrapped.length; j++) bodyLines.push(wrapped[j]);
  }
  return `${headerLines.join('\n')}\n${bodyLines.join('\n')}\n`;
}

async function writeSpillPayload(serialized, ext, dirOrOptions = SPILL_DIR) {
  const isOpts = dirOrOptions && typeof dirOrOptions === 'object';
  const dir = isOpts ? (dirOrOptions.dir || SPILL_DIR) : (dirOrOptions || SPILL_DIR);
  const hasExplicitQuota = Boolean(
    isOpts && (
      dirOrOptions.maxFiles !== undefined ||
      dirOrOptions.maxTotalBytes !== undefined ||
      dirOrOptions.maxAgeMs !== undefined ||
      dirOrOptions.forceSweep === true
    ),
  );
  const maxFiles = isOpts && dirOrOptions.maxFiles !== undefined ? dirOrOptions.maxFiles : SPILL_QUOTA_DEFAULTS.maxFiles;
  const maxTotalBytes = isOpts && dirOrOptions.maxTotalBytes !== undefined ? dirOrOptions.maxTotalBytes : SPILL_QUOTA_DEFAULTS.maxTotalBytes;
  const maxAgeMs = isOpts && dirOrOptions.maxAgeMs !== undefined ? dirOrOptions.maxAgeMs : SPILL_QUOTA_DEFAULTS.maxAgeMs;

  await mkdir(dir, { recursive: true });
  const payloadBytes = Buffer.byteLength(serialized, 'utf8');

  const now = Date.now();
  const state = getSpillDirState(dir);
  state.writesSinceSweep++;
  if (hasExplicitQuota || now >= state.nextSweep || state.writesSinceSweep >= SPILL_QUOTA_DEFAULTS.sweepWriteBatch) {
    state.nextSweep = now + SPILL_QUOTA_DEFAULTS.sweepIntervalMs;
    state.writesSinceSweep = 0;
    await sweepSpillDir(dir, {
      maxFiles,
      maxTotalBytes,
      maxAgeMs,
      reserveFiles: 1,
      reserveBytes: payloadBytes,
      now,
    });
  }

  const file = path.join(dir, randomUUID() + ext);
  await writeFile(file, serialized, { flag: 'wx' });
  return file;
}

// Spill a line-oriented plain text outline (.txt) with a compact 2-4 line header
// and lines kept under 300 chars so file read/grep tools can inspect by line cleanly.
// Managed by the exact same spill quota & LRU eviction policy as JSON spills.
export async function spillText(textOrPayload, headerMetaOrOpts = {}, dirOrOptions = SPILL_DIR) {
  let text;
  let headerMeta;
  let opts;
  if (textOrPayload && typeof textOrPayload === 'object' && typeof textOrPayload.text === 'string') {
    text = textOrPayload.text;
    headerMeta = {
      title: textOrPayload.title,
      url: textOrPayload.url,
      totalLines: textOrPayload.totalLines,
      ...(dirOrOptions && typeof dirOrOptions === 'object' && dirOrOptions.meta ? dirOrOptions.meta : {}),
    };
    opts = headerMetaOrOpts && (typeof headerMetaOrOpts === 'string' || typeof headerMetaOrOpts === 'object')
      ? headerMetaOrOpts
      : SPILL_DIR;
  } else {
    text = String(textOrPayload ?? '');
    headerMeta = headerMetaOrOpts && typeof headerMetaOrOpts === 'object' ? headerMetaOrOpts : {};
    opts = dirOrOptions;
  }
  const serialized = formatTextSpillDocument(text, headerMeta);
  return writeSpillPayload(serialized, '.txt', opts);
}

// The whole result, for reading with a file tool. Enforces 30 min TTL plus
// file-count & total-byte quotas to prevent unbounded disk growth over 10h+ runs.
// Pass `{ format: 'text' }` in options to spill a readable multiline `.txt` file instead of `.json`.
export async function spill(result, dirOrOptions = SPILL_DIR) {
  if (dirOrOptions && typeof dirOrOptions === 'object' && dirOrOptions.format === 'text') {
    const isPayloadObj = result && typeof result === 'object' && typeof result.text === 'string';
    const text = isPayloadObj ? result.text : String(result ?? '');
    const headerMeta = {
      ...(isPayloadObj ? { title: result.title, url: result.url, totalLines: result.totalLines } : {}),
      ...(dirOrOptions.meta && typeof dirOrOptions.meta === 'object' ? dirOrOptions.meta : {}),
    };
    return writeSpillPayload(formatTextSpillDocument(text, headerMeta), '.txt', dirOrOptions);
  }

  const compact = JSON.stringify(result) ?? 'null';
  const compactBytes = Buffer.byteLength(compact, 'utf8');
  const serialized = compactBytes < SPILL_PRETTY_MAX_BYTES
    ? (JSON.stringify(result, null, 2) ?? 'null')
    : compact;
  return writeSpillPayload(serialized, '.json', dirOrOptions);
}

function createOnceSpill(save, existingPath = null) {
  let cachedPath = typeof existingPath === 'string' && existingPath ? existingPath : null;
  return async (payload) => {
    if (cachedPath !== null) return cachedPath;
    cachedPath = await save(payload);
    return cachedPath;
  };
}

// Even a single root name or auxiliary metadata can exceed the whole budget.
// In that case the file is the only complete result that fits the contract.
export function observationFileResult(result, maxBytes, fullResultPath) {
  const { ok, action, scope, treeId, delta, countedDepth, structuralDepth } = result;
  return { ok, action, scope, treeId, countedDepth, structuralDepth, ...(delta?.fallback ? { delta:{ base:delta.base, fallback:delta.fallback } } : {}),
    truncated:true, truncationReason:'maxBytes', budget:{ maxBytes, steps:[...(result.budget?.steps??[]),'fileOnly'], fullResultPath,
      hint:'Read fullResultPath for the result.' } };
}

// Over maxBytes a tree becomes a summary, then keeps only actionable controls
// and their ancestors, and only then is cut, with the whole result in a file.
// When `focusQuery` is supplied, bilingual relevance pruning retains matching
// subtrees and interactive controls while collapsing unrelated branches first.
export async function budgetTree(result, maxBytes, { save = spill, focusQuery, priorityElementIds } = {}) {
  const parsedFocus = parseFocusQuery(focusQuery);
  const hasFocus = parsedFocus !== null;
  if (!result?.tree) return result;
  if (!hasFocus && (!maxBytes || bytesOf(result) <= maxBytes)) return result;

  const effectivePriorityIds = extractPriorityElementIds(result, priorityElementIds);
  const steps = [];
  const original = result;
  const saveOnce = createOnceSpill(save, result?.budget?.fullResultPath);
  let shaped = result;

  if (hasFocus) {
    const focused = pruneDesktopTreeSemantic(shaped.tree, {
      focusQuery: parsedFocus.raw,
      ...(effectivePriorityIds ? { priorityElementIds: effectivePriorityIds } : {}),
    });
    shaped = { ...shaped, tree: focused.tree };
    steps.push('focusQuery');
    const focusBudget = {
      ...(maxBytes ? { maxBytes } : {}),
      steps,
      focusQuery: parsedFocus.raw,
      focusMatchedNodes: focused.stats.focusMatchedNodes ?? 0,
      ...(focused.stats.collapsedBranches ? { collapsedBranches: focused.stats.collapsedBranches } : {}),
      ...(focused.stats.collapsedNodes ? { collapsedNodes: focused.stats.collapsedNodes } : {}),
      ...(focused.stats.focusFallback ? { focusFallback: focused.stats.focusFallback } : {}),
      ...(focused.stats.omittedNodes ? { omittedNodes: focused.stats.omittedNodes } : {}),
    };
    const withFocus = { ...shaped, budget: focusBudget };
    if (!maxBytes || bytesOf(withFocus) <= maxBytes) return withFocus;
    shaped = withFocus;
  }

  if (!maxBytes) return shaped;

  if (result.detailLevel !== 'summary') {
    shaped = { ...shaped, tree: summarizeTree(shaped.tree), detailLevel: 'summary' };
    steps.push('summary');
  }
  const response = () => ({
    ...shaped,
    budget: {
      ...(shaped.budget ?? {}),
      maxBytes,
      steps,
      ...(shaped.budget?.omittedNodes ? { omittedNodes: shaped.budget.omittedNodes } : {}),
    },
  });
  if (bytesOf(response()) > maxBytes) {
    const { tree, omitted } = keepActionable(shaped.tree);
    shaped = { ...shaped, tree };
    steps.push('actionable');
    shaped.budget = {
      ...(shaped.budget ?? {}),
      maxBytes,
      steps,
      omittedNodes: (shaped.budget?.omittedNodes ?? 0) + omitted,
    };
  }
  if (bytesOf(response()) > maxBytes) {
    const fullResultPath = await saveOnce(original);
    const { tree, kept, total } = cutTree(
      { ...shaped, budget: { ...(shaped.budget ?? {}), maxBytes, steps: [...steps, 'cut'], fullResultPath } },
      maxBytes - 400,
    );
    steps.push('cut');
    const cut = {
      ...shaped,
      tree,
      budget: {
        ...(shaped.budget ?? {}),
        maxBytes,
        steps,
        omittedNodes: (shaped.budget?.omittedNodes ?? 0) + total - kept,
        fullResultPath,
        hint: 'The tree was cut to fit maxBytes. Read fullResultPath for the whole result, or use find for a specific control.',
      },
    };
    return bytesOf(cut) <= maxBytes ? cut : observationFileResult(cut, maxBytes, fullResultPath);
  }
  return response();
}

const OCR_INTERACTIVE_EXACT_RE = /^(?:ok|yes|no|submit|confirm|save|cancel|close|apply|done|finish|next|back|prev|previous|continue|retry|send|upload|download|export|import|delete|remove|allow|accept|decline|login|log\s*in|sign\s*in|sign\s*out|verify|search|filter|reset|open|select|print|edit|add|new|copy|paste|refresh|install|update|skip|start|stop|pause|resume|enable\s*editing|enable\s*content|确认|确定|提交|保存|取消|关闭|应用|完成|下一步|上一步|返回|继续|重试|发送|上传|下载|导出|导入|删除|移除|允许|同意|拒绝|登录|登陆|验证|搜索|筛选|重置|打开|选择|打印|编辑|新建|添加|复制|粘贴|刷新|安装|更新|跳过|开始|停止|暂停|恢复|好的|是|否|启用编辑|启用内容|覆盖|替换|本地文件|此电脑|继续粘贴)(?:[\s!！.。…()（）[\]]*$|[\s:：-])/i;
const OCR_INTERACTIVE_CONTAINS_RE = /(?:确认|确定|提交|保存|取消|关闭|下一步|上一步|完成|同意|允许|登录|导出|上传|下载|发送|删除|启用编辑|启用内容|覆盖|替换|本地文件|此电脑|继续粘贴|\b(?:confirm|submit|save|cancel|close|apply|finish|ok|next|back|upload|download|export|delete|allow|accept|enable\s*editing)\b)/i;

/**
 * Format OCR line objects into compact `[x,y,w,h] text` strings to save ~80% JSON key overhead.
 */
export function formatOcrCompactLines(lines) {
  if (!Array.isArray(lines)) return [];
  return lines.map(line => {
    if (typeof line === 'string') return line;
    const text = squashText(line?.text ?? '');
    const bb = line?.boundingBox;
    if (bb && [bb.x, bb.y, bb.width, bb.height].every(v => Number.isFinite(Number(v)))) {
      const x = Math.round(Number(bb.x));
      const y = Math.round(Number(bb.y));
      const w = Math.round(Number(bb.width));
      const h = Math.round(Number(bb.height));
      return `[${x},${y},${w},${h}] ${text}`;
    }
    return text;
  });
}

function isInteractiveOcrLine(line) {
  const text = squashText(typeof line === 'string' ? line : line?.text);
  if (!text || text.length > 28) return false;
  if (OCR_INTERACTIVE_EXACT_RE.test(text)) return true;
  return text.length <= 16 && OCR_INTERACTIVE_CONTAINS_RE.test(text);
}

function rankOcrLineIndices(lines, { imageHeight, focusQuery } = {}) {
  const total = lines.length;
  if (total === 0) return [];
  const parsedFocus = parseFocusQuery(focusQuery);

  let minY = Infinity;
  let maxY = -Infinity;
  let validBoxes = 0;
  for (let i = 0; i < total; i++) {
    const bb = lines[i]?.boundingBox;
    if (bb && Number.isFinite(Number(bb.y))) {
      const yTop = Number(bb.y);
      const yBot = yTop + (Number.isFinite(Number(bb.height)) ? Math.max(0, Number(bb.height)) : 0);
      if (yTop < minY) minY = yTop;
      if (yBot > maxY) maxY = yBot;
      validBoxes++;
    }
  }
  const explicitHeight = Number(imageHeight);
  if (Number.isFinite(explicitHeight) && explicitHeight > maxY) {
    maxY = explicitHeight;
    if (minY > 0) minY = 0;
  }
  const hasGeometry = validBoxes > 0 && maxY > minY;
  const span = hasGeometry ? (maxY - minY) : Math.max(1, total - 1);

  const meta = lines.map((line, index) => {
    const text = squashText(typeof line === 'string' ? line : line?.text);
    const bb = line?.boundingBox;
    const relY = hasGeometry && bb && Number.isFinite(Number(bb.y))
      ? (Number(bb.y) + (Number(bb.height) || 0) * 0.5 - minY) / span
      : (total > 1 ? index / (total - 1) : 0);
    const inTopBar = relY <= 0.15 || index < Math.min(2, total);
    const inBottomBar = relY >= 0.85 || index >= Math.max(0, total - 2);
    const interactive = isInteractiveOcrLine(line);
    const conf = Number.isFinite(Number(line?.confidence)) ? Number(line.confidence) : 1;
    const focusScore = parsedFocus ? scoreFocusText(text, parsedFocus) : 0;

    // Tier ordering (higher = kept first):
    // 5: focusQuery match
    // 4: bottom-bar / top-bar interactive controls (e.g. Confirm/Submit/Cancel buttons)
    // 3: body interactive controls with good confidence
    // 2: remaining bottom-bar & top-bar chrome/status anchors
    // 1: body reading lines
    let tier = 1;
    if (focusScore > 0) tier = 5;
    else if (interactive && (inBottomBar || inTopBar)) tier = 4;
    else if (interactive && conf >= 0.5) tier = 3;
    else if (inBottomBar || inTopBar) tier = 2;

    // Within tier 4/2, favor bottom action bar slightly over generic top chrome so
    // dialog submit/confirm buttons survive extreme budgets, while keeping top bar anchored.
    const edgeBoost = inBottomBar ? 1 : (inTopBar ? 0.5 : 0);
    return { index, tier, focusScore, conf, edgeBoost, inTopBar, inBottomBar };
  });

  // Sort by priority (tier desc -> focusScore desc -> conf desc -> edgeBoost desc -> reading order asc).
  // For tier 2 (top & bottom chrome), interleave top and bottom so both bars are preserved.
  const tier2Top = [];
  const tier2Bottom = [];
  const others = [];
  for (const item of meta) {
    if (item.tier === 2 && item.inBottomBar && !item.inTopBar) tier2Bottom.push(item);
    else if (item.tier === 2) tier2Top.push(item);
    else others.push(item);
  }
  const tier2Interleaved = [];
  const maxChrome = Math.max(tier2Top.length, tier2Bottom.length);
  for (let i = 0; i < maxChrome; i++) {
    if (i < tier2Bottom.length) tier2Interleaved.push(tier2Bottom[tier2Bottom.length - 1 - i]);
    if (i < tier2Top.length) tier2Interleaved.push(tier2Top[i]);
  }

  const high = others
    .filter(m => m.tier > 2)
    .sort((a, b) =>
      (b.tier - a.tier) ||
      (b.focusScore - a.focusScore) ||
      (b.conf - a.conf) ||
      (b.edgeBoost - a.edgeBoost) ||
      (a.index - b.index),
    );
  const body = others
    .filter(m => m.tier < 2)
    .sort((a, b) => a.index - b.index);

  return [...high, ...tier2Interleaved, ...body].map(m => m.index);
}

// Over maxBytes an OCR result drops its word boxes, then its joined text (the
// lines carry it), then cuts lines using spatial-priority selection (protecting
// top/bottom bars & interactive confirmation buttons before middle body text),
// with the whole result saved once to a file. Supports `compact: true` for
// `[x,y,w,h] text` compact line rendering.
export async function budgetOcr(result, maxBytes, { save = spill, compact = false, focusQuery } = {}) {
  if (!result) return result;
  const saveOnce = createOnceSpill(save, result?.budget?.fullResultPath);
  if (!compact && (!maxBytes || bytesOf(result) <= maxBytes)) return result;
  if (!Array.isArray(result.lines)) {
    if (!maxBytes || bytesOf(result) <= maxBytes) return result;
    return observationFileResult(result, maxBytes, await saveOnce(result));
  }

  const steps = [];
  let shaped = { ...result, lines: result.lines.map(({ words, ...line }) => line) };
  steps.push('noWordBoxes');

  if (compact) {
    if (typeof shaped.text === 'string') {
      const { text, ...rest } = shaped;
      shaped = rest;
      steps.push('noJoinedText');
    }
    const compactFormatted = formatOcrCompactLines(shaped.lines);
    shaped = { ...shaped, lines: compactFormatted, lineFormat: 'compact' };
    steps.push('compactLines');
    const compactResp = { ...shaped, budget: { ...(maxBytes ? { maxBytes } : {}), steps } };
    if (!maxBytes || bytesOf(compactResp) <= maxBytes) return compactResp;
  } else {
    if (bytesOf(shaped) > maxBytes && typeof shaped.text === 'string') {
      const { text, ...rest } = shaped;
      shaped = rest;
      steps.push('noJoinedText');
    }
    if (bytesOf({ ...shaped, budget: { maxBytes, steps } }) <= maxBytes) {
      return { ...shaped, budget: { maxBytes, steps } };
    }
  }

  const fullResultPath = await saveOnce(result);
  steps.push('cutLines');
  const lineCount = result.lines.length;
  const rankedIndices = rankOcrLineIndices(result.lines, {
    imageHeight: result.imageHeight ?? result.height,
    focusQuery,
  });

  const selectSpatialLines = count => {
    if (count <= 0) return [];
    if (count >= lineCount) return shaped.lines;
    const chosen = rankedIndices.slice(0, count).sort((a, b) => a - b);
    const picked = new Array(chosen.length);
    for (let i = 0; i < chosen.length; i++) picked[i] = shaped.lines[chosen[i]];
    return picked;
  };

  const fit = count => ({
    ...shaped,
    lines: selectSpatialLines(count),
    lineCount: result.lineCount ?? lineCount,
    budget: {
      maxBytes,
      steps,
      linesShown: count,
      selectionStrategy: 'spatial_priority',
      fullResultPath,
      hint: 'Lines were cut with spatial priority (preserving top/bottom bars and action buttons) to fit maxBytes. Read fullResultPath for every line and word box, or call ocr with a query.',
    },
  });

  let low = 0, high = lineCount, best = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (bytesOf(fit(mid)) <= maxBytes) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const cut = fit(best);
  return bytesOf(cut) <= maxBytes ? cut : observationFileResult(cut, maxBytes, fullResultPath);
}

// Tree deltas. A read with treeDeltaBase 'start' returns the tree and a treeId;
// a later read of the same window with treeDeltaBase set to that id returns the
// controls added, removed and changed since it. A missing base, another window
// or HWND, another view or focusQuery, a newly appearing modal/dialog, a
// truncated tree, or a change to more than 55 % of the controls returns the
// whole tree, saying why.
export const TREE_DELTA_MAX_CHANGE_RATIO = 0.55;
const DELTA_FIELDS = ['name', 'controlType', 'value', 'isEnabled', 'isOffscreen', 'hasKeyboardFocus', 'disabled', 'focused', 'offscreen'];
function flatten(tree) {
  const nodes = new Map();
  const walk = (node, parentId) => {
    if (!node || typeof node !== 'object' || node.collapsed === true) return;
    const { children: _children, ...fields } = node;
    if (node.id !== undefined && node.id !== null) {
      nodes.set(node.id, { ...fields, parentId });
    }
    for (const child of childrenOf(node)) walk(child, node.id ?? parentId);
  };
  if (tree) walk(tree, null);
  return nodes;
}
function normalizeDeltaHwnd(raw) {
  if (raw === null || raw === undefined || raw === '') return '';
  return String(raw).trim();
}
function collectModalSignatures(tree) {
  const sigs = new Set();
  if (!tree || typeof tree !== 'object') return sigs;
  const walk = (node, isRoot) => {
    if (!node || typeof node !== 'object' || node.collapsed === true) return;
    if (isDialogOrModalNode(node, isRoot)) {
      const cls = String(node.className ?? '').trim();
      const modalClass = cls === '#32770' ? '#32770' : '';
      sigs.add(`${node.id ?? ''}|${node.controlType ?? ''}|${modalClass}|${squashText(node.name)}`);
    }
    for (const child of childrenOf(node)) walk(child, false);
  };
  walk(tree, true);
  return sigs;
}
export class TreeDeltas {
  constructor(limit = 6, { maxChangeRatio = TREE_DELTA_MAX_CHANGE_RATIO } = {}) {
    this.limit = limit;
    this.maxChangeRatio = Number.isFinite(Number(maxChangeRatio)) && Number(maxChangeRatio) > 0 && Number(maxChangeRatio) <= 1
      ? Number(maxChangeRatio)
      : TREE_DELTA_MAX_CHANGE_RATIO;
    this.entries = new Map();
  }
  remember(key, result, meta = {}) {
    const id = 't' + randomUUID().replaceAll('-', '').slice(0, 12);
    const sourceTree = meta.sourceTree ?? result.tree;
    const modals = meta.modals instanceof Set ? meta.modals : collectModalSignatures(sourceTree);
    const hwnd = meta.hwnd !== undefined
      ? normalizeDeltaHwnd(meta.hwnd)
      : normalizeDeltaHwnd(sourceTree?.nativeWindowHandle ?? result.tree?.nativeWindowHandle);
    const focusQuery = meta.focusQuery !== undefined
      ? squashText(meta.focusQuery)
      : squashText(result.focusQuery ?? '');
    const modalOpen = Boolean(meta.modalOpen || result.modalOpen === true || result.hasModal === true || modals.size > 0);
    const truncated = result.truncated === true;
    const outlineText = !truncated && typeof meta.outlineText === 'string' && meta.outlineText.length > 0
      ? meta.outlineText
      : null;
    this.entries.set(id, { key, nodes: flatten(result.tree), truncated, hwnd, focusQuery, modals, modalOpen, outlineText });
    while (this.entries.size > this.limit) this.entries.delete(this.entries.keys().next().value);
    return id;
  }
  rememberOutline(id, outlineText) {
    const entry = this.entries.get(id);
    if (!entry || entry.truncated) return false;
    if (typeof outlineText !== 'string' || !outlineText.length) return false;
    entry.outlineText = outlineText;
    return true;
  }
  getOutline(id) {
    const entry = this.entries.get(id);
    if (!entry || entry.truncated) return null;
    return typeof entry.outlineText === 'string' && entry.outlineText.length > 0 ? entry.outlineText : null;
  }
  markTruncated(id) {
    const entry = this.entries.get(id);
    if (entry) {
      entry.truncated = true;
      entry.outlineText = null;
    }
  }
  apply(base, key, result, options = {}) {
    if (!result?.tree) return result;
    const previous = base === 'start' ? null : this.entries.get(base);
    const sourceTree = options.sourceTree ?? result.tree;
    const hwnd = normalizeDeltaHwnd(options.hwnd ?? sourceTree?.nativeWindowHandle ?? result.tree?.nativeWindowHandle);
    const focusQuery = squashText(options.focusQuery ?? result.focusQuery ?? '');
    const nowModals = collectModalSignatures(sourceTree);
    const modalOpen = Boolean(options.modalOpen === true || result.modalOpen === true || result.hasModal === true || nowModals.size > 0);
    const treeId = this.remember(key, result, { sourceTree, hwnd, focusQuery, modals: nowModals, modalOpen });
    if (base === 'start') return { ...result, treeId };
    const fallback = reason => ({ ...result, treeId, delta: { base, fallback: reason } });
    if (!previous) return fallback('baseUnknown');
    if (previous.key !== key) return fallback('targetChanged');
    if (previous.hwnd && hwnd && previous.hwnd !== hwnd) return fallback('targetChanged');
    if (previous.focusQuery !== focusQuery) return fallback('focusQueryChanged');
    if (previous.truncated || result.truncated === true) return fallback('truncated');
    let modalAppeared = Boolean((options.modalOpen === true || result.modalOpen === true || result.hasModal === true) && !previous.modalOpen);
    if (!modalAppeared) {
      for (const sig of nowModals) {
        if (!previous.modals.has(sig)) {
          modalAppeared = true;
          break;
        }
      }
    }
    if (modalAppeared) return fallback('modalAppeared');
    const now = flatten(result.tree), added = [], changed = [], removed = [];
    for (const [id, node] of now) {
      const before = previous.nodes.get(id);
      if (!before) { added.push(node); continue; }
      const diff = {};
      for (const field of DELTA_FIELDS) if (before[field] !== node[field]) diff[field] = node[field] ?? null;
      if (before.parentId !== node.parentId) diff.parentId = node.parentId;
      if (Object.keys(diff).length) changed.push({ id, ...diff });
    }
    for (const id of previous.nodes.keys()) if (!now.has(id)) removed.push(id);
    const touched = added.length + changed.length + removed.length;
    const denom = Math.max(now.size, previous.nodes.size);
    const ratioLimit = Number.isFinite(Number(options.maxChangeRatio)) && Number(options.maxChangeRatio) > 0 && Number(options.maxChangeRatio) <= 1
      ? Number(options.maxChangeRatio)
      : this.maxChangeRatio;
    if (denom > 0 && touched > ratioLimit * denom + 1e-9) return fallback('mostlyChanged');
    const { tree, ...rest } = result;
    return { ...rest, treeId, delta: { base, added, removed, changed, unchanged: now.size - added.length - changed.length } };
  }
  applyOutline(base, key, tree, options = {}) {
    return formatDesktopOutline(tree, {
      ...options,
      treeDeltas: this,
      deltaBase: base,
      deltaKey: key,
    });
  }
}

// ============================================================================
// Anchor-Aware desktop UIA semantic pruner & high-SNR indented outline view
// ============================================================================

const SEMANTIC_TRANSPARENT_TYPES = new Set(['Pane', 'Group', 'Custom', 'Region', 'SemanticZoom']);
const SEMANTIC_ROW_CONTAINERS = new Set(['DataItem', 'ListItem', 'TreeItem', 'Dialog', 'Alert', 'TabItem', 'Menu']);
const SEMANTIC_DIRECT_INTERACTIVE_TYPES = new Set([
  'Button', 'SplitButton', 'MenuItem', 'Hyperlink', 'Edit', 'CheckBox',
  'RadioButton', 'ComboBox', 'Slider', 'Spinner',
]);
const SEMANTIC_INTERACTIVE_TYPES = new Set([
  ...SEMANTIC_DIRECT_INTERACTIVE_TYPES,
  'TabItem', 'Document', 'DataItem', 'ListItem', 'TreeItem',
]);
const SEMANTIC_STRUCTURAL_CONTAINERS = new Set([
  'Window', 'Dialog', 'Alert', 'Table', 'DataGrid', 'List', 'Tree',
  'Tab', 'Menu', 'MenuBar', 'ToolBar', 'StatusBar', 'TitleBar', 'Header', 'Document',
]);
const SEMANTIC_CHROME_TYPES = new Set(['TitleBar', 'MenuBar', 'ToolBar', 'StatusBar']);
const SEMANTIC_TEXT_TYPES = new Set(['Text', 'StaticText', 'HeaderItem']);
const SEMANTIC_NOISE_TYPES = new Set(['Separator', 'Image', 'Thumb']);

function squashText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function foldText(value) {
  return squashText(value).toLowerCase().replace(/\s+/g, '');
}

function clipText(text, maxLen) {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  return text.slice(0, maxLen - 1).trimEnd() + '…';
}

function isNodeFocused(node) {
  return node?.hasKeyboardFocus === true || node?.focused === true;
}

function isNodeDisabled(node) {
  return node?.isEnabled === false || node?.disabled === true;
}

function isNodeOffscreen(node) {
  return node?.isOffscreen === true || node?.offscreen === true;
}

function countTreeNodes(root) {
  if (!root || typeof root !== 'object') return 0;
  let count = 0;
  const stack = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    count++;
    const kids = childrenOf(cur);
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
  return count;
}

function isUnnamedShell(node) {
  return (
    SEMANTIC_TRANSPARENT_TYPES.has(node.controlType) &&
    !squashText(node.name) &&
    !squashText(node.value) &&
    !isNodeFocused(node) &&
    !isNodeDisabled(node) &&
    node.isPassword !== true
  );
}

function isStaticTextLeaf(node) {
  return (
    SEMANTIC_TEXT_TYPES.has(node.controlType) &&
    !isNodeFocused(node) &&
    childrenOf(node).length === 0
  );
}

const LARGE_CANVAS_TYPES = new Set(['Pane', 'Custom', 'Image', 'Group']);
const LARGE_CANVAS_MIN_WIDTH = 200;
const LARGE_CANVAS_MIN_HEIGHT = 200;

function getLargeCanvasBox(node) {
  if (!node || typeof node !== 'object') return null;
  if (!LARGE_CANVAS_TYPES.has(node.controlType)) return null;
  if (node.controlType === 'Group') {
    const isLeaf = childrenOf(node).length === 0;
    const hasIdentity = Boolean(squashText(node.name) || squashText(node.automationId));
    if (!isLeaf && !hasIdentity) return null;
  }
  if (isNodeOffscreen(node)) return null;
  const bb = node.boundingBox;
  if (!bb || typeof bb !== 'object') return null;
  const x = Number(bb.x);
  const y = Number(bb.y);
  const width = Number(bb.width);
  const height = Number(bb.height);
  if (![x, y, width, height].every(Number.isFinite)) return null;
  if (width < LARGE_CANVAS_MIN_WIDTH || height < LARGE_CANVAS_MIN_HEIGHT) return null;
  return { x, y, width, height };
}

const TABLE_COLUMN_EDIT_PARENT_TYPES = new Set(['ListItem', 'TreeItem', 'DataItem']);
const ALWAYS_KEEP_NAMED_ITEM_ID_TYPES = new Set(['ListItem', 'TreeItem']);
const EXPLORER_COLUMN_EDIT_NAME_RE = /^(?:名称|修改日期|类型|大小|创建日期|状态|可用性|作者|标题|路径|项目类型|项目名称|日期|name|date\s*modified|modified|type|size|date\s*created|status|availability|authors?|title|path|item\s*type|date)$/i;
const EXPLORER_NAV_TREE_NAME_RE = /^(?:命名空间树状控制项|命名空間樹狀控制項|导航窗格|瀏覽窗格|navigation\s*pane|namespace\s*tree\s*control)$/i;

function isReadOnlyTableColumnEdit(node, parentNode = null) {
  if (!node || typeof node !== 'object') return false;
  if (node.controlType !== 'Edit' || node.isPassword === true) return false;
  if (isNodeFocused(node)) return false;
  if (childrenOf(node).length > 0) return false;
  if (parentNode && !TABLE_COLUMN_EDIT_PARENT_TYPES.has(parentNode.controlType)) return false;
  if (node.isReadOnly === true) return true;
  const cleanName = squashText(node.name);
  return Boolean(cleanName && EXPLORER_COLUMN_EDIT_NAME_RE.test(cleanName));
}

function hasDirectInteractiveDescendant(node, { ignoreReadOnlyColumnEdits = false } = {}) {
  const kids = childrenOf(node);
  if (kids.length === 0) return false;
  const stack = kids.map(child => ({ cur: child, parent: node }));
  while (stack.length > 0) {
    const { cur, parent } = stack.pop();
    if (!cur || typeof cur !== 'object' || cur.collapsed === true) continue;
    if (ignoreReadOnlyColumnEdits && isReadOnlyTableColumnEdit(cur, parent)) continue;
    if (SEMANTIC_DIRECT_INTERACTIVE_TYPES.has(cur.controlType) || cur.isPassword === true) {
      return true;
    }
    const curKids = childrenOf(cur);
    for (let i = 0; i < curKids.length; i++) stack.push({ cur: curKids[i], parent: cur });
  }
  return false;
}

function hasSubstantiveCanvasChild(list) {
  if (!Array.isArray(list) || list.length === 0) return false;
  const stack = [...list];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object' || cur.collapsed === true) continue;
    if (cur.controlType === 'ScrollBar') continue;
    if (isStaticTextLeaf(cur)) continue;
    if (
      SEMANTIC_INTERACTIVE_TYPES.has(cur.controlType) ||
      SEMANTIC_STRUCTURAL_CONTAINERS.has(cur.controlType) ||
      SEMANTIC_ROW_CONTAINERS.has(cur.controlType) ||
      cur.isPassword === true ||
      getLargeCanvasBox(cur) !== null
    ) {
      return true;
    }
    const curKids = childrenOf(cur);
    for (let i = 0; i < curKids.length; i++) stack.push(curKids[i]);
  }
  return false;
}

function isLargeCanvasNode(node) {
  if (!getLargeCanvasBox(node)) return false;
  if (hasDirectInteractiveDescendant(node)) return false;
  if (hasSubstantiveCanvasChild(childrenOf(node))) return false;
  return true;
}

function formatLargeCanvasRect(node) {
  if (!isLargeCanvasNode(node)) return '';
  const bb = getLargeCanvasBox(node);
  if (!bb) return '';
  return `rect={x:${Math.round(bb.x)},y:${Math.round(bb.y)},w:${Math.round(bb.width)},h:${Math.round(bb.height)}}`;
}

function formatCompactBounds(box) {
  if (!box || typeof box !== 'object') return '';
  const { x, y, width, height } = box;
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return '';
  return ` @${Math.round(x)},${Math.round(y)},${Math.round(width)}×${Math.round(height)}`;
}

function leanDesktopNode(node, children, { isRoot = false, keepBoundingBoxForActionable = false, keepBoundingBox = false } = {}) {
  const out = {};
  if (typeof node.id === 'string' && node.id) out.id = node.id;
  if (typeof node.controlType === 'string' && node.controlType) out.controlType = node.controlType;
  if (node.source === 'vision' || node.source === 'ocr') out.source = node.source;

  const cleanName = squashText(node.name);
  if (cleanName) out.name = clipText(cleanName, 240);

  if (node.isPassword === true) {
    out.isPassword = true;
  } else if (node.value !== null && node.value !== undefined) {
    const cleanVal = squashText(node.value);
    if (cleanVal) {
      if (foldText(cleanVal) !== foldText(cleanName)) {
        out.value = clipText(cleanVal, 200);
      }
    } else if (typeof node.value === 'string') {
      out.value = '';
    }
  }

  if (node.isPassword !== true) {
    const cleanItemStatus = squashText(node.itemStatus);
    if (cleanItemStatus && foldText(cleanItemStatus) !== foldText(cleanName) && foldText(cleanItemStatus) !== foldText(out.value)) {
      out.itemStatus = clipText(cleanItemStatus, 160);
    }
  }
  const cleanHelp = squashText(node.helpText);
  if (cleanHelp && foldText(cleanHelp) !== foldText(cleanName) && foldText(cleanHelp) !== foldText(out.value)) {
    out.helpText = clipText(cleanHelp, 160);
  }
  const cleanDesc = squashText(node.description);
  if (cleanDesc && foldText(cleanDesc) !== foldText(cleanName) && foldText(cleanDesc) !== foldText(cleanHelp)) {
    out.description = clipText(cleanDesc, 160);
  }

  if (!cleanName && (SEMANTIC_DIRECT_INTERACTIVE_TYPES.has(node.controlType) || keepBoundingBox)) {
    const cleanAutoId = squashText(node.automationId);
    if (cleanAutoId) out.automationId = clipText(cleanAutoId, 80);
  }

  if (isNodeDisabled(node)) out.disabled = true;
  if (isNodeFocused(node)) out.focused = true;
  if (isNodeOffscreen(node)) out.offscreen = true;
  if (node.minimized === true) out.minimized = true;
  if (node.isReadOnly === true) out.isReadOnly = true;

  if (node.checked === true || node.checked === false || node.checked === 'mixed' || node.checked === 'indeterminate') {
    out.checked = node.checked === 'mixed' ? 'indeterminate' : node.checked;
  } else if (node.toggleState === 'On') {
    out.checked = true;
  } else if (node.toggleState === 'Off') {
    out.checked = false;
  } else if (node.toggleState === 'Indeterminate') {
    out.checked = 'indeterminate';
  }
  if (node.selected === true || node.isSelected === true) out.selected = true;
  if (typeof node.expanded === 'boolean') {
    out.expanded = node.expanded;
  } else if (node.expandCollapseState === 'Expanded') {
    out.expanded = true;
  } else if (node.expandCollapseState === 'Collapsed') {
    out.expanded = false;
  }

  if ((isRoot || node.controlType === 'Window' || node.controlType === 'Dialog') && node.nativeWindowHandle) {
    out.nativeWindowHandle = node.nativeWindowHandle;
  }

  if (
    (keepBoundingBox || (keepBoundingBoxForActionable && SEMANTIC_INTERACTIVE_TYPES.has(node.controlType))) &&
    node.boundingBox &&
    typeof node.boundingBox === 'object'
  ) {
    const { x, y, width, height } = node.boundingBox;
    if ([x, y, width, height].every(Number.isFinite)) {
      out.boundingBox = { x, y, width, height };
    }
  }

  if (Array.isArray(children) && children.length > 0) {
    out.children = children;
  }
  return out;
}

function collectFocusedDescendants(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  for (const child of childrenOf(node)) {
    if (!child || typeof child !== 'object') continue;
    if (isNodeFocused(child)) out.push(leanDesktopNode(child, [], { isRoot: false }));
    collectFocusedDescendants(child, out);
  }
  return out;
}

function filterContainerChildren(container, children, {
  isRoot,
  keepRowContext,
  maxRowContextTexts,
  keepLargeCanvas = false,
  counters,
}) {
  const cleaned = [];
  for (const child of children) {
    if (!child || typeof child !== 'object') continue;
    if (isStaticTextLeaf(child) && !squashText(child.name)) {
      counters.prunedNoiseNodes++;
      continue;
    }
    if (
      SEMANTIC_NOISE_TYPES.has(child.controlType) &&
      !squashText(child.name) &&
      !isNodeFocused(child) &&
      !(keepLargeCanvas && isLargeCanvasNode(child)) &&
      childrenOf(child).length === 0
    ) {
      counters.prunedNoiseNodes++;
      continue;
    }
    cleaned.push(child);
  }

  const hasDirectInteractive = cleaned.some(
    c => SEMANTIC_DIRECT_INTERACTIVE_TYPES.has(c.controlType) || c.isPassword === true,
  );
  const isExplicitContext =
    SEMANTIC_ROW_CONTAINERS.has(container.controlType) ||
    container.controlType === 'Document' ||
    container.controlType === 'StatusBar' ||
    container.controlType === 'Header';
  const hasNamedGrouping =
    Boolean(squashText(container.name)) &&
    (isRoot || container.controlType === 'Group' || container.controlType === 'Pane');
  const shouldKeepTexts = keepRowContext && (isExplicitContext || hasDirectInteractive || hasNamedGrouping);

  const parentFold = foldText(container.name);
  const interactiveFolds = new Set();
  for (const c of cleaned) {
    if (!isStaticTextLeaf(c) && (SEMANTIC_INTERACTIVE_TYPES.has(c.controlType) || c.isPassword === true)) {
      const f = foldText(c.name);
      if (f) interactiveFolds.add(f);
    }
  }

  const textQuota =
    (isRoot || container.controlType === 'Document') && !hasDirectInteractive
      ? Math.max(maxRowContextTexts, 4)
      : maxRowContextTexts;

  const seenTextFolds = new Set();
  let keptTexts = 0;
  const out = [];

  for (const child of cleaned) {
    if (!isStaticTextLeaf(child)) {
      out.push(child);
      continue;
    }
    if (!shouldKeepTexts) {
      counters.prunedNoiseNodes++;
      continue;
    }
    const ft = foldText(child.name);
    if (!ft || ft === parentFold || interactiveFolds.has(ft) || seenTextFolds.has(ft)) {
      counters.prunedNoiseNodes++;
      continue;
    }
    if (keptTexts >= textQuota) {
      counters.prunedNoiseNodes++;
      continue;
    }
    seenTextFolds.add(ft);
    keptTexts++;
    counters.preservedContextTexts++;
    out.push(child);
  }

  return out;
}

// ============================================================================
// Pure-JS Bilingual (EN/ZH) Focus-Query Relevance Scoring & Subtree Pruning
// ============================================================================

const FOCUS_EN_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'onto', 'over',
  'your', 'you', 'please', 'help', 'can', 'could', 'would', 'should', 'need',
  'want', 'use', 'using', 'just', 'now', 'here', 'there', 'how', 'what',
  'when', 'where', 'why', 'all', 'one', 'any', 'are', 'was', 'were', 'has', 'have',
]);

const FOCUS_ZH_STOP_CHARS = new Set([
  '的', '了', '和', '与', '或', '在', '把', '请', '帮', '我', '你', '它', '这', '那', '个', '中', '上', '下', '里', '对', '到', '给', '要', '想', '去',
]);

// High-frequency bilingual GUI concept synonym groups (zero external deps).
const FOCUS_BILINGUAL_GROUPS = [
  ['export', '导出', '输出'],
  ['import', '导入'],
  ['save', '保存', '存储', '另存'],
  ['submit', '提交', '递交'],
  ['confirm', 'ok', '确认', '确定'],
  ['cancel', '取消'],
  ['close', '关闭'],
  ['delete', 'remove', '删除', '移除'],
  ['search', 'find', 'query', '搜索', '查找', '查询'],
  ['filter', '筛选', '过滤'],
  ['date', 'time', 'calendar', '日期', '时间', '日历'],
  ['download', '下载'],
  ['upload', '上传'],
  ['print', '打印'],
  ['setting', 'preference', 'config', 'option', '设置', '偏好', '配置', '选项'],
  ['login', 'signin', 'account', '登录', '登陆', '账号'],
  ['pay', 'payment', 'checkout', '支付', '付款', '结算'],
  ['invoice', 'bill', 'billing', '发票', '账单', '结算单'],
  ['report', '报表', '报告'],
  ['table', 'sheet', 'grid', 'spreadsheet', '表格', '列表'],
  ['copy', '复制'],
  ['paste', '粘贴'],
  ['edit', 'modify', '编辑', '修改'],
  ['add', 'create', 'new', '新建', '添加', '新增'],
  ['next', '下一步', '下一页'],
  ['back', 'prev', 'previous', '上一步', '上一页', '返回'],
  ['archive', '归档'],
  ['preview', '预览'],
  ['refresh', 'reload', '刷新', '重载'],
  ['open', '打开'],
  ['select', 'choose', '选择', '勾选'],
  ['file', 'document', 'doc', '文件', '文档'],
  ['csv', 'excel', 'xlsx', '电子表格'],
  ['pdf', '文档'],
  ['password', 'pwd', '密码', '口令'],
  ['help', '帮助'],
  ['menu', '菜单'],
  ['status', '状态'],
  ['paid', '已付', '已支付'],
  ['pending', '待处理', '待付', '挂起'],
  ['navigation', 'nav', 'sidebar', '导航', '侧边栏'],
  ['footer', '页脚'],
  ['header', '页眉', '标题栏'],
  ['toolbar', '工具栏'],
  ['tab', '标签页'],
  ['dialog', 'modal', '对话框', '弹窗'],
  ['approve', 'approval', '审批', '批准'],
  ['reject', '驳回', '拒绝'],
  ['attachment', 'attach', '附件'],
  ['folder', 'directory', '文件夹', '目录'],
  ['share', '分享'],
  ['rename', '重命名'],
  ['undo', '撤销'],
  ['redo', '重做'],
  ['send', '发送', '发消息'],
  ['contact', 'chat', 'group', '联系人', '会话', '群聊', '消息'],
  ['formula', '编辑栏', '公式栏', '名称框'],
  ['enable editing', 'protected view', 'readonly', 'read-only', '启用编辑', '启用内容', '受保护的视图', '受保护视图', '只读', '只读模式'],
  ['cloud', 'local', '云文档', '云空间', '本地文件', '此电脑'],
  ['terminal', 'console', '终端', '命令行'],
];

const FOCUS_SYNONYM_MAP = (() => {
  const map = new Map();
  for (const group of FOCUS_BILINGUAL_GROUPS) {
    for (const term of group) {
      let bucket = map.get(term);
      if (!bucket) {
        bucket = new Set();
        map.set(term, bucket);
      }
      for (const peer of group) {
        if (peer !== term) bucket.add(peer);
      }
    }
  }
  return map;
})();

const FOCUS_CJK_KNOWN_PHRASES = [...FOCUS_SYNONYM_MAP.keys()].filter(t => /[\u4e00-\u9fff]/.test(t) && t.length >= 2);

function stemEnglishToken(token) {
  if (token.length <= 3) return token;
  if (token.endsWith('ies') && token.length > 4) return token.slice(0, -3) + 'y';
  if (token.endsWith('ing') && token.length > 5) return token.slice(0, -3);
  if (token.endsWith('ed') && token.length > 4) return token.slice(0, -2);
  if (token.endsWith('es') && token.length > 4 && /(?:s|x|z|ch|sh)es$/.test(token)) return token.slice(0, -2);
  if (token.endsWith('s') && !token.endsWith('ss') && token.length > 3) return token.slice(0, -1);
  return token;
}

function tokenizeFocusString(raw) {
  const text = squashText(raw);
  if (!text) return [];
  const terms = new Set();

  // 1. ASCII/English tokens with camelCase & alpha-numeric boundary splitting + light stemming.
  const camelSplit = text.replace(/([a-z])([A-Z])/g, '$1 $2');
  const enMatches = camelSplit.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const rawEn = [];
  for (const tok of enMatches) {
    if (tok.length === 1 && !/^\d$/.test(tok)) continue;
    rawEn.push(tok);
    if (!FOCUS_EN_STOPWORDS.has(tok)) {
      terms.add(tok);
      const stemmed = stemEnglishToken(tok);
      if (stemmed && stemmed !== tok) terms.add(stemmed);
      const mixed = /^([a-z]{2,})(\d+)$/.exec(tok);
      if (mixed && !FOCUS_EN_STOPWORDS.has(mixed[1])) {
        terms.add(mixed[1]);
        const stemHead = stemEnglishToken(mixed[1]);
        if (stemHead && stemHead !== mixed[1]) terms.add(stemHead);
      }
    }
  }

  // 2. CJK runs: strip common function particles, emit whole short runs, known bilingual phrases,
  //    plus 2-grams/3-grams/4-grams so long Chinese queries still match 4-char UI labels cleanly.
  const zhRuns = text.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of zhRuns) {
    for (const phrase of FOCUS_CJK_KNOWN_PHRASES) {
      if (run.includes(phrase)) terms.add(phrase);
    }
    let cleaned = '';
    for (const ch of run) {
      if (!FOCUS_ZH_STOP_CHARS.has(ch)) cleaned += ch;
    }
    const seq = cleaned || run;
    if (seq.length === 1) {
      terms.add(seq);
    } else {
      if (seq.length <= 6) terms.add(seq);
      for (let i = 0; i <= seq.length - 2; i++) {
        terms.add(seq.slice(i, i + 2));
      }
      if (seq.length >= 3 && seq.length <= 16) {
        for (let i = 0; i <= seq.length - 3; i++) {
          terms.add(seq.slice(i, i + 3));
        }
      }
      if (seq.length >= 4 && seq.length <= 16) {
        for (let i = 0; i <= seq.length - 4; i++) {
          terms.add(seq.slice(i, i + 4));
        }
      }
    }
  }

  // Also check multi-word English bilingual phrases (e.g. "enable editing", "protected view").
  const lowerText = text.toLowerCase();
  for (const key of FOCUS_SYNONYM_MAP.keys()) {
    if (key.includes(' ') && lowerText.includes(key)) terms.add(key);
  }

  // Fallback if everything was filtered as stopwords (e.g. query was literally "the" or "help").
  if (terms.size === 0) {
    for (const tok of rawEn) terms.add(tok);
  }
  return [...terms];
}

export function parseFocusQuery(focusQuery) {
  if (typeof focusQuery !== 'string') return null;
  const raw = squashText(focusQuery).slice(0, 160);
  if (!raw) return null;
  const primaryTerms = tokenizeFocusString(raw);
  if (primaryTerms.length === 0) return null;

  const primarySet = new Set(primaryTerms);
  const specificTerms = primaryTerms.filter(t => /\d/.test(t));
  const synonymSet = new Set();
  for (const term of primaryTerms) {
    const peers = FOCUS_SYNONYM_MAP.get(term);
    if (peers) {
      for (const peer of peers) {
        if (!primarySet.has(peer)) synonymSet.add(peer);
      }
    }
  }
  const phraseFold = raw.toLowerCase();
  return {
    raw,
    phraseFold,
    primaryTerms,
    specificTerms,
    synonymTerms: [...synonymSet],
  };
}

const FOCUS_NOISY_SUBTREE_RE = /\b(?:nav|navigation|sidebar|footer|toolbar|menubar|breadcrumb|pagination|links?)\b|导航|侧边栏|页脚|工具栏|菜单栏/i;
const FOCUS_FOLDABLE_CONTAINER_TYPES = new Set([
  'MenuBar', 'ToolBar', 'StatusBar', 'Header', 'Pane', 'Group', 'Region', 'List', 'Tree', 'Table', 'DataGrid', 'Tab',
]);
const FOCUS_TOP_LANDMARK_TYPES = new Set(['TitleBar', 'Header', 'StatusBar']);

const WARNING_BANNER_TEXT_RE = /(?:protected\s*view|enable\s*editing|enable\s*content|read-?only(?:\s*mode)?|security\s*warning|marked\s*as\s*final|受保护的?视图|启用编辑|启用内容|只读模式|只读文档|申请编辑权限|安全警告|云文档冲突|多行粘贴)/i;
const OFFICE_BANNER_CLASS_RE = /^(?:NetUIHWND|MsoCommandBar|NetUIChunk|NetUIRibbonButton|NetUISimpleButton)$/i;

function extractPriorityElementIds(result, explicitIds) {
  const ids = new Set();
  const addId = val => {
    if (typeof val === 'string' && val.trim()) ids.add(val.trim());
  };
  if (explicitIds instanceof Set || Array.isArray(explicitIds)) {
    for (const id of explicitIds) addId(id);
  }
  const banner = result?.documentBanner;
  if (banner && typeof banner === 'object') {
    addId(banner.actionElementId);
    addId(banner.elementId);
    addId(banner.bannerElementId);
    if (Array.isArray(banner.elementIds)) {
      for (const id of banner.elementIds) addId(id);
    }
  }
  return ids.size > 0 ? ids : null;
}

export function isWarningBannerNode(node, bannerNodes = null, priorityElementIds = null) {
  if (!node || typeof node !== 'object') return false;
  if (bannerNodes && bannerNodes.has(node)) return true;
  if (node.isDocumentBanner === true || node.documentBanner === true) return true;
  if (priorityElementIds && typeof node.id === 'string' && priorityElementIds.has(node.id)) return true;
  const fields = [node.name, node.helpText, node.description, node.isPassword === true ? '' : node.value];
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (typeof f === 'string' && f && WARNING_BANNER_TEXT_RE.test(f)) return true;
  }
  return false;
}

function isOfficeNetUiBannerContainer(node, gatheredChildren, bannerNodes, priorityElementIds) {
  if (!node || typeof node !== 'object') return false;
  const cls = String(node.className ?? '').trim();
  if (!cls || !OFFICE_BANNER_CLASS_RE.test(cls)) return false;
  if (isWarningBannerNode(node, bannerNodes, priorityElementIds)) return true;
  if (!Array.isArray(gatheredChildren) || gatheredChildren.length === 0) return false;
  // Promote NetUIHWND / Office message bar container to P0 ONLY when it actually hosts
  // a Protected View / Read-Only / Enable Editing banner (not ordinary ribbon tabs).
  const hasBannerDescendant = list => {
    for (let i = 0; i < list.length; i++) {
      const child = list[i];
      if (isWarningBannerNode(child, bannerNodes, priorityElementIds)) return true;
      const grandKids = childrenOf(child);
      if (grandKids.length > 0 && hasBannerDescendant(grandKids)) {
        return true;
      }
    }
    return false;
  };
  return hasBannerDescendant(gatheredChildren);
}

const DIALOG_REPETITIVE_ITEM_TYPES = new Set(['ListItem', 'DataItem']);
const DIALOG_HOMOGENEOUS_LIST_MAX = 16;
const DIALOG_HOMOGENEOUS_LIST_KEEP = 8;

function isDialogOrModalNode(node, isRoot, modalNodes = null) {
  if (!node || typeof node !== 'object') return false;
  if (modalNodes && modalNodes.has(node)) return true;
  const ct = node.controlType;
  if (ct === 'Dialog' || ct === 'Alert') return true;
  if (String(node.className ?? '').trim() === '#32770') return true;
  if (!isRoot && ct === 'Window') return true;
  return false;
}

function isTopLandmarkNode(node, isRoot, childCount) {
  if (!node || typeof node !== 'object' || isRoot) return false;
  if (node.controlType === 'TabItem' && (node.selected === true || node.isSelected === true)) return true;
  if (node.controlType === 'TitleBar') return childCount < 4;
  if (FOCUS_TOP_LANDMARK_TYPES.has(node.controlType) && childCount < 4 && !FOCUS_NOISY_SUBTREE_RE.test(String(node.name ?? ''))) {
    return true;
  }
  return false;
}

function fastLowerText(text) {
  if (typeof text !== 'string' || !text) return '';
  if (!/\s{2,}|^\s|\s$/.test(text)) return text.toLowerCase();
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function scoreFocusText(text, parsedQuery) {
  if (!parsedQuery || !text) return 0;
  const lowered = fastLowerText(typeof text === 'string' ? text : String(text));
  if (!lowered) return 0;

  let score = 0;
  let primaryHits = 0;
  let specificHits = 0;
  let synonymHits = 0;

  if (parsedQuery.phraseFold.length >= 2 && lowered.includes(parsedQuery.phraseFold)) {
    score += 8;
  }
  const primaryTerms = parsedQuery.primaryTerms;
  for (let i = 0; i < primaryTerms.length; i++) {
    const term = primaryTerms[i];
    if (lowered.includes(term)) {
      primaryHits++;
      if (/\d/.test(term)) {
        specificHits++;
        score += 6.0;
      } else {
        score += term.length >= 3 ? 3.5 : 2.5;
      }
    }
  }
  const synonymTerms = parsedQuery.synonymTerms;
  for (let i = 0; i < synonymTerms.length; i++) {
    if (lowered.includes(synonymTerms[i])) {
      synonymHits++;
      score += 2.0;
    }
  }
  if (primaryHits > 0 && primaryTerms.length > 0) {
    score += (primaryHits / primaryTerms.length) * 3.5;
  }
  if (specificHits > 0) {
    score += 4.0;
  }
  return (primaryHits > 0 || synonymHits > 0 || score > 0) ? score : 0;
}

function nodeMatchesSpecificTerms(node, parsedQuery) {
  const specificTerms = parsedQuery?.specificTerms;
  if (!specificTerms?.length || !node || typeof node !== 'object') return false;
  const checkField = field => {
    if (typeof field !== 'string' || !field) return false;
    const lowered = fastLowerText(field);
    if (!lowered) return false;
    for (let i = 0; i < specificTerms.length; i++) {
      if (lowered.includes(specificTerms[i])) return true;
    }
    return false;
  };
  if (checkField(node.name)) return true;
  if (node.isPassword !== true && checkField(node.value)) return true;
  if (node.isPassword !== true && checkField(node.itemStatus)) return true;
  if (checkField(node.helpText)) return true;
  if (checkField(node.description)) return true;
  if (checkField(node.automationId)) return true;
  return false;
}

export function scoreFocusQueryRelevance(nodeOrText, focusQuery) {
  const parsed = typeof focusQuery === 'string' ? parseFocusQuery(focusQuery) : focusQuery;
  if (!parsed) return 0;
  if (typeof nodeOrText === 'string') return scoreFocusText(nodeOrText, parsed);
  if (!nodeOrText || typeof nodeOrText !== 'object') return 0;

  let total = 0;
  if (typeof nodeOrText.name === 'string' && nodeOrText.name) {
    total += scoreFocusText(nodeOrText.name, parsed) * 3.0;
  }
  if (nodeOrText.isPassword !== true && typeof nodeOrText.value === 'string' && nodeOrText.value) {
    total += scoreFocusText(nodeOrText.value, parsed) * 2.0;
  }
  if (nodeOrText.isPassword !== true && typeof nodeOrText.itemStatus === 'string' && nodeOrText.itemStatus) {
    total += scoreFocusText(nodeOrText.itemStatus, parsed) * 1.6;
  }
  if (typeof nodeOrText.helpText === 'string' && nodeOrText.helpText) {
    total += scoreFocusText(nodeOrText.helpText, parsed) * 1.4;
  }
  if (typeof nodeOrText.description === 'string' && nodeOrText.description) {
    total += scoreFocusText(nodeOrText.description, parsed) * 1.4;
  }
  if (typeof nodeOrText.automationId === 'string' && nodeOrText.automationId) {
    total += scoreFocusText(nodeOrText.automationId, parsed) * 1.2;
  }
  if (total > 0 && (SEMANTIC_INTERACTIVE_TYPES.has(nodeOrText.controlType) || ACTIONABLE.has(nodeOrText.controlType))) {
    total *= 1.25;
  }
  return total;
}

function summarizeCollapsedEntries(entries, { reason = 'focusQuery' } = {}) {
  const roleCounts = new Map();
  let totalSubtreeNodes = 0;
  const namedSamples = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const node = entry.node ?? entry;
    const subSize = Number.isInteger(entry.subtreeSize) ? entry.subtreeSize : countTreeNodes(node);
    const role = squashText(node.controlType) || 'Control';
    roleCounts.set(role, (roleCounts.get(role) ?? 0) + 1);
    totalSubtreeNodes += subSize;
    const n = squashText(node.name);
    if (n && namedSamples.length < 2) {
      namedSamples.push(`${role} "${clipText(n, 28)}"`);
    }
  }
  const roleParts = [...roleCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([role, cnt]) => (cnt > 1 ? `${role} x${cnt}` : role));
  const detail = namedSamples.length > 0 && entries.length <= 2
    ? namedSamples.join(', ')
    : roleParts.join(', ');
  const label = reason === 'dialogListCap'
    ? `omitted repetitive dialog items (not clickable): ${detail}, ${totalSubtreeNodes} items; use focusQuery to inspect`
    : `omitted by focusQuery (not clickable): ${detail}, ${totalSubtreeNodes} items; clear focusQuery to expand`;
  return {
    controlType: 'Collapsed',
    name: label,
    collapsed: true,
    collapsedCount: totalSubtreeNodes,
  };
}

function applyFocusQueryPruning(root, parsedQuery, {
  collapseUnrelated = true,
  modalNodes = null,
  bannerNodes = null,
  priorityElementIds = null,
} = {}) {
  if (!root || typeof root !== 'object' || !parsedQuery) {
    return { tree: root, matchedNodes: 0, collapsedBranches: 0, collapsedNodes: 0, fallback: null };
  }

  const allTerms = [...parsedQuery.primaryTerms, ...parsedQuery.synonymTerms];
  const termDocFreq = new Int32Array(allTerms.length);
  let totalTreeNodes = 0;
  let rawMatchedNodes = 0;
  let maxTreeScore = 0;
  let anySpecificMatch = false;

  const collectMatchedTerms = (node) => {
    const parts = [];
    if (typeof node.name === 'string' && node.name) parts.push(fastLowerText(node.name));
    if (node.isPassword !== true && typeof node.value === 'string' && node.value) parts.push(fastLowerText(node.value));
    if (node.isPassword !== true && typeof node.itemStatus === 'string' && node.itemStatus) parts.push(fastLowerText(node.itemStatus));
    if (typeof node.helpText === 'string' && node.helpText) parts.push(fastLowerText(node.helpText));
    if (typeof node.description === 'string' && node.description) parts.push(fastLowerText(node.description));
    if (typeof node.automationId === 'string' && node.automationId) parts.push(fastLowerText(node.automationId));
    if (parts.length === 0) return null;
    const joined = parts.length === 1 ? parts[0] : parts.join('\n');
    const hits = [];
    for (let i = 0; i < allTerms.length; i++) {
      if (joined.includes(allTerms[i])) {
        termDocFreq[i]++;
        hits.push(i);
      }
    }
    return hits.length > 0 ? hits : null;
  };

  const annotate = (node, isRoot, inDialog, inBanner, inDialogListItem) => {
    totalTreeNodes++;
    const directScore = scoreFocusQueryRelevance(node, parsedQuery);
    const specificHit = directScore > 0 && nodeMatchesSpecificTerms(node, parsedQuery);
    let matchedTermIndices = null;
    if (directScore > 0) {
      rawMatchedNodes++;
      if (directScore > maxTreeScore) maxTreeScore = directScore;
      if (specificHit) anySpecificMatch = true;
      matchedTermIndices = collectMatchedTerms(node);
    }
    const isDialogRoot = isDialogOrModalNode(node, isRoot, modalNodes);
    const nextInDialog = inDialog || isDialogRoot;
    const nextInDialogListItem = inDialogListItem || (nextInDialog && DIALOG_REPETITIVE_ITEM_TYPES.has(node.controlType));
    const nextInBanner = inBanner || isWarningBannerNode(node, bannerNodes, priorityElementIds);
    const rawChildren = childrenOf(node);
    const topLandmark = !nextInDialog && isTopLandmarkNode(node, isRoot, rawChildren.length);
    const isDialogPriorityControl =
      nextInDialog &&
      !nextInDialogListItem &&
      (SEMANTIC_DIRECT_INTERACTIVE_TYPES.has(node.controlType) ||
        isStaticTextLeaf(node) ||
        (node.controlType === 'TabItem' && (node.selected === true || node.isSelected === true)));
    const isEssential =
      isRoot ||
      isDialogRoot ||
      isDialogPriorityControl ||
      nextInBanner ||
      isNodeFocused(node) ||
      node.isPassword === true ||
      topLandmark;

    const childInfos = new Array(rawChildren.length);
    let hasEssentialChild = false;
    let subtreeSize = 1;
    for (let i = 0; i < rawChildren.length; i++) {
      const info = annotate(rawChildren[i], false, nextInDialog, nextInBanner, nextInDialogListItem);
      childInfos[i] = info;
      subtreeSize += info.subtreeSize;
      if (info.hasEssential) hasEssentialChild = true;
    }

    return {
      node,
      directScore,
      specificHit,
      matchedTermIndices,
      selfQualified: false,
      subtreeScore: 0,
      subtreeSize,
      hasQualifiedMatch: false,
      isEssential,
      hasEssential: isEssential || hasEssentialChild,
      inDialog: nextInDialog,
      inDialogListItem: nextInDialogListItem,
      inBanner: nextInBanner,
      topLandmark,
      children: childInfos,
    };
  };

  const annotatedRoot = annotate(root, true, false, false, false);
  if (rawMatchedNodes === 0) {
    return { tree: root, matchedNodes: 0, collapsedBranches: 0, collapsedNodes: 0, fallback: 'no_match' };
  }

  // Adaptive relevance threshold + O(N) term-frequency rarity prevents generic repeated
  // labels (e.g. "Invoice" across 400 rows) from flooding results while preserving distinct
  // compound action targets (e.g. "Export CSV" alongside "Invoice #1420").
  const rareDocLimit = Math.min(8, Math.max(4, Math.floor(totalTreeNodes * 0.01)));
  const minKeepScore = anySpecificMatch
    ? Math.max(0.01, maxTreeScore * 0.45)
    : (parsedQuery.primaryTerms.length >= 2 && maxTreeScore >= 18 ? maxTreeScore * 0.35 : 0.01);

  const hasRareTermMatch = (indices) => {
    if (!indices) return false;
    for (let i = 0; i < indices.length; i++) {
      const freq = termDocFreq[indices[i]];
      if (freq > 0 && freq <= rareDocLimit) return true;
    }
    return false;
  };

  let matchedNodes = 0;
  const propagateQualified = info => {
    const rareHit = hasRareTermMatch(info.matchedTermIndices);
    const selfQualified = info.directScore > 0 && (
      anySpecificMatch
        ? (info.specificHit || rareHit || info.directScore >= maxTreeScore * 0.65)
        : (info.directScore >= minKeepScore || rareHit)
    );
    info.selfQualified = selfQualified;
    if (selfQualified) matchedNodes++;
    let bestScore = selfQualified ? info.directScore : 0;
    let hasQualified = selfQualified;
    for (let i = 0; i < info.children.length; i++) {
      const child = info.children[i];
      propagateQualified(child);
      if (child.subtreeScore > bestScore) bestScore = child.subtreeScore;
      if (child.hasQualifiedMatch) hasQualified = true;
    }
    info.subtreeScore = bestScore;
    info.hasQualifiedMatch = hasQualified;
  };
  propagateQualified(annotatedRoot);

  if (matchedNodes === 0) {
    return { tree: root, matchedNodes: 0, collapsedBranches: 0, collapsedNodes: 0, fallback: 'no_match' };
  }

  let collapsedBranches = 0;
  let collapsedNodes = 0;

  const isRowOrCard = node =>
    SEMANTIC_ROW_CONTAINERS.has(node.controlType) ||
    node.controlType === 'Pane' ||
    node.controlType === 'Group';

  const rebuild = (info, preserveAllSiblings) => {
    const { node, children, hasQualifiedMatch, selfQualified, inDialog, inBanner, topLandmark } = info;
    const keepWholeSubtree = inBanner;
    const isMatchedCompactContainer = selfQualified && !keepWholeSubtree && children.length > 0 && children.length <= 6 && FOCUS_FOLDABLE_CONTAINER_TYPES.has(node.controlType);
    const preserveRowInteractive = preserveAllSiblings || keepWholeSubtree || inDialog || topLandmark || isMatchedCompactContainer || (isRowOrCard(node) && hasQualifiedMatch);
    const outChildren = [];
    let pendingUnrelated = [];

    const flushUnrelated = () => {
      if (pendingUnrelated.length === 0) return;
      collapsedBranches++;
      for (let i = 0; i < pendingUnrelated.length; i++) {
        collapsedNodes += pendingUnrelated[i].subtreeSize;
      }
      if (collapseUnrelated) {
        outChildren.push(summarizeCollapsedEntries(pendingUnrelated));
      }
      pendingUnrelated = [];
    };

    for (let i = 0; i < children.length; i++) {
      const childInfo = children[i];
      const childNode = childInfo.node;
      const adjacentTextMatched =
        SEMANTIC_DIRECT_INTERACTIVE_TYPES.has(childNode.controlType) &&
        ((i > 0 && children[i - 1].selfQualified && isStaticTextLeaf(children[i - 1].node)) ||
          (i + 1 < children.length && children[i + 1].selfQualified && isStaticTextLeaf(children[i + 1].node)));
      const keepChild =
        preserveAllSiblings ||
        keepWholeSubtree ||
        childInfo.hasQualifiedMatch ||
        childInfo.hasEssential ||
        adjacentTextMatched ||
        (preserveRowInteractive &&
          (SEMANTIC_DIRECT_INTERACTIVE_TYPES.has(childNode.controlType) ||
            isStaticTextLeaf(childNode) ||
            childNode.isPassword === true));

      if (keepChild) {
        flushUnrelated();
        outChildren.push(rebuild(childInfo, preserveAllSiblings || keepWholeSubtree));
      } else {
        pendingUnrelated.push(childInfo);
      }
    }
    flushUnrelated();

    const copy = { ...node };
    if (outChildren.length > 0) copy.children = outChildren;
    else delete copy.children;
    if (modalNodes?.has(node)) modalNodes.add(copy);
    if (bannerNodes?.has(node)) bannerNodes.add(copy);
    return copy;
  };

  return {
    tree: rebuild(annotatedRoot, false),
    matchedNodes,
    collapsedBranches,
    collapsedNodes,
    fallback: null,
  };
}

function subtreeMatchesFocus(node, parsedFocus) {
  if (!parsedFocus || !node || typeof node !== 'object') return false;
  const stack = [node];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object' || cur.collapsed === true) continue;
    if (scoreFocusQueryRelevance(cur, parsedFocus) > 0) return true;
    const kids = childrenOf(cur);
    for (let i = 0; i < kids.length; i++) stack.push(kids[i]);
  }
  return false;
}

function isPinnedDialogListItem(node, { priorityElementIds = null, parsedFocus = null } = {}) {
  if (!node || typeof node !== 'object') return false;
  if (node.selected === true || node.isSelected === true || node.isPassword === true) return true;
  if (subtreeHasFocusOrPriority(node, priorityElementIds)) return true;
  if (parsedFocus && subtreeMatchesFocus(node, parsedFocus)) return true;
  return false;
}

function compactDialogRepetitiveLists(root, {
  modalNodes = null,
  bannerNodes = null,
  priorityElementIds = null,
  parsedFocus = null,
  collapseUnrelated = true,
} = {}) {
  if (!root || typeof root !== 'object') return root;

  const walk = (node, isRoot, inDialog, inBanner) => {
    if (!node || typeof node !== 'object' || node.collapsed === true) return node;
    const nextInDialog = inDialog || isDialogOrModalNode(node, isRoot, modalNodes);
    const nextInBanner = inBanner || isWarningBannerNode(node, bannerNodes, priorityElementIds);
    const rawChildren = childrenOf(node);
    if (rawChildren.length === 0) return node;

    let changed = false;
    const processed = new Array(rawChildren.length);
    for (let i = 0; i < rawChildren.length; i++) {
      const nextChild = walk(rawChildren[i], false, nextInDialog, nextInBanner);
      processed[i] = nextChild;
      if (nextChild !== rawChildren[i]) changed = true;
    }

    let finalChildren = processed;
    if (nextInDialog && !nextInBanner && processed.length > DIALOG_HOMOGENEOUS_LIST_MAX) {
      const compacted = [];
      let i = 0;
      while (i < processed.length) {
        const cur = processed[i];
        const ct = cur?.controlType;
        if (!cur || cur.collapsed === true || !DIALOG_REPETITIVE_ITEM_TYPES.has(ct)) {
          compacted.push(cur);
          i++;
          continue;
        }
        let j = i + 1;
        while (j < processed.length && processed[j] && processed[j].collapsed !== true && processed[j].controlType === ct) {
          j++;
        }
        const runLen = j - i;
        if (runLen <= DIALOG_HOMOGENEOUS_LIST_MAX) {
          for (let k = i; k < j; k++) compacted.push(processed[k]);
          i = j;
          continue;
        }

        const pinnedFlags = new Uint8Array(runLen);
        let unpinnedCount = 0;
        for (let k = 0; k < runLen; k++) {
          if (isPinnedDialogListItem(processed[i + k], { priorityElementIds, parsedFocus })) {
            pinnedFlags[k] = 1;
          } else {
            unpinnedCount++;
          }
        }
        if (unpinnedCount <= DIALOG_HOMOGENEOUS_LIST_MAX) {
          for (let k = i; k < j; k++) compacted.push(processed[k]);
          i = j;
          continue;
        }

        changed = true;
        let keptUnpinned = 0;
        let pendingOmitted = [];
        const flushOmitted = () => {
          if (pendingOmitted.length === 0) return;
          if (collapseUnrelated) {
            compacted.push(summarizeCollapsedEntries(pendingOmitted, { reason: 'dialogListCap' }));
          }
          pendingOmitted = [];
        };

        for (let k = 0; k < runLen; k++) {
          const item = processed[i + k];
          if (pinnedFlags[k] === 1 || keptUnpinned < DIALOG_HOMOGENEOUS_LIST_KEEP) {
            flushOmitted();
            compacted.push(item);
            if (pinnedFlags[k] === 0) keptUnpinned++;
          } else {
            pendingOmitted.push(item);
          }
        }
        flushOmitted();
        i = j;
      }
      if (changed) finalChildren = compacted;
    }

    if (!changed) return node;
    const copy = { ...node };
    if (finalChildren.length > 0) copy.children = finalChildren;
    else delete copy.children;
    if (modalNodes?.has(node)) modalNodes.add(copy);
    if (bannerNodes?.has(node)) bannerNodes.add(copy);
    return copy;
  };

  return walk(root, true, false, false);
}

export function budgetPrunedDesktopTree(root, {
  maxNodes,
  maxBytes,
  keepRowContext = true,
  keepLargeCanvas = false,
  focusQuery,
  parsedQuery = null,
  collapseUnrelated = true,
  modalNodes = null,
  bannerNodes = null,
  priorityElementIds = null,
  focusAlreadyApplied = false,
} = {}) {
  if (!root || typeof root !== 'object') {
    return { tree: root, keptNodes: 0, truncated: false };
  }

  const effectivePriorityIds = priorityElementIds instanceof Set
    ? priorityElementIds
    : extractPriorityElementIds(null, priorityElementIds);
  const effectiveQuery = parsedQuery ?? parseFocusQuery(focusQuery);
  let workingRoot = root;
  let focusInfo = null;
  if (effectiveQuery && !focusAlreadyApplied) {
    focusInfo = applyFocusQueryPruning(workingRoot, effectiveQuery, {
      collapseUnrelated,
      modalNodes,
      bannerNodes,
      priorityElementIds: effectivePriorityIds,
    });
    workingRoot = focusInfo.tree;
  }

  const flat = [];
  const childrenByParent = [];

  const indexTree = (node, parentIdx, inDialog, inChrome, inBanner, inDialogListItem) => {
    const idx = flat.length;
    const isRoot = parentIdx < 0;
    const nextInDialog = inDialog || isDialogOrModalNode(node, isRoot, modalNodes) || (!isRoot && node.controlType === 'Menu');
    const nextInDialogListItem = inDialogListItem || (nextInDialog && DIALOG_REPETITIVE_ITEM_TYPES.has(node.controlType));
    const nextInBanner = inBanner || isWarningBannerNode(node, bannerNodes, effectivePriorityIds);
    const nextInChrome = inChrome || SEMANTIC_CHROME_TYPES.has(node.controlType);
    const isDirectInteractive = SEMANTIC_DIRECT_INTERACTIVE_TYPES.has(node.controlType) || node.isPassword === true;
    const isInteractive = SEMANTIC_INTERACTIVE_TYPES.has(node.controlType) || node.isPassword === true;
    const isLargeCanvas = keepLargeCanvas && !isRoot && isLargeCanvasNode(node);
    const isText = isStaticTextLeaf(node);
    const isFocused = isNodeFocused(node);
    const isScrollBar = node.controlType === 'ScrollBar';
    const focusScore = effectiveQuery ? scoreFocusQueryRelevance(node, effectiveQuery) : 0;
    const rawKids = childrenOf(node);
    const hasExplicitEmptyChildren = Array.isArray(node.children) && node.children.length === 0;
    const topLandmark = !nextInDialog && isTopLandmarkNode(node, isRoot, rawKids.length);

    const shallow = { ...node };
    delete shallow.children;
    const selfBytes = Buffer.byteLength(JSON.stringify(shallow), 'utf8');

    flat.push({
      idx,
      node,
      parentIdx,
      inDialog: nextInDialog,
      inDialogListItem: nextInDialogListItem,
      inBanner: nextInBanner,
      inChrome: nextInChrome,
      isDirectInteractive,
      isInteractive,
      isLargeCanvas,
      isText,
      isFocused,
      isScrollBar,
      topLandmark,
      focusScore,
      selfBytes,
      subtreeSize: 1,
    });
    childrenByParent.push(null);
    if (parentIdx >= 0) {
      let list = childrenByParent[parentIdx];
      if (!list) {
        list = [];
        childrenByParent[parentIdx] = list;
      }
      list.push(idx);
    }
    let subtreeSize = 1;
    let totalSubBytes = selfBytes;
    if (rawKids.length > 0) {
      totalSubBytes += 14; // ,"children":[]
      for (let i = 0; i < rawKids.length; i++) {
        const childStats = indexTree(rawKids[i], idx, nextInDialog, nextInChrome, nextInBanner, nextInDialogListItem);
        subtreeSize += childStats.size;
        totalSubBytes += childStats.bytes + (i > 0 ? 1 : 0);
      }
    } else if (hasExplicitEmptyChildren) {
      totalSubBytes += 14; // explicit empty children:[]
    }
    flat[idx].subtreeSize = subtreeSize;
    return { size: subtreeSize, bytes: totalSubBytes };
  };

  const rootStats = indexTree(workingRoot, -1, false, false, false, false);

  const nodeCap = Number.isFinite(Number(maxNodes)) && Number(maxNodes) > 0
    ? Math.max(1, Math.floor(Number(maxNodes)))
    : Infinity;
  const byteCap = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
    ? Math.floor(Number(maxBytes))
    : Infinity;

  const focusMeta = focusInfo
    ? {
        focusMatchedNodes: focusInfo.matchedNodes,
        collapsedBranches: focusInfo.collapsedBranches,
        collapsedNodes: focusInfo.collapsedNodes,
        ...(focusInfo.fallback ? { focusFallback: focusInfo.fallback } : {}),
      }
    : {};

  if (flat.length <= nodeCap && rootStats.bytes <= byteCap) {
    return { tree: workingRoot, keptNodes: flat.length, truncated: false, ...focusMeta };
  }

  // O(N) typed-array rank & exact additive UTF-8 byte table (zero O(N^2) Set/JSON cloning).
  const totalNodes = flat.length;
  const added = new Uint8Array(totalNodes);
  const nodeRank = new Int32Array(totalNodes);
  const keptChildCount = new Int32Array(totalNodes);
  nodeRank.fill(totalNodes + 1);
  added[0] = 1;
  nodeRank[0] = 0;

  const p0 = [];
  const pDialogFocus = [];
  const pDialogContext = [];
  const pFocus = [];
  const pDialogList = [];
  const p1 = [];
  const p2 = [];
  const p3 = [];
  const p4 = [];

  for (let i = 1; i < totalNodes; i++) {
    const item = flat[i];
    if (
      item.isFocused ||
      item.inBanner ||
      item.node.isPassword === true ||
      item.topLandmark ||
      (item.inDialog && !item.inDialogListItem && item.isDirectInteractive)
    ) {
      p0.push(i);
    } else if (item.inDialog && item.focusScore > 0) {
      pDialogFocus.push(i);
    } else if (item.inDialog && !item.inDialogListItem) {
      pDialogContext.push(i);
    } else if (item.focusScore > 0) {
      pFocus.push(i);
    } else if (item.inDialog && item.inDialogListItem) {
      pDialogList.push(i);
    } else if (!item.inChrome && (item.isInteractive || item.isLargeCanvas)) {
      p1.push(i);
    } else if (!item.inChrome && (item.isText || item.node.collapsed === true)) {
      p2.push(i);
    } else if (item.inChrome && item.isInteractive) {
      p3.push(i);
    } else {
      p4.push(i);
    }
  }
  if (pDialogFocus.length > 1) {
    pDialogFocus.sort((a, b) => (flat[b].focusScore - flat[a].focusScore) || (a - b));
  }
  if (pFocus.length > 1) {
    pFocus.sort((a, b) => (flat[b].focusScore - flat[a].focusScore) || (a - b));
  }

  const orderedSeeds = [0, ...p0, ...pDialogFocus, ...pDialogContext, ...pFocus, ...pDialogList, ...p1, ...p2, ...p3, ...p4];

  const collectMissingBundle = seed => {
    const out = [];
    const seen = new Set();
    let cur = flat[seed];
    while (cur) {
      if (!added[cur.idx] && !seen.has(cur.idx)) {
        seen.add(cur.idx);
        out.push(cur.idx);
      }
      cur = cur.parentIdx >= 0 ? flat[cur.parentIdx] : null;
    }
    const item = flat[seed];
    if (keepRowContext && item.isInteractive && item.parentIdx >= 0) {
      const siblings = childrenByParent[item.parentIdx];
      if (siblings) {
        let attached = 0;
        for (let i = 0; i < siblings.length; i++) {
          const sibIdx = siblings[i];
          if (flat[sibIdx].isText) {
            if (!added[sibIdx] && !seen.has(sibIdx)) {
              seen.add(sibIdx);
              out.push(sibIdx);
            }
            attached++;
            if (attached >= 2) break;
          }
        }
      }
    }
    return out;
  };

  let keptCount = 1;
  let runningBytes = flat[0].selfBytes;
  let currentRank = 0;
  const stepCounts = [1];
  const stepBytes = [runningBytes];

  for (let s = 0; s < orderedSeeds.length; s++) {
    const seed = orderedSeeds[s];
    const additions = collectMissingBundle(seed);
    if (additions.length === 0) continue;

    let toAdd = additions;
    if (keptCount + toAdd.length > nodeCap) {
      const coreOnly = [];
      let cur = flat[seed];
      while (cur) {
        if (!added[cur.idx]) coreOnly.push(cur.idx);
        cur = cur.parentIdx >= 0 ? flat[cur.parentIdx] : null;
      }
      if (coreOnly.length === 0 || keptCount + coreOnly.length > nodeCap) continue;
      toAdd = coreOnly;
    }

    currentRank++;
    for (let i = 0; i < toAdd.length; i++) {
      const idx = toAdd[i];
      added[idx] = 1;
      nodeRank[idx] = currentRank;
      keptCount++;
      const p = flat[idx].parentIdx;
      if (p >= 0) {
        runningBytes += (keptChildCount[p] === 0 ? 14 : 1) + flat[idx].selfBytes;
        keptChildCount[p]++;
      }
    }
    stepCounts.push(keptCount);
    stepBytes.push(runningBytes);
    if (keptCount >= nodeCap) break;
  }

  const materializeUpTo = (maxRank, foldDroppedSubtrees = false) => {
    const build = idx => {
      const orig = flat[idx].node;
      const childIndices = childrenByParent[idx];
      let kids = null;
      if (childIndices) {
        let skippedRun = null;
        const flushSkipped = () => {
          if (!skippedRun || skippedRun.length === 0) return;
          if (foldDroppedSubtrees && skippedRun.length >= 4) {
            if (!kids) kids = [];
            kids.push(summarizeCollapsedEntries(skippedRun));
          }
          skippedRun = null;
        };
        for (let i = 0; i < childIndices.length; i++) {
          const childIdx = childIndices[i];
          if (nodeRank[childIdx] <= maxRank) {
            flushSkipped();
            if (!kids) kids = [];
            kids.push(build(childIdx));
          } else if (foldDroppedSubtrees) {
            if (!skippedRun) skippedRun = [];
            skippedRun.push(flat[childIdx]);
          }
        }
        flushSkipped();
      }
      const copy = { ...orig };
      if (kids && kids.length > 0) copy.children = kids;
      else delete copy.children;
      return copy;
    };
    return build(0);
  };

  if (!Number.isFinite(byteCap)) {
    const useFold = Boolean(effectiveQuery && collapseUnrelated && keptCount < totalNodes);
    const tree = materializeUpTo(currentRank, useFold);
    return { tree, keptNodes: keptCount, truncated: keptCount < totalNodes, ...focusMeta };
  }

  if (stepBytes[currentRank] <= byteCap) {
    const useFold = Boolean(effectiveQuery && collapseUnrelated && keptCount < totalNodes);
    const fullCandidate = materializeUpTo(currentRank, useFold);
    if (bytesOf(fullCandidate) <= byteCap) {
      return { tree: fullCandidate, keptNodes: keptCount, truncated: keptCount < totalNodes, ...focusMeta };
    }
  }

  // O(log R) integer search over exact cumulative UTF-8 byte counts (zero allocations).
  let low = 0;
  let high = currentRank;
  let bestRank = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (stepBytes[mid] <= byteCap) {
      bestRank = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  const useFold = Boolean(effectiveQuery && collapseUnrelated && bestRank < currentRank);
  let finalTree = materializeUpTo(bestRank, useFold);
  if (useFold && bytesOf(finalTree) > byteCap) {
    // If collapsed placeholders pushed past byteCap, retry without extra placeholders at bestRank
    // or trim one rank so byteCap stays strictly respected.
    const plainTree = materializeUpTo(bestRank, false);
    if (bytesOf(plainTree) <= byteCap) {
      finalTree = plainTree;
    }
  }
  while (bestRank > 0 && bytesOf(finalTree) > byteCap) {
    bestRank--;
    finalTree = materializeUpTo(bestRank, false);
  }
  const finalKept = stepCounts[bestRank];
  return { tree: finalTree, keptNodes: finalKept, truncated: finalKept < totalNodes, ...focusMeta };
}

/**
 * Anchor-Aware semantic pruner for desktop UIA trees:
 * - Hoists unnamed wrapper shells (Pane/Group/Custom) and strips redundant ScrollBar sub-buttons
 * - Preserves top 2-3 deduplicated distinguishing texts inside rows, list items, dialogs, and cards
 * - Omits default zero/empty/redundant fields (depth, className, empty automationId/children, default booleans)
 * - Optional bilingual `focusQuery` relevance scoring that keeps matching subtrees/controls and collapses unrelated branches
 * - Optional O(N) priority-preserving maxNodes / maxBytes budgeting
 *
 * @param {object} tree
 * @param {{
 *   maxNodes?: number,
 *   maxBytes?: number,
 *   keepRowContext?: boolean,
 *   maxRowContextTexts?: number,
 *   keepBoundingBoxForActionable?: boolean,
 *   focusQuery?: string,
 *   collapseUnrelated?: boolean,
 * }} [options]
 * @returns {{ tree: object, stats: object }}
 */
export function pruneDesktopTreeSemantic(tree, {
  maxNodes,
  maxBytes,
  keepRowContext = true,
  maxRowContextTexts = 3,
  keepBoundingBoxForActionable = false,
  keepLargeCanvas = false,
  focusQuery,
  collapseUnrelated = true,
  priorityElementIds = null,
} = {}) {
  if (!tree || typeof tree !== 'object') {
    return {
      tree,
      stats: {
        originalNodes: 0,
        keptNodes: 0,
        omittedNodes: 0,
        hoistedContainers: 0,
        prunedScrollBarChildren: 0,
        prunedNoiseNodes: 0,
        preservedContextTexts: 0,
        originalBytes: 0,
        prunedBytes: 0,
        reductionRatio: 0,
        truncated: false,
      },
    };
  }

  const originalNodes = countTreeNodes(tree);
  const originalBytes = bytesOf(tree);
  const rowTextCap = Math.max(1, Math.min(5, Math.floor(Number(maxRowContextTexts) || 3)));
  const parsedFocus = parseFocusQuery(focusQuery);
  const effectivePriorityIds = priorityElementIds instanceof Set
    ? priorityElementIds
    : extractPriorityElementIds(null, priorityElementIds);
  const modalNodes = new WeakSet();
  const bannerNodes = new WeakSet();
  const counters = {
    hoistedContainers: 0,
    prunedScrollBarChildren: 0,
    prunedNoiseNodes: 0,
    preservedContextTexts: 0,
  };

  const walk = (node, parentType, isRoot) => {
    if (!node || typeof node !== 'object') return [];

    if (node.collapsed === true) {
      return [{ ...node }];
    }

    const isNativeModal = String(node.className ?? '').trim() === '#32770';
    const isDirectBanner = !isRoot && isWarningBannerNode(node, null, effectivePriorityIds);
    const markSpecial = (lean, bannerFlag = isDirectBanner) => {
      if (lean && typeof lean === 'object') {
        if (isNativeModal) modalNodes.add(lean);
        if (bannerFlag) bannerNodes.add(lean);
      }
      return lean;
    };

    if (!isRoot && node.controlType === 'ScrollBar') {
      const subNodes = countTreeNodes(node) - 1;
      const focusedKids = collectFocusedDescendants(node);
      counters.prunedScrollBarChildren += Math.max(0, subNodes - focusedKids.length);
      return [leanDesktopNode(node, focusedKids, { isRoot: false, keepBoundingBoxForActionable })];
    }

    const rawChildren = childrenOf(node);
    const gathered = [];
    for (const child of rawChildren) {
      const promoted = walk(child, node.controlType ?? '', false);
      for (const item of promoted) gathered.push(item);
    }

    const isOfficeBanner = !isRoot && (isDirectBanner || isOfficeNetUiBannerContainer(node, gathered, bannerNodes, effectivePriorityIds));
    const isLargeCanvas = keepLargeCanvas
      && !isRoot
      && getLargeCanvasBox(node) !== null
      && !hasDirectInteractiveDescendant(node)
      && !hasSubstantiveCanvasChild(gathered);

    if (!isRoot && !isNativeModal && !isOfficeBanner && !isLargeCanvas && isUnnamedShell(node)) {
      if (gathered.length === 0) {
        counters.hoistedContainers++;
        return [];
      }
      const hasStaticText = gathered.some(isStaticTextLeaf);
      const hasDirectAction = gathered.some(
        c => SEMANTIC_DIRECT_INTERACTIVE_TYPES.has(c.controlType) || c.isPassword === true,
      );
      const hasSubRecordOrTable = gathered.some(
        c =>
          SEMANTIC_ROW_CONTAINERS.has(c.controlType) ||
          c.controlType === 'Table' ||
          c.controlType === 'DataGrid' ||
          c.controlType === 'List' ||
          c.controlType === 'Tree',
      );
      const isImplicitCard =
        !SEMANTIC_ROW_CONTAINERS.has(parentType) &&
        hasStaticText &&
        hasDirectAction &&
        !hasSubRecordOrTable;

      if (!isImplicitCard) {
        counters.hoistedContainers++;
        return gathered;
      }

      const filtered = filterContainerChildren(node, gathered, {
        isRoot: false,
        keepRowContext,
        maxRowContextTexts: rowTextCap,
        keepLargeCanvas,
        counters,
      });
      if (filtered.length <= 1) {
        counters.hoistedContainers++;
        return filtered;
      }
      return [leanDesktopNode(node, filtered, { isRoot: false, keepBoundingBoxForActionable })];
    }

    if (
      !isRoot &&
      !isNativeModal &&
      !isOfficeBanner &&
      !isLargeCanvas &&
      SEMANTIC_NOISE_TYPES.has(node.controlType) &&
      !squashText(node.name) &&
      !isNodeFocused(node) &&
      gathered.length === 0
    ) {
      counters.prunedNoiseNodes++;
      return [];
    }

    if (!isRoot && SEMANTIC_TEXT_TYPES.has(node.controlType) && gathered.length === 0) {
      const textName = squashText(node.name);
      if (!textName && !isNodeFocused(node) && !isOfficeBanner) {
        counters.prunedNoiseNodes++;
        return [];
      }
      return [markSpecial(leanDesktopNode(node, [], { isRoot: false, keepBoundingBoxForActionable }), isOfficeBanner)];
    }

    const filteredChildren = filterContainerChildren(node, gathered, {
      isRoot: isRoot || isOfficeBanner,
      keepRowContext: keepRowContext || isOfficeBanner,
      maxRowContextTexts: isOfficeBanner ? Math.max(rowTextCap, 4) : rowTextCap,
      keepLargeCanvas,
      counters,
    });

    if (
      !isRoot &&
      !isNativeModal &&
      !isOfficeBanner &&
      !isLargeCanvas &&
      filteredChildren.length === 0 &&
      !isNodeFocused(node) &&
      !ACTIONABLE.has(node.controlType) &&
      !SEMANTIC_ROW_CONTAINERS.has(node.controlType) &&
      !SEMANTIC_STRUCTURAL_CONTAINERS.has(node.controlType) &&
      !SEMANTIC_TEXT_TYPES.has(node.controlType) &&
      node.isPassword !== true
    ) {
      counters.prunedNoiseNodes++;
      return [];
    }

    return [markSpecial(leanDesktopNode(node, filteredChildren, { isRoot, keepBoundingBoxForActionable, keepBoundingBox: isLargeCanvas }), isOfficeBanner)];
  };

  const [semanticallyPruned] = walk(tree, '', true);
  let rootResult = semanticallyPruned ?? leanDesktopNode(tree, [], { isRoot: true, keepBoundingBoxForActionable });

  let focusInfo = null;
  if (parsedFocus) {
    focusInfo = applyFocusQueryPruning(rootResult, parsedFocus, {
      collapseUnrelated,
      modalNodes,
      bannerNodes,
      priorityElementIds: effectivePriorityIds,
    });
    rootResult = focusInfo.tree;
  }

  rootResult = compactDialogRepetitiveLists(rootResult, {
    modalNodes,
    bannerNodes,
    priorityElementIds: effectivePriorityIds,
    parsedFocus,
    collapseUnrelated,
  });

  const budgeted = budgetPrunedDesktopTree(rootResult, {
    maxNodes,
    maxBytes,
    keepRowContext,
    keepLargeCanvas,
    parsedQuery: parsedFocus,
    collapseUnrelated,
    modalNodes,
    bannerNodes,
    priorityElementIds: effectivePriorityIds,
    focusAlreadyApplied: Boolean(parsedFocus),
  });
  const prunedBytes = bytesOf(budgeted.tree);
  const reductionRatio = originalBytes > 0
    ? Number(Math.max(0, (originalBytes - prunedBytes) / originalBytes).toFixed(4))
    : 0;

  return {
    tree: budgeted.tree,
    stats: {
      originalNodes,
      keptNodes: budgeted.keptNodes,
      omittedNodes: Math.max(0, originalNodes - budgeted.keptNodes),
      hoistedContainers: counters.hoistedContainers,
      prunedScrollBarChildren: counters.prunedScrollBarChildren,
      prunedNoiseNodes: counters.prunedNoiseNodes,
      preservedContextTexts: counters.preservedContextTexts,
      originalBytes,
      prunedBytes,
      reductionRatio,
      truncated: budgeted.truncated,
      ...(parsedFocus
        ? {
            focusQuery: parsedFocus.raw,
            focusMatchedNodes: focusInfo.matchedNodes,
            collapsedBranches: focusInfo.collapsedBranches,
            collapsedNodes: focusInfo.collapsedNodes,
            ...(focusInfo.fallback ? { focusFallback: focusInfo.fallback } : {}),
          }
        : {}),
    },
  };
}

function escapeOutlineQuote(str) {
  return String(str ?? '').replace(/"/g, '\\"');
}

function clipUtf8Bytes(str, maxBytes) {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const ellipsis = '…';
  const ellipsisBytes = Buffer.byteLength(ellipsis, 'utf8');
  const limit = maxBytes > ellipsisBytes ? maxBytes - ellipsisBytes : maxBytes;
  let out = '';
  let used = 0;
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (used + chBytes > limit) break;
    out += ch;
    used += chBytes;
  }
  return maxBytes > ellipsisBytes ? out.trimEnd() + ellipsis : out;
}

const COMPACT_LEAF_ITEM_TYPES = new Set(['DataItem', 'ListItem', 'TreeItem', 'TabItem']);

function formatInlineColumnEdits(parentNode, columnEdits) {
  if (!Array.isArray(columnEdits) || columnEdits.length === 0) return '';
  const parentNameFold = foldText(parentNode?.name);
  const parts = [];
  let totalLen = 0;
  for (let i = 0; i < columnEdits.length; i++) {
    if (parts.length >= 4 || totalLen >= 130) break;
    const col = columnEdits[i];
    const colName = squashText(col.name);
    const rawVal = col.isPassword === true
      ? ''
      : (squashText(col.value) || squashText(col.itemStatus));
    if (!rawVal) continue;
    if (parentNameFold && foldText(rawVal) === parentNameFold) continue;
    const clippedVal = escapeOutlineQuote(clipText(rawVal, 40));
    const entry = colName ? `${clipText(colName, 20)}: ${clippedVal}` : clippedVal;
    parts.push(entry);
    totalLen += entry.length + 3;
  }
  return parts.length > 0 ? ` [${parts.join(' | ')}]` : '';
}

function subtreeHasFocusOrPriority(node, effectivePriorityIds = null) {
  if (!node || typeof node !== 'object') return false;
  const stack = [node];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    if (isNodeFocused(cur) || isWarningBannerNode(cur, null, effectivePriorityIds)) return true;
    const kids = childrenOf(cur);
    for (let i = 0; i < kids.length; i++) stack.push(kids[i]);
  }
  return false;
}

function shouldShowOutlineId(node, depth, { compact = false, parentNode = null } = {}) {
  if (!node?.id || node.collapsed === true) return false;
  if (depth === 0) return true;
  if (isNodeFocused(node) || node.isPassword === true) return true;
  if (node.source === 'vision' || node.source === 'ocr') return true;
  if (isStaticTextLeaf(node)) return false;
  if (isReadOnlyTableColumnEdit(node, parentNode)) return false;
  if (isLargeCanvasNode(node)) return true;
  if (compact) {
    // Compact mode strips verbose [uia:rt:...] IDs from non-interactive layout/row containers,
    // while always keeping IDs for direct interactive controls, named ListItem/TreeItem rows
    // (e.g. Explorer Details items hosting read-only column Edits), and clickable leaf/item
    // controls (DataItem/TabItem without non-column direct interactive descendants).
    if (SEMANTIC_DIRECT_INTERACTIVE_TYPES.has(node.controlType)) return true;
    if (ALWAYS_KEEP_NAMED_ITEM_ID_TYPES.has(node.controlType) && squashText(node.name)) {
      return true;
    }
    if (COMPACT_LEAF_ITEM_TYPES.has(node.controlType) && !hasDirectInteractiveDescendant(node, { ignoreReadOnlyColumnEdits: true })) {
      return true;
    }
    return false;
  }
  return (
    ACTIONABLE.has(node.controlType) ||
    SEMANTIC_INTERACTIVE_TYPES.has(node.controlType) ||
    SEMANTIC_ROW_CONTAINERS.has(node.controlType) ||
    SEMANTIC_STRUCTURAL_CONTAINERS.has(node.controlType)
  );
}

const DUPLICATE_DISAMBIGUATION_PARENT_TYPES = new Set([
  'Calendar', 'Grid', 'DataGrid', 'List', 'Table', 'Tree', 'Tab', 'Menu', 'Group', 'Pane', 'Custom', 'Window',
]);

function isDisambiguatableInteractiveNode(node) {
  if (!node || typeof node !== 'object' || node.collapsed === true) return false;
  if (!squashText(node.name)) return false;
  return (
    SEMANTIC_INTERACTIVE_TYPES.has(node.controlType) ||
    ACTIONABLE.has(node.controlType) ||
    COMPACT_LEAF_ITEM_TYPES.has(node.controlType) ||
    node.isPassword === true
  );
}

function buildBoundingBoxLookup(root) {
  const map = new Map();
  const stack = root && typeof root === 'object' ? [root] : [];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    if (cur.id && cur.boundingBox && typeof cur.boundingBox === 'object') {
      const { x, y, width, height } = cur.boundingBox;
      if ([x, y, width, height].every(Number.isFinite) && width > 0 && height > 0) {
        map.set(cur.id, { x, y, width, height });
      }
    }
    const kids = childrenOf(cur);
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
  return map;
}

function buildSiblingDisambiguationMap(parentNode, siblings, getBoxById) {
  if (!parentNode || !DUPLICATE_DISAMBIGUATION_PARENT_TYPES.has(parentNode.controlType)) return null;
  if (!Array.isArray(siblings) || siblings.length < 2) return null;
  const groups = new Map();
  for (let i = 0; i < siblings.length; i++) {
    const child = siblings[i];
    if (!isDisambiguatableInteractiveNode(child)) continue;
    const key = `${squashText(child.controlType) || 'Control'}\0${foldText(squashText(child.name))}`;
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push(i);
  }
  let result = null;
  for (const indices of groups.values()) {
    if (indices.length < 2) continue;
    if (!result) result = new Map();
    for (let rank = 0; rank < indices.length; rank++) {
      const childIdx = indices[rank];
      const child = siblings[childIdx];
      const rawBox = child?.boundingBox ?? (child?.id && typeof getBoxById === 'function' ? getBoxById(child.id) : null);
      let loc = '';
      if (rawBox && typeof rawBox === 'object') {
        const { x, y, width, height } = rawBox;
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
          loc = ` @${Math.round(x + width / 2)},${Math.round(y + height / 2)}`;
        }
      }
      result.set(childIdx, ` (#${rank + 1})${loc}`);
    }
  }
  return result;
}

function formatDesktopOutlineLine(node, depth, {
  compact = false,
  parentNode = null,
  inlineSuffix = '',
  disambiguation = '',
  includeBounds = false,
  getBoxById = null,
} = {}) {
  const indent = (compact ? ' ' : '  ').repeat(Math.max(0, depth));
  if (node?.collapsed === true) {
    return `${indent}[collapsed: ${clipText(squashText(node.name), 180)}]`;
  }
  const idPart = shouldShowOutlineId(node, depth, { compact, parentNode }) ? `[${node.id}] ` : '';
  const role = squashText(node.controlType) || 'Control';
  const name = squashText(node.name);
  const nameClip = compact ? 100 : 160;
  const namePart = name ? ` "${escapeOutlineQuote(clipText(name, nameClip))}"` : '';

  let valuePart = '';
  let rawValText = '';
  if (node.isPassword !== true && node.value !== null && node.value !== undefined) {
    const val = squashText(node.value);
    rawValText = val;
    const valPrefix = compact ? ' =' : ' value=';
    if (val) {
      if (foldText(val) !== foldText(name)) {
        const valClip = compact ? 80 : 120;
        valuePart = `${valPrefix}"${escapeOutlineQuote(clipText(val, valClip))}"`;
      }
    } else if (typeof node.value === 'string') {
      valuePart = `${valPrefix}""`;
    }
  }

  let statusPart = '';
  let rawStatusText = '';
  if (node.isPassword !== true && node.itemStatus !== null && node.itemStatus !== undefined) {
    const status = squashText(node.itemStatus);
    rawStatusText = status;
    if (status && foldText(status) !== foldText(name) && foldText(status) !== foldText(rawValText)) {
      statusPart = ` status="${escapeOutlineQuote(clipText(status, 80))}"`;
    }
  }

  let hintPart = '';
  if (node.helpText !== null && node.helpText !== undefined) {
    const help = squashText(node.helpText);
    if (
      help &&
      foldText(help) !== foldText(name) &&
      foldText(help) !== foldText(rawValText) &&
      foldText(help) !== foldText(rawStatusText)
    ) {
      hintPart = ` hint="${escapeOutlineQuote(clipText(help, 40))}"`;
    }
  }

  const states = [];
  if (isNodeFocused(node)) states.push('focused');
  if (isNodeDisabled(node)) states.push('disabled');
  if (isNodeOffscreen(node)) states.push('offscreen');
  if (node.isPassword === true) states.push('password');
  if (node.minimized === true) states.push('minimized');
  if (node.checked === true || node.toggleState === 'On') states.push('checked');
  else if (node.checked === false || node.toggleState === 'Off') states.push('unchecked');
  else if (node.checked === 'indeterminate' || node.checked === 'mixed' || node.toggleState === 'Indeterminate') states.push('indeterminate');
  if (node.selected === true || node.isSelected === true) states.push('selected');
  if (node.expanded === true || node.expandCollapseState === 'Expanded') states.push('expanded');
  else if (node.expanded === false || node.expandCollapseState === 'Collapsed') states.push('collapsed');
  if ((depth === 0 || node.controlType === 'Window' || node.controlType === 'Dialog') && node.nativeWindowHandle) {
    states.push(`hwnd=${node.nativeWindowHandle}`);
  }
  if (node.source === 'vision' || node.source === 'ocr') states.push(`source=${node.source}`);
  const canvasRect = formatLargeCanvasRect(node);
  if (canvasRect) states.push(canvasRect);

  const isInteractive = SEMANTIC_INTERACTIVE_TYPES.has(node.controlType) || node.isPassword === true;
  const hasDisambigCoords = Boolean(disambiguation && /@\s*-?\d+,-?\d+/.test(disambiguation));
  let boundsPart = '';
  if (includeBounds && idPart && isInteractive && !canvasRect && !hasDisambigCoords) {
    const rawBox = node.boundingBox ?? (node.id && typeof getBoxById === 'function' ? getBoxById(node.id) : null);
    boundsPart = formatCompactBounds(rawBox);
  }

  const statePart = states.length > 0 ? ` (${states.join(compact ? ',' : ', ')})` : '';
  const suffixPart = inlineSuffix || '';
  const disambigPart = disambiguation || '';
  if (compact && isStaticTextLeaf(node) && !idPart && !valuePart && !statusPart && !hintPart && !statePart && !suffixPart && !disambigPart && !boundsPart && name) {
    return `${indent}"${escapeOutlineQuote(clipText(name, nameClip))}"`;
  }
  return `${indent}${idPart}${role}${namePart}${valuePart}${statusPart}${hintPart}${disambigPart}${boundsPart}${statePart}${suffixPart}`;
}

function formatOutlineDeltaLines(delta, { compact = false, includeBounds = false, getBoxById = null } = {}) {
  const added = Array.isArray(delta?.added) ? delta.added : [];
  const changed = Array.isArray(delta?.changed) ? delta.changed : [];
  const removed = Array.isArray(delta?.removed) ? delta.removed : [];
  const unchanged = Number.isFinite(Number(delta?.unchanged)) ? Number(delta.unchanged) : 0;

  if (added.length === 0 && changed.length === 0 && removed.length === 0) {
    return [`unchanged (${unchanged} nodes)`];
  }
  const lines = [`delta base=${delta.base} (+${added.length} ~${changed.length} -${removed.length} =${unchanged})`];
  for (const node of added) {
    lines.push(`+ ${formatDesktopOutlineLine(node, 0, { compact, includeBounds, getBoxById }).trimStart()}`);
  }
  for (const ch of changed) {
    const { id, ...fields } = ch;
    const parts = Object.entries(fields).map(([k, v]) => `${k}=${JSON.stringify(v)}`);
    lines.push(`~ [${id}] ${parts.join(compact ? ',' : ', ')}`);
  }
  for (const id of removed) {
    lines.push(`- [${id}]`);
  }
  return lines;
}

function applyOutlineLimits(allLines, { lineLimit, charLimit, byteLimit }) {
  const totalLines = allLines.length;
  const fullText = allLines.join('\n');
  const fullBytes = Buffer.byteLength(fullText, 'utf8');
  if (totalLines <= lineLimit && fullText.length <= charLimit && fullBytes <= byteLimit) {
    return {
      text: fullText,
      lines: allLines,
      lineCount: totalLines,
      totalLines,
      omittedLines: 0,
      truncated: false,
      chars: fullText.length,
      bytes: fullBytes,
    };
  }

  // Reserve room for the trailing omission marker while strictly obeying maxLines, maxChars & maxBytes.
  const maxContentLines = lineLimit > 1 ? Math.min(totalLines, lineLimit - 1) : 0;
  const kept = [];
  let usedChars = 0;
  let usedBytes = 0;

  for (let i = 0; i < maxContentLines; i++) {
    const line = allLines[i];
    const lineBytes = Buffer.byteLength(line, 'utf8');
    const nextChars = kept.length === 0 ? line.length : usedChars + 1 + line.length;
    const nextBytes = kept.length === 0 ? lineBytes : usedBytes + 1 + lineBytes;
    const remaining = totalLines - (i + 1);
    const marker = remaining > 0 ? `... (${remaining} lines omitted)` : '';
    const markerBytes = marker ? Buffer.byteLength(marker, 'utf8') : 0;
    const projectedChars = marker ? nextChars + 1 + marker.length : nextChars;
    const projectedBytes = marker ? nextBytes + 1 + markerBytes : nextBytes;
    if (projectedChars > charLimit || projectedBytes > byteLimit) break;
    kept.push(line);
    usedChars = nextChars;
    usedBytes = nextBytes;
  }

  const omittedLines = Math.max(0, totalLines - kept.length);
  if (omittedLines > 0) {
    const marker = `... (${omittedLines} lines omitted)`;
    const markerBytes = Buffer.byteLength(marker, 'utf8');
    const joinChars = kept.length === 0 ? marker.length : usedChars + 1 + marker.length;
    const joinBytes = kept.length === 0 ? markerBytes : usedBytes + 1 + markerBytes;
    if (kept.length + 1 <= lineLimit && joinChars <= charLimit && joinBytes <= byteLimit) {
      kept.push(marker);
    } else if (kept.length === 0) {
      const clippedChars = clipText(allLines[0] ?? marker, charLimit);
      kept.push(clipUtf8Bytes(clippedChars, byteLimit));
    }
  }

  let text = kept.join('\n');
  if (text.length > charLimit) {
    text = clipText(text, charLimit);
  }
  if (Buffer.byteLength(text, 'utf8') > byteLimit) {
    text = clipUtf8Bytes(text, byteLimit);
  }
  const finalLines = text ? text.split('\n') : [];

  return {
    text,
    lines: finalLines,
    lineCount: finalLines.length,
    totalLines,
    omittedLines,
    truncated: true,
    chars: text.length,
    bytes: Buffer.byteLength(text, 'utf8'),
  };
}

function applyPriorityOutlineLimits(allLines, lineMeta, { lineLimit, charLimit, byteLimit, hasFocus }) {
  const totalLines = allLines.length;
  const fullText = allLines.join('\n');
  const fullBytes = Buffer.byteLength(fullText, 'utf8');
  if (totalLines <= lineLimit && fullText.length <= charLimit && fullBytes <= byteLimit) {
    return {
      text: fullText,
      lines: allLines,
      lineCount: totalLines,
      totalLines,
      omittedLines: 0,
      truncated: false,
      chars: fullText.length,
      bytes: fullBytes,
    };
  }

  const hasBanner = lineMeta.some(m => m.inBanner);
  const hasLargeCanvas = lineMeta.some(m => m.isLargeCanvas);
  const hasDialog = lineMeta.some(m => m.inDialog);
  if (!hasFocus && !hasBanner && !hasLargeCanvas && !hasDialog) {
    return applyOutlineLimits(allLines, { lineLimit, charLimit, byteLimit });
  }

  const lineBytes = allLines.map(l => Buffer.byteLength(l, 'utf8'));
  const kept = new Set();
  let usedChars = 0;
  let usedBytes = 0;

  const p0 = [];
  const pDialogFocus = [];
  const pDialogContext = [];
  const pFocus = [];
  const pDialogList = [];
  const pContext = [];
  const pRest = [];
  const matchedParents = new Set();
  for (let i = 0; i < totalLines; i++) {
    if (lineMeta[i].focusScore > 0 && lineMeta[i].parentIdx >= 0) {
      matchedParents.add(lineMeta[i].parentIdx);
    }
  }
  for (let i = 0; i < totalLines; i++) {
    const m = lineMeta[i];
    if (
      i === 0 ||
      m.inBanner ||
      m.isFocused ||
      m.isLargeCanvas ||
      (m.inDialog && !m.inDialogListItem && m.isDirectInteractive)
    ) {
      p0.push(i);
    } else if (m.inDialog && m.focusScore > 0) {
      pDialogFocus.push(i);
    } else if (m.inDialog && !m.inDialogListItem) {
      pDialogContext.push(i);
    } else if (m.focusScore > 0) {
      pFocus.push(i);
    } else if (m.inDialog && m.inDialogListItem) {
      pDialogList.push(i);
    } else if (m.parentIdx >= 0 && matchedParents.has(m.parentIdx) && (m.isInteractive || m.isText)) {
      pContext.push(i);
    } else {
      pRest.push(i);
    }
  }
  if (pDialogFocus.length > 1) {
    pDialogFocus.sort((a, b) => (lineMeta[b].focusScore - lineMeta[a].focusScore) || (a - b));
  }
  if (pFocus.length > 1) {
    pFocus.sort((a, b) => (lineMeta[b].focusScore - lineMeta[a].focusScore) || (a - b));
  }

  const orderedSeeds = [...p0, ...pDialogFocus, ...pDialogContext, ...pFocus, ...pDialogList, ...pContext, ...pRest];

  const tryAddBundle = seedIdx => {
    const additions = [];
    let cur = seedIdx;
    while (cur >= 0) {
      if (!kept.has(cur)) additions.push(cur);
      cur = lineMeta[cur]?.parentIdx ?? -1;
    }
    if (additions.length === 0) return false;
    let addChars = 0;
    let addBytes = 0;
    for (let i = 0; i < additions.length; i++) {
      const idx = additions[i];
      addChars += allLines[idx].length;
      addBytes += lineBytes[idx];
    }
    const nextCount = kept.size + additions.length;
    const sepDelta = kept.size === 0 ? Math.max(0, additions.length - 1) : additions.length;
    const nextChars = usedChars + addChars + sepDelta;
    const nextBytes = usedBytes + addBytes + sepDelta;
    const remaining = Math.max(0, totalLines - nextCount);
    const marker = remaining > 0 ? `... (${remaining} lines omitted)` : '';
    const markerBytes = marker ? Buffer.byteLength(marker, 'utf8') : 0;
    const totalLineCount = nextCount + (marker ? 1 : 0);
    const projectedChars = marker ? nextChars + 1 + marker.length : nextChars;
    const projectedBytes = marker ? nextBytes + 1 + markerBytes : nextBytes;
    if (totalLineCount > lineLimit || projectedChars > charLimit || projectedBytes > byteLimit) {
      return false;
    }
    for (let i = 0; i < additions.length; i++) kept.add(additions[i]);
    usedChars = nextChars;
    usedBytes = nextBytes;
    return true;
  };

  for (let s = 0; s < orderedSeeds.length; s++) {
    tryAddBundle(orderedSeeds[s]);
  }

  const keptSorted = [...kept].sort((a, b) => a - b);
  const outLines = keptSorted.map(idx => allLines[idx]);
  const omittedLines = Math.max(0, totalLines - keptSorted.length);
  if (omittedLines > 0) {
    const marker = `... (${omittedLines} lines omitted)`;
    const markerBytes = Buffer.byteLength(marker, 'utf8');
    const joinChars = outLines.length === 0 ? marker.length : usedChars + 1 + marker.length;
    const joinBytes = outLines.length === 0 ? markerBytes : usedBytes + 1 + markerBytes;
    if (outLines.length + 1 <= lineLimit && joinChars <= charLimit && joinBytes <= byteLimit) {
      outLines.push(marker);
    } else if (outLines.length === 0) {
      const clippedChars = clipText(allLines[0] ?? marker, charLimit);
      outLines.push(clipUtf8Bytes(clippedChars, byteLimit));
    }
  }

  let text = outLines.join('\n');
  if (text.length > charLimit) text = clipText(text, charLimit);
  if (Buffer.byteLength(text, 'utf8') > byteLimit) text = clipUtf8Bytes(text, byteLimit);
  const finalLines = text ? text.split('\n') : [];

  return {
    text,
    lines: finalLines,
    lineCount: finalLines.length,
    totalLines,
    omittedLines,
    truncated: true,
    chars: text.length,
    bytes: Buffer.byteLength(text, 'utf8'),
  };
}

// ============================================================================
// Desktop static chrome folding & repeated column-filter boilerplate collapser
// ============================================================================

const OUTLINE_LINE_STRUCT_RE = /^(\s*)(?:\[([^\]]+)\]\s+)?([A-Za-z][A-Za-z0-9_]*)(?:\s+"((?:[^"\\]|\\.)*)")?(.*)$/;
const OUTLINE_TRUNCATION_LINE_RE = /^\s*(?:\.\.\.\s*\(\d+\s+lines?\s+omitted\)|\[truncated\b)/i;
const OUTLINE_HWND_RE = /\bhwnd=([^\s,)]+)/i;
const OUTLINE_FOCUSED_STATE_RE = /\([^)]*\bfocused\b[^)]*\)/i;
const OUTLINE_ACTIVE_TAIL_RE = /(?:^|\s)(?:value=|="|\bstatus=|\bhint=)|\brect=\{|\([^)]*\b(?:focused|selected|checked|unchecked|indeterminate|expanded|password|hwnd=|source=(?:vision|ocr))\b[^)]*\)/i;
const BOILERPLATE_STATIC_STATE_TAIL_RE = /^\((?:disabled|offscreen|collapsed)(?:,\s*(?:disabled|offscreen|collapsed))*\)$/i;

const DESKTOP_FILTER_BUTTON_ROLES = new Set(['Button', 'SplitButton', 'MenuItem']);
const DESKTOP_FILTER_BUTTON_NAME_RE = /^(?:筛选器下拉列表|篩選器下拉式清單|筛选器下拉|筛选下拉列表|filter\s*drop-?down|column\s*filter|sort\s*(?:and|&)\s*filter\s*drop-?down|open\s*filter(?:\s*menu)?|drop-?down\s*filter)$/i;
const NAMELESS_BOILERPLATE_ROLES = new Set([
  'Control', 'Button', 'SplitButton', 'Custom', 'Pane', 'Group', 'Image', 'Separator', 'Thumb', 'HeaderItem', 'ScrollBar',
]);

const STATIC_CHROME_ROOT_ROLES = new Set(['TitleBar', 'MenuBar', 'ToolBar', 'StatusBar', 'Header']);
const CHROME_NAV_TREE_NAME_RE = /(?:命名空间树状控制项|命名空間樹狀控制項|导航窗格|瀏覽窗格|侧边栏|快速访问|文件夹树|目录树|navigation\s*pane|nav\s*pane|namespace\s*tree(?:\s*control)?|sidebar|quick\s*access|folder\s*tree|tree\s*view)/i;
const CHROME_LANDMARK_PANE_NAME_RE = /^(?:navigation\s*pane|nav\s*pane|sidebar|ribbon|command\s*bar|menu\s*bar|tool\s*bar|status\s*bar|title\s*bar|app\s*bar|header|导航窗格|侧边栏|功能区|命令栏|工具栏|菜单栏|状态栏|标题栏)$/i;
const PROTECTED_ACTIVE_CONTENT_ROLES = new Set([
  'Document', 'Edit', 'List', 'DataGrid', 'Table', 'ListItem', 'DataItem', 'Dialog', 'Alert', 'Menu', 'Window',
]);
const MODAL_OR_POPUP_ROLES = new Set(['Dialog', 'Alert', 'Menu']);

function unescapeOutlineQuote(str) {
  return String(str ?? '').replace(/\\"/g, '"');
}

function parseDesktopOutlineLine(raw, index) {
  const line = String(raw ?? '');
  const match = OUTLINE_LINE_STRUCT_RE.exec(line);
  if (!match) {
    const leadMatch = /^(\s*)/.exec(line);
    const indent = leadMatch ? leadMatch[1] : '';
    return {
      index,
      raw: line,
      indent,
      indentLen: indent.length,
      id: '',
      role: '',
      name: '',
      tail: line.slice(indent.length),
      isFocused: OUTLINE_FOCUSED_STATE_RE.test(line),
      isBanner: WARNING_BANNER_TEXT_RE.test(line),
      isNativeModalMarker: line.includes('#32770'),
      hasLargeCanvasRect: /\brect=\{/.test(line),
    };
  }
  const indent = match[1] ?? '';
  const id = match[2] ?? '';
  const role = match[3] ?? '';
  const name = match[4] !== undefined ? unescapeOutlineQuote(match[4]) : '';
  const tail = match[5] ?? '';
  return {
    index,
    raw: line,
    indent,
    indentLen: indent.length,
    id,
    role,
    name,
    tail,
    isFocused: OUTLINE_FOCUSED_STATE_RE.test(tail),
    isBanner: WARNING_BANNER_TEXT_RE.test(line),
    isNativeModalMarker: line.includes('#32770'),
    hasLargeCanvasRect: /\brect=\{/.test(tail),
  };
}

function normalizeBoilerplateTail(tail) {
  return String(tail ?? '')
    .replace(/\s*\(#\d+\)/g, '')
    .replace(/\s*@-?\d+,-?\d+(?:,\d+[×x]\d+)?/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function getCollapsibleBoilerplateSig(parsed, nextParsed) {
  if (!parsed || !parsed.role) return null;
  if (nextParsed && nextParsed.raw.trim() && nextParsed.indentLen > parsed.indentLen) return null;
  if (parsed.isFocused || parsed.isBanner || parsed.isNativeModalMarker || parsed.hasLargeCanvasRect) return null;
  if (OUTLINE_ACTIVE_TAIL_RE.test(parsed.tail)) return null;
  const normTail = normalizeBoilerplateTail(parsed.tail);
  if (normTail && !BOILERPLATE_STATIC_STATE_TAIL_RE.test(normTail)) return null;

  if (DESKTOP_FILTER_BUTTON_ROLES.has(parsed.role) && parsed.name && DESKTOP_FILTER_BUTTON_NAME_RE.test(parsed.name)) {
    return {
      kind: 'filter_button',
      key: `${parsed.indent}\0${parsed.role}\0${foldText(parsed.name)}\0${normTail}`,
      role: parsed.role,
      name: parsed.name,
    };
  }
  if (!parsed.name && NAMELESS_BOILERPLATE_ROLES.has(parsed.role)) {
    return {
      kind: 'nameless_control',
      key: `${parsed.indent}\0${parsed.role}\0\0${normTail}`,
      role: parsed.role,
      name: '',
    };
  }
  return null;
}

function collapseRepeatedDesktopFilterButtonsInternal(lines, { minRepeat = 3 } = {}) {
  if (!Array.isArray(lines) || lines.length === 0) {
    return { lines: [], sourceIndices: [], collapsedRuns: 0, omittedCount: 0 };
  }
  const threshold = Number.isFinite(Number(minRepeat)) && Number(minRepeat) >= 2
    ? Math.floor(Number(minRepeat))
    : 3;
  const parsed = lines.map((raw, idx) => parseDesktopOutlineLine(raw, idx));
  const outLines = [];
  const sourceIndices = [];
  let collapsedRuns = 0;
  let omittedCount = 0;

  let i = 0;
  while (i < lines.length) {
    const sig = getCollapsibleBoilerplateSig(parsed[i], parsed[i + 1]);
    if (!sig) {
      outLines.push(lines[i]);
      sourceIndices.push(i);
      i++;
      continue;
    }
    let j = i + 1;
    while (j < lines.length) {
      const nextSig = getCollapsibleBoilerplateSig(parsed[j], parsed[j + 1]);
      if (!nextSig || nextSig.key !== sig.key) break;
      j++;
    }
    const runLen = j - i;
    if (runLen < threshold) {
      for (let k = i; k < j; k++) {
        outLines.push(lines[k]);
        sourceIndices.push(k);
      }
      i = j;
      continue;
    }
    // Preserve the first actionable instance verbatim (including its ID & bounds)
    // and replace the remaining (runLen - 1) consecutive boilerplate lines with one count line.
    outLines.push(lines[i]);
    sourceIndices.push(i);
    const omitted = runLen - 1;
    const summaryLine = sig.name
      ? `${parsed[i].indent}[... +${omitted} identical ${sig.role} "${escapeOutlineQuote(clipText(sig.name, 48))}" omitted (${runLen} total)]`
      : `${parsed[i].indent}[... +${omitted} identical nameless ${sig.role} omitted (${runLen} total)]`;
    outLines.push(summaryLine);
    sourceIndices.push(-1);
    collapsedRuns++;
    omittedCount += omitted;
    i = j;
  }

  return { lines: outLines, sourceIndices, collapsedRuns, omittedCount };
}

/**
 * Deduplicate 3+ consecutive identical column-header filter dropdown buttons
 * (e.g. Explorer's repeated `Button "筛选器下拉列表"` / `"Filter drop-down"`)
 * or nameless boilerplate controls (`Control`, nameless `Button`, etc.) into a
 * compact count line while preserving the first actionable instance verbatim.
 *
 * @param {string[]} lines
 * @param {{ minRepeat?: number }} [options]
 * @returns {string[]}
 */
export function collapseRepeatedDesktopFilterButtons(lines, options = {}) {
  return collapseRepeatedDesktopFilterButtonsInternal(lines, options).lines;
}

function extractOutlineRootHwnd(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return '';
  for (let i = 0; i < Math.min(lines.length, 3); i++) {
    const raw = String(lines[i] ?? '').trim();
    if (!raw) continue;
    const match = OUTLINE_HWND_RE.exec(raw);
    return match ? normalizeDeltaHwnd(match[1]) : '';
  }
  return '';
}

function collectOutlineModalSignatures(parsedLines) {
  const sigs = new Set();
  for (let i = 0; i < parsedLines.length; i++) {
    const p = parsedLines[i];
    const isNestedWindow = i > 0 && p.indentLen > 0 && p.role === 'Window';
    if (p.role === 'Dialog' || p.role === 'Alert' || p.isNativeModalMarker || isNestedWindow) {
      sigs.add(`${p.role}|${p.name}|${p.isNativeModalMarker ? '#32770' : ''}`);
    }
  }
  return sigs;
}

function computeOutlineTreeSpans(parsedLines) {
  const n = parsedLines.length;
  const parentIdx = new Int32Array(n).fill(-1);
  const subtreeEnd = new Int32Array(n);
  const stack = [];
  for (let i = 0; i < n; i++) {
    subtreeEnd[i] = i;
    const indentLen = parsedLines[i].indentLen;
    while (stack.length > 0 && parsedLines[stack[stack.length - 1]].indentLen >= indentLen) {
      const closed = stack.pop();
      subtreeEnd[closed] = i - 1;
    }
    if (stack.length > 0) parentIdx[i] = stack[stack.length - 1];
    stack.push(i);
  }
  while (stack.length > 0) {
    const closed = stack.pop();
    subtreeEnd[closed] = n - 1;
  }
  return { parentIdx, subtreeEnd };
}

function hasExactLineSlice(haystackLines, needleLines) {
  const n = needleLines.length;
  if (n === 0 || haystackLines.length < n) return false;
  const first = needleLines[0];
  for (let i = 0; i <= haystackLines.length - n; i++) {
    if (haystackLines[i] !== first) continue;
    let match = true;
    for (let j = 1; j < n; j++) {
      if (haystackLines[i + j] !== needleLines[j]) {
        match = false;
        break;
      }
    }
    if (match) return true;
  }
  return false;
}

function foldUnchangedDesktopChromeInternal(outlineText, baselineOutlineText, options = {}) {
  const text = typeof outlineText === 'string' ? outlineText : '';
  const originalBytes = Buffer.byteLength(text, 'utf8');
  const rawLines = text ? text.split('\n') : [];
  const passthrough = skippedReason => ({
    text,
    lines: rawLines,
    sourceIndices: rawLines.map((_, idx) => idx),
    folded: false,
    foldedSections: [],
    foldedLineCount: 0,
    originalBytes,
    bytes: originalBytes,
    savedBytes: 0,
    reductionRatio: 0,
    ...(skippedReason ? { skippedReason } : {}),
  });

  if (!text.trim()) return passthrough('empty_outline');
  if (typeof baselineOutlineText !== 'string' || !baselineOutlineText.trim()) return passthrough('no_baseline');

  const baseLines = baselineOutlineText.split('\n');
  if (
    options.baselineTruncated === true ||
    options.truncated === true ||
    baseLines.some(line => OUTLINE_TRUNCATION_LINE_RE.test(line))
  ) {
    return passthrough('baseline_truncated');
  }

  const currFocus = squashText(options.focusQuery ?? '');
  const baseFocus = squashText(options.baselineFocusQuery ?? '');
  if (currFocus !== baseFocus) {
    return passthrough('focus_query_changed');
  }

  const currHwnd = normalizeDeltaHwnd(options.hwnd ?? extractOutlineRootHwnd(rawLines));
  const baseHwnd = normalizeDeltaHwnd(options.baselineHwnd ?? extractOutlineRootHwnd(baseLines));
  if (
    (currHwnd && baseHwnd && currHwnd !== baseHwnd) ||
    ((options.hwnd !== undefined || options.baselineHwnd !== undefined) && currHwnd !== baseHwnd)
  ) {
    return passthrough('hwnd_changed');
  }

  const currParsed = rawLines.map((raw, idx) => parseDesktopOutlineLine(raw, idx));
  const baseParsed = baseLines.map((raw, idx) => parseDesktopOutlineLine(raw, idx));

  if (options.modalAppeared === true || (options.modalOpen === true && options.baselineModalOpen !== true)) {
    return passthrough('modal_appeared');
  }
  const baseModalSigs = collectOutlineModalSignatures(baseParsed);
  const currModalSigs = collectOutlineModalSignatures(currParsed);
  for (const sig of currModalSigs) {
    if (!baseModalSigs.has(sig)) {
      return passthrough('modal_appeared');
    }
  }

  const { parentIdx: currParent, subtreeEnd: currEnd } = computeOutlineTreeSpans(currParsed);
  const { subtreeEnd: baseEnd } = computeOutlineTreeSpans(baseParsed);
  const baseBlocks = new Set();
  for (let i = 0; i < baseParsed.length; i++) {
    if (baseEnd[i] > i) {
      baseBlocks.add(baseLines.slice(i, baseEnd[i] + 1).join('\n'));
    }
  }

  const hasModalOrPopupAncestor = idx => {
    let cur = currParent[idx];
    while (cur >= 0) {
      const a = currParsed[cur];
      if (
        MODAL_OR_POPUP_ROLES.has(a.role) ||
        a.isNativeModalMarker ||
        (cur > 0 && a.indentLen > 0 && a.role === 'Window')
      ) {
        return true;
      }
      cur = currParent[cur];
    }
    return false;
  };

  const hasActiveContentAncestor = idx => {
    let cur = currParent[idx];
    while (cur >= 0) {
      const a = currParsed[cur];
      if (
        a.role === 'List' ||
        a.role === 'DataGrid' ||
        a.role === 'Table' ||
        a.role === 'Document' ||
        a.role === 'Edit'
      ) {
        return true;
      }
      cur = currParent[cur];
    }
    return false;
  };

  const isEligibleChromeBlock = (startIdx, endIdx) => {
    const p = currParsed[startIdx];
    if (!p || startIdx === 0 || p.indentLen <= 0 || endIdx <= startIdx) return false;
    if (hasModalOrPopupAncestor(startIdx)) return false;

    let eligibleRoot = STATIC_CHROME_ROOT_ROLES.has(p.role);
    if (!eligibleRoot && p.role === 'Tree' && !hasActiveContentAncestor(startIdx)) {
      const parentNode = currParent[startIdx] >= 0 ? currParsed[currParent[startIdx]] : null;
      if (
        (p.name && CHROME_NAV_TREE_NAME_RE.test(p.name)) ||
        (parentNode?.name && CHROME_NAV_TREE_NAME_RE.test(parentNode.name))
      ) {
        eligibleRoot = true;
      } else {
        let treeItemCount = 0;
        for (let k = startIdx + 1; k <= endIdx; k++) {
          if (currParsed[k].role === 'TreeItem') treeItemCount++;
        }
        if (treeItemCount >= 2) eligibleRoot = true;
      }
    }
    if (!eligibleRoot && (p.role === 'Pane' || p.role === 'Group') && p.name && CHROME_LANDMARK_PANE_NAME_RE.test(p.name)) {
      eligibleRoot = true;
    }
    if (!eligibleRoot) return false;

    // CRITICAL SAFETY GUARD: never fold any block containing active content regions,
    // dialogs/#32770/menus, focused controls, warning banners, or large visual canvases.
    for (let k = startIdx; k <= endIdx; k++) {
      const nodeLine = currParsed[k];
      if (
        PROTECTED_ACTIVE_CONTENT_ROLES.has(nodeLine.role) ||
        nodeLine.isFocused ||
        nodeLine.isBanner ||
        nodeLine.isNativeModalMarker ||
        nodeLine.hasLargeCanvasRect
      ) {
        return false;
      }
    }
    return true;
  };

  const minRun = Number.isFinite(Number(options.minFilterRepeat)) && Number(options.minFilterRepeat) >= 2
    ? Math.floor(Number(options.minFilterRepeat))
    : 3;

  const outLines = [];
  const sourceIndices = [];
  const foldedSections = [];
  let foldedLineCount = 0;

  let i = 0;
  while (i < rawLines.length) {
    const p = currParsed[i];
    const end = currEnd[i];
    if (isEligibleChromeBlock(i, end)) {
      const blockText = rawLines.slice(i, end + 1).join('\n');
      if (baseBlocks.has(blockText)) {
        const itemCount = end - i;
        const sectionName = p.name
          ? `${p.role} "${escapeOutlineQuote(clipText(p.name, 48))}"`
          : p.role;
        const marker = `${p.indent}[unchanged chrome: ${sectionName} (${itemCount} items)]`;
        const blockBytes = Buffer.byteLength(blockText, 'utf8');
        const markerBytes = Buffer.byteLength(marker, 'utf8');
        if (markerBytes < blockBytes) {
          outLines.push(marker);
          sourceIndices.push(-1);
          foldedSections.push({
            sectionName,
            role: p.role,
            itemCount,
            savedBytes: blockBytes - markerBytes,
          });
          foldedLineCount += end - i + 1;
          i = end + 1;
          continue;
        }
      }
    }

    if (i > 0 && !hasModalOrPopupAncestor(i)) {
      const sig = getCollapsibleBoilerplateSig(currParsed[i], currParsed[i + 1]);
      if (sig) {
        let j = i + 1;
        while (j < rawLines.length) {
          const nextSig = getCollapsibleBoilerplateSig(currParsed[j], currParsed[j + 1]);
          if (!nextSig || nextSig.key !== sig.key) break;
          j++;
        }
        const runLen = j - i;
        if (runLen >= minRun) {
          const runSlice = rawLines.slice(i, j);
          if (hasExactLineSlice(baseLines, runSlice)) {
            const sectionName = sig.name
              ? `${sig.role} "${escapeOutlineQuote(clipText(sig.name, 48))}"`
              : sig.role;
            const marker = `${p.indent}[unchanged chrome: ${sectionName} (${runLen} items)]`;
            const runBytes = Buffer.byteLength(runSlice.join('\n'), 'utf8');
            const markerBytes = Buffer.byteLength(marker, 'utf8');
            if (markerBytes < runBytes) {
              outLines.push(marker);
              sourceIndices.push(-1);
              foldedSections.push({
                sectionName,
                role: sig.role,
                itemCount: runLen,
                savedBytes: runBytes - markerBytes,
              });
              foldedLineCount += runLen;
              i = j;
              continue;
            }
          }
        }
      }
    }

    outLines.push(rawLines[i]);
    sourceIndices.push(i);
    i++;
  }

  let finalLines = outLines;
  let finalSourceIndices = sourceIndices;
  if (options.collapseFilterButtons === true) {
    const collapsed = collapseRepeatedDesktopFilterButtonsInternal(outLines, { minRepeat: minRun });
    if (collapsed.collapsedRuns > 0) {
      finalLines = collapsed.lines;
      finalSourceIndices = collapsed.sourceIndices.map(srcIdx => (srcIdx >= 0 ? sourceIndices[srcIdx] : -1));
    }
  }

  const outText = finalLines.join('\n');
  const outBytes = Buffer.byteLength(outText, 'utf8');
  const savedBytes = Math.max(0, originalBytes - outBytes);
  const reductionRatio = originalBytes > 0 ? Number((savedBytes / originalBytes).toFixed(4)) : 0;

  return {
    text: outText,
    lines: finalLines,
    sourceIndices: finalSourceIndices,
    folded: foldedSections.length > 0 || outText !== text,
    foldedSections,
    foldedLineCount,
    originalBytes,
    bytes: outBytes,
    savedBytes,
    reductionRatio,
  };
}

/**
 * Deterministically fold unchanged desktop static chrome blocks (`TitleBar`,
 * `MenuBar`, `ToolBar`, `StatusBar`, `Header`, navigation `Tree` sidebar, and
 * repeated column-filter / nameless boilerplate runs) against an UNTRUNCATED
 * same-HWND baseline outline when no modal/dialog appeared and `focusQuery`
 * did not change. Never folds active content (`Document`, `Edit`, `List`,
 * `DataGrid`, `Dialog`/`#32770`, `Menu` popups, focused controls, banners,
 * or any changed line).
 *
 * @param {string} outlineText
 * @param {string} baselineOutlineText
 * @param {{
 *   hwnd?: string | number,
 *   baselineHwnd?: string | number,
 *   focusQuery?: string,
 *   baselineFocusQuery?: string,
 *   baselineTruncated?: boolean,
 *   truncated?: boolean,
 *   modalOpen?: boolean,
 *   baselineModalOpen?: boolean,
 *   modalAppeared?: boolean,
 *   minFilterRepeat?: number,
 *   collapseFilterButtons?: boolean,
 * }} [options]
 */
export function foldUnchangedDesktopChrome(outlineText, baselineOutlineText, options = {}) {
  const { sourceIndices: _sourceIndices, ...result } = foldUnchangedDesktopChromeInternal(outlineText, baselineOutlineText, options);
  return result;
}

// ============================================================================
// M6 Lossless Desktop Homogeneous-Sibling Outline Folding (`@repeat(N)`)
// ============================================================================

const HOMOGENEOUS_SIBLING_ROW_ROLES = new Set(['DataItem', 'ListItem', 'Row', 'TableRow', 'GridItem']);
const COMPACT_TEXT_ONLY_LINE_RE = /^(\s*)"((?:[^"\\]|\\.)*)"$/;
const SPECIAL_OUTLINE_LINE_RE = /^\s*(?:@repeat\(\d+\)|\[collapsed:|\[unchanged\s+chrome:|\[\.\.\.\s*\+\d+|\.\.\.\s*\(\d+\s+lines?\s+omitted\)|\[truncated\b|delta\s+base=|unchanged\s*\()/i;

function escapePipeCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|');
}

function parseHomogeneousOutlineLine(raw, index) {
  const line = String(raw ?? '');
  const trimmed = line.trim();
  const leadMatch = /^(\s*)/.exec(line);
  const indent = leadMatch ? leadMatch[1] : '';
  const baseFail = {
    index,
    raw: line,
    indent,
    indentLen: indent.length,
    id: '',
    role: '',
    name: '',
    value: null,
    status: null,
    hint: null,
    disambig: '',
    bounds: '',
    states: '',
    stateTokens: [],
    statesNorm: '',
    inlineCols: [],
    unsafe: true,
  };
  if (!trimmed || SPECIAL_OUTLINE_LINE_RE.test(line)) {
    return baseFail;
  }

  // Compact mode bare static text leaf: `  "Invoice #1004"`
  const compactTextMatch = COMPACT_TEXT_ONLY_LINE_RE.exec(line);
  if (compactTextMatch) {
    const name = unescapeOutlineQuote(compactTextMatch[2]);
    const unsafe = WARNING_BANNER_TEXT_RE.test(line) || line.includes('#32770');
    return {
      index,
      raw: line,
      indent: compactTextMatch[1],
      indentLen: compactTextMatch[1].length,
      id: '',
      role: 'Text',
      name,
      value: null,
      status: null,
      hint: null,
      disambig: '',
      bounds: '',
      states: '',
      statesNorm: '',
      inlineCols: [],
      unsafe,
    };
  }

  const m = OUTLINE_LINE_STRUCT_RE.exec(line);
  if (!m) return baseFail;

  const id = m[2] ?? '';
  const role = m[3] ?? '';
  const name = m[4] !== undefined ? unescapeOutlineQuote(m[4]) : '';
  let rest = m[5] ?? '';

  let value = null;
  let status = null;
  let hint = null;
  let disambig = '';
  let bounds = '';
  let states = '';
  const inlineCols = [];

  const valMatch = /^\s+(?:value)?="((?:[^"\\]|\\.)*)"/.exec(rest);
  if (valMatch) {
    value = unescapeOutlineQuote(valMatch[1]);
    rest = rest.slice(valMatch[0].length);
  }
  const statusMatch = /^\s+status="((?:[^"\\]|\\.)*)"/.exec(rest);
  if (statusMatch) {
    status = unescapeOutlineQuote(statusMatch[1]);
    rest = rest.slice(statusMatch[0].length);
  }
  const hintMatch = /^\s+hint="((?:[^"\\]|\\.)*)"/.exec(rest);
  if (hintMatch) {
    hint = unescapeOutlineQuote(hintMatch[1]);
    rest = rest.slice(hintMatch[0].length);
  }
  const disambigMatch = /^\s+(\(#\d+\)(?:\s+@-?\d+,-?\d+)?)/.exec(rest);
  if (disambigMatch) {
    disambig = disambigMatch[1];
    rest = rest.slice(disambigMatch[0].length);
  }
  const boundsMatch = /^\s+(@-?\d+,-?\d+,\d+[×x]\d+)/.exec(rest);
  if (boundsMatch) {
    bounds = boundsMatch[1];
    rest = rest.slice(boundsMatch[0].length);
  }
  const statesMatch = /^\s+\(([^()]+)\)/.exec(rest);
  if (statesMatch) {
    states = statesMatch[1].trim();
    rest = rest.slice(statesMatch[0].length);
  }
  const inlineMatch = /^\s+\[([^\]]+)\]\s*$/.exec(rest);
  if (inlineMatch) {
    const segs = inlineMatch[1].split(' | ');
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      const colonIdx = seg.indexOf(': ');
      if (colonIdx > 0) {
        inlineCols.push({ label: seg.slice(0, colonIdx), value: seg.slice(colonIdx + 2) });
      } else {
        inlineCols.push({ label: '', value: seg });
      }
    }
    rest = '';
  }

  const unparsedTail = rest.trim().length > 0;
  const stateTokens = states
    ? states.split(/\s*,\s*/).map(s => s.trim().toLowerCase()).filter(Boolean)
    : [];
  const statesNorm = stateTokens.join(',');
  const hasUnsafeState = Boolean(
    stateTokens.length > 0 && /\b(?:focused|password|hwnd=)\b/i.test(states),
  );
  const unsafe = Boolean(
    unparsedTail ||
    hasUnsafeState ||
    /\brect=\{/.test(line) ||
    WARNING_BANNER_TEXT_RE.test(line) ||
    line.includes('#32770') ||
    MODAL_OR_POPUP_ROLES.has(role) ||
    role === 'Window',
  );

  return {
    index,
    raw: line,
    indent: m[1] ?? '',
    indentLen: (m[1] ?? '').length,
    id,
    role,
    name,
    value,
    status,
    hint,
    disambig,
    bounds,
    states,
    stateTokens,
    statesNorm,
    inlineCols,
    unsafe,
  };
}

function buildHomogeneousLinePartKey(p, isChild) {
  const inlineLabels = p.inlineCols.map(c => c.label);
  const stateTokens = Array.isArray(p.stateTokens) ? p.stateTokens : [];
  const fixedLabel = isChild && p.value !== null ? p.name : '';
  return JSON.stringify([
    p.role,
    p.id ? 1 : 0,
    p.name ? 1 : 0,
    p.value !== null ? 1 : 0,
    fixedLabel,
    p.status !== null ? 1 : 0,
    p.hint !== null ? 1 : 0,
    p.disambig ? 1 : 0,
    p.bounds ? 1 : 0,
    stateTokens.length,
    stateTokens,
    inlineLabels.length,
    inlineLabels,
  ]);
}

function emitHomogeneousSiblingRun(runRows, rawLines) {
  const count = runRows.length;
  const firstRoot = runRows[0].root;
  const indent = firstRoot.indent;
  const rowIndent = indent + ' ';

  // 1. Analyze inline columns on the row root (e.g., `[修改日期: ... | 类型: ... | 大小: ...]`).
  const inlineCount = firstRoot.inlineCols.length;
  const inlineHeaderSpecs = [];
  const inlineVaryingIndices = [];
  for (let c = 0; c < inlineCount; c++) {
    const label = firstRoot.inlineCols[c].label;
    const firstVal = firstRoot.inlineCols[c].value;
    let allSame = true;
    for (let r = 1; r < count; r++) {
      if (runRows[r].root.inlineCols[c].value !== firstVal) {
        allSame = false;
        break;
      }
    }
    if (allSame) {
      inlineHeaderSpecs.push(label ? `${label}=${escapePipeCell(firstVal)}` : escapePipeCell(firstVal));
    } else {
      inlineHeaderSpecs.push(label || `col${c + 1}`);
      inlineVaryingIndices.push(c);
    }
  }

  // 2. Analyze child column lines (e.g., DataItem with Text / Edit / CheckBox / Button children).
  const childCount = runRows[0].children.length;
  const childHeaderSpecs = [];
  const childColumnPlans = [];
  for (let c = 0; c < childCount; c++) {
    const first = runRows[0].children[c];
    const hasId = Boolean(first.id);
    const hasDisambig = Boolean(first.disambig);
    const hasBounds = Boolean(first.bounds);
    const hasInline = first.inlineCols.length > 0;
    let allSameName = Boolean(first.name);
    let allSameValue = first.value !== null;
    let allSameStatus = first.status !== null;
    let allSameHint = first.hint !== null;
    for (let r = 1; r < count; r++) {
      const cur = runRows[r].children[c];
      if (allSameName && cur.name !== first.name) allSameName = false;
      if (allSameValue && cur.value !== first.value) allSameValue = false;
      if (allSameStatus && cur.status !== first.status) allSameStatus = false;
      if (allSameHint && cur.hint !== first.hint) allSameHint = false;
    }
    const stateSuffix = first.states ? ` (${first.states})` : '';

    // Constant non-interactive child without [id] -> hoist 100% into header, omit from rows.
    if (
      !hasId &&
      !hasDisambig &&
      !hasBounds &&
      !hasInline &&
      (allSameName || !first.name) &&
      (allSameValue || first.value === null) &&
      (allSameStatus || first.status === null) &&
      (allSameHint || first.hint === null)
    ) {
      let spec = first.role;
      if (first.name && first.value !== null) {
        spec += ` "${escapeOutlineQuote(first.name)}"="${escapeOutlineQuote(first.value)}"`;
      } else if (first.name) {
        spec += `="${escapeOutlineQuote(first.name)}"`;
      } else if (first.value !== null) {
        spec += `="${escapeOutlineQuote(first.value)}"`;
      }
      if (first.status !== null) spec += ` status="${escapeOutlineQuote(first.status)}"`;
      if (first.hint !== null) spec += ` hint="${escapeOutlineQuote(first.hint)}"`;
      spec += stateSuffix;
      childHeaderSpecs.push(spec);
      childColumnPlans.push({ index: c, omitted: true });
      continue;
    }

    // Build header spec and per-row cell plan preserving 100% of clickable [id]s & varying values/names.
    const hoistName = allSameName && (hasId || first.value !== null);
    const hoistValue = allSameValue && first.value !== null;
    const hoistStatus = allSameStatus && first.status !== null;
    const hoistHint = allSameHint && first.hint !== null;

    let spec = first.role;
    if (hoistName) spec += ` "${escapeOutlineQuote(first.name)}"`;
    if (hoistValue) spec += `="${escapeOutlineQuote(first.value)}"`;
    if (hoistStatus) spec += ` status="${escapeOutlineQuote(first.status)}"`;
    if (hoistHint) spec += ` hint="${escapeOutlineQuote(first.hint)}"`;
    spec += stateSuffix;
    if (hasInline) {
      spec += ` [${first.inlineCols.map((ic, idx) => ic.label || `col${idx + 1}`).join(',')}]`;
    }
    childHeaderSpecs.push(spec);
    childColumnPlans.push({
      index: c,
      omitted: false,
      hoistName,
      hoistValue,
      hoistStatus,
      hoistHint,
    });
  }

  // 3. Assemble `@repeat(N)` header line.
  const rootStateSuffix = firstRoot.states ? ` (${firstRoot.states})` : '';
  const rootInlineSpec = inlineHeaderSpecs.length > 0 ? ` [${inlineHeaderSpecs.join('|')}]` : '';
  const rootSpec = `${firstRoot.role}${rootStateSuffix}${rootInlineSpec}`;
  const headerLine = childHeaderSpecs.length > 0
    ? `${indent}@repeat(${count}) ${rootSpec} | ${childHeaderSpecs.join(' | ')}`
    : `${indent}@repeat(${count}) ${rootSpec}`;

  // 4. Assemble N compact pipe rows retaining 100% of clickable [id]s & names.
  const rowLines = new Array(count);
  for (let r = 0; r < count; r++) {
    const row = runRows[r];
    const root = row.root;
    const cells = [];

    const rootCellParts = [];
    if (root.id) rootCellParts.push(`[${root.id}]`);
    if (root.name) rootCellParts.push(escapePipeCell(root.name));
    if (root.value !== null) rootCellParts.push(`=${escapePipeCell(root.value)}`);
    if (root.status !== null) rootCellParts.push(`status=${escapePipeCell(root.status)}`);
    if (root.hint !== null) rootCellParts.push(`hint=${escapePipeCell(root.hint)}`);
    if (root.disambig) rootCellParts.push(root.disambig);
    if (root.bounds) rootCellParts.push(root.bounds);
    cells.push(rootCellParts.join(' '));

    for (let k = 0; k < inlineVaryingIndices.length; k++) {
      const colIdx = inlineVaryingIndices[k];
      cells.push(escapePipeCell(root.inlineCols[colIdx].value));
    }

    for (let k = 0; k < childColumnPlans.length; k++) {
      const plan = childColumnPlans[k];
      if (plan.omitted) continue;
      const child = row.children[plan.index];
      const cellParts = [];
      if (child.id) cellParts.push(`[${child.id}]`);
      if (child.name && !plan.hoistName) cellParts.push(escapePipeCell(child.name));
      if (child.value !== null && !plan.hoistValue) {
        if (plan.hoistName && child.status === null && child.hint === null) {
          cellParts.push(escapePipeCell(child.value));
        } else {
          cellParts.push(`=${escapePipeCell(child.value)}`);
        }
      }
      if (child.status !== null && !plan.hoistStatus) cellParts.push(`status=${escapePipeCell(child.status)}`);
      if (child.hint !== null && !plan.hoistHint) cellParts.push(`hint=${escapePipeCell(child.hint)}`);
      if (child.disambig) cellParts.push(child.disambig);
      if (child.bounds) cellParts.push(child.bounds);
      if (child.inlineCols.length > 0) {
        cellParts.push(child.inlineCols.map(ic => escapePipeCell(ic.value)).join(','));
      }
      cells.push(cellParts.join(' '));
    }

    rowLines[r] = `${rowIndent}${cells.join('|')}`;
  }

  // Strict byte-win guard: never bloat the outline.
  const origStart = runRows[0].start;
  const origEnd = runRows[count - 1].end;
  const origSlice = rawLines.slice(origStart, origEnd + 1);
  const origBytes = Buffer.byteLength(origSlice.join('\n'), 'utf8');
  const foldedLines = [headerLine, ...rowLines];
  const foldedBytes = Buffer.byteLength(foldedLines.join('\n'), 'utf8');
  if (foldedBytes >= origBytes) {
    return null;
  }
  return {
    lines: foldedLines,
    headerLine,
    rowLines,
    savedBytes: origBytes - foldedBytes,
  };
}

function foldDesktopHomogeneousSiblingsInternal(lines, { minRepeat = 4 } = {}) {
  const rawLines = Array.isArray(lines) ? lines.map(l => String(l ?? '')) : [];
  const originalText = rawLines.join('\n');
  const originalBytes = Buffer.byteLength(originalText, 'utf8');
  if (rawLines.length === 0) {
    return {
      lines: [],
      text: '',
      sourceSpans: [],
      folded: false,
      foldedBlocks: 0,
      foldedRowCount: 0,
      originalBytes: 0,
      bytes: 0,
      savedBytes: 0,
      reductionRatio: 0,
    };
  }

  const threshold = Number.isFinite(Number(minRepeat)) && Number(minRepeat) >= 2
    ? Math.floor(Number(minRepeat))
    : 4;
  const parsed = rawLines.map((raw, idx) => parseHomogeneousOutlineLine(raw, idx));
  const { parentIdx, subtreeEnd } = computeOutlineTreeSpans(parsed);

  const outLines = [];
  const sourceSpans = [];
  let foldedBlocks = 0;
  let foldedRowCount = 0;

  const analyzeRowCandidate = (start, end) => {
    const root = parsed[start];
    if (!root || root.unsafe || !HOMOGENEOUS_SIBLING_ROW_ROLES.has(root.role)) return null;
    if (end - start + 1 > 10) return null;
    const children = [];
    for (let k = start + 1; k <= end; k++) {
      if (parentIdx[k] !== start) return null;
      const child = parsed[k];
      if (!child || child.unsafe || HOMOGENEOUS_SIBLING_ROW_ROLES.has(child.role)) return null;
      children.push(child);
    }
    const keyParts = [root.indent, children.length, buildHomogeneousLinePartKey(root, false)];
    for (let i = 0; i < children.length; i++) {
      keyParts.push(buildHomogeneousLinePartKey(children[i], true));
    }
    return {
      start,
      end,
      root,
      children,
      skeletonKey: JSON.stringify(keyParts),
    };
  };

  const emitVerbatimNode = (start, end) => {
    outLines.push(rawLines[start]);
    sourceSpans.push({ start, end: start });
    if (end > start) {
      processSiblings(start + 1, end);
    }
  };

  const processSiblings = (rangeStart, rangeEnd) => {
    const sibs = [];
    let cursor = rangeStart;
    while (cursor <= rangeEnd) {
      const end = Math.min(subtreeEnd[cursor], rangeEnd);
      sibs.push({ start: cursor, end, candidate: analyzeRowCandidate(cursor, end) });
      cursor = end + 1;
    }

    let i = 0;
    while (i < sibs.length) {
      const cand = sibs[i].candidate;
      if (!cand) {
        emitVerbatimNode(sibs[i].start, sibs[i].end);
        i++;
        continue;
      }
      let j = i + 1;
      while (j < sibs.length && sibs[j].candidate && sibs[j].candidate.skeletonKey === cand.skeletonKey) {
        j++;
      }
      const runLen = j - i;
      if (runLen < threshold) {
        for (let k = i; k < j; k++) {
          emitVerbatimNode(sibs[k].start, sibs[k].end);
        }
        i = j;
        continue;
      }

      const runRows = [];
      for (let k = i; k < j; k++) runRows.push(sibs[k].candidate);
      const folded = emitHomogeneousSiblingRun(runRows, rawLines);
      if (!folded) {
        for (let k = i; k < j; k++) {
          emitVerbatimNode(sibs[k].start, sibs[k].end);
        }
        i = j;
        continue;
      }

      outLines.push(folded.headerLine);
      sourceSpans.push({
        isHeader: true,
        start: runRows[0].start,
        end: runRows[runRows.length - 1].end,
      });
      for (let r = 0; r < runRows.length; r++) {
        outLines.push(folded.rowLines[r]);
        sourceSpans.push({ start: runRows[r].start, end: runRows[r].end });
      }
      foldedBlocks++;
      foldedRowCount += runLen;
      i = j;
    }
  };

  processSiblings(0, rawLines.length - 1);

  const outText = outLines.join('\n');
  const outBytes = Buffer.byteLength(outText, 'utf8');
  const savedBytes = Math.max(0, originalBytes - outBytes);
  const reductionRatio = originalBytes > 0 ? Number((savedBytes / originalBytes).toFixed(4)) : 0;

  return {
    lines: outLines,
    text: outText,
    sourceSpans,
    folded: foldedBlocks > 0,
    foldedBlocks,
    foldedRowCount,
    originalBytes,
    bytes: outBytes,
    savedBytes,
    reductionRatio,
  };
}

/**
 * M6 lossless desktop homogeneous-sibling outline folder:
 * When `>= 4` consecutive desktop UIA sibling rows (`DataItem`, `ListItem`,
 * `Row`, `TableRow`, `GridItem`) share an identical role/state/column skeleton,
 * emits a `@repeat(N)` schema header followed by compact pipe-delimited rows
 * retaining 100% of clickable `[id]`s, names, and varying column values while
 * hoisting repeated role/column labels (and uniform column values) to the header.
 *
 * @param {string[] | string} lines
 * @param {{ minRepeat?: number, withStats?: boolean }} [options]
 * @returns {string[] | string | object}
 */
export function foldDesktopHomogeneousSiblings(lines, options = {}) {
  const isString = typeof lines === 'string';
  const inputLines = isString
    ? (lines.length ? lines.split(/\r?\n/) : [])
    : (Array.isArray(lines) ? lines : []);
  if (options && typeof options === 'object' && options.foldHomogeneousSiblings === false) {
    if (options.withStats === true) {
      const text = inputLines.join('\n');
      const bytes = Buffer.byteLength(text, 'utf8');
      return {
        lines: [...inputLines],
        text,
        folded: false,
        foldedBlocks: 0,
        foldedRowCount: 0,
        originalBytes: bytes,
        bytes,
        savedBytes: 0,
        reductionRatio: 0,
      };
    }
    return isString ? inputLines.join('\n') : [...inputLines];
  }
  const res = foldDesktopHomogeneousSiblingsInternal(inputLines, options);
  if (options && typeof options === 'object' && options.withStats === true) {
    const { sourceSpans: _spans, ...pub } = res;
    return pub;
  }
  return isString ? res.text : res.lines;
}

function remapOutlineLineMetaFromSpans(transformedLines, sourceSpans, originalMeta, compact) {
  const indentStep = compact ? 1 : 2;
  const parsed = transformedLines.map((raw, idx) => parseDesktopOutlineLine(raw, idx));
  const { parentIdx } = computeOutlineTreeSpans(parsed);
  const outMeta = new Array(transformedLines.length);
  for (let i = 0; i < transformedLines.length; i++) {
    const span = sourceSpans[i];
    const pIdx = parentIdx[i];
    if (!span) {
      outMeta[i] = {
        parentIdx: pIdx,
        depth: Math.floor(parsed[i].indentLen / indentStep),
        inDialog: false,
        inDialogListItem: false,
        inBanner: false,
        isFocused: false,
        isDirectInteractive: false,
        isInteractive: false,
        isLargeCanvas: false,
        isText: false,
        focusScore: 0,
      };
      continue;
    }
    if (span.isHeader) {
      const firstMeta = originalMeta[span.start];
      outMeta[i] = {
        parentIdx: pIdx,
        depth: Math.floor(parsed[i].indentLen / indentStep),
        inDialog: Boolean(firstMeta?.inDialog),
        inDialogListItem: Boolean(firstMeta?.inDialogListItem),
        inBanner: false,
        isFocused: false,
        isDirectInteractive: false,
        isInteractive: false,
        isLargeCanvas: false,
        isText: false,
        focusScore: 0,
      };
      continue;
    }
    const base = originalMeta[span.start];
    if (!base) {
      outMeta[i] = {
        parentIdx: pIdx,
        depth: Math.floor(parsed[i].indentLen / indentStep),
        inDialog: false,
        inDialogListItem: false,
        inBanner: false,
        isFocused: false,
        isDirectInteractive: false,
        isInteractive: false,
        isLargeCanvas: false,
        isText: false,
        focusScore: 0,
      };
      continue;
    }
    let inDialog = Boolean(base.inDialog);
    let inBanner = Boolean(base.inBanner);
    let isFocused = Boolean(base.isFocused);
    let isDirectInteractive = Boolean(base.isDirectInteractive);
    let isInteractive = Boolean(base.isInteractive);
    let isLargeCanvas = Boolean(base.isLargeCanvas);
    let focusScore = Number(base.focusScore) || 0;
    for (let k = span.start + 1; k <= span.end; k++) {
      const m = originalMeta[k];
      if (!m) continue;
      if (m.inDialog) inDialog = true;
      if (m.inBanner) inBanner = true;
      if (m.isFocused) isFocused = true;
      if (m.isDirectInteractive) isDirectInteractive = true;
      if (m.isInteractive) isInteractive = true;
      if (m.isLargeCanvas) isLargeCanvas = true;
      if ((Number(m.focusScore) || 0) > focusScore) focusScore = Number(m.focusScore) || 0;
    }
    outMeta[i] = {
      ...base,
      parentIdx: pIdx,
      inDialog,
      inBanner,
      isFocused,
      isDirectInteractive,
      isInteractive,
      isLargeCanvas,
      focusScore,
    };
  }
  return outMeta;
}

function remapOutlineLineMeta(transformedLines, sourceIndices, originalMeta, compact) {
  const indentStep = compact ? 1 : 2;
  const parsed = transformedLines.map((raw, idx) => parseDesktopOutlineLine(raw, idx));
  const { parentIdx } = computeOutlineTreeSpans(parsed);
  const outMeta = new Array(transformedLines.length);
  for (let i = 0; i < transformedLines.length; i++) {
    const srcIdx = sourceIndices[i];
    const pIdx = parentIdx[i];
    if (srcIdx >= 0 && originalMeta[srcIdx]) {
      outMeta[i] = { ...originalMeta[srcIdx], parentIdx: pIdx };
    } else {
      outMeta[i] = {
        parentIdx: pIdx,
        depth: Math.floor(parsed[i].indentLen / indentStep),
        inDialog: false,
        inDialogListItem: false,
        inBanner: false,
        isFocused: false,
        isDirectInteractive: false,
        isInteractive: false,
        isLargeCanvas: false,
        isText: false,
        focusScore: 0,
      };
    }
  }
  return outMeta;
}

/**
 * Render a desktop UIA tree as a high signal-to-noise indented text outline
 * (`[id] Role "Name" (states)`) suitable for `detailLevel: 'outline'` and compact summaries.
 * Supports `maxBytes` UTF-8 budgeting, `compact` short format, bilingual `focusQuery` pruning,
 * P0 Office Protected View / read-only banner retention, optional static-chrome folding,
 * repeated column-filter button deduplication, and direct `TreeDeltas` integration.
 *
 * @param {object} tree
 * @param {{
 *   maxLines?: number,
 *   maxChars?: number,
 *   maxBytes?: number,
 *   compact?: boolean,
 *   prune?: boolean,
 *   keepRowContext?: boolean,
 *   focusQuery?: string,
 *   includeBounds?: boolean,
 *   priorityElementIds?: Set<string> | string[],
 *   treeDeltas?: TreeDeltas,
 *   deltaBase?: string,
 *   deltaKey?: string,
 *   sourceTruncated?: boolean,
 *   foldStaticChrome?: boolean,
 *   baselineOutline?: string,
 *   baselineOutlineText?: string,
 *   baselineTruncated?: boolean,
 *   baselineHwnd?: string | number,
 *   baselineFocusQuery?: string,
 *   baselineModalOpen?: boolean,
 *   collapseFilterButtons?: boolean,
 *   foldHomogeneousSiblings?: boolean,
 * }} [options]
 */
export function formatDesktopOutline(tree, {
  maxLines = 180,
  maxChars = 14000,
  maxBytes,
  compact = false,
  prune = true,
  keepRowContext = true,
  focusQuery,
  includeBounds = false,
  priorityElementIds = null,
  treeDeltas,
  deltaBase,
  deltaKey,
  sourceTruncated = false,
  foldStaticChrome = false,
  baselineOutline = null,
  baselineOutlineText = null,
  baselineTruncated = false,
  baselineHwnd,
  baselineFocusQuery,
  baselineModalOpen,
  collapseFilterButtons = false,
  foldHomogeneousSiblings = compact,
} = {}) {
  if (!tree || typeof tree !== 'object') {
    return { text: '', lines: [], lineCount: 0, totalLines: 0, omittedLines: 0, truncated: false, chars: 0, bytes: 0 };
  }

  const lineLimit = Number.isFinite(Number(maxLines)) && Number(maxLines) > 0
    ? Math.max(1, Math.floor(Number(maxLines)))
    : 180;
  const charLimit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0
    ? Math.max(1, Math.floor(Number(maxChars)))
    : 14000;
  const byteLimit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
    ? Math.max(1, Math.floor(Number(maxBytes)))
    : Infinity;

  const effectivePriorityIds = priorityElementIds instanceof Set
    ? priorityElementIds
    : extractPriorityElementIds(null, priorityElementIds);
  let workingTree = tree;
  let focusStats = null;
  let semanticPruneStats = null;
  const parsedOutlineFocus = parseFocusQuery(focusQuery);
  const preBudgetBytes = parsedOutlineFocus && Number.isFinite(byteLimit) && !treeDeltas
    ? Math.max(byteLimit * 3, 1800)
    : undefined;
  if (prune !== false) {
    const pruned = pruneDesktopTreeSemantic(tree, {
      keepRowContext,
      keepLargeCanvas: true,
      focusQuery,
      ...(effectivePriorityIds ? { priorityElementIds: effectivePriorityIds } : {}),
      ...(preBudgetBytes !== undefined ? { maxBytes: preBudgetBytes } : {}),
    });
    workingTree = pruned.tree;
    if (pruned.stats && pruned.stats.omittedNodes > 0) {
      semanticPruneStats = {
        originalNodes: pruned.stats.originalNodes,
        keptNodes: pruned.stats.keptNodes,
        omittedNodes: pruned.stats.omittedNodes,
        reductionRatio: pruned.stats.reductionRatio,
        truncated: pruned.stats.truncated,
      };
    }
    if (pruned.stats.focusQuery) {
      focusStats = {
        focusQuery: pruned.stats.focusQuery,
        focusMatchedNodes: pruned.stats.focusMatchedNodes,
        collapsedBranches: pruned.stats.collapsedBranches,
        collapsedNodes: pruned.stats.collapsedNodes,
        ...(pruned.stats.focusFallback ? { focusFallback: pruned.stats.focusFallback } : {}),
      };
    }
  } else if (parsedOutlineFocus) {
    const focused = budgetPrunedDesktopTree(tree, {
      parsedQuery: parsedOutlineFocus,
      keepRowContext,
      keepLargeCanvas: true,
      ...(effectivePriorityIds ? { priorityElementIds: effectivePriorityIds } : {}),
      ...(preBudgetBytes !== undefined ? { maxBytes: preBudgetBytes } : {}),
    });
    workingTree = focused.tree;
    focusStats = {
      focusQuery: parsedOutlineFocus.raw,
      focusMatchedNodes: focused.focusMatchedNodes ?? 0,
      collapsedBranches: focused.collapsedBranches ?? 0,
      collapsedNodes: focused.collapsedNodes ?? 0,
      ...(focused.focusFallback ? { focusFallback: focused.focusFallback } : {}),
    };
  }

  let boxById = null;
  const getBoxById = id => {
    if (!id) return null;
    if (boxById === null) boxById = buildBoundingBoxLookup(tree);
    return boxById.get(id) ?? null;
  };

  let deltaApplied = null;
  let deltaBaselineOutline = null;
  if (treeDeltas && typeof treeDeltas.apply === 'function' && deltaBase) {
    if (foldStaticChrome === true && deltaBase !== 'start' && typeof treeDeltas.getOutline === 'function') {
      deltaBaselineOutline = treeDeltas.getOutline(deltaBase);
    }
    const key = deltaKey ?? JSON.stringify([workingTree.nativeWindowHandle ?? workingTree.id ?? 'outline', Boolean(compact), focusQuery ?? '', ...(includeBounds ? [true] : [])]);
    deltaApplied = treeDeltas.apply(
      deltaBase,
      key,
      { tree: workingTree, truncated: Boolean(sourceTruncated) },
      { sourceTree: tree, focusQuery: focusQuery ?? '' },
    );
    if (deltaApplied?.delta && !deltaApplied.delta.fallback) {
      const deltaLines = formatOutlineDeltaLines(deltaApplied.delta, { compact, includeBounds, getBoxById });
      const boundedDelta = applyOutlineLimits(deltaLines, { lineLimit, charLimit, byteLimit });
      if (boundedDelta.truncated && typeof treeDeltas.markTruncated === 'function') {
        treeDeltas.markTruncated(deltaApplied.treeId);
      }
      return {
        ...boundedDelta,
        treeId: deltaApplied.treeId,
        delta: deltaApplied.delta,
        isDelta: true,
        ...(compact ? { compact: true } : {}),
        ...(focusStats ? { focus: focusStats } : {}),
      };
    }
  }

  const isExplorerWindow = String(tree.className ?? '').trim() === 'CabinetWClass';
  const isRootNativeModal = String(tree.className ?? '').trim() === '#32770';
  const allLines = [];
  const lineMeta = [];
  const renderWalk = (node, depth, parentIdx, inDialog, inBanner, parentNode = null, explorerNavAncestorName = '', disambiguation = '', inDialogListItem = false) => {
    if (!node || typeof node !== 'object') return;
    const idx = allLines.length;
    const isRoot = depth === 0;
    const nextInDialog = inDialog || isDialogOrModalNode(node, isRoot);
    const nextInDialogListItem = inDialogListItem || (nextInDialog && DIALOG_REPETITIVE_ITEM_TYPES.has(node.controlType));
    const nextInBanner = inBanner || isWarningBannerNode(node, null, effectivePriorityIds);
    const cleanName = squashText(node.name);
    const isNavPaneName = Boolean(cleanName && EXPLORER_NAV_TREE_NAME_RE.test(cleanName));

    // In File Explorer (CabinetWClass) without focusQuery, collapse the static unfocused
    // left navigation tree ("命名空间树状控制项" / "Navigation Pane") into a 1-line summary
    // so 20+ pinned folders do not crowd out the active file list.
    if (
      isExplorerWindow &&
      !parsedOutlineFocus &&
      !isRoot &&
      node.controlType === 'Tree' &&
      (isNavPaneName || (explorerNavAncestorName && (!cleanName || cleanName.toLowerCase() === 'tree view'))) &&
      !subtreeHasFocusOrPriority(node, effectivePriorityIds)
    ) {
      const indent = (compact ? ' ' : '  ').repeat(Math.max(0, depth));
      const navLabel = cleanName || explorerNavAncestorName || 'Navigation Pane';
      const idPart = !compact && node.id ? `[${node.id}] ` : '';
      allLines.push(`${indent}${idPart}Tree "${escapeOutlineQuote(clipText(navLabel, 100))}" (collapsed; use focusQuery to inspect)`);
      lineMeta.push({
        parentIdx,
        depth,
        inDialog: nextInDialog,
        inDialogListItem: nextInDialogListItem,
        inBanner: nextInBanner,
        isFocused: false,
        isDirectInteractive: false,
        isInteractive: false,
        isLargeCanvas: false,
        isText: false,
        focusScore: 0,
      });
      return;
    }

    const rawChildren = childrenOf(node);
    const canInlineCols = TABLE_COLUMN_EDIT_PARENT_TYPES.has(node.controlType);
    const inlineColEdits = [];
    const renderChildren = [];
    for (let i = 0; i < rawChildren.length; i++) {
      const child = rawChildren[i];
      if (canInlineCols && isReadOnlyTableColumnEdit(child, node)) {
        inlineColEdits.push(child);
      } else {
        renderChildren.push(child);
      }
    }

    let focusScore = parsedOutlineFocus ? scoreFocusQueryRelevance(node, parsedOutlineFocus) : 0;
    if (parsedOutlineFocus && inlineColEdits.length > 0) {
      for (let i = 0; i < inlineColEdits.length; i++) {
        const colScore = scoreFocusQueryRelevance(inlineColEdits[i], parsedOutlineFocus);
        if (colScore > focusScore) focusScore = colScore;
      }
    }

    const isDirectInteractive = SEMANTIC_DIRECT_INTERACTIVE_TYPES.has(node.controlType) || node.isPassword === true;
    const isInteractive = SEMANTIC_INTERACTIVE_TYPES.has(node.controlType) || node.isPassword === true;
    const showNodeBounds = Boolean(includeBounds || (parsedOutlineFocus && isInteractive && focusScore > 0));
    const inlineSuffix = inlineColEdits.length > 0 ? formatInlineColumnEdits(node, inlineColEdits) : '';
    allLines.push(formatDesktopOutlineLine(node, depth, {
      compact,
      parentNode,
      inlineSuffix,
      disambiguation,
      includeBounds: showNodeBounds,
      getBoxById,
    }));
    lineMeta.push({
      parentIdx,
      depth,
      inDialog: nextInDialog,
      inDialogListItem: nextInDialogListItem,
      inBanner: nextInBanner,
      isFocused: isNodeFocused(node),
      isDirectInteractive,
      isInteractive,
      isLargeCanvas: !isRoot && isLargeCanvasNode(node),
      isText: isStaticTextLeaf(node),
      focusScore,
    });
    const nextExplorerNavAncestorName = explorerNavAncestorName || (isNavPaneName ? cleanName : '');
    const siblingDisambig = buildSiblingDisambiguationMap(node, renderChildren, getBoxById);
    for (let i = 0; i < renderChildren.length; i++) {
      renderWalk(
        renderChildren[i],
        depth + 1,
        idx,
        nextInDialog,
        nextInBanner,
        node,
        nextExplorerNavAncestorName,
        siblingDisambig?.get(i) ?? '',
        nextInDialogListItem,
      );
    }
  };
  renderWalk(workingTree, 0, -1, isRootNativeModal, false, null, '', '', false);

  const rawUnfoldedText = allLines.join('\n');
  let workingLines = allLines;
  let workingMeta = lineMeta;
  let chromeFoldStats = null;

  const explicitBaseline = typeof baselineOutlineText === 'string' && baselineOutlineText.length > 0
    ? baselineOutlineText
    : (typeof baselineOutline === 'string' && baselineOutline.length > 0 ? baselineOutline : null);
  const canUseDeltaBaseline = Boolean(
    foldStaticChrome === true &&
    !explicitBaseline &&
    deltaBaselineOutline &&
    deltaApplied?.delta?.fallback === 'mostlyChanged',
  );
  const effectiveBaseline = explicitBaseline ?? (canUseDeltaBaseline ? deltaBaselineOutline : null);
  const shouldFoldChrome = Boolean(effectiveBaseline) && foldStaticChrome !== false;

  if (shouldFoldChrome) {
    const foldResult = foldUnchangedDesktopChromeInternal(rawUnfoldedText, effectiveBaseline, {
      hwnd: tree.nativeWindowHandle,
      ...(baselineHwnd !== undefined ? { baselineHwnd } : {}),
      focusQuery: focusQuery ?? '',
      baselineFocusQuery: baselineFocusQuery ?? (canUseDeltaBaseline ? (focusQuery ?? '') : ''),
      baselineTruncated: Boolean(baselineTruncated),
      ...(baselineModalOpen !== undefined ? { baselineModalOpen } : {}),
      collapseFilterButtons: collapseFilterButtons === true,
    });
    if (foldResult.folded) {
      workingLines = foldResult.lines;
      workingMeta = remapOutlineLineMeta(workingLines, foldResult.sourceIndices, lineMeta, compact);
      chromeFoldStats = {
        foldedSections: foldResult.foldedSections,
        foldedLineCount: foldResult.foldedLineCount,
        originalBytes: foldResult.originalBytes,
        savedBytes: foldResult.savedBytes,
        reductionRatio: foldResult.reductionRatio,
      };
    }
  } else if (collapseFilterButtons === true) {
    const collapsed = collapseRepeatedDesktopFilterButtonsInternal(workingLines);
    if (collapsed.collapsedRuns > 0) {
      workingLines = collapsed.lines;
      workingMeta = remapOutlineLineMeta(workingLines, collapsed.sourceIndices, lineMeta, compact);
    }
  }

  let siblingFoldStats = null;
  if (foldHomogeneousSiblings !== false) {
    const sibFold = foldDesktopHomogeneousSiblingsInternal(workingLines);
    if (sibFold.folded) {
      workingLines = sibFold.lines;
      workingMeta = remapOutlineLineMetaFromSpans(workingLines, sibFold.sourceSpans, workingMeta, compact);
      siblingFoldStats = {
        foldedBlocks: sibFold.foldedBlocks,
        foldedRowCount: sibFold.foldedRowCount,
        originalBytes: sibFold.originalBytes,
        savedBytes: sibFold.savedBytes,
        reductionRatio: sibFold.reductionRatio,
      };
    }
  }

  const bounded = applyPriorityOutlineLimits(workingLines, workingMeta, {
    lineLimit,
    charLimit,
    byteLimit,
    hasFocus: Boolean(parsedOutlineFocus),
  });
  if (deltaApplied?.treeId) {
    if ((bounded.truncated || sourceTruncated) && typeof treeDeltas?.markTruncated === 'function') {
      treeDeltas.markTruncated(deltaApplied.treeId);
    } else if (typeof treeDeltas?.rememberOutline === 'function') {
      treeDeltas.rememberOutline(deltaApplied.treeId, rawUnfoldedText);
    }
  }

  return {
    ...bounded,
    ...(compact ? { compact: true } : {}),
    ...(focusStats ? { focus: focusStats } : {}),
    ...(semanticPruneStats ? { semanticPrune: semanticPruneStats } : {}),
    ...(chromeFoldStats ? { chromeFold: chromeFoldStats } : {}),
    ...(siblingFoldStats ? { siblingFold: siblingFoldStats } : {}),
    ...(deltaApplied?.treeId ? { treeId: deltaApplied.treeId } : {}),
    ...(deltaApplied?.delta ? { delta: deltaApplied.delta } : {}),
  };
}

/**
 * Budgeted desktop outline pipeline that integrates `TreeDeltas`, `focusQuery`,
 * `compact` formatting, optional static-chrome folding, P0 banner protection,
 * strict `maxBytes` enforcement, and single-write `spill()`.
 */
export async function budgetDesktopOutline(result, maxBytes, {
  save = spill,
  compact = false,
  focusQuery,
  includeBounds = false,
  maxLines = 180,
  maxChars = 14000,
  keepRowContext = true,
  priorityElementIds = null,
  treeDeltas,
  deltaBase,
  deltaKey,
  foldStaticChrome = false,
  baselineOutline = null,
  baselineOutlineText = null,
  baselineTruncated = false,
  baselineHwnd,
  baselineFocusQuery,
  baselineModalOpen,
  collapseFilterButtons = false,
  foldHomogeneousSiblings,
} = {}) {
  if (!result?.tree) return result;
  const saveOnce = createOnceSpill(save, result?.budget?.fullResultPath);
  const effectivePriorityIds = extractPriorityElementIds(result, priorityElementIds);
  const { tree: rawTree, ...rest } = result;
  const numericMaxBytes = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
    ? Math.floor(Number(maxBytes))
    : 0;
  const baseOverhead = numericMaxBytes > 0
    ? bytesOf({ ...rest, detailLevel: 'outline', outline: '', outlineStats: { lineCount: 0, totalLines: 0, omittedLines: 0, truncated: true, chars: 0, bytes: 0 } })
    : 0;
  const outlineByteCap = numericMaxBytes > 0
    ? Math.max(64, numericMaxBytes - baseOverhead - 320)
    : undefined;

  const outlined = formatDesktopOutline(rawTree, {
    maxLines,
    maxChars,
    maxBytes: outlineByteCap,
    compact,
    keepRowContext,
    focusQuery,
    includeBounds,
    priorityElementIds: effectivePriorityIds,
    treeDeltas,
    deltaBase,
    deltaKey,
    sourceTruncated: result.truncated === true,
    foldStaticChrome,
    baselineOutline,
    baselineOutlineText,
    baselineTruncated,
    baselineHwnd,
    baselineFocusQuery,
    baselineModalOpen,
    collapseFilterButtons,
    ...(foldHomogeneousSiblings !== undefined ? { foldHomogeneousSiblings } : {}),
  });

  const hasSignificantPrune = Boolean(
    outlined.semanticPrune && (
      outlined.semanticPrune.truncated === true ||
      outlined.semanticPrune.omittedNodes >= 3 ||
      (outlined.semanticPrune.omittedNodes > 0 && Number(outlined.semanticPrune.reductionRatio) >= 0.2)
    ),
  );
  const buildOutlineStats = (out, totalLinesOverride) => {
    if (out.truncated) {
      return {
        lineCount: out.lineCount,
        totalLines: totalLinesOverride ?? out.totalLines,
        omittedLines: out.omittedLines,
        truncated: true,
        chars: out.chars,
        bytes: out.bytes,
        ...(out.compact ? { compact: true } : {}),
        ...(out.isDelta ? { isDelta: true } : {}),
        ...(out.focus ? { focus: out.focus } : {}),
      };
    }
    const minimal = {
      ...(out.compact ? { compact: true } : {}),
      ...(out.isDelta ? { isDelta: true } : {}),
      ...(out.focus ? { focus: out.focus } : {}),
    };
    return Object.keys(minimal).length > 0 ? minimal : undefined;
  };
  const outlineStats = buildOutlineStats(outlined);

  const shaped = {
    ...rest,
    detailLevel: 'outline',
    ...(outlined.treeId ? { treeId: outlined.treeId } : {}),
    ...(outlined.delta ? { delta: outlined.delta } : {}),
    ...(hasSignificantPrune ? { semanticPrune: outlined.semanticPrune } : {}),
    ...(outlined.chromeFold ? { chromeFold: outlined.chromeFold } : {}),
    outline: outlined.text,
    ...(outlineStats ? { outlineStats } : {}),
  };

  if (!numericMaxBytes || (bytesOf(shaped) <= numericMaxBytes && !outlined.truncated)) {
    return shaped;
  }

  const fullResultPath = await saveOnce(result);
  const steps = [
    ...(focusQuery ? ['focusQuery'] : []),
    ...(compact ? ['compactOutline'] : ['outline']),
    ...(outlined.truncated ? ['cutOutline'] : []),
  ];
  const withBudget = {
    ...shaped,
    truncated: outlined.truncated || shaped.truncated === true,
    budget: {
      maxBytes: numericMaxBytes,
      steps,
      fullResultPath,
      hint: 'The desktop outline was budgeted to fit maxBytes. Read fullResultPath for the full tree, or pass focusQuery.',
    },
  };
  if (bytesOf(withBudget) <= numericMaxBytes) {
    return withBudget;
  }

  // Tight fallback: re-budget outline string using exact wrapper byte overhead without re-spilling,
  // preserving P0 banners and focusQuery ancestor chains down to the exact UTF-8 byte ceiling.
  const worstCaseStats = buildOutlineStats(
    {
      lineCount: outlined.totalLines,
      totalLines: outlined.totalLines,
      omittedLines: outlined.totalLines,
      truncated: true,
      chars: outlined.chars,
      bytes: outlined.bytes,
      compact: true,
      ...(outlined.isDelta ? { isDelta: true } : {}),
      ...(outlined.focus ? { focus: outlined.focus } : {}),
    },
    outlined.totalLines,
  );
  const exactWrapperBytes = bytesOf({
    ...withBudget,
    outline: '',
    ...(worstCaseStats ? { outlineStats: worstCaseStats } : {}),
  });
  let tighterBytes = Math.max(0, numericMaxBytes - exactWrapperBytes - 32);
  for (let attempt = 0; attempt < 4 && tighterBytes >= 32; attempt++) {
    const tight = formatDesktopOutline(rawTree, {
      maxLines,
      maxChars: Math.min(maxChars, tighterBytes),
      maxBytes: tighterBytes,
      compact: true,
      keepRowContext,
      focusQuery,
      includeBounds,
      priorityElementIds: effectivePriorityIds,
      foldStaticChrome,
      baselineOutline,
      baselineOutlineText,
      baselineTruncated,
      baselineHwnd,
      baselineFocusQuery,
      baselineModalOpen,
      collapseFilterButtons,
      ...(foldHomogeneousSiblings !== undefined ? { foldHomogeneousSiblings } : {}),
    });
    const tightStats = buildOutlineStats(
      {
        ...tight,
        compact: true,
        ...(outlined.isDelta ? { isDelta: true } : {}),
        ...(outlined.focus ? { focus: outlined.focus } : {}),
      },
      outlined.totalLines,
    );
    const tightResult = {
      ...withBudget,
      outline: tight.text,
      ...(tightStats ? { outlineStats: tightStats } : {}),
    };
    const actualBytes = bytesOf(tightResult);
    if (actualBytes <= numericMaxBytes) return tightResult;
    const overflow = actualBytes - numericMaxBytes;
    tighterBytes = Math.max(0, Math.min(tighterBytes - overflow - 16, tight.bytes - overflow - 16));
  }

  return observationFileResult(withBudget, numericMaxBytes, fullResultPath);
}

// ============================================================================
// Deterministic 1-Line Causal Behavior Narrative & Working Anchor Ledger
// ============================================================================

export const CAUSAL_BEHAVIOR_MAX_CHARS = 140;
export const WORKING_ANCHOR_MAX_CHARS = 360;

const CAUSAL_TOOL_PREFIX_RE = /^(?:mcp__[a-z0-9_-]+__|web:)?(?:windows_computer_use_|wincu_)/i;
const CAUSAL_KEYPRESS_ACTIONS = new Set(['keypress', 'hotkey', 'key', 'send_keys', 'press_key']);
const CAUSAL_NAVIGATE_ACTIONS = new Set(['navigate', 'goto', 'open_url', 'browser_navigate']);
const CAUSAL_INPUT_ACTIONS = new Set(['type_text', 'set_value', 'fill', 'paste', 'write']);
const ANCHOR_WRITE_ACTIONS = new Set(['type_text', 'set_value', 'fill', 'paste', 'write', 'submit']);
const UNCONFIRMED_OR_FAILED_OUTCOMES = new Set([
  'unconfirmed',
  'unverified',
  'uncertain',
  'pending',
  'blocked',
  'failed',
  'error',
  'rejected',
  'aborted',
  'cancelled',
  'canceled',
  'timeout',
  'timed_out',
]);
const URL_SCHEME_PREFIX_RE = /^([a-z][a-z0-9+.-]*):/i;
const KNOWN_URL_SCHEMES = new Set([
  'http', 'https', 'file', 'ftp', 'ftps', 'ws', 'wss',
  'data', 'javascript', 'vbscript', 'mailto', 'blob', 'tel', 'about',
  'chrome', 'chrome-untrusted', 'edge', 'devtools', 'view-source', 'filesystem',
]);
const INLINE_URL_TEST_RE = /(?:https?:\/\/[^\s"'<>]+|(?:^|[\s(=:])\/\/[^\s"'<>]+)/i;
const INLINE_URL_REPLACE_RE = /(^|[\s(=:])((?:https?:\/\/|\/\/)[^\s"'<>]+)/gi;
const SAVE_AS_DIALOG_RE = /\b(?:save\s*as|export\s*as)\b|另存为|另存新档|另存為|保存为/i;
const GENERIC_WRITE_LABELS = new Set(['', 'write', 'document', 'text editor', 'untitled', 'active_document', 'editor', 'body']);
const MAX_CONFIRMED_SLOTS = 16;
const MAX_UNSETTLED_RISKS = 8;
const MAX_RECENT_CAUSAL = 6;

function cleanCausalInline(raw, maxLen = 64) {
  const clean = String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  return clipText(clean, maxLen);
}

function normalizeCausalAction(stepMeta) {
  const raw = stepMeta?.action ?? stepMeta?.tool ?? stepMeta?.toolName ?? stepMeta?.name ?? 'step';
  const stripped = String(raw ?? '').trim().replace(CAUSAL_TOOL_PREFIX_RE, '');
  const clean = cleanCausalInline(stripped || 'step', 24);
  return clean || 'step';
}

function isSensitiveStepRecord(stepMeta) {
  return Boolean(
    stepMeta?.isPassword === true ||
    stepMeta?.sensitive === true ||
    stepMeta?.args?.isPassword === true ||
    stepMeta?.args?.sensitive === true,
  );
}

/**
 * Minimize and sanitize a URL before storing or displaying it in causal lines or
 * Working Anchor state:
 * - HTTP(S) / protocol-relative URLs: keep `origin + pathname` only (strips userinfo/credentials, `?query`, `#hash`)
 * - Relative `/path` URLs: strip `?query` and `#hash`
 * - Non-HTTP / opaque schemes (`data:`, `javascript:`, `mailto:`, `file:`, `blob:`, `ftp:`, etc.):
 *   return safe redacted token `[redacted-url:<scheme>]`
 * - Malformed or credential-bearing schemeless strings: fail-closed (`''` or `[redacted-url]`)
 */
function sanitizeAnchorUrl(raw, { maxLen = 200, originOnly = false } = {}) {
  const cleaned = cleanCausalInline(raw, 1024);
  if (!cleaned) return '';

  // Protocol-relative URL: //user:pass@host/path?q=1#h -> parse via https:
  if (cleaned.startsWith('//')) {
    try {
      const u = new URL(`https:${cleaned}`);
      const safe = originOnly ? u.origin : `${u.origin}${u.pathname}`;
      return cleanCausalInline(safe, maxLen);
    } catch {
      return '';
    }
  }

  // Relative path URL: /saved?token=secret#frag -> /saved
  if (cleaned.startsWith('/')) {
    const basePath = cleaned.split(/[?#]/, 1)[0];
    if (!basePath || basePath.includes('@')) return '';
    return cleanCausalInline(originOnly ? '/' : basePath, maxLen);
  }

  // Explicit scheme URL
  const schemeMatch = URL_SCHEME_PREFIX_RE.exec(cleaned);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme === 'http' || scheme === 'https') {
      try {
        const u = new URL(cleaned);
        const safe = originOnly ? u.origin : `${u.origin}${u.pathname}`;
        return cleanCausalInline(safe, maxLen);
      } catch {
        return '';
      }
    }
    return `[redacted-url:${scheme}]`;
  }

  // Schemeless URL-like string (e.g. a.test/path?q=1#h): strip query/hash, reject credentials
  const base = cleaned.split(/[?#]/, 1)[0].trim();
  if (!base || base.includes('@')) return '';
  if (originOnly) {
    const hostPart = base.split('/', 1)[0];
    return cleanCausalInline(hostPart, maxLen);
  }
  return cleanCausalInline(base, maxLen);
}

function compactCausalUrl(raw, maxLen = 40, { originOnly = false } = {}) {
  const sanitized = sanitizeAnchorUrl(raw, { maxLen: 512, originOnly });
  if (!sanitized) return '';
  if (sanitized.startsWith('[redacted-url')) return clipText(sanitized, maxLen);
  if (sanitized.startsWith('/')) return clipText(sanitized, maxLen);
  if (/^https?:\/\//i.test(sanitized)) {
    try {
      const u = new URL(sanitized);
      const pathPart = originOnly || u.pathname === '/' ? '' : u.pathname.replace(/\/$/, '');
      const compact = `${u.host}${pathPart}`;
      return clipText(compact, maxLen);
    } catch {
      return '';
    }
  }
  return clipText(sanitized, maxLen);
}

function isUrlLikeText(text) {
  if (!text) return false;
  if (text.startsWith('//') || text.includes('://')) return true;
  const schemeMatch = URL_SCHEME_PREFIX_RE.exec(text);
  if (schemeMatch && KNOWN_URL_SCHEMES.has(schemeMatch[1].toLowerCase())) return true;
  if (text.startsWith('/') && (text.includes('?') || text.includes('#'))) return true;
  if (/^[^\s/]+\.[^\s/]+(?:\/[^\s]*)?[?#]/.test(text)) return true;
  if (/^[^\s:@/]+:[^\s@/]*@[^\s/]+/.test(text)) return true;
  return false;
}

function sanitizeMaybeUrlText(raw, maxLen = 64, { compact = true } = {}) {
  const cleaned = cleanCausalInline(raw, 1024);
  if (!cleaned) return '';
  if (isUrlLikeText(cleaned)) {
    const safe = compact
      ? compactCausalUrl(cleaned, maxLen)
      : sanitizeAnchorUrl(cleaned, { maxLen });
    return safe || '[redacted-url]';
  }
  if (INLINE_URL_TEST_RE.test(cleaned)) {
    const replaced = cleaned.replace(INLINE_URL_REPLACE_RE, (_m, pfx, urlPart) => {
      const safe = compact
        ? compactCausalUrl(urlPart, maxLen)
        : sanitizeAnchorUrl(urlPart, { maxLen });
      return `${pfx}${safe || '[redacted-url]'}`;
    });
    return clipText(replaced, maxLen);
  }
  return clipText(cleaned, maxLen);
}

function sanitizeAnchorKey(rawKey, fallbackKey, maxLen = 120) {
  const cleaned = cleanCausalInline(rawKey, 512);
  if (!cleaned) return cleanCausalInline(fallbackKey, maxLen);
  const colonIdx = cleaned.indexOf(':');
  if (colonIdx > 0 && cleaned.slice(colonIdx, colonIdx + 3) !== '://') {
    const prefix = cleaned.slice(0, colonIdx);
    if (!KNOWN_URL_SCHEMES.has(prefix.toLowerCase())) {
      const rest = cleaned.slice(colonIdx + 1);
      if (isUrlLikeText(rest) || rest.includes('?') || rest.includes('#') || rest.includes('@')) {
        const safeRest = isUrlLikeText(rest)
          ? sanitizeAnchorUrl(rest, { maxLen: Math.max(24, maxLen - prefix.length - 1) })
          : '';
        return safeRest
          ? cleanCausalInline(`${prefix}:${safeRest.toLowerCase()}`, maxLen)
          : cleanCausalInline(fallbackKey, maxLen);
      }
    }
  }
  if (isUrlLikeText(cleaned)) {
    const safeUrl = sanitizeAnchorUrl(cleaned, { maxLen });
    return safeUrl ? cleanCausalInline(safeUrl.toLowerCase(), maxLen) : cleanCausalInline(fallbackKey, maxLen);
  }
  if (cleaned.includes('?') || cleaned.includes('#') || cleaned.includes('@') || INLINE_URL_TEST_RE.test(cleaned)) {
    return cleanCausalInline(fallbackKey, maxLen);
  }
  return clipText(cleaned, maxLen);
}

function compactCausalFile(raw, maxLen = 32) {
  const cleaned = cleanCausalInline(raw, 512);
  if (!cleaned) return '';
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  const base = parts.length > 0 ? parts[parts.length - 1] : cleaned;
  return clipText(base, maxLen);
}

function extractDialogLabel(raw) {
  if (!raw) return '';
  if (typeof raw === 'string') return cleanCausalInline(raw, 64);
  if (typeof raw === 'object') {
    return cleanCausalInline(raw.title ?? raw.name ?? raw.label ?? raw.kind ?? raw.dialogTitle ?? '', 64);
  }
  return '';
}

function formatQuotedCausal(raw, maxLen) {
  const unwrapped = String(raw ?? '').trim().replace(/^"(.*)"$/, '$1');
  const clean = cleanCausalInline(unwrapped, maxLen);
  if (!clean) return '';
  return `"${escapeOutlineQuote(clean)}"`;
}

function formatCausalTarget(action, stepMeta, maxLen = 36) {
  const actLower = action.toLowerCase();
  const args = stepMeta?.args && typeof stepMeta.args === 'object' ? stepMeta.args : {};
  const sensitive = isSensitiveStepRecord(stepMeta);

  if (CAUSAL_KEYPRESS_ACTIONS.has(actLower)) {
    const rawKey = stepMeta?.keys ?? stepMeta?.key ?? stepMeta?.target ?? args.keys ?? args.key ?? '';
    const joined = Array.isArray(rawKey) ? rawKey.map(k => String(k ?? '').trim()).filter(Boolean).join('+') : rawKey;
    return cleanCausalInline(joined, maxLen);
  }

  if (CAUSAL_NAVIGATE_ACTIONS.has(actLower)) {
    const rawUrl = stepMeta?.target ?? stepMeta?.targetUrl ?? args.url ?? stepMeta?.url ?? '';
    return compactCausalUrl(rawUrl, maxLen);
  }

  if (CAUSAL_INPUT_ACTIONS.has(actLower)) {
    const rawTarget =
      stepMeta?.target ??
      stepMeta?.targetName ??
      stepMeta?.field ??
      stepMeta?.label ??
      stepMeta?.elementName ??
      args.name ??
      args.label ??
      args.field ??
      args.elementId ??
      args.selector ??
      '';
    const safeTarget = sanitizeMaybeUrlText(rawTarget, maxLen, { compact: true });
    if (safeTarget) {
      return formatQuotedCausal(safeTarget, maxLen);
    }
    const rawText = stepMeta?.text ?? stepMeta?.value ?? args.text ?? args.value;
    if (rawText !== undefined && rawText !== null && String(rawText).trim() !== '') {
      if (sensitive) return '"[redacted]"';
      const safeText = sanitizeMaybeUrlText(rawText, maxLen, { compact: true });
      return safeText ? formatQuotedCausal(safeText, maxLen) : '';
    }
    return '';
  }

  const rawTarget =
    stepMeta?.target ??
    stepMeta?.targetName ??
    stepMeta?.label ??
    stepMeta?.elementName ??
    args.name ??
    args.text ??
    args.label ??
    args.selector ??
    args.elementId ??
    '';
  const cleanTargetFull = cleanCausalInline(rawTarget, 512);
  if (cleanTargetFull) {
    if (/^@-?\d+,-?\d+$/.test(cleanTargetFull)) return cleanTargetFull;
    const safeTarget = sanitizeMaybeUrlText(cleanTargetFull, maxLen, { compact: true });
    return safeTarget ? formatQuotedCausal(safeTarget, maxLen) : '';
  }

  if (actLower === 'batch') {
    const count = stepMeta?.stepCount ?? stepMeta?.completed ?? (Array.isArray(stepMeta?.steps) ? stepMeta.steps.length : null);
    if (Number.isSafeInteger(count) && count > 0) return `${count}steps`;
  }

  const x = stepMeta?.x ?? args.x;
  const y = stepMeta?.y ?? args.y;
  if (Number.isFinite(Number(x)) && Number.isFinite(Number(y))) {
    return `@${Math.round(Number(x))},${Math.round(Number(y))}`;
  }
  return '';
}

function extractCausalOutcomeSegments(action, stepMeta, segMaxLen = 36) {
  const actLower = action.toLowerCase();
  const sensitive = isSensitiveStepRecord(stepMeta);
  const observed = stepMeta?.observed && typeof stepMeta.observed === 'object' ? stepMeta.observed : {};
  const after = stepMeta?.after && typeof stepMeta.after === 'object' ? stepMeta.after : {};
  const result = stepMeta?.result && typeof stepMeta.result === 'object' ? stepMeta.result : {};
  const finalObs = stepMeta?.finalObservation && typeof stepMeta.finalObservation === 'object'
    ? stepMeta.finalObservation
    : (result.finalObservation && typeof result.finalObservation === 'object' ? result.finalObservation : {});
  const v7 = stepMeta?.v7 && typeof stepMeta.v7 === 'object'
    ? stepMeta.v7
    : (result.v7 && typeof result.v7 === 'object' ? result.v7 : {});

  const segments = [];
  const seen = new Set();
  const addSeg = (priority, text) => {
    const clean = cleanCausalInline(text, segMaxLen + 24);
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    segments.push({ priority, text: clean });
  };

  // Priority 0: explicit block / error
  const blockedCode = stepMeta?.blockedCode ?? result.blockedCode ?? v7.blockedCode;
  const errorCode = stepMeta?.errorCode ?? v7.errorCode ?? result.errorCode;
  const errorMsg = stepMeta?.error ?? result.error;
  if (blockedCode || stepMeta?.verification === 'blocked' || result.verification === 'blocked') {
    addSeg(0, `blocked=${cleanCausalInline(blockedCode || errorMsg || 'policy', segMaxLen)}`);
  } else if (
    stepMeta?.ok === false ||
    result.ok === false ||
    errorCode ||
    errorMsg ||
    v7.outcome === 'rejected'
  ) {
    addSeg(0, `error=${cleanCausalInline(errorCode || errorMsg || 'failed', segMaxLen)}`);
  }

  // Priority 1: dialog / modal transition
  const dialogClosed = Boolean(
    stepMeta?.dialogClosed === true ||
    stepMeta?.osDialogClosed === true ||
    stepMeta?.modalClosed === true ||
    result.dialogClosed === true ||
    result.osDialogClosed === true,
  );
  const dialogRaw =
    stepMeta?.dialog ??
    stepMeta?.osDialog ??
    stepMeta?.modal ??
    stepMeta?.openModal ??
    stepMeta?.nativeDialog ??
    after.dialog ??
    observed.dialog ??
    result.nativeDialog ??
    result.osDialog ??
    finalObs.nativeDialog;
  const dialogSensitive = sensitive || (Boolean(dialogRaw) && typeof dialogRaw === 'object' && isSensitiveStepRecord(dialogRaw));
  const dialogName = extractDialogLabel(dialogRaw);
  if (dialogName && !dialogClosed) {
    addSeg(1, `dialog=${formatQuotedCausal(dialogSensitive ? '[redacted]' : dialogName, segMaxLen)}`);
  } else if (dialogClosed) {
    addSeg(1, 'dialog=closed');
  }

  // Priority 2: URL transition
  const urlCand = CAUSAL_NAVIGATE_ACTIONS.has(actLower)
    ? (stepMeta?.afterUrl ?? observed.url ?? after.url ?? result.url ?? finalObs.url ?? '')
    : (stepMeta?.afterUrl ?? stepMeta?.submittedUrl ?? stepMeta?.url ?? observed.url ?? after.url ?? result.url ?? finalObs.url ?? '');
  const compactUrl = compactCausalUrl(urlCand, segMaxLen);
  if (compactUrl) {
    addSeg(2, `url=${compactUrl}`);
  }

  // Priority 3: toast / banner / notification
  const toastRaw =
    stepMeta?.toast ??
    stepMeta?.notification ??
    stepMeta?.banner ??
    stepMeta?.alert ??
    stepMeta?.statusText ??
    observed.toast ??
    after.toast ??
    result.toast;
  const cleanToast = cleanCausalInline(toastRaw, segMaxLen);
  if (cleanToast) {
    addSeg(3, `toast=${formatQuotedCausal(cleanToast, segMaxLen)}`);
  }

  // Priority 4: saved file / artifact / download
  const extractFileCandidate = raw => {
    if (!raw) return '';
    if (typeof raw === 'string') return raw;
    if (typeof raw === 'object') {
      if (isSensitiveStepRecord(raw)) return '[redacted]';
      return raw.filename ?? raw.name ?? raw.path ?? raw.ref ?? '';
    }
    return '';
  };
  const fileCand =
    extractFileCandidate(stepMeta?.verifiedFile) ||
    extractFileCandidate(stepMeta?.savedFile) ||
    extractFileCandidate(stepMeta?.writtenFile) ||
    extractFileCandidate(stepMeta?.file) ||
    extractFileCandidate(stepMeta?.downloadedFile) ||
    extractFileCandidate(stepMeta?.savedArtifact) ||
    extractFileCandidate(stepMeta?.verifiedArtifact) ||
    extractFileCandidate(stepMeta?.artifact) ||
    extractFileCandidate(stepMeta?.download) ||
    '';
  const compactFile = compactCausalFile(fileCand, segMaxLen);
  if (compactFile) {
    addSeg(4, `file=${formatQuotedCausal(compactFile, segMaxLen)}`);
  }

  // Priority 5: confirmed / observed value
  const valCand =
    stepMeta?.confirmedValue ??
    stepMeta?.observedValue ??
    stepMeta?.afterValue ??
    after.value ??
    observed.value;
  if (valCand !== undefined && valCand !== null && String(valCand).trim() !== '') {
    const valStr = sensitive ? '[redacted]' : sanitizeMaybeUrlText(valCand, segMaxLen, { compact: true });
    if (valStr) addSeg(5, `value=${formatQuotedCausal(valStr, segMaxLen)}`);
  }

  // Priority 6: window / title change
  const winCand =
    stepMeta?.afterWindowTitle ??
    stepMeta?.windowTitle ??
    after.windowTitle ??
    stepMeta?.afterTitle ??
    stepMeta?.title ??
    finalObs.windowTitle ??
    result.windowTitle;
  const cleanWin = cleanCausalInline(winCand, segMaxLen);
  if (cleanWin) {
    addSeg(6, `win=${formatQuotedCausal(cleanWin, segMaxLen)}`);
  }

  // Explicit observedOutcome string
  const explicitObserved = typeof stepMeta?.observedOutcome === 'string' ? cleanCausalInline(stepMeta.observedOutcome, segMaxLen * 2) : '';
  if (explicitObserved) {
    addSeg(segments.length === 0 ? 1 : 7, explicitObserved);
  } else if (segments.length === 0) {
    const fallbackOutcome =
      (typeof stepMeta?.outcome === 'string' && stepMeta.outcome.trim()) ||
      (typeof stepMeta?.diffSummary === 'string' && stepMeta.diffSummary.trim()) ||
      (typeof v7.outcome === 'string' && v7.outcome.trim()) ||
      (stepMeta?.changed === false || stepMeta?.noChange === true ? 'no_change' : 'ok');
    addSeg(8, cleanCausalInline(fallbackOutcome, segMaxLen * 2) || 'ok');
  }

  return segments;
}

/**
 * Deterministic, zero-LLM 1-line causal narrative formatter (`<= 140` chars by default):
 * `<action> <target> -> <observedOutcome>` (e.g. `click "Apply" -> url=/saved, toast="Saved"`).
 * Designed for stride-6 compacted history entries so agents keep causal memory without token bloat.
 *
 * @param {object} stepMeta
 * @param {{ maxChars?: number }} [options]
 * @returns {string}
 */
export function formatCausalBehaviorLine(stepMeta, { maxChars = CAUSAL_BEHAVIOR_MAX_CHARS } = {}) {
  const cap = Number.isFinite(Number(maxChars)) && Number(maxChars) >= 16
    ? Math.floor(Number(maxChars))
    : CAUSAL_BEHAVIOR_MAX_CHARS;
  const meta = stepMeta && typeof stepMeta === 'object' ? stepMeta : {};
  const action = normalizeCausalAction(meta);
  if (isSensitiveStepRecord(meta)) {
    return clipText(`${action} -> [redacted]`, cap);
  }

  const build = (targetLen, segLen, maxSegments = Infinity) => {
    const target = formatCausalTarget(action, meta, targetLen);
    const lhs = target ? `${action} ${target}` : action;
    const segs = extractCausalOutcomeSegments(action, meta, segLen);
    let chosen = segs;
    if (segs.length > maxSegments) {
      const sorted = segs
        .map((s, idx) => ({ ...s, idx }))
        .sort((a, b) => (a.priority - b.priority) || (a.idx - b.idx))
        .slice(0, maxSegments)
        .sort((a, b) => a.idx - b.idx);
      chosen = sorted;
    }
    const rhs = chosen.map(s => s.text).join(', ') || 'ok';
    return `${lhs} -> ${rhs}`;
  };

  let out = build(42, 42);
  if (out.length <= cap) return out;
  out = build(30, 28);
  if (out.length <= cap) return out;
  out = build(22, 20);
  if (out.length <= cap) return out;
  for (let keep = 3; keep >= 1; keep--) {
    out = build(20, 18, keep);
    if (out.length <= cap) return out;
    out = build(14, 14, keep);
    if (out.length <= cap) return out;
  }
  return clipText(out, cap);
}

export function sortObjectKeysDeep(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  if (Array.isArray(value)) {
    seen.add(value);
    return value.map((item) => sortObjectKeysDeep(item, seen));
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  seen.add(value);
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    sorted[key] = sortObjectKeysDeep(value[key], seen);
  }
  return sorted;
}

export function serializeWorkingAnchorDeterministic(anchor) {
  if (anchor === null || anchor === undefined) return 'null';
  return JSON.stringify(sortObjectKeysDeep(anchor));
}

function normalizeWorkingAnchorState(anchor) {
  if (!anchor || typeof anchor !== 'object') {
    return {
      confirmedSlots: [],
      lastAction: '',
      lastOutcome: '',
      recentCausal: [],
      stepCount: 0,
      unsettledRisk: [],
    };
  }
  return {
    confirmedSlots: Array.isArray(anchor.confirmedSlots) ? anchor.confirmedSlots.map(s => ({ ...s })) : [],
    lastAction: typeof anchor.lastAction === 'string' ? anchor.lastAction : '',
    lastOutcome: typeof anchor.lastOutcome === 'string' ? anchor.lastOutcome : '',
    recentCausal: Array.isArray(anchor.recentCausal) ? [...anchor.recentCausal] : [],
    stepCount: Number.isSafeInteger(anchor.stepCount) && anchor.stepCount >= 0 ? anchor.stepCount : 0,
    unsettledRisk: Array.isArray(anchor.unsettledRisk) ? anchor.unsettledRisk.map(r => ({ ...r })) : [],
  };
}

function normalizeRiskBaseName(raw) {
  return compactCausalFile(raw, 80).toLowerCase();
}

/**
 * Pure, deterministic state transition for the Working Anchor ledger.
 * Tracks `confirmedSlots` (verified written files, submitted URLs, confirmed form values,
 * saved artifacts) and `unsettledRisk` (unconfirmed writes, open modals, pending Save As,
 * pending downloads) so agents never stop prematurely on unsettled state and never repeat
 * already-confirmed work. Does not mutate the input `anchor`.
 *
 * @param {object | null | undefined} anchor
 * @param {object} stepRecord
 */
export function updateWorkingAnchor(anchor, stepRecord) {
  const next = normalizeWorkingAnchorState(anchor);
  if (!stepRecord || typeof stepRecord !== 'object') {
    return sortObjectKeysDeep(next);
  }

  const stepNum = next.stepCount + 1;
  next.stepCount = stepNum;
  const action = normalizeCausalAction(stepRecord);
  const actLower = action.toLowerCase();
  const sensitive = isSensitiveStepRecord(stepRecord);
  const causalLine = formatCausalBehaviorLine(stepRecord);
  const arrowIdx = causalLine.indexOf(' -> ');
  next.lastAction = action;
  next.lastOutcome = arrowIdx >= 0 ? causalLine.slice(arrowIdx + 4) : '';
  if (causalLine) {
    next.recentCausal.push(causalLine);
    while (next.recentCausal.length > MAX_RECENT_CAUSAL) next.recentCausal.shift();
  }

  const upsertSlot = slot => {
    if (!slot || !slot.key) return;
    const idx = next.confirmedSlots.findIndex(item => item.key === slot.key);
    if (idx >= 0) next.confirmedSlots.splice(idx, 1);
    next.confirmedSlots.push(slot);
    while (next.confirmedSlots.length > MAX_CONFIRMED_SLOTS) next.confirmedSlots.shift();
  };

  const upsertRisk = risk => {
    if (!risk || !risk.key) return;
    const idx = next.unsettledRisk.findIndex(item => item.key === risk.key);
    if (idx >= 0) next.unsettledRisk.splice(idx, 1);
    next.unsettledRisk.push(risk);
    while (next.unsettledRisk.length > MAX_UNSETTLED_RISKS) next.unsettledRisk.shift();
  };

  const outcomeValues = [
    stepRecord.v7?.outcome,
    stepRecord.result?.v7?.outcome,
    stepRecord.outcome,
    stepRecord.verification,
    stepRecord.result?.verification,
  ]
    .map(v => (typeof v === 'string' ? v.trim().toLowerCase() : ''))
    .filter(Boolean);
  const hasUnconfirmedOrFailedOutcome = outcomeValues.some(o => UNCONFIRMED_OR_FAILED_OUTCOMES.has(o));
  const isFailedOrBlocked = Boolean(
    stepRecord.ok === false ||
    stepRecord.isError === true ||
    stepRecord.result?.ok === false ||
    stepRecord.result?.isError === true ||
    stepRecord.blockedCode ||
    stepRecord.result?.blockedCode ||
    stepRecord.v7?.blockedCode ||
    stepRecord.result?.v7?.blockedCode ||
    hasUnconfirmedOrFailedOutcome,
  );
  const canConfirm = !isFailedOrBlocked
    && stepRecord.confirmed !== false
    && stepRecord.verified !== false
    && stepRecord.result?.confirmed !== false
    && stepRecord.result?.verified !== false;

  const settleRisks = predicate => {
    if (!canConfirm) return;
    next.unsettledRisk = next.unsettledRisk.filter(risk => !predicate(risk));
  };

  // Explicit risk settlement hints (strictly blocked on unconfirmed/pending/blocked/failed steps)
  if (canConfirm && Array.isArray(stepRecord.settleRisks)) {
    const settleSet = new Set(stepRecord.settleRisks.map(x => String(x ?? '').trim().toLowerCase()).filter(Boolean));
    if (settleSet.size > 0) {
      settleRisks(r => settleSet.has(r.key.toLowerCase()) || settleSet.has(r.kind.toLowerCase()) || settleSet.has(r.label.toLowerCase()));
    }
  }

  // 1. Confirmed slots: verified written files
  const confirmedFileInputs = [];
  for (const field of ['verifiedFile', 'writtenFile', 'savedFile']) {
    if (stepRecord[field]) confirmedFileInputs.push(stepRecord[field]);
  }
  if (stepRecord.fileVerified === true && stepRecord.file) {
    confirmedFileInputs.push(stepRecord.file);
  }
  if (Array.isArray(stepRecord.verifiedFiles)) {
    for (const f of stepRecord.verifiedFiles) if (f) confirmedFileInputs.push(f);
  }
  if (canConfirm && confirmedFileInputs.length > 0) {
    for (const rawFile of confirmedFileInputs) {
      const fileSensitive = sensitive || (typeof rawFile === 'object' && isSensitiveStepRecord(rawFile));
      const pathStr = cleanCausalInline(typeof rawFile === 'string' ? rawFile : (rawFile.path ?? rawFile.file ?? rawFile.filename ?? rawFile.name ?? ''), 200);
      if (!pathStr) continue;
      const label = fileSensitive ? '[redacted]' : compactCausalFile(pathStr, 48);
      const value = fileSensitive ? '[redacted]' : pathStr;
      const normKey = fileSensitive ? 'file:redacted' : `file:${pathStr.replace(/\\/g, '/').toLowerCase()}`;
      upsertSlot({ kind: 'file', key: normKey, value, label, ...(fileSensitive ? { sensitive: true } : {}), step: stepNum });
      const baseLower = compactCausalFile(pathStr, 48).toLowerCase();
      settleRisks(r => {
        if (r.kind === 'pending_save_as') return true;
        if (r.kind === 'unconfirmed_write') {
          const rBase = normalizeRiskBaseName(r.label);
          return rBase === baseLower || GENERIC_WRITE_LABELS.has(r.label.toLowerCase());
        }
        return false;
      });
    }
  }
  if (canConfirm && (stepRecord.saved === true || stepRecord.dirty === false || stepRecord.unsaved === false)) {
    settleRisks(r => r.kind === 'unconfirmed_write' || r.kind === 'pending_save_as');
  }

  // 2. Confirmed slots: submitted URLs (always strip credentials, query, and hash; redact completely if sensitive)
  const submittedUrls = [];
  if (stepRecord.submittedUrl) submittedUrls.push(stepRecord.submittedUrl);
  if ((stepRecord.submitted === true || stepRecord.isSubmit === true) && (stepRecord.afterUrl || stepRecord.url || stepRecord.result?.url)) {
    submittedUrls.push(stepRecord.afterUrl || stepRecord.url || stepRecord.result?.url);
  }
  if (canConfirm && submittedUrls.length > 0) {
    for (const rawUrl of submittedUrls) {
      if (sensitive) {
        if (!cleanCausalInline(rawUrl, 512)) continue;
        upsertSlot({
          kind: 'url',
          key: 'url:redacted',
          value: '[redacted]',
          label: '[redacted]',
          sensitive: true,
          step: stepNum,
        });
      } else {
        const urlStr = sanitizeAnchorUrl(rawUrl, { maxLen: 200 });
        if (!urlStr) continue;
        const label = compactCausalUrl(urlStr, 48);
        if (!label) continue;
        upsertSlot({
          kind: 'url',
          key: `url:${urlStr.toLowerCase()}`,
          value: urlStr,
          label,
          step: stepNum,
        });
      }
      const targetName = cleanCausalInline(stepRecord.target ?? stepRecord.field ?? '', 64).toLowerCase();
      settleRisks(r => r.kind === 'unconfirmed_write' && (GENERIC_WRITE_LABELS.has(r.label.toLowerCase()) || (targetName && r.label.toLowerCase() === targetName)));
    }
  }

  // 3. Confirmed slots: confirmed form values
  const formEntries = [];
  if (stepRecord.confirmedFormValue && typeof stepRecord.confirmedFormValue === 'object') {
    formEntries.push(stepRecord.confirmedFormValue);
  }
  if (Array.isArray(stepRecord.formValues)) {
    for (const entry of stepRecord.formValues) if (entry && typeof entry === 'object') formEntries.push(entry);
  } else if (stepRecord.formValues && typeof stepRecord.formValues === 'object') {
    for (const [field, value] of Object.entries(stepRecord.formValues)) {
      formEntries.push({ field, value });
    }
  }
  const implicitFormConfirmed = Boolean(
    canConfirm &&
    ANCHOR_WRITE_ACTIONS.has(actLower) &&
    (stepRecord.confirmed === true || stepRecord.verified === true || stepRecord.v7?.outcome === 'confirmed') &&
    (stepRecord.field || stepRecord.target || stepRecord.targetName || stepRecord.args?.name) &&
    (stepRecord.confirmedValue !== undefined || stepRecord.value !== undefined || stepRecord.text !== undefined || stepRecord.args?.value !== undefined || stepRecord.args?.text !== undefined),
  );
  if (implicitFormConfirmed) {
    formEntries.push({
      field: stepRecord.field ?? stepRecord.target ?? stepRecord.targetName ?? stepRecord.args?.name,
      value: stepRecord.confirmedValue ?? stepRecord.value ?? stepRecord.text ?? stepRecord.args?.value ?? stepRecord.args?.text,
      isPassword: sensitive,
    });
  }
  if (canConfirm && formEntries.length > 0) {
    for (const entry of formEntries) {
      const entrySensitive = sensitive || isSensitiveStepRecord(entry);
      const rawValStr = String(entry.value ?? '').trim();
      let field = cleanCausalInline(entry.field ?? entry.name ?? entry.label ?? '', 48);
      if (entrySensitive && field && ((rawValStr && field.includes(rawValStr)) || /[?#@=]/.test(field))) {
        field = '[redacted]';
      }
      if (!field) continue;
      const rawValInline = cleanCausalInline(entry.value ?? '', 512);
      const val = entrySensitive
        ? '[redacted]'
        : sanitizeMaybeUrlText(rawValInline, 64, { compact: false });
      const safeKey = entrySensitive && field === '[redacted]' ? 'form:redacted' : `form:${foldText(field)}`;
      upsertSlot({
        kind: 'form_value',
        key: safeKey,
        field,
        value: val,
        label: `${field}=${val}`,
        ...(entrySensitive ? { sensitive: true } : {}),
        step: stepNum,
      });
      const fieldFold = foldText(field);
      settleRisks(r => r.kind === 'unconfirmed_write' && foldText(r.label) === fieldFold);
    }
  }

  // 4. Confirmed slots: saved artifacts / verified downloads
  const artifactInputs = [];
  for (const field of ['savedArtifact', 'verifiedArtifact']) {
    if (stepRecord[field]) artifactInputs.push(stepRecord[field]);
  }
  if (Array.isArray(stepRecord.verifiedArtifacts)) {
    for (const a of stepRecord.verifiedArtifacts) if (a) artifactInputs.push(a);
  }
  if (stepRecord.artifact && (stepRecord.artifact.verified !== false && canConfirm)) {
    artifactInputs.push(stepRecord.artifact);
  }
  if ((stepRecord.downloadVerified === true || stepRecord.download?.verified === true) && (stepRecord.download || stepRecord.downloadedFile || stepRecord.file)) {
    artifactInputs.push(stepRecord.download || stepRecord.downloadedFile || stepRecord.file);
  }
  if (canConfirm && artifactInputs.length > 0) {
    for (const rawArt of artifactInputs) {
      const artSensitive = sensitive || (typeof rawArt === 'object' && isSensitiveStepRecord(rawArt));
      const ref = typeof rawArt === 'string'
        ? cleanCausalInline(rawArt, 160)
        : cleanCausalInline(rawArt.ref ?? rawArt.artifactRef ?? rawArt.id ?? rawArt.path ?? rawArt.filename ?? rawArt.name ?? '', 160);
      const rawLabel = typeof rawArt === 'string'
        ? compactCausalFile(rawArt, 48)
        : compactCausalFile(rawArt.filename ?? rawArt.name ?? rawArt.label ?? rawArt.path ?? ref, 48);
      if (!ref && !rawLabel) continue;
      const value = artSensitive ? '[redacted]' : (ref || rawLabel);
      const label = artSensitive ? '[redacted]' : (rawLabel || ref);
      const key = artSensitive ? 'artifact:redacted' : `artifact:${(ref || rawLabel).toLowerCase()}`;
      upsertSlot({ kind: 'artifact', key, value, label, ...(artSensitive ? { sensitive: true } : {}), step: stepNum });
      const baseLower = (rawLabel || '').toLowerCase();
      settleRisks(r => r.kind === 'pending_download' && (!baseLower || normalizeRiskBaseName(r.label) === baseLower || r.label.toLowerCase() === 'download'));
    }
  }
  if (canConfirm && (stepRecord.downloadVerified === true || stepRecord.downloadCompleted === true || stepRecord.download?.verified === true)) {
    const dlName = normalizeRiskBaseName(stepRecord.download?.filename ?? stepRecord.download?.path ?? stepRecord.downloadedFile ?? '');
    settleRisks(r => r.kind === 'pending_download' && (!dlName || normalizeRiskBaseName(r.label) === dlName || r.label.toLowerCase() === 'download'));
  }

  // Explicit confirmedSlots array passthrough (strict sensitive redaction + URL sanitization)
  if (canConfirm && Array.isArray(stepRecord.confirmedSlots)) {
    for (const slot of stepRecord.confirmedSlots) {
      if (!slot || typeof slot !== 'object') continue;
      const kind = cleanCausalInline(slot.kind ?? 'artifact', 24) || 'artifact';
      const slotSensitive = sensitive || isSensitiveStepRecord(slot);
      if (slotSensitive) {
        const rawVal = String(slot.value ?? '').trim();
        const rawField = cleanCausalInline(slot.field ?? '', 48);
        const safeField = rawField && rawVal && !rawField.includes(rawVal) && !/[?#@=]/.test(rawField) ? rawField : '';
        const safeLabel = safeField ? `${safeField}=[redacted]` : '[redacted]';
        const safeKey = `${kind}:${safeField ? foldText(safeField) : 'redacted'}`;
        upsertSlot({
          kind,
          key: safeKey,
          value: '[redacted]',
          label: safeLabel,
          ...(safeField ? { field: safeField } : {}),
          sensitive: true,
          step: stepNum,
        });
        continue;
      }
      if (kind.toLowerCase() === 'url') {
        const rawUrl = slot.value ?? slot.label ?? '';
        const safeUrl = sanitizeAnchorUrl(rawUrl, { maxLen: 200 });
        if (!safeUrl) continue;
        const safeLabel = compactCausalUrl(safeUrl, 48) || safeUrl;
        upsertSlot({
          kind: 'url',
          key: `url:${safeUrl.toLowerCase()}`,
          value: safeUrl,
          label: safeLabel,
          step: stepNum,
        });
        continue;
      }
      const rawVal = cleanCausalInline(slot.value ?? slot.label ?? '', 512);
      const val = sanitizeMaybeUrlText(rawVal, 160, { compact: false });
      const rawLabel = cleanCausalInline(slot.label ?? slot.field ?? val, 512) || val;
      const label = sanitizeMaybeUrlText(rawLabel, 48, { compact: true }) || val;
      if (!val && !label) continue;
      const fallbackSlotKey = `${kind}:${(val || label).toLowerCase()}`;
      const key = sanitizeAnchorKey(slot.key ?? fallbackSlotKey, fallbackSlotKey, 180);
      const safeField = slot.field ? sanitizeMaybeUrlText(slot.field, 48, { compact: true }) : '';
      upsertSlot({ kind, key, value: val, label, ...(safeField ? { field: safeField } : {}), step: stepNum });
    }
  }

  // 5. Settle modals / Save As dialogs when explicitly closed (strictly gated by canConfirm)
  if (canConfirm && stepRecord.saveAsCompleted === true) {
    settleRisks(r => r.kind === 'pending_save_as');
  }
  if (canConfirm && (stepRecord.dialogClosed === true || stepRecord.modalClosed === true || stepRecord.osDialogClosed === true)) {
    const closedName = extractDialogLabel(stepRecord.closedModal ?? stepRecord.closedDialog ?? stepRecord.modal ?? stepRecord.dialog ?? stepRecord.osDialog).toLowerCase();
    settleRisks(r => {
      if (r.kind !== 'open_modal' && r.kind !== 'pending_save_as') return false;
      return !closedName || r.label.toLowerCase() === closedName;
    });
  }

  // 6. Unsettled risks: open modals & pending Save As
  const modalClosedNow = Boolean(stepRecord.dialogClosed === true || stepRecord.modalClosed === true || stepRecord.osDialogClosed === true);
  if (stepRecord.pendingSaveAs) {
    const pendingSaveSensitive = sensitive || (typeof stepRecord.pendingSaveAs === 'object' && isSensitiveStepRecord(stepRecord.pendingSaveAs));
    const label = pendingSaveSensitive
      ? '[redacted]'
      : (typeof stepRecord.pendingSaveAs === 'string'
        ? cleanCausalInline(stepRecord.pendingSaveAs, 48)
        : (extractDialogLabel(stepRecord.pendingSaveAs) || 'Save As'));
    upsertRisk({
      kind: 'pending_save_as',
      key: pendingSaveSensitive ? 'save_as:[redacted]' : `save_as:${label.toLowerCase()}`,
      label,
      ...(pendingSaveSensitive ? { sensitive: true } : {}),
      step: stepNum,
    });
  }
  if (!modalClosedNow) {
    const modalRaw = stepRecord.openModal ?? stepRecord.modal ?? stepRecord.osDialog ?? stepRecord.dialog ?? stepRecord.nativeDialog;
    const modalLabel = extractDialogLabel(modalRaw);
    if (modalLabel) {
      const modalSensitive = sensitive || (Boolean(modalRaw) && typeof modalRaw === 'object' && isSensitiveStepRecord(modalRaw));
      const safeModalLabel = modalSensitive ? '[redacted]' : modalLabel;
      if (SAVE_AS_DIALOG_RE.test(modalLabel)) {
        upsertRisk({
          kind: 'pending_save_as',
          key: modalSensitive ? 'save_as:[redacted]' : `save_as:${safeModalLabel.toLowerCase()}`,
          label: safeModalLabel,
          ...(modalSensitive ? { sensitive: true } : {}),
          step: stepNum,
        });
      } else {
        upsertRisk({
          kind: 'open_modal',
          key: modalSensitive ? 'modal:[redacted]' : `modal:${safeModalLabel.toLowerCase()}`,
          label: safeModalLabel,
          ...(modalSensitive ? { sensitive: true } : {}),
          step: stepNum,
        });
      }
    }
  }

  // 7. Unsettled risks: pending downloads
  if (stepRecord.pendingDownload) {
    const dlLabel = sensitive
      ? '[redacted]'
      : (typeof stepRecord.pendingDownload === 'string'
        ? compactCausalFile(stepRecord.pendingDownload, 48)
        : compactCausalFile(stepRecord.pendingDownload.filename ?? stepRecord.pendingDownload.name ?? stepRecord.pendingDownload.path ?? 'download', 48));
    upsertRisk({ kind: 'pending_download', key: `download:${(dlLabel || 'download').toLowerCase()}`, label: dlLabel || 'download', step: stepNum });
  } else if (
    stepRecord.download &&
    typeof stepRecord.download === 'object' &&
    (stepRecord.download.verified === false || stepRecord.download.state === 'in_progress' || stepRecord.download.state === 'pending')
  ) {
    const dlLabel = sensitive
      ? '[redacted]'
      : compactCausalFile(stepRecord.download.filename ?? stepRecord.download.name ?? stepRecord.download.path ?? 'download', 48);
    upsertRisk({ kind: 'pending_download', key: `download:${(dlLabel || 'download').toLowerCase()}`, label: dlLabel || 'download', step: stepNum });
  }

  // 8. Unsettled risks: unconfirmed writes
  const hasExplicitUnconfirmed = Boolean(stepRecord.unconfirmedWrite || stepRecord.dirty === true || stepRecord.unsaved === true || stepRecord.needsSave === true);
  const hasImplicitUnconfirmedWrite = ANCHOR_WRITE_ACTIONS.has(actLower) && !canConfirm;
  if (hasExplicitUnconfirmed || hasImplicitUnconfirmedWrite) {
    const rawWriteLabel =
      (typeof stepRecord.unconfirmedWrite === 'string' ? stepRecord.unconfirmedWrite : (stepRecord.unconfirmedWrite?.label ?? stepRecord.unconfirmedWrite?.target ?? stepRecord.unconfirmedWrite?.file ?? '')) ||
      stepRecord.target ||
      stepRecord.field ||
      stepRecord.file ||
      stepRecord.args?.name ||
      'write';
    const rawWriteInline = cleanCausalInline(rawWriteLabel, 512) || 'write';
    const writeLabel = sensitive ? '[redacted]' : (sanitizeMaybeUrlText(rawWriteInline, 48, { compact: true }) || 'write');
    upsertRisk({ kind: 'unconfirmed_write', key: `write:${writeLabel.toLowerCase()}`, label: writeLabel, ...(sensitive ? { sensitive: true } : {}), step: stepNum });
  }

  // Explicit unsettledRisk array passthrough
  if (Array.isArray(stepRecord.unsettledRisk)) {
    for (const r of stepRecord.unsettledRisk) {
      if (!r || typeof r !== 'object') continue;
      const kind = cleanCausalInline(r.kind ?? 'unconfirmed_write', 32) || 'unconfirmed_write';
      const riskSensitive = sensitive || isSensitiveStepRecord(r);
      const rawRiskLabel = cleanCausalInline(r.label ?? r.target ?? kind, 512) || kind;
      const label = riskSensitive ? '[redacted]' : (sanitizeMaybeUrlText(rawRiskLabel, 48, { compact: true }) || kind);
      const fallbackRiskKey = `${kind}:${label.toLowerCase()}`;
      const key = riskSensitive
        ? `${kind}:redacted`
        : sanitizeAnchorKey(r.key ?? fallbackRiskKey, fallbackRiskKey, 120);
      upsertRisk({ kind, key, label, ...(riskSensitive ? { sensitive: true } : {}), step: stepNum });
    }
  }

  return sortObjectKeysDeep(next);
}

function formatAnchorSlotToken(slot, valLen = 28) {
  if (!slot || typeof slot !== 'object') return '';
  const slotSensitive = isSensitiveStepRecord(slot);
  if (slotSensitive) {
    const field = cleanCausalInline(slot.field ?? '', Math.min(20, valLen));
    if (slot.kind === 'form_value') {
      return `form:${field || '[redacted]'}="[redacted]"`;
    }
    return `${cleanCausalInline(slot.kind || 'slot', 16)}:${field ? `${field}=[redacted]` : '[redacted]'}`;
  }
  if (slot.kind === 'file') {
    return `file:${cleanCausalInline(slot.label || compactCausalFile(slot.value, valLen), valLen)}`;
  }
  if (slot.kind === 'url') {
    const safeUrl = compactCausalUrl(slot.value || slot.label, valLen) || cleanCausalInline(slot.label, valLen);
    return `url:${safeUrl}`;
  }
  if (slot.kind === 'form_value') {
    const field = cleanCausalInline(slot.field || slot.label || 'field', Math.min(20, valLen));
    const val = cleanCausalInline(slot.value ?? '', valLen);
    return `form:${field}=${formatQuotedCausal(val, valLen)}`;
  }
  if (slot.kind === 'artifact') {
    return `artifact:${cleanCausalInline(slot.label || slot.value, valLen)}`;
  }
  return `${cleanCausalInline(slot.kind, 16)}:${cleanCausalInline(slot.label || slot.value, valLen)}`;
}

function formatAnchorRiskToken(risk, labelLen = 28) {
  if (!risk || typeof risk !== 'object') return '';
  const kind = cleanCausalInline(risk.kind || 'risk', 24);
  if (isSensitiveStepRecord(risk)) {
    return `${kind}:"[redacted]"`;
  }
  const rawLabel = cleanCausalInline(risk.label || kind, 256);
  const label = (URL_SCHEME_PREFIX_RE.test(rawLabel) || rawLabel.startsWith('//'))
    ? (compactCausalUrl(rawLabel, labelLen) || kind)
    : clipText(rawLabel, labelLen);
  return `${kind}:${formatQuotedCausal(label, labelLen)}`;
}

/**
 * Render a deterministic, strictly bounded single-line `[Working Anchor]` note
 * summarizing `confirmedSlots` (so the agent does not repeat finished work) and
 * `unsettledRisk` (prioritized under tight budgets so the agent never stops early
 * while writes, modals, Save As dialogs, or downloads remain unsettled).
 *
 * @param {object} anchor
 * @param {{ maxChars?: number }} [options]
 * @returns {string}
 */
export function formatWorkingAnchorNote(anchor, { maxChars = WORKING_ANCHOR_MAX_CHARS } = {}) {
  if (!anchor || typeof anchor !== 'object') return '';
  const cap = Number.isFinite(Number(maxChars)) && Number(maxChars) >= 48
    ? Math.floor(Number(maxChars))
    : WORKING_ANCHOR_MAX_CHARS;
  const confirmed = Array.isArray(anchor.confirmedSlots) ? anchor.confirmedSlots : [];
  const unsettled = Array.isArray(anchor.unsettledRisk) ? anchor.unsettledRisk : [];
  if (confirmed.length === 0 && unsettled.length === 0) return '';

  const steps = Number.isSafeInteger(anchor.stepCount) && anchor.stepCount >= 0 ? anchor.stepCount : 0;

  const assemble = ({ maxConfirmed, maxUnsettled, tokenLen, includeGuardCue }) => {
    const parts = ['[Working Anchor]'];
    if (steps > 0) parts.push(`steps=${steps}`);
    if (confirmed.length > 0 && maxConfirmed > 0) {
      const slice = confirmed.slice(-maxConfirmed);
      const hidden = confirmed.length - slice.length;
      const tokens = slice.map(s => formatAnchorSlotToken(s, tokenLen)).filter(Boolean);
      if (hidden > 0) tokens.unshift(`+${hidden}`);
      parts.push(`confirmed=[${tokens.join(', ')}]`);
    } else if (confirmed.length > 0) {
      parts.push(`confirmed=${confirmed.length}`);
    } else {
      parts.push('confirmed=none');
    }
    if (unsettled.length > 0) {
      const slice = unsettled.slice(-maxUnsettled);
      const hidden = unsettled.length - slice.length;
      const tokens = slice.map(r => formatAnchorRiskToken(r, tokenLen)).filter(Boolean);
      if (hidden > 0) tokens.push(`+${hidden}`);
      parts.push(`unsettled=[${tokens.join(', ')}]`);
      if (includeGuardCue) parts.push('(settle before stopping)');
    } else {
      parts.push('unsettled=none');
    }
    return parts.join(' ');
  };

  // Prioritize preserving ALL unsettled risks while gracefully trimming older confirmed slots.
  const schedules = [
    { maxConfirmed: 6, maxUnsettled: 6, tokenLen: 48, includeGuardCue: true },
    { maxConfirmed: 6, maxUnsettled: 6, tokenLen: 32, includeGuardCue: true },
    { maxConfirmed: 4, maxUnsettled: 6, tokenLen: 24, includeGuardCue: true },
    { maxConfirmed: 2, maxUnsettled: 5, tokenLen: 18, includeGuardCue: true },
    { maxConfirmed: 1, maxUnsettled: 4, tokenLen: 16, includeGuardCue: true },
    { maxConfirmed: 0, maxUnsettled: 4, tokenLen: 14, includeGuardCue: true },
    { maxConfirmed: 0, maxUnsettled: 3, tokenLen: 12, includeGuardCue: false },
  ];
  let out = '';
  for (const cfg of schedules) {
    out = assemble(cfg);
    if (out.length <= cap) return out;
  }
  return clipText(out, cap);
}

// ============================================================================
// RoleKV 3-Tier Observation Classification & Evidence Compacted Digest (I5-R3 M3)
// ============================================================================

export const TIER_EVIDENCE = 'TIER_EVIDENCE';
export const TIER_EPHEMERAL_NAV = 'TIER_EPHEMERAL_NAV';
export const TIER_ACTION_TRACE = 'TIER_ACTION_TRACE';
export const OBSERVATION_ROLE_TIERS = Object.freeze({
  EVIDENCE: TIER_EVIDENCE,
  EPHEMERAL_NAV: TIER_EPHEMERAL_NAV,
  ACTION_TRACE: TIER_ACTION_TRACE,
});
export const EVIDENCE_DIGEST_MAX_CHARS = 560;

const ROLEKV_ACTION_TRACE_TOOLS = new Set([
  'click',
  'set_value',
  'type_text',
  'keypress',
  'scroll',
  'invoke',
  'batch',
]);
const EVIDENCE_REF_RE = /\$(?:artifact|snippet):[A-Za-z0-9_.:-]+/g;
const EVIDENCE_OPAQUE_URL_INLINE_RE = /\b(data|javascript|vbscript|mailto|file|blob|ftp|ftps):[^\s"'<>)\]]+/gi;
const EVIDENCE_REL_URL_QUERY_RE = /(^|[\s"'(\[:=])((?:\.{0,2}\/)[^\s"'<>)\]?#]*)[?#][^\s"'<>)\]]*/g;
const EVIDENCE_NUMERIC_FACT_RE = /(?:\d[\d,._:/%-]*|[¥$€£]\s*\d)/;
const EVIDENCE_KV_LINE_RE = /^[^:：=|]{1,42}[:：=]\s*\S+/;

function hasEvidenceRefInRawContent(rawContent) {
  if (typeof rawContent === 'string') {
    EVIDENCE_REF_RE.lastIndex = 0;
    return EVIDENCE_REF_RE.test(rawContent);
  }
  if (Array.isArray(rawContent)) {
    for (const part of rawContent) {
      if (typeof part === 'string') {
        EVIDENCE_REF_RE.lastIndex = 0;
        if (EVIDENCE_REF_RE.test(part)) return true;
      } else if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
        EVIDENCE_REF_RE.lastIndex = 0;
        if (EVIDENCE_REF_RE.test(part.text)) return true;
      }
    }
  }
  return false;
}

function collectEvidenceRefs(value, out, seen = new WeakSet(), depth = 0) {
  if (depth > 5 || out.size >= 8 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    EVIDENCE_REF_RE.lastIndex = 0;
    let m;
    while ((m = EVIDENCE_REF_RE.exec(value)) !== null) {
      out.add(m[0]);
      if (out.size >= 8) break;
    }
    return;
  }
  if (typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length && out.size < 8; i++) {
      collectEvidenceRefs(value[i], out, seen, depth + 1);
    }
    return;
  }
  for (const key of Object.keys(value).sort()) {
    if (out.size >= 8) break;
    collectEvidenceRefs(value[key], out, seen, depth + 1);
  }
}

function isSensitiveEvidenceStep(parsed, callArgs) {
  if (parsed && typeof parsed === 'object') {
    if (
      parsed.sensitive === true ||
      parsed.isPassword === true ||
      parsed.privacyCurtain === true ||
      parsed.redacted === true ||
      parsed.target?.sensitive === true ||
      parsed.target?.isPassword === true ||
      parsed.element?.sensitive === true ||
      parsed.element?.isPassword === true ||
      parsed.v7?.sensitive === true ||
      parsed.v7?.isPassword === true ||
      parsed.meta?.sensitive === true ||
      parsed.meta?.isPassword === true ||
      parsed.meta?.privacyCurtain === true
    ) {
      return true;
    }
    const kind = String(parsed.inputType ?? parsed.controlType ?? parsed.role ?? parsed.target?.inputType ?? parsed.element?.inputType ?? '').trim().toLowerCase();
    if (kind === 'password') return true;
  }
  if (callArgs && typeof callArgs === 'object') {
    if (callArgs.sensitive === true || callArgs.isPassword === true) return true;
    const argKind = String(callArgs.inputType ?? callArgs.controlType ?? '').trim().toLowerCase();
    if (argKind === 'password') return true;
  }
  return false;
}

function sanitizeEvidenceText(raw, maxLen = 220) {
  if (raw === null || raw === undefined) return '';
  let text = String(raw)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  text = text.replace(EVIDENCE_OPAQUE_URL_INLINE_RE, (_m, scheme) => `[redacted-url:${String(scheme).toLowerCase()}]`);
  text = text.replace(INLINE_URL_REPLACE_RE, (_m, pfx, urlPart) => {
    const safe = sanitizeAnchorUrl(urlPart, { maxLen: 96 });
    return `${pfx}${safe || '[redacted-url]'}`;
  });
  text = text.replace(EVIDENCE_REL_URL_QUERY_RE, '$1$2');
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length <= maxLen ? text : clipText(text, maxLen);
}

/**
 * Deterministic 3-tier RoleKV observation classifier:
 * - `TIER_EVIDENCE`: content-mode snapshots, `contentMarkdown`, `structuredExcerpt`,
 *   non-empty `ocr.lines`, `find` with matches, `downloads`, `$artifact:`/`$snippet:`
 *   refs, `validationErrors`, or `isError === true`.
 * - `TIER_ACTION_TRACE`: inline action outlines (`click`, `set_value`, `type_text`,
 *   `keypress`, `scroll`, `invoke`, `batch`).
 * - `TIER_EPHEMERAL_NAV`: standard `control` `accessibility_tree`/`snapshot`,
 *   `list_windows`, `screenshot`, and host temp `read_image` screenshots.
 *
 * @param {object} slot
 * @returns {'TIER_EVIDENCE' | 'TIER_EPHEMERAL_NAV' | 'TIER_ACTION_TRACE'}
 */
export function classifyObservationRole(slot) {
  if (!slot || typeof slot !== 'object') return TIER_EPHEMERAL_NAV;
  if (slot.hostReadImage === true) return TIER_EPHEMERAL_NAV;
  const parsed = slot.parsed && typeof slot.parsed === 'object' ? slot.parsed : null;
  const callArgs = slot.callArgs && typeof slot.callArgs === 'object' ? slot.callArgs : null;
  const rawTool = String(slot.tool ?? slot.action ?? parsed?.action ?? '').trim().toLowerCase()
    .replace(CAUSAL_TOOL_PREFIX_RE, '');

  if (slot.isError === true || parsed?.isError === true) return TIER_EVIDENCE;

  const obs = (parsed?.finalObservation && typeof parsed.finalObservation === 'object')
    ? parsed.finalObservation
    : ((parsed?.observation && typeof parsed.observation === 'object') ? parsed.observation : null);

  if (
    callArgs?.viewMode === 'content' ||
    parsed?.viewMode === 'content' ||
    parsed?.meta?.viewMode === 'content' ||
    obs?.viewMode === 'content'
  ) {
    return TIER_EVIDENCE;
  }

  const contentMd = parsed?.contentMarkdown ?? parsed?.meta?.contentMarkdown ?? obs?.contentMarkdown;
  if (typeof contentMd === 'string' && contentMd.trim().length > 0) return TIER_EVIDENCE;

  const excerpt = parsed?.structuredExcerpt ?? parsed?.meta?.structuredExcerpt ?? obs?.structuredExcerpt;
  if (excerpt !== undefined && excerpt !== null) {
    if (typeof excerpt === 'string' && excerpt.trim().length > 0) return TIER_EVIDENCE;
    if (Array.isArray(excerpt) && excerpt.length > 0) return TIER_EVIDENCE;
    if (typeof excerpt === 'object' && Object.keys(excerpt).length > 0) return TIER_EVIDENCE;
  }

  if (Array.isArray(parsed?.ocr?.lines) && parsed.ocr.lines.length > 0) return TIER_EVIDENCE;
  if ((rawTool === 'ocr' || parsed?.action === 'ocr') && Array.isArray(parsed?.lines) && parsed.lines.length > 0) {
    return TIER_EVIDENCE;
  }

  if (rawTool === 'find' || rawTool === 'locate' || parsed?.action === 'find') {
    const hasMatches = Boolean(
      (Array.isArray(parsed?.matches) && parsed.matches.length > 0) ||
      (Array.isArray(parsed?.elements) && parsed.elements.length > 0) ||
      (Number.isFinite(Number(parsed?.matchCount)) && Number(parsed.matchCount) > 0),
    );
    if (hasMatches) return TIER_EVIDENCE;
  }

  if (
    (Array.isArray(parsed?.downloads) && parsed.downloads.length > 0) ||
    (parsed?.download && typeof parsed.download === 'object') ||
    (typeof parsed?.downloadedFile === 'string' && parsed.downloadedFile.trim().length > 0)
  ) {
    return TIER_EVIDENCE;
  }

  if (
    (Array.isArray(parsed?.validationErrors) && parsed.validationErrors.length > 0) ||
    (parsed?.validationErrors && typeof parsed.validationErrors === 'object' && !Array.isArray(parsed.validationErrors) && Object.keys(parsed.validationErrors).length > 0)
  ) {
    return TIER_EVIDENCE;
  }

  if (
    parsed?.registeredArtifact ||
    parsed?.reverifiedArtifact ||
    parsed?.artifact ||
    parsed?.artifactRef ||
    parsed?.snippetRef ||
    (Array.isArray(parsed?.artifacts) && parsed.artifacts.length > 0) ||
    (Array.isArray(parsed?.snippets) && parsed.snippets.length > 0) ||
    hasEvidenceRefInRawContent(slot.rawContent)
  ) {
    return TIER_EVIDENCE;
  }
  if (parsed) {
    const refs = new Set();
    collectEvidenceRefs(parsed, refs);
    if (refs.size > 0) return TIER_EVIDENCE;
  }

  if (ROLEKV_ACTION_TRACE_TOOLS.has(rawTool)) return TIER_ACTION_TRACE;
  return TIER_EPHEMERAL_NAV;
}

function flattenStructuredExcerptLines(excerpt, out, depth = 0, seen = new WeakSet()) {
  if (depth > 4 || out.length >= 24 || excerpt === null || excerpt === undefined) return;
  if (typeof excerpt === 'string') {
    for (const rawLine of excerpt.split(/\r?\n/)) {
      const cleaned = sanitizeEvidenceText(rawLine, 160);
      if (cleaned) out.push(cleaned);
      if (out.length >= 24) break;
    }
    return;
  }
  if (typeof excerpt === 'number' || typeof excerpt === 'boolean') {
    out.push(String(excerpt));
    return;
  }
  if (typeof excerpt !== 'object' || seen.has(excerpt)) return;
  seen.add(excerpt);

  if (Array.isArray(excerpt)) {
    for (const item of excerpt) {
      if (out.length >= 24) break;
      if (Array.isArray(item)) {
        const row = item.map((c) => sanitizeEvidenceText(c, 48)).filter(Boolean).join(' | ');
        if (row) out.push(row);
      } else if (item && typeof item === 'object') {
        const parts = [];
        for (const k of Object.keys(item).sort()) {
          const v = item[k];
          if (v === null || v === undefined || typeof v === 'object') continue;
          const sv = sanitizeEvidenceText(v, 56);
          if (sv) parts.push(`${k}=${sv}`);
        }
        if (parts.length) out.push(parts.join(' '));
        else flattenStructuredExcerptLines(item, out, depth + 1, seen);
      } else {
        const sv = sanitizeEvidenceText(item, 120);
        if (sv) out.push(sv);
      }
    }
    return;
  }

  if (Array.isArray(excerpt.headers) && excerpt.headers.length) {
    const hdr = excerpt.headers.map((h) => sanitizeEvidenceText(h, 40)).filter(Boolean).join(' | ');
    if (hdr) out.push(`cols: ${hdr}`);
  }
  if (Array.isArray(excerpt.rows) && excerpt.rows.length) {
    flattenStructuredExcerptLines(excerpt.rows, out, depth + 1, seen);
  }
  const handledKeys = new Set(['headers', 'rows']);
  for (const key of Object.keys(excerpt).sort()) {
    if (out.length >= 24 || handledKeys.has(key)) continue;
    const val = excerpt[key];
    if (val === null || val === undefined) continue;
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      const sv = sanitizeEvidenceText(val, 140);
      if (sv) out.push(`${key}=${sv}`);
    } else if (Array.isArray(val)) {
      if (val.every((v) => v === null || v === undefined || typeof v !== 'object')) {
        const joined = val.map((v) => sanitizeEvidenceText(v, 48)).filter(Boolean).join(', ');
        if (joined) out.push(`${key}=[${joined}]`);
      } else {
        flattenStructuredExcerptLines(val, out, depth + 1, seen);
      }
    } else if (typeof val === 'object') {
      flattenStructuredExcerptLines(val, out, depth + 1, seen);
    }
  }
}

/**
 * Deterministic, zero-LLM evidence digest formatter (`<= 560` chars by default) for
 * RoleKV `TIER_EVIDENCE` slots folded beyond `keepEvidence`.
 * Preserves numeric facts, structured excerpts, OCR lines, find matches, downloads,
 * `$artifact:`/`$snippet:` refs, and validation errors while strictly redacting
 * sensitive/password steps and stripping URL credentials, `?query`, and `#hash`.
 *
 * @param {object} parsed
 * @param {number | object} [maxChars=560]
 * @param {object} [options]
 * @returns {string}
 */
export function formatEvidenceCompactedDigest(parsed, maxChars = EVIDENCE_DIGEST_MAX_CHARS, options = {}) {
  const opts = typeof maxChars === 'object' && maxChars !== null ? maxChars : (options && typeof options === 'object' ? options : {});
  const rawCap = typeof maxChars === 'number' ? maxChars : opts.maxChars;
  const cap = Math.max(48, Math.min(2000, Number.isFinite(Number(rawCap)) ? Math.floor(Number(rawCap)) : EVIDENCE_DIGEST_MAX_CHARS));
  const data = parsed && typeof parsed === 'object' ? parsed : {};
  const callArgs = opts.callArgs && typeof opts.callArgs === 'object' ? opts.callArgs : null;
  const rawTool = String(opts.tool ?? data.action ?? 'observation').trim().replace(CAUSAL_TOOL_PREFIX_RE, '') || 'observation';
  const toolShort = cleanCausalInline(rawTool, 32) || 'observation';
  const isErr = Boolean(opts.isError === true || data.isError === true || data.ok === false);
  const v7Outcome = typeof data.v7?.outcome === 'string' && data.v7.outcome.trim()
    ? cleanCausalInline(data.v7.outcome.trim().toLowerCase(), 24)
    : (typeof data.outcome === 'string' && data.outcome.trim()
      ? cleanCausalInline(data.outcome.trim().toLowerCase(), 24)
      : (isErr ? 'error' : 'confirmed'));

  if (isSensitiveEvidenceStep(data, callArgs)) {
    const redacted = `[compacted ${toolShort}] ${toolShort} [redacted] -> v7=${v7Outcome}`;
    return redacted.length <= cap ? redacted : redacted.slice(0, cap);
  }

  const obs = (data.finalObservation && typeof data.finalObservation === 'object')
    ? data.finalObservation
    : ((data.observation && typeof data.observation === 'object') ? data.observation : null);

  let cleanOrigin = '';
  for (const cand of [data.url, data.tab?.url, data.page?.url, obs?.url, obs?.tab?.url, obs?.page?.url, data.origin, data.tab?.origin, obs?.origin, obs?.tab?.origin, callArgs?.url]) {
    const safe = sanitizeAnchorUrl(cand, { maxLen: 96 });
    if (safe) {
      cleanOrigin = safe;
      break;
    }
  }
  const titleRaw = sanitizeEvidenceText(
    data.tab?.title ?? data.page?.title ?? data.windowObservation?.title ?? data.window?.title ?? data.windowTitle ?? data.title ?? obs?.tab?.title ?? obs?.title ?? '',
    44,
  );
  const errorCode = cleanCausalInline(data.errorCode ?? data.blockedCode ?? data.v7?.errorCode ?? (data.ok === false ? data.code : '') ?? '', 40);
  const outcomeToken = errorCode && isErr ? `v7=${v7Outcome}(${errorCode})` : `v7=${v7Outcome}`;

  const headerParts = [`[compacted ${toolShort}]`, toolShort];
  if (titleRaw) headerParts.push(JSON.stringify(titleRaw));
  if (cleanOrigin) headerParts.push(`origin=${cleanOrigin}`);
  headerParts.push('->', outcomeToken);
  let header = headerParts.join(' ');
  if (header.length > Math.min(cap, 180)) {
    const shortHeader = [`[compacted ${toolShort}]`, toolShort, ...(titleRaw ? [JSON.stringify(clipText(titleRaw, 24))] : []), '->', outcomeToken].join(' ');
    header = shortHeader.length <= cap ? shortHeader : shortHeader.slice(0, cap);
  }

  // Gather deterministic high-signal evidence fragments with priority & reading order
  const candidates = [];
  const seenFrag = new Set();
  let orderCounter = 0;
  const addFrag = (priority, rawText, maxFragLen = 140) => {
    const cleaned = sanitizeEvidenceText(rawText, maxFragLen);
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (seenFrag.has(key)) return;
    seenFrag.add(key);
    candidates.push({ priority, order: orderCounter++, text: cleaned });
  };

  // Priority 0: validationErrors, error message, downloads, $artifact:/$snippet: refs
  if (Array.isArray(data.validationErrors)) {
    for (const err of data.validationErrors.slice(0, 6)) {
      if (typeof err === 'string') addFrag(0, `err:${err}`, 120);
      else if (err && typeof err === 'object') {
        const field = sanitizeEvidenceText(err.field ?? err.path ?? err.name ?? '', 36);
        const msg = sanitizeEvidenceText(err.message ?? err.error ?? err.code ?? '', 84);
        addFrag(0, field && msg ? `err:${field}=${msg}` : `err:${msg || field}`, 120);
      }
    }
  } else if (data.validationErrors && typeof data.validationErrors === 'object') {
    for (const k of Object.keys(data.validationErrors).sort().slice(0, 6)) {
      addFrag(0, `err:${k}=${sanitizeEvidenceText(data.validationErrors[k], 80)}`, 120);
    }
  }
  if (isErr && typeof data.error === 'string' && data.error.trim()) {
    addFrag(0, `error:${data.error}`, 120);
  }
  const downloadItems = Array.isArray(data.downloads)
    ? data.downloads
    : (data.download && typeof data.download === 'object' ? [data.download] : []);
  for (const dl of downloadItems.slice(0, 4)) {
    if (typeof dl === 'string') addFrag(0, `dl:${compactCausalFile(dl, 48)}`, 80);
    else if (dl && typeof dl === 'object' && !isSensitiveEvidenceStep(dl, null)) {
      const name = compactCausalFile(dl.filename ?? dl.name ?? dl.path ?? dl.id ?? '', 48);
      const state = sanitizeEvidenceText(dl.state ?? dl.status ?? '', 20);
      const size = Number.isFinite(Number(dl.bytes ?? dl.size)) ? `(${Number(dl.bytes ?? dl.size)}B)` : '';
      if (name) addFrag(0, `dl:${name}${state ? `:${state}` : ''}${size}`, 96);
    }
  }
  if (typeof data.downloadedFile === 'string' && data.downloadedFile.trim()) {
    addFrag(0, `dl:${compactCausalFile(data.downloadedFile, 48)}`, 80);
  }
  const refs = new Set();
  collectEvidenceRefs(data, refs);
  for (const ref of [...refs].sort()) {
    addFrag(0, ref, 80);
  }

  // Priority 1: structuredExcerpt
  const excerpt = data.structuredExcerpt ?? data.meta?.structuredExcerpt ?? obs?.structuredExcerpt;
  if (excerpt !== undefined && excerpt !== null) {
    const excerptLines = [];
    flattenStructuredExcerptLines(excerpt, excerptLines);
    for (const line of excerptLines) {
      addFrag(EVIDENCE_NUMERIC_FACT_RE.test(line) ? 1 : 2, line, 140);
    }
  }

  // Priority 2: contentMarkdown (preserve heading + numeric/tabular/kv facts + context)
  const contentMd = data.contentMarkdown ?? data.meta?.contentMarkdown ?? obs?.contentMarkdown;
  if (typeof contentMd === 'string' && contentMd.trim()) {
    const rawLines = contentMd.split(/\r?\n/);
    let capturedHeading = false;
    for (let i = 0; i < rawLines.length && candidates.length < 48; i++) {
      const rawLine = rawLines[i].trim();
      if (!rawLine || /^[-=*_`~|:\s]{3,}$/.test(rawLine)) continue;
      const isHeading = /^#{1,6}\s+/.test(rawLine);
      const stripped = rawLine
        .replace(/^#{1,6}\s+/, '')
        .replace(/^\s*[-*+]\s+/, '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1');
      const cleaned = sanitizeEvidenceText(stripped, 150);
      if (!cleaned) continue;
      if (isHeading && !capturedHeading) {
        capturedHeading = true;
        addFrag(1, cleaned, 110);
      } else if (EVIDENCE_NUMERIC_FACT_RE.test(cleaned)) {
        addFrag(2, cleaned, 140);
      } else if (EVIDENCE_KV_LINE_RE.test(cleaned) || cleaned.includes('|')) {
        addFrag(3, cleaned, 130);
      } else {
        addFrag(5, cleaned, 110);
      }
    }
  }

  // Priority 2-3: OCR lines
  const ocrLines = Array.isArray(data.ocr?.lines)
    ? data.ocr.lines
    : (Array.isArray(data.lines) ? data.lines : null);
  if (ocrLines && ocrLines.length > 0) {
    for (let i = 0; i < ocrLines.length && candidates.length < 48; i++) {
      const item = ocrLines[i];
      const rawText = typeof item === 'string'
        ? item.replace(/^\[\d+,\d+,\d+,\d+\]\s*/, '')
        : (item && typeof item === 'object' ? (item.text ?? '') : '');
      const cleaned = sanitizeEvidenceText(rawText, 140);
      if (!cleaned) continue;
      if (EVIDENCE_NUMERIC_FACT_RE.test(cleaned)) addFrag(2, cleaned, 130);
      else if (EVIDENCE_KV_LINE_RE.test(cleaned)) addFrag(3, cleaned, 120);
      else addFrag(5, cleaned, 100);
    }
  }

  // Priority 3: find matches
  const matches = Array.isArray(data.matches) ? data.matches : (Array.isArray(data.elements) ? data.elements : null);
  if (matches && matches.length > 0) {
    addFrag(2, `matches=${matches.length}`, 32);
    for (const m of matches.slice(0, 6)) {
      if (!m || typeof m !== 'object' || isSensitiveEvidenceStep(m, null)) continue;
      const id = sanitizeEvidenceText(m.id ?? m.elementId ?? '', 36);
      const role = sanitizeEvidenceText(m.controlType ?? m.role ?? '', 24);
      const name = sanitizeEvidenceText(m.name ?? m.text ?? m.label ?? '', 48);
      const val = m.value !== undefined && m.value !== null ? sanitizeEvidenceText(m.value, 36) : '';
      const entry = [id ? `[${id}]` : '', role, name ? JSON.stringify(name) : '', val ? `val=${val}` : ''].filter(Boolean).join(' ');
      if (entry) addFrag(3, entry, 110);
    }
  }

  // Fallback for outline/text when no structured/markdown/ocr candidates were extracted
  if (candidates.length === 0) {
    const fallbackText = typeof data.outline === 'string' ? data.outline : (typeof data.text === 'string' ? data.text : '');
    if (fallbackText.trim()) {
      for (const rawLine of fallbackText.split(/\r?\n/).slice(0, 24)) {
        const cleaned = sanitizeEvidenceText(rawLine, 120);
        if (!cleaned) continue;
        addFrag(EVIDENCE_NUMERIC_FACT_RE.test(cleaned) ? 2 : 5, cleaned, 120);
      }
    }
  }

  const sep = ' | evidence: ';
  const avail = cap - header.length - sep.length;
  if (avail < 16 || candidates.length === 0) {
    const spilled = sanitizeEvidenceText(data.budget?.fullResultPath ?? data.fullResultPath ?? obs?.budget?.fullResultPath ?? '', 100);
    const withPath = spilled && (header.length + 16 + spilled.length <= cap)
      ? `${header} fullResultPath=${spilled}`
      : header;
    return withPath.length <= cap ? withPath : withPath.slice(0, cap);
  }

  // Greedily pick highest-priority fragments within budget, then keep reading order within content tiers
  const ranked = [...candidates].sort((a, b) => (a.priority - b.priority) || (a.order - b.order));
  const picked = [];
  let used = 0;
  for (const item of ranked) {
    const joiner = picked.length > 0 ? '; ' : '';
    if (used + joiner.length + item.text.length <= avail) {
      picked.push(item);
      used += joiner.length + item.text.length;
    } else if (picked.length === 0 && avail >= 16) {
      picked.push({ ...item, text: clipText(item.text, avail) });
      used = avail;
      break;
    }
  }
  picked.sort((a, b) => ((a.priority === 0 ? 0 : 1) - (b.priority === 0 ? 0 : 1)) || (a.order - b.order));
  const evidenceBody = picked.map((p) => p.text).join('; ');
  let out = `${header}${sep}${evidenceBody}`;
  const spilled = sanitizeEvidenceText(data.budget?.fullResultPath ?? data.fullResultPath ?? obs?.budget?.fullResultPath ?? '', 100);
  if (spilled && out.length + 16 + spilled.length <= cap) {
    out = `${out} fullResultPath=${spilled}`;
  }
  return out.length <= cap ? out : out.slice(0, cap);
}
