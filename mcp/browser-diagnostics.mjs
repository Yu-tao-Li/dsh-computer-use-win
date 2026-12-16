// Action terminal verification, fresh record change guard, zero-leak aggregate
// DiagnosticsRingBuffer, outline Markdown article extraction, and viewport fingerprinting.
// Zero third-party runtime dependencies; Node.js >= 22 ESM.
import { createHash } from 'node:crypto';
import { normalizeDiagnosticErrorKind, normalizeDiagnosticResourceType } from './browser-errors.mjs';
import { normalizeRowIdentityText, verifyRowIdentity } from './browser-row-identity.mjs';

const REDACTED_PREFIX_RE = /^\[redacted(?:; length=\d+)?\]/;
const CHROME_NOISE_ROLES = new Set([
  'navigation', 'banner', 'complementary', 'contentinfo', 'menubar', 'toolbar', 'search',
]);
const SENSITIVE_INPUT_ROLES = new Set([
  'textbox', 'searchbox', 'combobox', 'spinbutton', 'slider', 'checkbox', 'radio', 'switch',
]);
const SAFE_URL_PROTOCOLS = new Set(['http:', 'https:']);

function normalizeNewlines(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n');
}

export function normalizeRichTextValue(value) {
  return normalizeNewlines(value)
    .replace(/[\u200b\ufeff]/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .replace(/^\n+|\n+$/g, '');
}

function applyTransforms(str, transforms) {
  let out = str;
  for (const tf of transforms ?? []) {
    if (typeof tf === 'function') {
      out = String(tf(out));
    } else if (tf === 'case_fold' || tf === 'lowercase') {
      out = out.toLowerCase();
    } else if (tf === 'trim') {
      out = out.trim();
    } else if (tf === 'squash_whitespace') {
      out = out.replace(/\s+/g, ' ').trim();
    } else if (tf === 'number') {
      const n = Number(out.replace(/,/g, '').trim());
      if (Number.isFinite(n)) out = String(n);
    }
  }
  return out;
}

export function valuesEquivalent(kind, expectedRaw, observedRaw, options = {}) {
  const transforms = Array.isArray(options.allowedTransforms) ? options.allowedTransforms : [];
  if (options.caseInsensitive || options.allowCaseNormalization) {
    if (!transforms.includes('case_fold')) transforms.push('case_fold');
  }
  if (options.trimWhitespace) {
    if (!transforms.includes('trim')) transforms.push('trim');
  }

  if (Array.isArray(options.allowedValues) && options.allowedValues.length) {
    const obsNorm = applyTransforms(normalizeNewlines(observedRaw), transforms);
    return options.allowedValues.some(
      allowed => applyTransforms(normalizeNewlines(allowed), transforms) === obsNorm,
    );
  }

  if (kind === 'checkbox' || kind === 'radio' || kind === 'aria_checkbox' || kind === 'aria_radio') {
    const toBool = v => {
      if (typeof v === 'boolean') return v;
      const s = String(v ?? '').trim().toLowerCase();
      if (['true', '1', 'on', 'yes', 'checked'].includes(s)) return true;
      if (['false', '0', 'off', 'no', 'unchecked'].includes(s)) return false;
      return null;
    };
    const a = toBool(expectedRaw);
    const b = toBool(observedRaw);
    return a !== null && a === b;
  }

  if (kind === 'number' || kind === 'range') {
    const a = Number(String(expectedRaw ?? '').trim());
    const b = Number(String(observedRaw ?? '').trim());
    return Number.isFinite(a) && Number.isFinite(b) && a === b;
  }

  if (kind === 'color') {
    return String(expectedRaw ?? '').trim().toLowerCase() === String(observedRaw ?? '').trim().toLowerCase();
  }

  if (kind === 'file') {
    const wantedList = Array.isArray(expectedRaw)
      ? expectedRaw
      : String(expectedRaw ?? '').split(/\r?\n|\|/);
    const wants = wantedList
      .map(item => String(item ?? '').trim().split(/[\\/]/).pop()?.toLowerCase() ?? '')
      .filter(Boolean);
    if (!wants.length) return false;
    const obsLower = String(observedRaw ?? '').toLowerCase();
    return wants.every(want => obsLower.includes(want));
  }

  if (kind === 'select') {
    const normSet = val =>
      String(val ?? '')
        .split(/\r?\n|\||,/)
        .map(s => applyTransforms(s.trim(), transforms))
        .filter(Boolean)
        .sort();
    const a = normSet(expectedRaw);
    const b = normSet(observedRaw);
    return a.length === b.length && a.every((item, idx) => item === b[idx]);
  }

  let exp = normalizeNewlines(expectedRaw);
  let obs = normalizeNewlines(observedRaw);
  if (kind === 'editable') {
    exp = normalizeRichTextValue(expectedRaw);
    obs = normalizeRichTextValue(observedRaw);
  }
  exp = applyTransforms(exp, transforms);
  obs = applyTransforms(obs, transforms);
  return exp === obs;
}

function normalizeRecordList(input) {
  if (Array.isArray(input)) return input;
  if (input && Array.isArray(input.allLines)) return input.allLines;
  if (input && Array.isArray(input.lines)) return input.lines;
  return [];
}

function recordDisplayText(rec) {
  if (typeof rec === 'string') return rec;
  if (!rec || typeof rec !== 'object') return '';
  if (typeof rec.plain === 'string') return rec.plain;
  if (typeof rec.value === 'string' && rec.value !== '') return rec.value;
  if (typeof rec.name === 'string' && rec.name !== '') return rec.name;
  const text = String(rec.text ?? '');
  const quoted = /"([^"]*)"/.exec(text);
  return quoted ? quoted[1] : text;
}

function recordFingerprint(rec) {
  if (typeof rec === 'string') return rec;
  return JSON.stringify([
    recordDisplayText(rec),
    String(rec?.value ?? ''),
    String(rec?.state ?? ''),
    String(rec?.text ?? ''),
  ]);
}

function matchesRowConstraint(rec, spec) {
  if (!spec.rowId && !spec.rowText) return true;
  const rawRowKey = rec?.rowKey ?? rec?.rowId ?? null;
  const rowKey = rawRowKey !== null && rawRowKey !== undefined && String(rawRowKey).trim() !== ''
    ? String(rawRowKey).trim()
    : null;
  const rowText = String(rec?.rowText ?? rec?.text ?? '');
  if (spec.rowId) {
    const wantId = String(spec.rowId).trim();
    if (rowKey !== null) {
      if (rowKey !== wantId) return false;
    } else {
      if (!verifyRowIdentity(wantId, { rowKey: null, text: rowText }).ok) return false;
    }
  }
  if (spec.rowText) {
    if (!verifyRowIdentity({ rowText: String(spec.rowText) }, { rowKey: null, text: rowText }).ok) {
      return false;
    }
  }
  return true;
}

function matchesRecordValue(rec, spec) {
  const transforms = Array.isArray(spec.allowedTransforms) ? spec.allowedTransforms : [];
  const rawDisplay = recordDisplayText(rec);
  const rawFull = String(rec?.text ?? rawDisplay);
  const display = applyTransforms(rawDisplay, transforms);
  const full = applyTransforms(rawFull, transforms);

  if (spec.expectedValue !== undefined || Array.isArray(spec.allowedValues)) {
    const candidate = rec?.value !== undefined ? rec.value : rawDisplay;
    if (!valuesEquivalent(spec.kind ?? 'text', spec.expectedValue, candidate, {
      allowedTransforms: transforms,
      allowedValues: spec.allowedValues,
    })) {
      return false;
    }
  }

  if (spec.text !== undefined) {
    const want = applyTransforms(String(spec.text), transforms);
    if (spec.exact) {
      if (display !== want && full !== want) return false;
    } else {
      const wantLower = want.toLowerCase();
      if (!display.toLowerCase().includes(wantLower) && !full.toLowerCase().includes(wantLower)) {
        return false;
      }
    }
  }
  return true;
}

