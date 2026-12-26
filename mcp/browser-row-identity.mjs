// Virtual-row noise stripping, stable row identity signature/verification,
// and <select> option intent resolution (auto / label / value).
// Zero third-party runtime dependencies; Node.js >= 22 ESM.
import { createHash } from 'node:crypto';

// Only describe direct row clicks between two observed positions in the same
// ordered group. Never retain row text or infer progress from a stale outline.
export function recordRowClick(tab, {sessionId, turn}, lines, id) {
  const previous = tab.rowClicks;
  tab.rowClicks = null;
  const current = lines?.get(id);
  if (!sessionId || !Number.isInteger(turn) || !tab.document || !current) return;
  if (current.role !== 'row') {
    // A return button in a separate detail pane can preserve the group.
    // Mixing child/link clicks with row clicks makes gaps ambiguous.
    if (![...lines.values()].some(line => line?.role === 'row')) tab.rowClicks = previous;
    return;
  }
  if (!Number.isInteger(current.parentIndex) || current.parentIndex < 0) return;
  const rows = [];
  const ancestry = [];
  for (const line of lines.values()) {
    if (!line) return;
    let row = ancestry[line.parentIndex];
    if (line.role === 'row' && line.parentIndex === current.parentIndex) {
      if (!line.id || rows.length >= 100) return;
      row = {id:line.id, labels:[], header:false};
      rows.push(row);
    }
    ancestry.push(row);
    if (!row) continue;
    if (line.role === 'columnheader') row.header = true;
    const text = String(line.plain ?? line.name ?? line.text ?? '').trim();
    if (text && text !== line.role) row.labels.push(text);
  }
  const data = rows.filter(r => !r.header);
  const index = data.findIndex(r => r.id === id);
  if (index < 0 || data.length < 2 || data.some(r => !r.labels.length)) return;
  const signature = createHash('sha256').update(JSON.stringify(data)).digest('hex');
  const urlHash = createHash('sha256').update(tab.url ?? '').digest('hex');
  const group = tab.rowClicks = previous?.signature === signature &&
    previous.sessionId === sessionId && previous.turn === turn &&
    previous.document === tab.document && previous.version === tab.documentVersion && previous.urlHash === urlHash
    ? previous : {sessionId, turn, document:tab.document, version:tab.documentVersion, urlHash, signature, clicked:new Set()};
  group.clicked.add(index + 1);
  const positions = [...group.clicked].sort((a,b) => a-b);
  const gaps = [];
  for (let n=positions[0]+1; n<positions.at(-1); n++) if (!group.clicked.has(n)) gaps.push(n);
  return {positions, gaps,
    note:'1-based direct row clicks in the last observed group, not proof of reading. Verify any gaps before acting.'};
}

