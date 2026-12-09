import { closeSync, lstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import {
  MAX_SELECTOR_LENGTH,
  MAX_WORKFLOW_STEPS,
  classifyWorkflowClickRisk,
  cleanTextHint,
  createDraftObject,
  isSensitiveFieldMeta,
  nextNeutralInputKey,
  sanitizeUrlForWorkflow
} from './workflow-recorder.mjs';

const UNSUPPORTED_PREFIX_RE = /^(?:xpath|pierce)\//i;
const MAX_JSON_DEPTH = 32;
const MAX_DEVTOOLS_BYTES = 512 * 1024;
const UNC_OR_FILE_URL_RE = /^(?:[\\/]{2}|[\\/]\?[\\/]|file:\/\/)/i;

function checkMaxDepth(value, depth = 0) {
  if (depth > MAX_JSON_DEPTH) {
    throw Error(`WORKFLOW_IMPORT_INVALID: DevTools Recorder JSON exceeds maximum nesting depth (${MAX_JSON_DEPTH}).`);
  }
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) checkMaxDepth(item, depth + 1);
  } else {
    for (const key of Object.keys(value)) checkMaxDepth(value[key], depth + 1);
  }
}

function attrEscape(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function parseAriaSelector(raw) {
  const body = raw.slice('aria/'.length).trim();
  if (!body) return null;
  const roleMatch = /^(.*?)\[role=(?:"([^"]+)"|'([^']+)'|([^\]\s]+))\]\s*$/.exec(body);
  if (roleMatch) {
    const label = roleMatch[1].trim();
    const role = (roleMatch[2] ?? roleMatch[3] ?? roleMatch[4] ?? '').trim();
    if (label && role) {
      return `[role="${attrEscape(role)}"][aria-label="${attrEscape(label)}"]`;
    }
    if (label) return `[aria-label="${attrEscape(label)}"]`;
    if (role) return `[role="${attrEscape(role)}"]`;
    return null;
  }
  return `[aria-label="${attrEscape(body)}"]`;
}

function extractDevtoolsSelectors(rawSelectors) {
  if (!Array.isArray(rawSelectors) || !rawSelectors.length) return null;
  const cssCandidates = [];
  const ariaCandidates = [];
  let textHint;
  let textSelector;
  let sawMultiSegment = false;

  const pushUnique = (list, value) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > MAX_SELECTOR_LENGTH || /[\x00-\x1f\x7f]/.test(trimmed)) return;
    if (!list.includes(trimmed)) list.push(trimmed);
  };

  for (const chain of rawSelectors) {
    if (!Array.isArray(chain)) continue;
    if (chain.length > 1) {
      sawMultiSegment = true;
      continue;
    }
    if (chain.length !== 1) continue;
    const raw = chain[0];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || UNSUPPORTED_PREFIX_RE.test(trimmed)) continue;
    if (/^aria\//i.test(trimmed)) {
      const parsed = parseAriaSelector(trimmed);
      if (parsed) {
        pushUnique(ariaCandidates, parsed);
        textHint ??= cleanTextHint(trimmed.slice('aria/'.length).replace(/\[role=.*\]$/, ''), 80);
      }
      continue;
    }
    if (/^text\//i.test(trimmed)) {
      const txt = cleanTextHint(trimmed.slice('text/'.length), 80);
      if (txt) {
        textHint ??= txt;
        textSelector ??= `text=${txt}`;
      }
      continue;
    }
    pushUnique(cssCandidates, trimmed);
  }

  const ordered = [...cssCandidates, ...ariaCandidates];
  if (!ordered.length && textSelector) ordered.push(textSelector);
  if (!ordered.length) {
    if (sawMultiSegment) {
      throw Error('WORKFLOW_IMPORT_UNSUPPORTED_STEP: multi-segment shadow/frame selector chains are not supported without a single-element fallback.');
    }
    return null;
  }
  return {
    selector: ordered[0],
    fallbackSelectors: ordered.slice(1, 4),
    ...(textHint ? { textHint } : {})
  };
}