export function checkFreshRecordChange(before, after, spec = {}) {
  const beforeList = normalizeRecordList(before);
  const afterList = normalizeRecordList(after);

  const beforeByKey = new Map();
  const beforeByRowKey = new Map();
  const beforeFingerprints = new Map();
  for (const item of beforeList) {
    const key = item?.key ?? item?.id ?? null;
    const rowKeyRaw = item?.rowKey ?? item?.rowId ?? null;
    const rowKey = rowKeyRaw !== null && rowKeyRaw !== undefined && String(rowKeyRaw).trim() !== ''
      ? String(rowKeyRaw).trim()
      : null;
    const fp = recordFingerprint(item);
    if (key !== null && key !== undefined && key !== '') {
      beforeByKey.set(String(key), fp);
    }
    if (rowKey !== null) {
      beforeByRowKey.set(rowKey, fp);
    }
    beforeFingerprints.set(fp, (beforeFingerprints.get(fp) ?? 0) + 1);
  }

  // First reserve fingerprints already accounted for by unchanged keyed items so
  // redrawn DOM nodes carrying an identical preexisting record under a brand-new node ID
  // are never mistaken for fresh business changes.
  const remainingFingerprints = new Map(beforeFingerprints);
  for (const item of afterList) {
    const key = item?.key ?? item?.id ?? null;
    const fp = recordFingerprint(item);
    if (key !== null && key !== undefined && key !== '' && beforeByKey.get(String(key)) === fp) {
      const rem = remainingFingerprints.get(fp) ?? 0;
      if (rem > 0) remainingFingerprints.set(fp, rem - 1);
    }
  }

  const freshMatches = [];
  const staleMatches = [];

  for (const item of afterList) {
    if (!matchesRowConstraint(item, spec)) continue;
    if (!matchesRecordValue(item, spec)) continue;

    const key = item?.key ?? item?.id ?? null;
    const rowKeyRaw = item?.rowKey ?? item?.rowId ?? null;
    const rowKey = rowKeyRaw !== null && rowKeyRaw !== undefined && String(rowKeyRaw).trim() !== ''
      ? String(rowKeyRaw).trim()
      : null;
    const fp = recordFingerprint(item);
    let isFresh = false;

    if (key !== null && key !== undefined && key !== '' && beforeByKey.has(String(key))) {
      isFresh = beforeByKey.get(String(key)) !== fp;
    } else if (rowKey !== null && beforeByRowKey.has(rowKey)) {
      isFresh = beforeByRowKey.get(rowKey) !== fp;
    } else {
      const rem = remainingFingerprints.get(fp) ?? 0;
      if (rem > 0) {
        remainingFingerprints.set(fp, rem - 1);
        isFresh = false;
      } else {
        isFresh = true;
      }
    }

    if (isFresh) freshMatches.push(item);
    else staleMatches.push(item);
  }

  if (freshMatches.length > 0) {
    return {
      ok: true,
      fresh: true,
      matchedCount: freshMatches.length + staleMatches.length,
      freshMatches,
      staleMatches,
      reason: 'fresh_record_confirmed',
    };
  }

  if (staleMatches.length > 0) {
    return {
      ok: false,
      fresh: false,
      matchedCount: staleMatches.length,
      freshMatches: [],
      staleMatches,
      reason: 'stale_preexisting_match',
    };
  }

  return {
    ok: false,
    fresh: false,
    matchedCount: 0,
    freshMatches: [],
    staleMatches: [],
    reason: 'no_matching_record',
  };
}

function hasDiagnosticErrors(diagnostics) {
  if (!diagnostics || typeof diagnostics !== 'object') return false;
  const netErr = Array.isArray(diagnostics.network) && diagnostics.network.some(n => Number(n?.status) >= 400 || Number(n?.status) === 0);
  const conErr = Array.isArray(diagnostics.console) && diagnostics.console.some(c => c?.level === 'error');
  return netErr || conErr;
}

function selectOptionsMatch(expectedList, observedList) {
  if (!Array.isArray(expectedList) || !Array.isArray(observedList)) return false;
  if (expectedList.length !== observedList.length) return false;
  const sortByIndex = list => [...list].sort((a, b) => (Number(a?.index) || 0) - (Number(b?.index) || 0));
  const exp = sortByIndex(expectedList);
  const obs = sortByIndex(observedList);
  for (let i = 0; i < exp.length; i++) {
    if (Number(exp[i]?.index) !== Number(obs[i]?.index)) return false;
    if (String(exp[i]?.value ?? '') !== String(obs[i]?.value ?? '')) return false;
    if (String(exp[i]?.label ?? '').trim() !== String(obs[i]?.label ?? '').trim()) return false;
  }
  return true;
}

