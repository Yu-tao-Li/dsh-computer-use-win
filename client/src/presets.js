// Zero-dependency scene presets for the DSH settings page (v0.7.0 §6.4.2).
// Pure isomorphic ESM: importable directly in Node/tests and inlinable by
// scripts/build-client.mjs without any bundler.
//
// Invariants:
// - privacy_isolated keeps workMode:'quiet' (desktopTarget:'quiet') and NEVER
//   forces an unconfigured VM/Hyper-V switch.
// - None of the 3 presets touch extension-side access tier settings
//   (strict / balanced / trusted_sites).
// - computePresetDiff() is pure and never mutates input or writes to disk.

export const PRESET_ORDER = Object.freeze([
  'daily_office',
  'privacy_isolated',
  'fast_foreground',
]);

// Maps design §6.4.2 concise field names to SETTINGS_SCHEMA keys in mcp/settings-schema.mjs.
export const PRESET_FIELD_TO_SCHEMA = Object.freeze({
  workMode: 'desktopTarget',
  progressOverlay: 'progressOverlayEnabled',
  remoteVisible: 'remoteIndicatorVisible',
  compactWindow: 'compactWindowEnabled',
});

// Keys that change toolSelectionKey() in mcp/settings.mjs and therefore trigger
// an MCP bridge reconnect/restart. Note: quiet <-> fast share one local server
// and apply live; only switching desktopTarget into or out of 'hyperv' reconnects.
const BRIDGE_RECONNECT_KEYS = new Set([
  'browserExtension',
  'browserAttachUser',
  'browserVisible',
  'browserSignIn',
  'learningMode',
  'toolPreset',
]);

const BROWSER_AFFECTING_KEYS = new Set([
  'browserEnabled',
  'browserExtension',
  'browserAttachUser',
  'browserVisible',
  'browserSignIn',
]);

// Residual cleanup defaults applied when switching between presets with
// options.includeResiduals === true so fields toggled by another preset
// (e.g. remoteIndicatorVisible=false from privacy_isolated or
// toolPreset='lite'/compactWindowEnabled=true from fast_foreground) are
// cleanly restored without changing the core SCENE_PRESETS.*.values contract.
const PRESET_RESIDUAL_DEFAULTS = Object.freeze({
  daily_office: Object.freeze({
    computerUseEnabled: true,
    browserEnabled: true,
    remoteIndicatorVisible: true,
    compactWindowEnabled: false,
  }),
  privacy_isolated: Object.freeze({
    computerUseEnabled: true,
    browserEnabled: true,
    browserVisible: true,
    compactWindowEnabled: false,
    toolPreset: 'full',
  }),
  fast_foreground: Object.freeze({
    computerUseEnabled: true,
    browserEnabled: true,
    browserSignIn: false,
    learningMode: 'explicit',
    remoteIndicatorVisible: true,
  }),
});

function freezePreset(preset) {
  const schemaEntries = Object.entries(preset.values).map(([field, value]) => [
    PRESET_FIELD_TO_SCHEMA[field] ?? field,
    value,
  ]);
  return Object.freeze({
    ...preset,
    values: Object.freeze({ ...preset.values }),
    settings: Object.freeze(Object.fromEntries(schemaEntries)),
    touchesExtensionAccessTier: false,
  });
}

export const SCENE_PRESETS = Object.freeze({
  daily_office: freezePreset({
    id: 'daily_office',
    labelKey: 'presetOffice',
    descKey: 'presetOfficeDesc',
    isDefault: true,
    values: {
      workMode: 'quiet',
      browserExtension: true,
      browserVisible: true,
      browserSignIn: false,
      learningMode: 'explicit',
      progressOverlay: true,
      toolPreset: 'full',
    },
  }),
  privacy_isolated: freezePreset({
    id: 'privacy_isolated',
    labelKey: 'presetPrivacy',
    descKey: 'presetPrivacyDesc',
    isDefault: false,
    values: {
      workMode: 'quiet',
      browserExtension: false,
      browserAttachUser: false,
      browserSignIn: false,
      learningMode: 'off',
      remoteVisible: false,
      progressOverlay: true,
    },
  }),
  fast_foreground: freezePreset({
    id: 'fast_foreground',
    labelKey: 'presetFast',
    descKey: 'presetFastDesc',
    isDefault: false,
    values: {
      workMode: 'fast',
      browserExtension: true,
      browserVisible: true,
      compactWindow: true,
      toolPreset: 'lite',
      progressOverlay: true,
    },
  }),
});

function valuesEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function readCurrentValue(currentSettings, field, schemaKey) {
  if (!currentSettings || typeof currentSettings !== 'object') return undefined;
  if (Object.hasOwn(currentSettings, schemaKey) && currentSettings[schemaKey] !== undefined) {
    return currentSettings[schemaKey];
  }
  if (Object.hasOwn(currentSettings, field) && currentSettings[field] !== undefined) {
    return currentSettings[field];
  }
  return undefined;
}

function changeRequiresRestart(schemaKey, before, after) {
  if (BRIDGE_RECONNECT_KEYS.has(schemaKey)) return true;
  if (schemaKey === 'desktopTarget') {
    return before === 'hyperv' || after === 'hyperv';
  }
  return false;
}

export function computePresetDiff(currentSettings = {}, presetId, options = {}) {
  if (typeof presetId !== 'string' || !Object.hasOwn(SCENE_PRESETS, presetId)) {
    throw new Error(`UNKNOWN_PRESET: ${String(presetId)}`);
  }
  const preset = SCENE_PRESETS[presetId];
  const changes = [];
  const patch = {};
  const designPatch = {};
  const restartKeys = [];
  const seenSchemaKeys = new Set();

  for (const [field, after] of Object.entries(preset.values)) {
    const schemaKey = PRESET_FIELD_TO_SCHEMA[field] ?? field;
    seenSchemaKeys.add(schemaKey);
    const before = readCurrentValue(currentSettings, field, schemaKey);
    if (valuesEqual(before, after)) continue;
    const requiresRestart = changeRequiresRestart(schemaKey, before, after);
    changes.push({
      key: schemaKey,
      field,
      before,
      after,
      requiresRestart,
    });
    patch[schemaKey] = after;
    designPatch[field] = after;
    if (requiresRestart) restartKeys.push(schemaKey);
  }

  if (options?.includeResiduals === true) {
    const residuals = PRESET_RESIDUAL_DEFAULTS[preset.id] || {};
    for (const [schemaKey, after] of Object.entries(residuals)) {
      if (seenSchemaKeys.has(schemaKey)) continue;
      const before = readCurrentValue(currentSettings, schemaKey, schemaKey);
      if (before === undefined || valuesEqual(before, after)) continue;
      const requiresRestart = changeRequiresRestart(schemaKey, before, after);
      changes.push({
        key: schemaKey,
        field: schemaKey,
        before,
        after,
        requiresRestart,
        residualCleanup: true,
      });
      patch[schemaKey] = after;
      designPatch[schemaKey] = after;
      if (requiresRestart) restartKeys.push(schemaKey);
    }
  }

  const affectsBrowser = changes.some((ch) => BROWSER_AFFECTING_KEYS.has(ch.key));

  return {
    presetId: preset.id,
    labelKey: preset.labelKey,
    descKey: preset.descKey,
    hasChanges: changes.length > 0,
    changeCount: changes.length,
    changes,
    patch,
    designPatch,
    requiresRestart: restartKeys.length > 0,
    restartKeys,
    affectsBrowser,
    touchesExtensionAccessTier: false,
    ...(preset.id === 'privacy_isolated' && options?.vmDetected === true
      ? { optionalVmHint: true }
      : {}),
  };
}

export function detectActivePreset(currentSettings = {}) {
  if (
    currentSettings &&
    typeof currentSettings === 'object' &&
    currentSettings.computerUseEnabled === false &&
    currentSettings.browserEnabled === false
  ) {
    return null;
  }
  for (const id of PRESET_ORDER) {
    const diff = computePresetDiff(currentSettings, id, { includeResiduals: true });
    if (!diff.hasChanges) return id;
  }
  return null;
}