function hintFromSelector(selector, textHint) {
  if (textHint) return textHint;
  const attr = /\[(?:name|aria-label|data-testid|data-test|data-cy)="([^"]+)"\]/i.exec(selector);
  if (attr?.[1]) return attr[1];
  const id = /^#([A-Za-z_][A-Za-z0-9_-]*)/.exec(selector);
  if (id?.[1]) return id[1];
  return undefined;
}

function clampTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 5000;
  return Math.max(100, Math.min(60000, Math.round(n)));
}

export function parseDevtoolsJson(devtoolsJson) {
  let parsed = devtoolsJson;
  if (typeof devtoolsJson === 'string') {
    if (Buffer.byteLength(devtoolsJson, 'utf8') > MAX_DEVTOOLS_BYTES) {
      throw Error('WORKFLOW_IMPORT_INVALID: DevTools Recorder JSON exceeds 512 KiB.');
    }
    try {
      parsed = JSON.parse(devtoolsJson);
    } catch {
      throw Error('WORKFLOW_IMPORT_INVALID: invalid DevTools Recorder JSON.');
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Error('WORKFLOW_IMPORT_INVALID: DevTools Recorder payload must be a JSON object.');
  }
  checkMaxDepth(parsed);
  if (typeof parsed.title !== 'string' || !parsed.title.trim() || /[\x00-\x1f\x7f]/.test(parsed.title) || [...parsed.title.trim()].length > 200) {
    throw Error('WORKFLOW_IMPORT_INVALID: DevTools Recorder JSON requires a valid title.');
  }
  if (!Array.isArray(parsed.steps) || parsed.steps.length === 0) {
    throw Error('WORKFLOW_IMPORT_INVALID: DevTools Recorder JSON requires a non-empty steps array.');
  }
  if (parsed.steps.length > MAX_WORKFLOW_STEPS) {
    throw Error(`WORKFLOW_IMPORT_INVALID: DevTools Recorder JSON exceeds the ${MAX_WORKFLOW_STEPS}-step limit.`);
  }
  return parsed;
}

function extractAssertedNavigationWaits(rawStep, stepIndex, timeoutHint) {
  if (rawStep.assertedEvents === undefined) return [];
  if (!Array.isArray(rawStep.assertedEvents)) {
    throw Error(`WORKFLOW_IMPORT_INVALID: step ${stepIndex + 1} assertedEvents must be an array.`);
  }
  const waits = [];
  for (const evt of rawStep.assertedEvents) {
    if (!evt || typeof evt !== 'object' || Array.isArray(evt)) {
      throw Error(`WORKFLOW_IMPORT_INVALID: step ${stepIndex + 1} has invalid assertedEvent.`);
    }
    if (evt.frame !== undefined) {
      throw Error(`WORKFLOW_IMPORT_UNSUPPORTED_FRAME: step ${stepIndex + 1} assertedEvent targets an iframe.`);
    }
    if (evt.target !== undefined && evt.target !== 'main') {
      throw Error(`WORKFLOW_IMPORT_UNSUPPORTED_STEP: step ${stepIndex + 1} assertedEvent targets a non-main frame or tab.`);
    }
    if (evt.type !== 'navigation') {
      throw Error(`WORKFLOW_IMPORT_UNSUPPORTED_STEP: step ${stepIndex + 1} assertedEvent type (${String(evt.type)}) is not supported.`);
    }
    if (typeof evt.url === 'string' && evt.url.trim()) {
      let sanitized;
      try {
        sanitized = sanitizeUrlForWorkflow(evt.url);
      } catch (error) {
        throw Error(`WORKFLOW_IMPORT_INVALID: step ${stepIndex + 1} assertedEvent (${error.message})`);
      }
      waits.push({
        type: 'wait_for',
        urlPrefix: sanitized.urlTemplate,
        ...(sanitized.queryOrHashRedacted ? { queryOrHashRedacted: true } : {}),
        timeoutMs: clampTimeout(timeoutHint)
      });
    }
  }
  return waits;
}

export function importDevtoolsFromFile(devtoolsPath, options = {}) {
  const filePath = String(devtoolsPath ?? '').trim();
  if (!filePath || filePath.includes('\0') || UNC_OR_FILE_URL_RE.test(filePath) || !path.isAbsolute(filePath)) {
    throw Error('WORKFLOW_IMPORT_INVALID: devtoolsPath must be a local absolute path to a JSON file.');
  }
  let rawText;
  let fd;
  try {
    const info = lstatSync(filePath);
    if (!info.isFile() || info.size > MAX_DEVTOOLS_BYTES) {
      throw Error('WORKFLOW_IMPORT_INVALID: DevTools JSON file must be a regular local file <= 512 KiB.');
    }
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(MAX_DEVTOOLS_BYTES + 1);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead !== info.size || bytesRead > MAX_DEVTOOLS_BYTES) {
      throw Error('WORKFLOW_IMPORT_INVALID: DevTools JSON file changed while reading or exceeds 512 KiB.');
    }
    rawText = buf.subarray(0, bytesRead).toString('utf8');
  } catch (error) {
    if (error.message?.startsWith('WORKFLOW_IMPORT_')) throw error;
    throw Error('WORKFLOW_IMPORT_INVALID: unable to read DevTools JSON file.');
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
  return importDevtoolsRecording(rawText, options);
}

export function importDevtoolsRecording(devtoolsJson, { title, description, now } = {}) {
  const parsed = parseDevtoolsJson(devtoolsJson);
  const steps = [];
  const usedKeys = new Set();
  let expectedOrigin = '';
  let expectedRoute = '';
  let expectedRouteQueryOrHashRedacted = false;
  let currentRoute = '';
  let currentRouteQueryOrHashRedacted = false;
  let viewport;
  let pendingEnterKeyDown = false;

  for (const [index, rawStep] of parsed.steps.entries()) {
    if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) {
      throw Error(`WORKFLOW_IMPORT_INVALID: step ${index + 1} must be an object.`);
    }
    if (rawStep.frame !== undefined) {
      throw Error(`WORKFLOW_IMPORT_UNSUPPORTED_FRAME: step ${index + 1} targets an iframe, which is not supported in 0.6.9.`);
    }
    if (rawStep.target !== undefined && rawStep.target !== 'main') {
      throw Error(`WORKFLOW_IMPORT_UNSUPPORTED_STEP: step ${index + 1} targets non-main frame/tab (${String(rawStep.target).slice(0, 40)}), which is not supported in 0.6.9.`);
    }
    const type = String(rawStep.type ?? '');
    if (!type) {
      throw Error(`WORKFLOW_IMPORT_INVALID: step ${index + 1} is missing type.`);
    }
    if (type !== 'keyUp') pendingEnterKeyDown = type === 'keyDown' && rawStep.key === 'Enter' ? pendingEnterKeyDown : false;

    const assertedWaits = extractAssertedNavigationWaits(rawStep, index, rawStep.timeout);

    switch (type) {
      case 'setViewport': {
        const w = Number(rawStep.width);
        const h = Number(rawStep.height);
        if (!Number.isInteger(w) || !Number.isInteger(h) || w < 100 || h < 100 || w > 7680 || h > 4320) {
          throw Error(`WORKFLOW_IMPORT_INVALID: step ${index + 1} has invalid viewport dimensions.`);
        }
        viewport = { width: w, height: h };
        break;
      }

      case 'navigate': {
        if (typeof rawStep.url !== 'string' || !rawStep.url.trim()) {
          throw Error(`WORKFLOW_IMPORT_INVALID: step ${index + 1} navigate requires url.`);
        }
        let sanitized;
        try {
          sanitized = sanitizeUrlForWorkflow(rawStep.url);
        } catch (error) {
          throw Error(`WORKFLOW_IMPORT_INVALID: step ${index + 1} (${error.message})`);
        }
        expectedOrigin ||= sanitized.origin;
        if (!expectedRoute) {
          expectedRoute = sanitized.urlTemplate;
          expectedRouteQueryOrHashRedacted = sanitized.queryOrHashRedacted;
        }
        currentRoute = sanitized.urlTemplate;
        currentRouteQueryOrHashRedacted = sanitized.queryOrHashRedacted;
        steps.push({
          type: 'navigate',
          urlTemplate: sanitized.urlTemplate,
          origin: sanitized.origin,
          ...(sanitized.queryOrHashRedacted ? { queryOrHashRedacted: true } : {})
        });
        break;
      }

      case 'click':
      case 'doubleClick': {
        if (rawStep.button !== undefined && rawStep.button !== 'primary') {
          throw Error(`WORKFLOW_IMPORT_UNSUPPORTED_STEP: step ${index + 1} (${type} button=${String(rawStep.button).slice(0, 24)}) is not supported; only primary clicks are supported.`);
        }
        const extracted = extractDevtoolsSelectors(rawStep.selectors);
        if (!extracted) {
          throw Error(`WORKFLOW_IMPORT_INVALID: step ${index + 1} (${type}) has no supported CSS, aria, or text selector.`);
        }
        const risk = classifyWorkflowClickRisk({
          selector: extracted.selector,
          fallbackSelectors: extracted.fallbackSelectors,
          textHint: extracted.textHint
        });
        steps.push({
          type: 'click',
          ...(type === 'doubleClick' ? { clickCount: 2 } : {}),
          selector: extracted.selector,
          ...(extracted.fallbackSelectors.length ? { fallbackSelectors: extracted.fallbackSelectors } : {}),
          ...(extracted.textHint ? { textHint: extracted.textHint } : {}),
          ...(currentRoute ? { expectedRoute: currentRoute } : {}),
          ...(currentRouteQueryOrHashRedacted ? { queryOrHashRedacted: true } : {}),
          ...(risk.risky ? { risky: true, riskReason: risk.riskReason } : {})
        });
        for (const w of assertedWaits) {
          steps.push(w);
          if (w.urlPrefix) {
            currentRoute = w.urlPrefix;
            currentRouteQueryOrHashRedacted = Boolean(w.queryOrHashRedacted);
          }
        }
        break;
      }

      case 'change': {
        const extracted = extractDevtoolsSelectors(rawStep.selectors);
        if (!extracted) {
          throw Error(`WORKFLOW_IMPORT_INVALID: step ${index + 1} (change) has no supported CSS, aria, or text selector.`);
        }
        // Explicitly discard rawStep.value and use neutral parameter keys (field_1, field_2, ...).
        const hint = hintFromSelector(extracted.selector, extracted.textHint);
        const inputKey = nextNeutralInputKey(usedKeys);
        const sensitive = isSensitiveFieldMeta({
          selector: extracted.selector,
          ariaLabel: extracted.textHint,
          name: hint || ''
        });
        const localLabelHint = sensitive ? undefined : cleanTextHint(hint, 80);
        steps.push({
          type: 'set_value',
          selector: extracted.selector,
          ...(extracted.fallbackSelectors.length ? { fallbackSelectors: extracted.fallbackSelectors } : {}),
          inputKey,
          ...(localLabelHint ? { labelHint: localLabelHint } : {}),
          ...(currentRoute ? { expectedRoute: currentRoute } : {}),
          ...(currentRouteQueryOrHashRedacted ? { queryOrHashRedacted: true } : {}),
          inputType: sensitive ? 'password' : 'text',
          sensitive,
          required: true
        });
        break;
      }

      case 'waitForElement': {
        if (
          rawStep.visible !== undefined ||
          rawStep.count !== undefined ||
          rawStep.operator !== undefined ||
          rawStep.properties !== undefined ||
          rawStep.attributes !== undefined
        ) {
          throw Error(`WORKFLOW_IMPORT_UNSUPPORTED_STEP: step ${index + 1} (waitForElement predicates visible/count/operator/properties/attributes are not supported in 0.6.9).`);
        }
        const extracted = extractDevtoolsSelectors(rawStep.selectors);
        if (!extracted) {
          throw Error(`WORKFLOW_IMPORT_INVALID: step ${index + 1} (waitForElement) has no supported CSS, aria, or text selector.`);
        }
        steps.push({
          type: 'wait_for',
          selector: extracted.selector,
          ...(extracted.fallbackSelectors.length ? { fallbackSelectors: extracted.fallbackSelectors } : {}),
          timeoutMs: clampTimeout(rawStep.timeout)
        });
        break;
      }

      case 'waitForExpression': {
        throw Error(`WORKFLOW_IMPORT_UNSUPPORTED_STEP: step ${index + 1} (waitForExpression) is not supported for security reasons.`);
      }

      case 'keyDown': {
        if (rawStep.key !== 'Enter') {
          throw Error(`WORKFLOW_IMPORT_UNSUPPORTED_STEP: step ${index + 1} (keyDown for non-Enter key is not supported in 0.6.9).`);
        }
        steps.push({
          type: 'keypress',
          key: 'Enter',
          ...(currentRoute ? { expectedRoute: currentRoute } : {}),
          ...(currentRouteQueryOrHashRedacted ? { queryOrHashRedacted: true } : {}),
          risky: true,
          riskReason: 'enter_keypress_submit'
        });
        pendingEnterKeyDown = true;
        for (const w of assertedWaits) {
          steps.push(w);
          if (w.urlPrefix) {
            currentRoute = w.urlPrefix;
            currentRouteQueryOrHashRedacted = Boolean(w.queryOrHashRedacted);
          }
        }
        break;
      }

      case 'keyUp': {
        if (rawStep.key !== 'Enter') {
          throw Error(`WORKFLOW_IMPORT_UNSUPPORTED_STEP: step ${index + 1} (keyUp for non-Enter key is not supported in 0.6.9).`);
        }
        if (pendingEnterKeyDown) {
          pendingEnterKeyDown = false;
          for (const w of assertedWaits) {
            steps.push(w);
            if (w.urlPrefix) {
              currentRoute = w.urlPrefix;
              currentRouteQueryOrHashRedacted = Boolean(w.queryOrHashRedacted);
            }
          }
        } else {
          steps.push({
            type: 'keypress',
            key: 'Enter',
            ...(currentRoute ? { expectedRoute: currentRoute } : {}),
            ...(currentRouteQueryOrHashRedacted ? { queryOrHashRedacted: true } : {}),
            risky: true,
            riskReason: 'enter_keypress_submit'
          });
          for (const w of assertedWaits) {
            steps.push(w);
            if (w.urlPrefix) {
              currentRoute = w.urlPrefix;
              currentRouteQueryOrHashRedacted = Boolean(w.queryOrHashRedacted);
            }
          }
        }
        break;
      }

      default: {
        throw Error(`WORKFLOW_IMPORT_UNSUPPORTED_STEP: step ${index + 1} (${type}) is not supported in 0.6.9.`);
      }
    }
  }

  if (steps.length > MAX_WORKFLOW_STEPS) {
    throw Error(`WORKFLOW_IMPORT_INVALID: imported workflow exceeds the ${MAX_WORKFLOW_STEPS}-step limit.`);
  }
  if (!steps.length) {
    throw Error('WORKFLOW_IMPORT_INVALID: DevTools Recorder JSON contains no supported workflow steps.');
  }

  return createDraftObject({
    source: 'devtools',
    title: title || parsed.title.trim(),
    description,
    expectedOrigin,
    expectedRoute,
    expectedRouteQueryOrHashRedacted,
    viewport,
    steps,
    now
  });
}