export function evaluateActionVerification(input = {}) {
  const ctx = input && typeof input === 'object' ? input : {};
  const action = String(ctx.action ?? '');

  // 1. Pre-dispatch block (never sent).
  if (ctx.blocked === true || ctx.dispatch === 'not_sent') {
    return {
      verification: 'blocked',
      dispatch: 'not_sent',
      outcome: 'rejected',
      reason: ctx.reason ?? 'pre_dispatch_blocked',
    };
  }

  const dispatch = ctx.dispatch === 'sent' || ctx.dispatch === 'unknown' ? ctx.dispatch : 'sent';

  // 2. Timeout / disconnect / crash / unconfirmed key-release -> unconfirmed (NEVER retry writes).
  if (ctx.timedOut || ctx.disconnected || ctx.crashed || ctx.releaseUnconfirmed) {
    return {
      verification: 'unconfirmed',
      dispatch: ctx.dispatch ?? 'unknown',
      outcome: 'unconfirmed',
      reason: ctx.timedOut ? 'timeout' : ctx.disconnected ? 'disconnected' : ctx.crashed ? 'crashed' : 'release_unconfirmed',
      verificationNote: 'Action outcome is unconfirmed; inspect target state read-only and do not blindly retry writes.',
    };
  }

  // 2b. Native JS dialog or unexpected tab closure MUST NEVER be treated as confirmed success.
  if (ctx.dialogOpened === true) {
    return {
      verification: 'sent',
      dispatch,
      outcome: 'unconfirmed',
      reason: 'dialog_opened',
      verificationNote: 'A native JavaScript dialog opened during the action; answer or dismiss it and inspect state read-only.',
    };
  }
  if (ctx.tabClosed === true && action !== 'close_window') {
    return {
      verification: 'sent',
      dispatch,
      outcome: 'unconfirmed',
      reason: 'tab_closed_during_action',
      verificationNote: 'The tab closed during the action; outcome is unconfirmed.',
    };
  }

  // 2c. Slow mutating request still pending after settle wait budget expired.
  if (ctx.pendingMutation === true) {
    return {
      verification: 'sent',
      dispatch,
      outcome: 'pending',
      reason: 'mutation_request_pending',
      verificationNote: 'A mutating network request is still in flight after the settle budget; inspect state read-only before continuing.',
    };
  }

  // 2d. Observed post-action state diverged from expected transition.
  if (ctx.transitionMismatch === true) {
    return {
      verification: 'unconfirmed',
      dispatch,
      outcome: 'unconfirmed',
      reason: 'transition_mismatch',
      verificationNote: 'Observed state did not match the expected transition; inspect read-only or backtrack to a safe checkpoint.',
    };
  }

  const diagErrors = Boolean(ctx.hasNetworkError || ctx.hasConsoleError || hasDiagnosticErrors(ctx.diagnostics));

  // 3. Explicit fresh record change check (overrides generic text matches).
  if (ctx.freshCheck && typeof ctx.freshCheck === 'object') {
    if (ctx.freshCheck.ok && ctx.freshCheck.fresh && !diagErrors) {
      return {
        verification: 'observed',
        dispatch,
        outcome: 'confirmed',
        reason: 'fresh_record_confirmed',
      };
    }
    return {
      verification: 'unconfirmed',
      dispatch,
      outcome: 'unconfirmed',
      reason: diagErrors ? 'diagnostic_errors_during_action' : (ctx.freshCheck.reason ?? 'fresh_record_unconfirmed'),
      verificationNote: 'No fresh business record change confirmed after action; inspect target record read-only.',
    };
  }

  // 4. Write submit / Enter with network or uncaught JS error -> unconfirmed!
  // Address-bar navigation (ctx.isAddress === true) to a public page that happens to emit
  // third-party JS/subresource errors must still report navigated/confirmed in step 5.
  // Select option changes that passed option verification and triggered a full page navigation
  // (e.g. sort dropdown navigating to a sorted URL) are similarly exempted from third-party console noise.
  const checks = ctx.checks && typeof ctx.checks === 'object' ? ctx.checks : {};
  const isSelectOptionNav = action === 'set_value' && Boolean(ctx.navigated) && checks.option === 'pass';
  if ((ctx.isWriteSubmit || action === 'set_value' || action === 'type_text') && diagErrors && !ctx.isAddress && !isSelectOptionNav) {
    return {
      verification: 'unconfirmed',
      dispatch,
      outcome: 'unconfirmed',
      reason: 'diagnostic_errors_during_action',
      verificationNote: 'Network 4xx/5xx or uncaught JS exception observed during write action; do not blindly retry.',
    };
  }

  // 5. set_value settled readback evaluation.
  if (action === 'set_value') {
    if (ctx.isAddress === true) {
      return {
        verification: 'observed',
        dispatch,
        outcome: 'confirmed',
        reason: 'navigated',
      };
    }
    if (ctx.detached === true) {
      return {
        verification: 'unconfirmed',
        dispatch,
        outcome: 'unconfirmed',
        valueMatch: false,
        reason: 'target_detached',
        verificationNote: 'Target element was detached or replaced after write; inspect the page read-only before continuing.',
      };
    }
    if (ctx.legacyUnverified === true || ctx.selectIdentityUnverified === true) {
      return {
        verification: 'sent',
        dispatch,
        outcome: 'unconfirmed',
        reason: ctx.legacyUnverified ? 'legacy_option_unverified' : 'select_option_identity_unverified',
        verificationNote: 'Option intent/identity could not be independently verified; inspect the field read-only.',
      };
    }
    if (ctx.sensitive === true || REDACTED_PREFIX_RE.test(String(ctx.settledValue ?? ''))) {
      return {
        verification: 'sent',
        dispatch,
        outcome: 'unconfirmed',
        reason: 'sensitive_field_not_compared',
      };
    }
    if (ctx.navigated) {
      return {
        verification: 'sent',
        dispatch,
        outcome: 'unconfirmed',
        reason: 'navigated_after_write',
      };
    }
    if (ctx.kind === 'select' && Array.isArray(ctx.expectedSelectOptions)) {
      const optMatched = selectOptionsMatch(ctx.expectedSelectOptions, ctx.settledSelectOptions);
      if (optMatched) {
        return {
          verification: 'observed',
          dispatch,
          // Single-point DOM readback equality is a local observation, NOT terminal business confirmation.
          outcome: ctx.businessConfirmed === true ? 'confirmed' : 'unconfirmed',
          valueMatch: true,
          reason: ctx.businessConfirmed === true ? 'settled_option_confirmed' : 'local_value_observed',
        };
      }
      return {
        verification: 'unconfirmed',
        dispatch,
        outcome: 'unconfirmed',
        valueMatch: false,
        reason: 'settled_option_mismatch',
        verificationNote: 'Selected option identity or value changed after settling; inspect field state read-only and do not blindly retry.',
      };
    }
    if (ctx.kind === 'file' && ctx.fileInputClearedByPage === true && !diagErrors) {
      return {
        verification: 'observed',
        dispatch,
        outcome: ctx.businessConfirmed === true ? 'confirmed' : 'unconfirmed',
        valueMatch: true,
        reason: 'file_input_consumed_by_page',
      };
    }
    if (ctx.proxyEditorInput === true && !diagErrors && (ctx.settledValue === '' || ctx.settledValue === undefined)) {
      const viewExcerpt = typeof ctx.proxyEditorViewExcerpt === 'string' ? normalizeRichTextValue(ctx.proxyEditorViewExcerpt) : '';
      const expectedLines = normalizeRichTextValue(ctx.expectedValue ?? '')
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean);
      const viewMatched = Boolean(
        viewExcerpt
        && expectedLines.length > 0
        && (viewExcerpt.includes(expectedLines[0]) || viewExcerpt.includes(expectedLines[expectedLines.length - 1])),
      );
      return {
        verification: viewMatched ? 'observed' : 'sent',
        dispatch,
        outcome: viewMatched && ctx.businessConfirmed === true ? 'confirmed' : 'unconfirmed',
        ...(viewMatched ? { valueMatch: true } : {}),
        reason: 'proxy_editor_consumed_input',
        verificationNote: 'Target field is a hidden editor proxy input that clears its buffer after consuming text; verify visually or read editor content.',
      };
    }
    if (ctx.expectedValue !== undefined && ctx.settledValue !== undefined) {
      const matched = valuesEquivalent(ctx.kind ?? 'text', ctx.expectedValue, ctx.settledValue, {
        allowedTransforms: ctx.allowedTransforms,
        allowedValues: ctx.allowedValues,
        caseInsensitive: ctx.caseInsensitive,
      });
      if (matched) {
        return {
          verification: 'observed',
          dispatch,
          // Single-point DOM value equality is a local observation; strict terminal confirmation requires independent business evidence.
          outcome: ctx.businessConfirmed === true ? 'confirmed' : 'unconfirmed',
          valueMatch: true,
          reason: ctx.businessConfirmed === true ? 'settled_value_confirmed' : 'local_value_observed',
        };
      }
      if (ctx.virtualizedEditor === true && !diagErrors) {
        const normSettled = normalizeRichTextValue(ctx.settledValue);
        const expectedLines = normalizeRichTextValue(ctx.expectedValue)
          .split('\n')
          .map(line => line.trim())
          .filter(Boolean);
        const anchorHit = Boolean(
          normSettled
          && expectedLines.length >= 2
          && (normSettled.includes(expectedLines[0]) || normSettled.includes(expectedLines[expectedLines.length - 1])),
        );
        if (anchorHit) {
          return {
            verification: 'sent',
            dispatch,
            outcome: 'unconfirmed',
            reason: 'partial_virtual_editor_observed',
            verificationNote: 'Editor uses virtualized rendering so only visible lines can be read back; anchor lines matched.',
          };
        }
      }
      return {
        verification: 'unconfirmed',
        dispatch,
        outcome: 'unconfirmed',
        valueMatch: false,
        reason: 'settled_value_mismatch',
        verificationNote: 'Value after settling does not match the written input; inspect field validation state and do not blindly retry.',
      };
    }
  }

  // 6. type_text settled readback evaluation.
  if (action === 'type_text' && !ctx.sensitive && typeof ctx.typedText === 'string') {
    if (ctx.detached === true) {
      return {
        verification: 'unconfirmed',
        dispatch,
        outcome: 'unconfirmed',
        valueMatch: false,
        reason: 'target_detached',
      };
    }
    if (ctx.navigated === true) {
      return {
        verification: 'sent',
        dispatch,
        outcome: 'unconfirmed',
        reason: 'navigated_after_write',
      };
    }
    if (ctx.beforeValue !== undefined && ctx.afterValue !== undefined) {
      if (ctx.proxyEditorInput === true && ctx.afterValue === '' && (ctx.beforeValue === '' || ctx.typedText.length > 0)) {
        return {
          verification: 'sent',
          dispatch,
          outcome: 'unconfirmed',
          reason: 'proxy_editor_consumed_input',
          verificationNote: 'Focused field is a hidden editor proxy input that clears its buffer after consuming text; verify visually or read editor content.',
        };
      }
      const normTyped = normalizeRichTextValue(ctx.typedText);
      const normBefore = normalizeRichTextValue(ctx.beforeValue);
      const normAfter = normalizeRichTextValue(ctx.afterValue);
      const unchanged = ctx.kind === 'editable' || ctx.richText === true
        ? normAfter === normBefore
        : ctx.afterValue === ctx.beforeValue;
      if (ctx.typedText.length > 0 && unchanged) {
        return {
          verification: 'unconfirmed',
          dispatch,
          outcome: 'unconfirmed',
          valueMatch: false,
          reason: 'typed_text_not_retained',
        };
      }
      const retained = ctx.typedText.length === 0
        || String(ctx.afterValue).includes(ctx.typedText)
        || (normTyped.length > 0 && normAfter.includes(normTyped));
      if (retained) {
        return {
          verification: 'observed',
          dispatch,
          outcome: ctx.businessConfirmed === true ? 'confirmed' : 'unconfirmed',
          valueMatch: true,
          reason: ctx.businessConfirmed === true ? 'typed_text_confirmed' : 'local_typed_text_observed',
        };
      }
    }
  }

  // 7. scroll / focus / close_window direct state checks.
  if (action === 'focus') {
    return ctx.focused === true
      ? { verification: 'observed', dispatch, outcome: 'confirmed', reason: 'focus_confirmed' }
      : { verification: 'unconfirmed', dispatch, outcome: 'unconfirmed', reason: 'focus_not_confirmed' };
  }
  if (action === 'close_window') {
    return ctx.tabClosed === true
      ? { verification: 'observed', dispatch, outcome: 'confirmed', reason: 'tab_closed' }
      : { verification: 'sent', dispatch, outcome: 'unconfirmed', reason: 'tab_close_unconfirmed' };
  }
  if (action === 'scroll') {
    return (ctx.scrollMoved || ctx.atEdge)
      ? { verification: 'observed', dispatch, outcome: 'confirmed', reason: ctx.scrollMoved ? 'scroll_moved' : 'scroll_at_edge' }
      : { verification: 'sent', dispatch, outcome: 'unconfirmed', reason: 'scroll_no_movement' };
  }
  if (ctx.fileChooserIntercepted === true && !diagErrors) {
    return {
      verification: 'observed',
      dispatch,
      outcome: 'confirmed',
      reason: 'file_chooser_intercepted',
    };
  }

  // 7b. Trusted local <canvas> visual pixel-diff signal (strictly respects requiresTerminal & diagErrors).
  // NEVER synthesize freshCheck.ok = true; preserve requiresTerminal dependent write barriers.
  const visualDiff = ctx.visualDiff;
  const hasTrustedVisualDiff = Boolean(
    visualDiff
    && typeof visualDiff === 'object'
    && visualDiff.changed === true
    && visualDiff.ok !== false
    && visualDiff.incomparable !== true
  );
  if (hasTrustedVisualDiff && !diagErrors) {
    const rawBounds = visualDiff.changedBounds;
    const changedBounds = rawBounds && typeof rawBounds === 'object'
      ? {
          x: Number(rawBounds.x) || 0,
          y: Number(rawBounds.y) || 0,
          width: Number(rawBounds.width) || 0,
          height: Number(rawBounds.height) || 0,
        }
      : null;
    const evidence = {
      kind: 'canvas_visual_change',
      roiDiffRatio: Number.isFinite(Number(visualDiff.roiDiffRatio)) ? Number(visualDiff.roiDiffRatio) : 0,
      canvasDiffRatio: Number.isFinite(Number(visualDiff.canvasDiffRatio)) ? Number(visualDiff.canvasDiffRatio) : 0,
      changedBounds,
    };
    if (ctx.requiresTerminal === true) {
      return {
        verification: 'observed',
        dispatch,
        outcome: 'unconfirmed',
        reason: 'canvas_visual_change_requires_terminal_check',
        evidence,
        verificationNote: 'Local canvas pixel change was observed, which does not satisfy requiresTerminal=true; perform a minimal read-only check (e.g., accessibility_tree, element_info, or wait_for) to confirm terminal business state.',
      };
    }
    return {
      verification: 'observed',
      dispatch,
      outcome: 'confirmed',
      reason: 'canvas_visual_change_observed',
      evidence,
      verificationNote: 'Local canvas pixel change observed after action; this only proves visual rendering changed on the canvas—explicitly verify read-only if a business submission or persisted state change is expected.',
    };
  }

  // 8. Default: without explicit business evidence, NEVER fabricate outcome: 'confirmed'.
  const noObservedEffect = ctx.pageChange === 'unchanged'
    && !ctx.dialogOpened
    && !ctx.newTabOpened
    && !ctx.downloadStarted
    && !ctx.fileChooserIntercepted
    && !ctx.completedRequests
    && !hasTrustedVisualDiff
    && !(Array.isArray(ctx.transientNotices) && ctx.transientNotices.length > 0);

  return {
    verification: 'sent',
    dispatch,
    outcome: 'unconfirmed',
    reason: noObservedEffect ? 'no_observed_effect' : 'no_business_confirmation',
    ...(noObservedEffect ? { noObservedEffect: true } : {}),
  };
}