const SPINNER_AND_BAR_RE = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷⏳⌛█▓▒░▰▱]+|\[\s*[=#>-]{3,}\s*\]/g;
const PROGRESS_STEP_RE = /\b(?:progress|loading|uploading|downloading|processing|syncing|step)\s*[:：]?\s*\d+(?:\s*\/\s*\d+)?\b|进度\s*[:：]?\s*\d+(?:\s*\/\s*\d+)?/gi;
const PERCENT_RE = /(?<![A-Za-z0-9_.-])\d+(?:\.\d+)?%/g;
const CLOCK_TIMER_RE = /(?<![A-Za-z0-9_./-])\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?![A-Za-z0-9_./-])/g;
const RELATIVE_TIME_EN_RE = /\b(?:just now|a moment ago|(?:in\s+)?\d+\s*(?:s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)\s*(?:ago|left|remaining))\b/gi;
const RELATIVE_TIME_ZH_RE = /(?:刚刚|\d+\s*(?:秒|分钟|小时)(?:前|后|剩余)|剩余\s*\d+\s*(?:秒|分钟|小时))/g;
const RATE_LATENCY_RE = /\b\d+(?:\.\d+)?\s*(?:[KMGTP]?B\/s|kbps|mbps|fps|ms)\b/gi;

// Stable business identifiers such as ORD-9921, MS-2026-0412, #1042, or DOIs (10.1038/...).
const IDENTIFIER_TOKEN_RE = /^(?:[a-z]{1,8}[-_#]\d[\w.-]*|#\d+|10\.\d{4,9}\/\S+|\d{4,})$/i;

function squash(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function normalizeRowIdentityText(rawText) {
  const raw = String(rawText ?? '');
  if (!raw.trim()) return '';
  const cleaned = raw
    .replace(SPINNER_AND_BAR_RE, ' ')
    .replace(PROGRESS_STEP_RE, ' ')
    .replace(PERCENT_RE, ' ')
    .replace(CLOCK_TIMER_RE, ' ')
    .replace(RELATIVE_TIME_EN_RE, ' ')
    .replace(RELATIVE_TIME_ZH_RE, ' ')
    .replace(RATE_LATENCY_RE, ' ');
  const squashed = squash(cleaned);
  return squashed || squash(raw);
}

function tokenizeNormalized(text, excludeSelfText = '') {
  const rawTokens = text
    .toLowerCase()
    .split(/[\s,;()[\]{}]+/)
    .map(t => t.replace(/^[:：|]+|[:：|]+$/g, ''))
    .filter(Boolean);
  const selfTokens = new Set(
    normalizeRowIdentityText(excludeSelfText)
      .toLowerCase()
      .split(/[\s,;()[\]{}]+/)
      .filter(Boolean),
  );
  const filtered = selfTokens.size
    ? rawTokens.filter(t => !selfTokens.has(t))
    : rawTokens;
  const finalTokens = filtered.length ? filtered : rawTokens;
  const unique = [...new Set(finalTokens)];
  const idTokens = unique.filter(t => IDENTIFIER_TOKEN_RE.test(t));
  return { tokens: unique, idTokens };
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function rowTextMatchesQuery(normalizedActualText, actualIdTokens, rawQuery) {
  const normQuery = normalizeRowIdentityText(rawQuery);
  if (!normQuery) return true;
  const { idTokens: queryIdTokens } = tokenizeNormalized(normQuery);
  if (queryIdTokens.length > 0) {
    const actualIds = new Set(actualIdTokens ?? []);
    for (const idTok of queryIdTokens) {
      if (!actualIds.has(idTok)) return false;
    }
  }
  const actualLower = String(normalizedActualText ?? '').toLowerCase();
  const queryLower = normQuery.toLowerCase();
  const startsWord = /^[a-z0-9_-]/i.test(queryLower);
  const endsWord = /[a-z0-9_-]$/i.test(queryLower);
  if (startsWord || endsWord) {
    const pattern = `${startsWord ? '(?<![a-z0-9_-])' : ''}${escapeRegex(queryLower)}${endsWord ? '(?![a-z0-9_-])' : ''}`;
    return new RegExp(pattern, 'i').test(actualLower);
  }
  return actualLower.includes(queryLower);
}

export function extractStableRowSignature(rowMeta) {
  if (typeof rowMeta === 'string') {
    const rawQuery = rowMeta.trim();
    const normalizedText = normalizeRowIdentityText(rawQuery);
    const { tokens, idTokens } = tokenizeNormalized(normalizedText);
    const sig = createHash('sha256')
      .update(JSON.stringify(['', normalizedText.toLowerCase(), '']))
      .digest('hex')
      .slice(0, 32);
    return {
      sig,
      rawQuery,
      normalizedText,
      rowKey: null,
      explicitRowText: null,
      tokens,
      idTokens,
      prunedDigest: '',
      isExplicitQuery: true,
      isExplicitConstraintObj: false,
    };
  }

  const meta = rowMeta && typeof rowMeta === 'object' ? rowMeta : {};
  // Already an extracted signature object?
  if (typeof meta.sig === 'string' && typeof meta.normalizedText === 'string' && Array.isArray(meta.tokens)) {
    return meta;
  }

  const rowKeyRaw = meta.rowKey ?? meta.rowId ?? meta.key ?? meta.dataRowKey ?? null;
  const rowKey = rowKeyRaw !== null && rowKeyRaw !== undefined && String(rowKeyRaw).trim() !== ''
    ? String(rowKeyRaw).trim()
    : null;
  const explicitRowText = typeof meta.rowText === 'string'
    ? normalizeRowIdentityText(meta.rowText)
    : null;
  const isExplicitConstraintObj = Boolean(
    (rowKey !== null || meta.rowText !== undefined)
    && meta.text === undefined
    && meta.rawText === undefined
    && !Array.isArray(meta.segments)
  );
  const prunedDigest = meta.prunedDigest ? String(meta.prunedDigest) : '';
  const selfText = meta.selfText ? String(meta.selfText) : '';

  let normalizedText = '';
  if (Array.isArray(meta.segments) && meta.segments.length) {
    normalizedText = squash(meta.segments.map(s => normalizeRowIdentityText(s)).filter(Boolean).join(' '));
  } else {
    normalizedText = normalizeRowIdentityText(meta.text ?? meta.rawText ?? meta.rowText ?? '');
  }

  const { tokens, idTokens } = tokenizeNormalized(normalizedText, selfText);
  const sig = createHash('sha256')
    .update(JSON.stringify([rowKey ?? '', normalizedText.toLowerCase(), prunedDigest]))
    .digest('hex')
    .slice(0, 32);

  return {
    sig,
    rawQuery: null,
    normalizedText,
    rowKey,
    explicitRowText,
    tokens,
    idTokens,
    prunedDigest,
    isExplicitQuery: false,
    isExplicitConstraintObj,
  };
}

function jaccardSimilarity(tokensA, tokensB) {
  const a = new Set(tokensA);
  const b = new Set(tokensB);
  if (!a.size && !b.size) return 1;
  if (!a.size || !b.size) return 0;
  let intersect = 0;
  for (const item of a) if (b.has(item)) intersect++;
  const union = a.size + b.size - intersect;
  return union === 0 ? 1 : intersect / union;
}

export function verifyRowIdentity(expected, actual, { minJaccard = 0.5 } = {}) {
  const expectedSig = extractStableRowSignature(expected);
  const actualSig = extractStableRowSignature(actual);

  const fail = reason => ({
    ok: false,
    code: 'BROWSER_VIRTUAL_ROW_RECYCLED',
    reason,
    expectedSig,
    actualSig,
  });

  // Explicit string query (e.g., expectRow: "ORD-9921")
  if (expectedSig.isExplicitQuery) {
    const rawExpected = String(expectedSig.rawQuery ?? '').trim();
    if (!rawExpected) {
      return { ok: true, code: null, reason: null, expectedSig, actualSig };
    }
    // When the live row carries an explicit primary rowKey, require strict === equality
    // (NEVER OR with substring text.includes, so "ORD-10" can never match "ORD-100").
    if (actualSig.rowKey !== null) {
      if (actualSig.rowKey === rawExpected) {
        return { ok: true, code: null, reason: null, expectedSig, actualSig };
      }
      return fail('row_key_mismatch');
    }
    // Row has no explicit key attribute: match with exact identifier / word boundaries.
    if (rowTextMatchesQuery(actualSig.normalizedText, actualSig.idTokens, rawExpected)) {
      return { ok: true, code: null, reason: null, expectedSig, actualSig };
    }
    return fail('expected_row_not_found');
  }

  // Explicit structured constraint object: { rowId / rowKey / key } and/or { rowText }.
  // Strict separation: explicit key MUST match actualSig.rowKey with ===; text fuzzy/noise-stripped
  // matching ONLY runs via explicit rowText (ANDed if both are given).
  if (expectedSig.isExplicitConstraintObj) {
    if (expectedSig.rowKey !== null) {
      if (actualSig.rowKey === null) return fail('row_key_missing');
      if (actualSig.rowKey !== expectedSig.rowKey) return fail('row_key_mismatch');
    }
    if (expectedSig.explicitRowText !== null) {
      if (!rowTextMatchesQuery(actualSig.normalizedText, actualSig.idTokens, expectedSig.explicitRowText)) {
        return fail('row_text_mismatch');
      }
    }
    return { ok: true, code: null, reason: null, expectedSig, actualSig };
  }

  // Snapshot-to-snapshot comparison: if expected has an explicit rowKey, actual MUST match it exactly.
  if (expectedSig.rowKey !== null) {
    if (actualSig.rowKey === null) return fail('row_key_missing');
    if (expectedSig.rowKey !== actualSig.rowKey) return fail('row_key_changed');
  }

  // Pruned nested subtrees changed
  if (expectedSig.prunedDigest && actualSig.prunedDigest && expectedSig.prunedDigest !== actualSig.prunedDigest) {
    return fail('pruned_subtree_changed');
  }

  // Exact stable signature match
  if (expectedSig.sig === actualSig.sig) {
    return { ok: true, code: null, reason: null, expectedSig, actualSig };
  }

  // If explicit business identifiers (e.g., ORD-9921 -> ORD-9922) changed, always reject
  if (expectedSig.idTokens.length > 0 && actualSig.idTokens.length > 0) {
    const actualIdSet = new Set(actualSig.idTokens);
    const missingExpectedId = expectedSig.idTokens.some(id => !actualIdSet.has(id));
    if (missingExpectedId) {
      return fail('row_identifier_changed');
    }
  }

  const similarity = jaccardSimilarity(expectedSig.tokens, actualSig.tokens);
  if (similarity < minJaccard) {
    return fail('row_identity_changed');
  }

  return { ok: true, code: null, reason: null, expectedSig, actualSig };
}

export function resolveSelectOptions(options, wantedList, matchBy = 'auto') {
  if (!['auto', 'label', 'value'].includes(matchBy)) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENTS',
      reason: 'invalid_match_by',
      details: { matchBy },
    };
  }
  const normalizedOptions = (Array.isArray(options) ? options : []).map((opt, idx) => ({
    index: Number.isInteger(opt?.index) ? opt.index : idx,
    label: String(opt?.label ?? opt?.text ?? '').trim(),
    value: String(opt?.value ?? ''),
    disabled: Boolean(opt?.disabled || opt?.groupDisabled),
  }));

  const wantedItems = Array.isArray(wantedList)
    ? wantedList.map(v => String(v))
    : typeof wantedList === 'string'
      ? [wantedList]
      : [];

  const uniqueByIndex = list => {
    const seen = new Set();
    const out = [];
    for (const item of list) {
      if (seen.has(item.index)) continue;
      seen.add(item.index);
      out.push(item);
    }
    return out;
  };

  const selected = [];
  const selectedIndices = new Set();

  for (const wanted of wantedItems) {
    const valueHits = normalizedOptions.filter(o => o.value === wanted);
    const exactLabelHits = normalizedOptions.filter(o => o.label === wanted);
    const folded = wanted.toLowerCase();
    const ciLabelHits = exactLabelHits.length
      ? exactLabelHits
      : normalizedOptions.filter(o => o.label.toLowerCase() === folded);

    let matches;
    let conflictKind = 'duplicate_matches';

    if (matchBy === 'value') {
      matches = valueHits;
      conflictKind = 'duplicate_value';
    } else if (matchBy === 'label') {
      matches = ciLabelHits;
      conflictKind = 'duplicate_label';
    } else {
      matches = uniqueByIndex([...valueHits, ...ciLabelHits]);
      if (
        matches.length > 1 &&
        valueHits.length > 0 &&
        ciLabelHits.length > 0 &&
        valueHits[0].index !== ciLabelHits[0].index
      ) {
        conflictKind = 'label_value_conflict';
      }
    }

    if (matches.length === 0) {
      return {
        ok: false,
        code: 'BROWSER_OPTION_NOT_FOUND',
        reason: 'option_not_found',
        details: { wanted, matchBy },
      };
    }

    if (matches.length > 1) {
      return {
        ok: false,
        code: 'BROWSER_OPTION_AMBIGUOUS',
        reason: 'option_ambiguous',
        details: {
          wanted,
          matchBy,
          conflictKind,
          candidates: matches.slice(0, 8),
        },
      };
    }

    const picked = matches[0];
    if (picked.disabled) {
      return {
        ok: false,
        code: 'BROWSER_OPTION_DISABLED',
        reason: 'option_disabled',
        details: { wanted, matchBy, option: picked },
      };
    }

    if (!selectedIndices.has(picked.index)) {
      selectedIndices.add(picked.index);
      selected.push(picked);
    }
  }

  return { ok: true, selected };
}