// ============================================================================
// Privacy-preserving Aggregate DiagnosticsRingBuffer
// Strictly stores ONLY aggregate counts:
//   network: [{ resourceType, status, count }]
//   console: [{ level, errorKind, count }]
// Zero URL, zero Header, zero Body, zero Console arguments or stack traces.
// ============================================================================

function normalizeConsoleErrorKind(rawKind, level) {
  const str = String(rawKind ?? '').trim();
  if (!str) return level === 'warning' ? 'ConsoleWarning' : 'ConsoleError';
  // Strictly allow fixed canonical error kinds only; arbitrary strings fold to 'Other'.
  return normalizeDiagnosticErrorKind(str);
}

function normalizeResourceType(rawType) {
  return normalizeDiagnosticResourceType(rawType);
}

export class DiagnosticsRingBuffer {
  constructor({
    windowMs = 15000,
    maxEvents = 256,
    maxBuckets = 64,
    maxDetailEntries = 10,
    maxCheckpoints = 20,
    slowThresholdMs = 3000,
    onlyErrors = false,
    now = () => Date.now(),
  } = {}) {
    this.windowMs = Math.max(100, Math.trunc(Number(windowMs) || 15000));
    this.maxEvents = Math.max(1, Math.trunc(Number(maxEvents) || 256));
    this.maxBuckets = Math.max(1, Math.trunc(Number(maxBuckets) || 64));
    this.maxDetailEntries = Math.max(1, Math.min(32, Math.trunc(Number(maxDetailEntries) || 10)));
    this.maxNetworkDetails = Math.min(8, this.maxDetailEntries);
    this.maxConsoleDetails = Math.min(6, this.maxDetailEntries);
    this.maxCheckpoints = Math.max(1, Math.min(64, Math.trunc(Number(maxCheckpoints) || 20)));
    this.slowThresholdMs = Math.max(100, Math.trunc(Number(slowThresholdMs) || 3000));
    this.onlyErrors = Boolean(onlyErrors);
    this._now = typeof now === 'function' ? now : () => Date.now();
    this.privacyCurtain = false;
    this.droppedCount = 0;
    this.droppedCheckpoints = 0;
    this.truncated = false;
    this._events = []; // { kind: 'net'|'con', ts, resourceType?, status?, level?, errorKind? }
    this._recentNetworkErrors = []; // opt-in pre-sanitized failed/slow XHR/Fetch waterfall (<=8, zero headers/cookies/bodies/query)
    this._recentConsoleErrors = []; // opt-in pre-sanitized recent console error/warning messages (<=6, <=140 chars, zero args/stack/secrets)
    this._checkpoints = []; // bounded sanitized navigation/state checkpoint metadata ring
  }

  setPrivacyCurtain(active) {
    this.privacyCurtain = Boolean(active);
  }

  clear() {
    this._events = [];
    this._recentNetworkErrors = [];
    this._recentConsoleErrors = [];
    this._checkpoints = [];
    this.droppedCount = 0;
    this.droppedCheckpoints = 0;
    this.truncated = false;
  }

  prune(now = this._now()) {
    const cutoff = now - this.windowMs;
    if (this._events.length) {
      let firstValid = 0;
      while (firstValid < this._events.length && this._events[firstValid].ts < cutoff) {
        firstValid++;
      }
      if (firstValid > 0) this._events.splice(0, firstValid);
    }
    if (this._recentNetworkErrors.length) {
      let i = 0;
      while (i < this._recentNetworkErrors.length && this._recentNetworkErrors[i].ts < cutoff) i++;
      if (i > 0) this._recentNetworkErrors.splice(0, i);
    }
    if (this._recentConsoleErrors.length) {
      let i = 0;
      while (i < this._recentConsoleErrors.length && this._recentConsoleErrors[i].ts < cutoff) i++;
      if (i > 0) this._recentConsoleErrors.splice(0, i);
    }
  }

  recordNetwork(event) {
    if (this.privacyCurtain) return false;
    if (!event || typeof event !== 'object') return false;
    const hasStatus = event.status !== undefined && event.status !== null && event.status !== '' && Number.isFinite(Number(event.status));
    const isLoadingFailed = event.loadingFailed === true || (hasStatus && Math.trunc(Number(event.status)) === 0) || !hasStatus;
    const status = hasStatus ? Math.trunc(Number(event.status)) : 0;
    const isFailed = status >= 400 || isLoadingFailed;
    if (this.onlyErrors && !isFailed) return false;

    const ts = Number.isFinite(event.timestamp) ? event.timestamp : this._now();
    this.prune(ts);

    // Aggregate bucket always ignores raw url, headers, cookies, body, query, and payloads.
    const rawType = event.resourceType ?? event.type;
    const resourceType = normalizeResourceType(rawType);
    if (this._events.length >= this.maxEvents) {
      this._events.shift();
      this.droppedCount += 1;
      this.truncated = true;
    }
    this._events.push({ kind: 'net', ts, resourceType, status });

    const isXhrOrFetch = resourceType === 'XHR' || resourceType === 'Fetch';
    const rawDuration = event.durationMs;
    const durationMs = rawDuration !== undefined && rawDuration !== null && rawDuration !== '' && Number.isFinite(Number(rawDuration)) && Number(rawDuration) >= 0
      ? Math.round(Number(rawDuration))
      : null;
    const isSlow = isXhrOrFetch && (event.slow === true || (durationMs !== null && durationMs >= this.slowThresholdMs));
    const waterfallEligible = (isXhrOrFetch && (isFailed || isSlow))
      || (isFailed && (!rawType || resourceType === 'Document' || resourceType === 'Other'));

    if (waterfallEligible) {
      const safeOriginPath = typeof event.url === 'string' && event.url.trim()
        ? sanitizeDiagnosticUrl(event.url)
        : (typeof event.originPath === 'string' && event.originPath.trim() ? sanitizeDiagnosticUrl(event.originPath) : '');
      const safeMethod = typeof event.method === 'string' && event.method.trim()
        ? event.method.trim().toUpperCase().replace(/[^A-Z]/g, '').slice(0, 10)
        : '';
      const rawErr = typeof event.errorText === 'string' && event.errorText.trim()
        ? event.errorText
        : (isLoadingFailed ? 'loadingFailed' : '');
      const safeErrorText = rawErr ? sanitizeDiagnosticMessage(rawErr, 140) : '';
      while (this._recentNetworkErrors.length >= this.maxNetworkDetails) {
        this._recentNetworkErrors.shift();
      }
      this._recentNetworkErrors.push({
        ts,
        method: safeMethod,
        originPath: safeOriginPath,
        ...(safeOriginPath ? { url: safeOriginPath } : {}),
        resourceType,
        status,
        errorText: safeErrorText,
        durationMs,
        ...(isLoadingFailed ? { loadingFailed: true } : {}),
        ...(isSlow && !isFailed ? { slow: true } : {}),
      });
    }
    return true;
  }

  recordConsole(event) {
    if (this.privacyCurtain) return false;
    if (!event || typeof event !== 'object') return false;
    const rawLevel = String(event.level ?? event.type ?? 'error').trim().toLowerCase();
    if (rawLevel === 'log' || rawLevel === 'info' || rawLevel === 'debug' || rawLevel === 'trace') return false;
    const level = rawLevel === 'warn' || rawLevel === 'warning' ? 'warning' : 'error';

    const ts = Number.isFinite(event.timestamp) ? event.timestamp : this._now();
    this.prune(ts);

    // Aggregate bucket always ignores args, message bodies, URLs, and stack traces.
    const errorKind = normalizeConsoleErrorKind(event.errorKind ?? event.name, level);
    if (this._events.length >= this.maxEvents) {
      this._events.shift();
      this.droppedCount += 1;
      this.truncated = true;
    }
    this._events.push({ kind: 'con', ts, level, errorKind });

    const rawMsg = typeof event.message === 'string' && event.message.trim()
      ? event.message
      : (typeof event.text === 'string' && event.text.trim() ? event.text : '');
    const safeMessage = rawMsg ? sanitizeDiagnosticMessage(rawMsg, 140) : '';
    while (this._recentConsoleErrors.length >= this.maxConsoleDetails) {
      this._recentConsoleErrors.shift();
    }
    this._recentConsoleErrors.push({
      ts,
      level,
      errorKind,
      message: safeMessage,
    });
    return true;
  }

  recordCheckpoint(checkpoint) {
    if (this.privacyCurtain) return false;
    if (!checkpoint || typeof checkpoint !== 'object') return false;
    const ts = Number.isFinite(checkpoint.timestamp)
      ? checkpoint.timestamp
      : (Number.isFinite(checkpoint.ts) ? checkpoint.ts : this._now());
    const safeUrl = typeof checkpoint.url === 'string' && checkpoint.url.trim()
      ? sanitizeDiagnosticUrl(checkpoint.url)
      : '';
    const safeTitle = typeof checkpoint.title === 'string' && checkpoint.title.trim()
      ? sanitizeDiagnosticMessage(checkpoint.title).slice(0, 80)
      : '';
    const safeStateId = typeof checkpoint.stateId === 'string' && checkpoint.stateId.trim()
      ? checkpoint.stateId.trim().replace(/[\x00-\x1f\x7f]+/g, '').slice(0, 40)
      : '';
    const safeFp = typeof checkpoint.viewportFingerprint === 'string' && checkpoint.viewportFingerprint.trim()
      ? checkpoint.viewportFingerprint.trim().replace(/[\x00-\x1f\x7f]+/g, '').slice(0, 40)
      : (typeof checkpoint.fingerprint === 'string' && checkpoint.fingerprint.trim()
          ? checkpoint.fingerprint.trim().replace(/[\x00-\x1f\x7f]+/g, '').slice(0, 40)
          : '');
    const historyEntryId =
      checkpoint.historyEntryId !== null &&
      checkpoint.historyEntryId !== undefined &&
      Number.isFinite(Number(checkpoint.historyEntryId))
        ? Math.trunc(Number(checkpoint.historyEntryId))
        : null;
    const docVersion =
      checkpoint.docVersion !== null && checkpoint.docVersion !== undefined && String(checkpoint.docVersion).trim() !== ''
        ? String(checkpoint.docVersion).trim().slice(0, 24)
        : null;
    const lane = String(checkpoint.lane ?? 'browser').trim().toLowerCase() === 'desktop' ? 'desktop' : 'browser';

    while (this._checkpoints.length >= this.maxCheckpoints) {
      this._checkpoints.shift();
      this.droppedCheckpoints += 1;
    }

    const entry = {
      ts,
      lane,
      ...(safeStateId ? { stateId: safeStateId } : {}),
      ...(historyEntryId !== null ? { historyEntryId } : {}),
      ...(safeUrl ? { url: safeUrl } : {}),
      ...(safeTitle ? { title: safeTitle } : {}),
      ...(docVersion !== null ? { docVersion } : {}),
      ...(safeFp ? { fingerprint: safeFp } : {}),
      ...(checkpoint.irreversible === true ? { irreversible: true } : {}),
    };
    this._checkpoints.push(entry);
    const { ts: _ignoredTs, ...publicCopy } = entry;
    return publicCopy;
  }

  recordNavigationCheckpoint(checkpoint) {
    return this.recordCheckpoint(checkpoint);
  }

  getCheckpoints({ limit } = {}) {
    if (this.privacyCurtain) return [];
    const maxItems = Number.isFinite(Number(limit)) && Number(limit) > 0
      ? Math.min(this.maxCheckpoints, Math.trunc(Number(limit)))
      : this.maxCheckpoints;
    return this._checkpoints.slice(-maxItems).map(({ ts: _ts, ...rest }) => ({ ...rest }));
  }

  getLatestCheckpoint() {
    if (this.privacyCurtain || this._checkpoints.length === 0) return null;
    const { ts: _ts, ...rest } = this._checkpoints[this._checkpoints.length - 1];
    return { ...rest };
  }

  snapshot(nowOrOptions, maybeOptions) {
    let now;
    let includeDetails = false;
    let optPrivacyCurtain = false;
    let sinceMs = null;
    if (nowOrOptions && typeof nowOrOptions === 'object') {
      now = Number.isFinite(nowOrOptions.now) ? nowOrOptions.now : this._now();
      includeDetails = nowOrOptions.includeDetails === true;
      optPrivacyCurtain = nowOrOptions.privacyCurtain === true;
      if (Number.isFinite(nowOrOptions.sinceMs)) sinceMs = nowOrOptions.sinceMs;
    } else {
      now = Number.isFinite(nowOrOptions) ? nowOrOptions : this._now();
      includeDetails = maybeOptions?.includeDetails === true;
      optPrivacyCurtain = maybeOptions?.privacyCurtain === true;
      if (Number.isFinite(maybeOptions?.sinceMs)) sinceMs = maybeOptions.sinceMs;
    }
    const effectivePrivacyCurtain = this.privacyCurtain || optPrivacyCurtain;
    this.prune(now);
    const netBuckets = new Map();
    const conBuckets = new Map();
    let bucketOverflow = false;

    for (const ev of this._events) {
      if (sinceMs !== null && ev.ts < sinceMs) continue;
      if (ev.kind === 'net') {
        const key = `${ev.resourceType}\x1f${ev.status}`;
        const existing = netBuckets.get(key);
        if (existing) {
          existing.count += 1;
        } else if (netBuckets.size < this.maxBuckets) {
          netBuckets.set(key, { resourceType: ev.resourceType, status: ev.status, count: 1 });
        } else {
          bucketOverflow = true;
        }
      } else {
        const key = `${ev.level}\x1f${ev.errorKind}`;
        const existing = conBuckets.get(key);
        if (existing) {
          existing.count += 1;
        } else if (conBuckets.size < this.maxBuckets) {
          conBuckets.set(key, { level: ev.level, errorKind: ev.errorKind, count: 1 });
        } else {
          bucketOverflow = true;
        }
      }
    }

    const base = {
      windowMs: this.windowMs,
      truncated: this.truncated || bucketOverflow,
      droppedCount: this.droppedCount,
      network: [...netBuckets.values()],
      console: [...conBuckets.values()],
    };
    if (includeDetails && !effectivePrivacyCurtain) {
      const netDetails = (sinceMs !== null
        ? this._recentNetworkErrors.filter(e => e.ts >= sinceMs)
        : this._recentNetworkErrors).slice(-this.maxNetworkDetails);
      const conDetails = (sinceMs !== null
        ? this._recentConsoleErrors.filter(e => e.ts >= sinceMs)
        : this._recentConsoleErrors).slice(-this.maxConsoleDetails);
      base.details = {
        networkErrors: netDetails.map(({ ts, ...rest }) => ({ ...rest })),
        consoleMessages: conDetails.map(({ ts, ...rest }) => ({ ...rest })),
        ...(this._checkpoints.length > 0
          ? { checkpoints: this._checkpoints.map(({ ts, ...rest }) => ({ ...rest })) }
          : {}),
        ...(this.droppedCheckpoints > 0 ? { droppedCheckpoints: this.droppedCheckpoints } : {}),
      };
    }
    return base;
  }

  snapshotDetails(nowOrOptions = this._now()) {
    if (nowOrOptions && typeof nowOrOptions === 'object') {
      return this.snapshot({ ...nowOrOptions, includeDetails: true });
    }
    return this.snapshot(nowOrOptions, { includeDetails: true });
  }
}

const URL_SENSITIVE_KEY_RE = /(?:^|[-_.])(?:token|access[-_]?token|id[-_]?token|refresh[-_]?token|key|apikey|api[-_]?key|sig|sign|signature|auth|authorization|oauth|session|sessid|jsessionid|phpsessid|sid|code|otp|ticket|pass|passwd|password|pwd|secret|client[-_]?secret|cookie|cookies|jwt|bearer|credential|credentials)(?:$|[-_.])|(?:token|apikey|passwd|password|secret|cookie|jwt|session|oauth|bearer)/i;
const URL_SENSITIVE_VALUE_RE = /^(?:eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*|Bearer\s+\S+|(?:sk|pk|ghp|gho|ghu|glpat|xox[baprs])[-_][A-Za-z0-9_-]{8,})$/i;

function isSensitiveUrlParam(key, val) {
  const k = String(key ?? '').trim();
  const v = String(val ?? '').trim();
  if (k && URL_SENSITIVE_KEY_RE.test(k)) return true;
  if (v && URL_SENSITIVE_VALUE_RE.test(v)) return true;
  return false;
}

function redactParamListString(rawQuery) {
  if (!rawQuery) return '';
  return rawQuery
    .split('&')
    .map(part => {
      if (!part) return part;
      const eq = part.indexOf('=');
      if (eq < 0) {
        return URL_SENSITIVE_VALUE_RE.test(part) ? '[redacted]' : part;
      }
      const rawKey = part.slice(0, eq);
      const rawVal = part.slice(eq + 1);
      let decodedKey = rawKey;
      let decodedVal = rawVal;
      try { decodedKey = decodeURIComponent(rawKey.replace(/\+/g, ' ')); } catch {}
      try { decodedVal = decodeURIComponent(rawVal.replace(/\+/g, ' ')); } catch {}
      if (isSensitiveUrlParam(decodedKey, decodedVal)) {
        return `${rawKey}=[redacted]`;
      }
      return part;
    })
    .join('&');
}

export function redactSensitiveUrlSecrets(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return rawUrl ?? '';
  try {
    const u = new URL(rawUrl);
    if (!['http:', 'https:', 'ws:', 'wss:', 'file:'].includes(u.protocol)) {
      return rawUrl;
    }
    const hasCreds = Boolean(u.username || u.password);
    const originPart = u.protocol === 'file:'
      ? 'file://'
      : (hasCreds ? `${u.protocol}//[redacted]@${u.host}` : u.origin);
    const rawSearch = u.search ? u.search.slice(1) : '';
    const safeSearch = rawSearch ? `?${redactParamListString(rawSearch)}` : '';
    let safeHash = '';
    if (u.hash && u.hash.length > 1) {
      const frag = u.hash.slice(1);
      const qIdx = frag.indexOf('?');
      if (qIdx >= 0) {
        const fragPath = frag.slice(0, qIdx).replace(/eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*/g, '[redacted]');
        const fragQuery = redactParamListString(frag.slice(qIdx + 1));
        safeHash = `#${fragPath}?${fragQuery}`;
      } else if (frag.includes('=')) {
        safeHash = `#${redactParamListString(frag)}`;
      } else if (/eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*/.test(frag)) {
        safeHash = `#${frag.replace(/eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*/g, '[redacted]')}`;
      } else {
        safeHash = u.hash;
      }
    }
    return `${originPart}${u.pathname}${safeSearch}${safeHash}`;
  } catch {
    return rawUrl.replace(/eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*/g, '[redacted]');
  }
}

function sanitizePathSegments(pathname) {
  return String(pathname ?? '')
    .split('/')
    .map(seg => {
      if (!seg) return '';
      if (/^eyJ[A-Za-z0-9_-]{8,}/.test(seg)) return '[redacted]';
      if (/^[0-9a-f]{24,}$/i.test(seg)) return '[redacted]';
      if (/^(?:sk|pk|ghp|gho|ghu|glpat|xox[baprs])[-_][A-Za-z0-9_-]{8,}$/i.test(seg)) return '[redacted]';
      if (/^(?:AKIA|ASIA)[0-9A-Z]{16}$/.test(seg) || /^AIza[0-9A-Za-z_-]{20,}$/.test(seg)) return '[redacted]';
      if (/^(?:token|secret|key|apikey|api_key|auth|session|password|passwd|sig|signature)[=:].+$/i.test(seg)) return '[redacted]';
      if (/@/.test(seg)) return '[redacted]';
      return seg;
    })
    .join('/');
}

export function sanitizeDiagnosticUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('/')) {
    const pathOnly = trimmed.split(/[?#]/, 1)[0];
    return sanitizePathSegments(pathOnly).slice(0, 160);
  }
  try {
    const u = new URL(trimmed);
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol)) {
      return `${u.protocol}[redacted]`;
    }
    const safePath = sanitizePathSegments(u.pathname);
    return `${u.origin}${safePath}`.slice(0, 160);
  } catch {
    return '[invalid-url]';
  }
}

export function sanitizeDiagnosticMessage(rawMsg, maxLen = 140) {
  const limit = Number.isFinite(Number(maxLen)) && Number(maxLen) > 0 ? Math.trunc(Number(maxLen)) : 140;
  const str = String(rawMsg ?? '')
    .replace(/https?:\/\/[^\s"'<>)\]}]+/gi, m => sanitizeDiagnosticUrl(m))
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/Basic\s+[A-Za-z0-9+/=]{6,}/gi, 'Basic [redacted]')
    .replace(/eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*/g, '[redacted]')
    .replace(/\b(?:sk|pk|ghp|gho|ghu|glpat|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/gi, '[redacted]')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[redacted]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[redacted]')
    .replace(/\b(?:token|access_token|id_token|refresh_token|apikey|api_key|api-key|key|secret|client_secret|password|passwd|pwd|auth|authorization|set-cookie|cookie|cookies|session|sessid|sid|csrf|xsrf|credential|credentials)\s*[=:]\s*\S+/gi, '[redacted]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted]')
    .replace(/(?<!\d)\d{6,}(?!\d)/g, '[redacted]')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (str.length <= limit) return str;
  return limit > 1 ? `${str.slice(0, limit - 1)}…` : str.slice(0, limit);
}

function compactOriginPathForSummary(rawOriginPath) {
  const safe = sanitizeDiagnosticUrl(rawOriginPath);
  if (!safe || safe === '[invalid-url]') return '';
  if (safe.startsWith('/')) return safe.slice(0, 80);
  try {
    const u = new URL(safe);
    return (u.pathname || '/').slice(0, 80);
  } catch {
    return safe.slice(0, 80);
  }
}

export function formatRecentFailuresSummary(snapshot, { maxItems = 4 } = {}) {
  if (!snapshot || typeof snapshot !== 'object') return [];
  if (snapshot.privacyCurtain === true) return [];
  const details = snapshot.details;
  if (!details || typeof details !== 'object') return [];
  const limit = Number.isFinite(Number(maxItems)) ? Math.max(0, Math.trunc(Number(maxItems))) : 4;
  if (limit === 0) return [];

  const netLines = [];
  const netSeen = new Set();
  const netList = Array.isArray(details.networkErrors) ? details.networkErrors : [];
  for (const entry of netList.slice(-8)) {
    if (!entry || typeof entry !== 'object') continue;
    const method = typeof entry.method === 'string'
      ? entry.method.trim().toUpperCase().replace(/[^A-Z]/g, '').slice(0, 10)
      : '';
    const compactPath = compactOriginPathForSummary(entry.originPath ?? entry.url ?? '');
    const target = [method, compactPath].filter(Boolean).join(' ') || normalizeResourceType(entry.resourceType);
    const status = Number.isFinite(Number(entry.status)) ? Math.trunc(Number(entry.status)) : 0;
    const durationMs = entry.durationMs !== undefined && entry.durationMs !== null && Number.isFinite(Number(entry.durationMs)) && Number(entry.durationMs) >= 0
      ? Math.round(Number(entry.durationMs))
      : null;
    let line = '';
    if (status >= 400) {
      line = `${target} -> ${status}`;
    } else if (entry.loadingFailed === true || status === 0) {
      const errTok = sanitizeDiagnosticMessage(entry.errorText || 'loadingFailed', 48) || 'loadingFailed';
      line = `${target} -> ${errTok}`;
    } else if (status > 0 && durationMs !== null) {
      line = `${target} -> ${status} (${durationMs}ms)`;
    } else if (durationMs !== null) {
      line = `${target} -> slow (${durationMs}ms)`;
    }
    if (line && !netSeen.has(line)) {
      netSeen.add(line);
      netLines.push(line);
    }
  }
  const lines = netLines.length > limit ? netLines.slice(-limit) : [...netLines];
  const seen = new Set(lines);

  if (lines.length < limit) {
    const conList = Array.isArray(details.consoleMessages) ? details.consoleMessages : [];
    const errMsgs = conList.filter(c => c && c.level !== 'warning');
    const warnMsgs = conList.filter(c => c && c.level === 'warning');
    const conLines = [];
    const conSeen = new Set(seen);
    for (const entry of [...errMsgs, ...warnMsgs].slice(-6)) {
      if (!entry || typeof entry !== 'object') continue;
      const lvl = entry.level === 'warning' ? 'warn' : 'error';
      const kind = normalizeConsoleErrorKind(entry.errorKind, entry.level);
      const msg = sanitizeDiagnosticMessage(entry.message ?? '', 80);
      const line = msg ? `console.${lvl} ${kind}: ${msg}` : `console.${lvl} ${kind}`;
      if (line && !conSeen.has(line)) {
        conSeen.add(line);
        conLines.push(line);
      }
    }
    const remaining = limit - lines.length;
    lines.push(...(conLines.length > remaining ? conLines.slice(-remaining) : conLines));
  }

  return lines;
}

// ============================================================================
// Zero-dependency Markdown Article Extraction from Outline
// ============================================================================

function parseOutlineLineText(line) {
  if (typeof line?.plain === 'string') return line.plain.trim();
  const raw = String(line?.text ?? '').trim().replace(/^\[[^\]\s]+\]\s+/, '');
  const match = /^([a-zA-Z0-9_-]+)\s+"([\s\S]*?)"(?:\s+|$)/.exec(raw);
  if (match) return match[2].trim();
  return raw;
}

function inferOutlineRole(line) {
  if (typeof line?.role === 'string' && line.role) return line.role;
  return String(line?.text ?? '').trim().replace(/^\[[^\]\s]+\]\s+/, '').split(/\s+/, 1)[0] || 'StaticText';
}

const EXTENSION_WIDGET_GROUP_RE = /^(?:grammarly-integration|grammarly-desktop-integration)$/i;
const BARE_CONTAINER_ROLES = new Set([
  'main', 'article', 'region', 'list', 'group', 'form', 'dialog', 'document',
  'iframe', 'Iframe', 'page', 'RootWebArea', 'WebArea', 'generic',
  'section', 'sectionheader', 'sectionfooter', 'table', 'row', 'rowgroup', 'cell',
  'LayoutTable', 'LayoutTableRow', 'LayoutTableCell', 'image', 'img',
]);

export function extractIframeSubtreeLines(lines) {
  const list = Array.isArray(lines) ? lines : [];
  const out = [];
  let iframeDepth = null;
  for (const raw of list) {
    const line = typeof raw === 'string' ? { depth: 0, text: raw } : (raw && typeof raw === 'object' ? raw : null);
    if (!line) continue;
    const depth = Math.max(0, Number.isInteger(line.depth) ? line.depth : 0);
    const role = inferOutlineRole(line);
    if (iframeDepth !== null && depth <= iframeDepth) {
      iframeDepth = null;
    }
    if (iframeDepth !== null) {
      out.push(line);
      continue;
    }
    if (role === 'iframe' || role === 'Iframe') {
      iframeDepth = depth;
    }
  }
  return out;
}

function safeMarkdownUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl);
    if (!SAFE_URL_PROTOCOLS.has(parsed.protocol)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function extractArticleFromOutline(lines, meta = {}) {
  const list = Array.isArray(lines) ? lines : [];
  const blocks = [];
  let omittedNoiseLines = 0;
  let noiseDepth = null;
  let listBaseDepth = null;
  let sawH1 = false;

  for (const raw of list) {
    const line = typeof raw === 'string' ? { depth: 0, text: raw } : (raw && typeof raw === 'object' ? raw : null);
    if (!line) continue;
    const depth = Math.max(0, Number.isInteger(line.depth) ? line.depth : 0);
    const role = inferOutlineRole(line);

    // Exit noise subtree once depth returns to or above noise root.
    if (noiseDepth !== null && depth <= noiseDepth) {
      noiseDepth = null;
    }
    if (noiseDepth !== null) {
      omittedNoiseLines++;
      continue;
    }
    if (CHROME_NOISE_ROLES.has(role)) {
      noiseDepth = depth;
      omittedNoiseLines++;
      continue;
    }

    // Security boundary: never extract form input values into article prose.
    if (SENSITIVE_INPUT_ROLES.has(role) || role === 'button') {
      omittedNoiseLines++;
      continue;
    }

    // Skip browser-extension injected widget subtrees (e.g. Grammarly status JSON).
    if (role === 'group' && EXTENSION_WIDGET_GROUP_RE.test(parseOutlineLineText(line))) {
      noiseDepth = depth;
      omittedNoiseLines++;
      continue;
    }

    // Skip container-only structural headings like bare `main` / `article` / `list` / `iframe` / `page`.
    if (BARE_CONTAINER_ROLES.has(role) && !line.plain) {
      const stripped = parseOutlineLineText(line);
      if (!stripped || stripped === role) continue;
    }

    const content = parseOutlineLineText(line);
    if (!content) continue;

    if (role === 'heading') {
      listBaseDepth = null;
      const lvl = Math.min(6, Math.max(1, Number.isInteger(line.level) ? line.level : Math.min(6, depth + 1)));
      if (lvl === 1) sawH1 = true;
      blocks.push(`${'#'.repeat(lvl)} ${content}`);
      continue;
    }

    if (role === 'code' || role === 'Pre' || role === 'pre') {
      listBaseDepth = null;
      const lang = String(line.lang ?? '').replace(/[^A-Za-z0-9_+-]/g, '');
      blocks.push(`\`\`\`${lang}\n${content}\n\`\`\``);
      continue;
    }

    if (role === 'blockquote') {
      listBaseDepth = null;
      blocks.push(content.split('\n').map(l => `> ${l}`).join('\n'));
      continue;
    }

    if (role === 'listitem') {
      if (listBaseDepth === null || depth < listBaseDepth) listBaseDepth = depth;
      const nest = Math.min(3, Math.max(0, depth - listBaseDepth));
      blocks.push(`${'  '.repeat(nest)}- ${content}`);
      continue;
    }

    if (role === 'link') {
      const safeHref = safeMarkdownUrl(line.href ?? line.url);
      blocks.push(safeHref ? `[${content}](${safeHref})` : content);
      continue;
    }

    // Regular paragraph / text content.
    listBaseDepth = null;
    blocks.push(content);
  }

  const title = typeof meta?.title === 'string' ? meta.title.trim() : '';
  if (title && !sawH1) {
    blocks.unshift(`# ${title}`);
  }

  const markdown = blocks.join('\n\n');
  return {
    markdown,
    title,
    blocks,
    omittedNoiseLines,
    extractionSource: 'outline',
  };
}

// ============================================================================
// Viewport Fingerprinting & Strict Shift Invalidation
// ============================================================================

function normalizeViewport(vp) {
  const src = vp && typeof vp === 'object' ? vp : {};
  const round3 = v => Math.round((Number(v) || 1) * 1000) / 1000;
  return {
    dpr: round3(src.dpr ?? src.devicePixelRatio ?? 1),
    pageScale: round3(src.pageScale ?? 1),
    scrollX: Math.round(Number(src.scrollX ?? src.pageX ?? 0) || 0),
    scrollY: Math.round(Number(src.scrollY ?? src.pageY ?? 0) || 0),
    width: Math.round(Number(src.width ?? src.clientWidth ?? 0) || 0),
    height: Math.round(Number(src.height ?? src.clientHeight ?? 0) || 0),
    url: String(src.url ?? ''),
    document: src.document ?? null,
    documentVersion: src.documentVersion ?? null,
  };
}

export function createViewportFingerprint(vp) {
  const norm = normalizeViewport(vp);
  const digest = createHash('sha1')
    .update(JSON.stringify([
      norm.dpr,
      norm.pageScale,
      norm.scrollX,
      norm.scrollY,
      norm.width,
      norm.height,
      norm.url,
      norm.document,
      norm.documentVersion,
    ]))
    .digest('hex')
    .slice(0, 12);

  return {
    fingerprint: `vf_${digest}`,
    ...norm,
  };
}

export function verifyViewportFingerprint(expected, actual, { scrollTolerancePx = 0 } = {}) {
  const current = actual?.fingerprint ? actual : createViewportFingerprint(actual);

  if (typeof expected === 'string') {
    const ok = expected === current.fingerprint;
    return ok
      ? { ok: true, code: null, changedFields: [], expected, current: current.fingerprint }
      : {
          ok: false,
          code: 'BROWSER_VIEWPORT_CHANGED',
          changedFields: ['fingerprint'],
          expected,
          current: current.fingerprint,
          suggestedAction: 'retake_screenshot_before_coordinate_action',
        };
  }

  if (!expected || typeof expected !== 'object') {
    return {
      ok: false,
      code: 'BROWSER_VIEWPORT_CHANGED',
      changedFields: ['fingerprint'],
      expected: null,
      current: current.fingerprint,
      suggestedAction: 'retake_screenshot_before_coordinate_action',
    };
  }

  const exp = expected.fingerprint ? expected : createViewportFingerprint(expected);
  const changedFields = [];

  if (exp.dpr !== current.dpr) changedFields.push('dpr');
  if (exp.pageScale !== current.pageScale) changedFields.push('pageScale');
  if (Math.abs(exp.scrollX - current.scrollX) > scrollTolerancePx) changedFields.push('scrollX');
  if (Math.abs(exp.scrollY - current.scrollY) > scrollTolerancePx) changedFields.push('scrollY');
  if (exp.width !== current.width) changedFields.push('width');
  if (exp.height !== current.height) changedFields.push('height');
  if (exp.url !== current.url) changedFields.push('url');
  if (exp.document !== null && current.document !== null && exp.document !== current.document) {
    changedFields.push('document');
  }
  if (exp.documentVersion !== null && current.documentVersion !== null && exp.documentVersion !== current.documentVersion) {
    changedFields.push('documentVersion');
  }

  if (changedFields.length > 0) {
    return {
      ok: false,
      code: 'BROWSER_VIEWPORT_CHANGED',
      changedFields,
      expected: exp.fingerprint,
      current: current.fingerprint,
      deltaScroll: [current.scrollX - exp.scrollX, current.scrollY - exp.scrollY],
      suggestedAction: 'retake_screenshot_before_coordinate_action',
    };
  }

  return {
    ok: true,
    code: null,
    changedFields: [],
    expected: exp.fingerprint,
    current: current.fingerprint,
    deltaScroll: [0, 0],
  };
}
