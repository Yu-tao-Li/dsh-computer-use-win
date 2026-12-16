// W5S2-07 Overlay Strings Parity & Copy Guard verification suite.
// Pure contract checks (no window, model, or host started) verifying:
// 1. Complete zh/en/ru dictionary parity (top-level keys, labels tool tuples, frozen objects).
// 2. 100% placeholder multiset parity ({0}, {1}, {2}) and Russian plural forms.
// 3. Zero CJK leakage into en/ru (including nested labels) and zero Cyrillic leakage into zh/en,
//    plus zero hardcoded CJK in windows-takeover.cs and overlay consumer modules.
// 4. Bidirectional contract parity between overlay-strings.mjs (HELPER_KEYS + HANDOFF_HELPER_KEYS)
//    and scripts/windows-takeover.cs Words.Get/Words.Format calls, including progressPauseBtn.
// 5. TakeoverControl.withWords() payload coverage for progress and handoff commands across zh/en/ru.
// 6. 100% parity between DEFAULT_INDICATOR_TEXT_LIST and compiled mcp/client.js, plus package.json "files".
// 7. Compact copy budgets and real GDI+ 100%/150%/200% DPI & minimum-window layout guards for native overlay buttons.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import {
  DEFAULT_INDICATOR_TEXT_LIST,
  HANDOFF_HELPER_KEYS,
  HELPER_KEYS,
  OVERLAY_STRINGS,
  formatText,
  handoffStrings,
  helperStrings,
  indicatorText,
  isDefaultIndicatorText,
  overlayLocale,
  overlayStrings,
  systemLocale,
} from '../mcp/overlay-strings.mjs';
import { TakeoverControl } from '../mcp/takeover.mjs';

const LOCALES = ['zh', 'en', 'ru'];
const CJK_HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const CJK_OR_FULLWIDTH_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/;
const CYRILLIC_RE = /[\u0400-\u04ff]/;
const PLACEHOLDER_MARKER_RE = /\b(?:TODO|TBD|TBA|FIXME|XXX)\b/;

const stripComments = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'])\/\/.*$/gm, '$1');

const placeholderMultiset = (text) =>
  [...String(text).matchAll(/\{(\d+)\}/g)]
    .map((m) => Number(m[1]))
    .sort((a, b) => a - b);

function extractBalancedParen(source, openParenIndex) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openParenIndex; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) return source.slice(openParenIndex + 1, i);
    }
  }
  throw new Error(`Unbalanced parenthesis starting at index ${openParenIndex}`);
}

function splitFirstTopLevelArg(argList) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < argList.length; i++) {
    const ch = argList[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
    } else if (ch === ',' && depth === 0) {
      return argList.slice(0, i);
    }
  }
  return argList;
}

function extractCSharpWordKeys(csSource) {
  const code = stripComments(csSource);
  const keys = new Set();
  const callRe = /Words\.(?:Get|Format)\s*\(/g;
  let match;
  while ((match = callRe.exec(code)) !== null) {
    const openIdx = match.index + match[0].length - 1;
    const args = extractBalancedParen(code, openIdx);
    const firstArg = splitFirstTopLevelArg(args);
    // Remove comparison literals (e.g. status=="failed") so only key literals remain.
    const withoutComparisons = firstArg.replace(/(?:==|!=)\s*"[^"]*"/g, '');
    for (const literal of withoutComparisons.matchAll(/"([a-zA-Z][a-zA-Z0-9_]*)"/g)) {
      keys.add(literal[1]);
    }
  }
  // Include dynamic keys returned by DoneHeaderKey(...)
  const doneHelperMatch = code.match(/string\s+DoneHeaderKey\s*\([^)]*\)\s*\{([^}]*)\}/);
  assert.ok(doneHelperMatch, 'windows-takeover.cs must define DoneHeaderKey');
  for (const literal of doneHelperMatch[1].matchAll(/return\s+"([a-zA-Z][a-zA-Z0-9_]*)"/g)) {
    keys.add(literal[1]);
  }
  return keys;
}

const results = {};

// 1. Dictionary structure, freezing, key parity, and placeholder parity across zh/en/ru
{
  assert.deepEqual(Object.keys(OVERLAY_STRINGS).sort(), [...LOCALES].sort());
  assert.equal(Object.isFrozen(OVERLAY_STRINGS), true, 'OVERLAY_STRINGS must be frozen');

  const zhTable = OVERLAY_STRINGS.zh;
  const zhKeys = Object.keys(zhTable).sort();
  const zhLabelTools = Object.keys(zhTable.labels).sort();

  for (const lang of LOCALES) {
    const table = OVERLAY_STRINGS[lang];
    assert.equal(Object.isFrozen(table), true, `OVERLAY_STRINGS.${lang} must be frozen`);
    assert.equal(Object.isFrozen(table.labels), true, `OVERLAY_STRINGS.${lang}.labels must be frozen`);
    assert.deepEqual(Object.keys(table).sort(), zhKeys, `${lang} top-level keys must match zh`);
    assert.deepEqual(Object.keys(table.labels).sort(), zhLabelTools, `${lang}.labels tool keys must match zh`);

    for (const key of zhKeys) {
      if (key === 'labels') {
        for (const tool of zhLabelTools) {
          const tuple = table.labels[tool];
          assert.equal(Object.isFrozen(tuple), true, `${lang}.labels.${tool} must be frozen`);
          assert.equal(
            tuple.length,
            zhTable.labels[tool].length,
            `${lang}.labels.${tool} length must match zh`
          );
          for (let i = 0; i < tuple.length; i++) {
            const entry = tuple[i];
            assert.equal(typeof entry, 'string', `${lang}.labels.${tool}[${i}] must be a string`);
            assert.ok(entry.trim().length > 0, `${lang}.labels.${tool}[${i}] must be non-empty`);
            assert.equal(
              PLACEHOLDER_MARKER_RE.test(entry),
              false,
              `${lang}.labels.${tool}[${i}] must not contain placeholder markers`
            );
            if (lang === 'en' || lang === 'ru') {
              assert.equal(CJK_OR_FULLWIDTH_RE.test(entry), false, `${lang}.labels.${tool}[${i}] must contain zero CJK/fullwidth`);
            }
            if (lang === 'zh' || lang === 'en') {
              assert.equal(
                CYRILLIC_RE.test(entry),
                false,
                `${lang}.labels.${tool}[${i}] must contain zero Cyrillic`
              );
            }
          }
        }
        continue;
      }

      const value = table[key];
      assert.equal(typeof value, 'string', `${lang}.${key} must be a string`);
      assert.ok(value.trim().length > 0, `${lang}.${key} must be non-empty`);
      assert.equal(
        PLACEHOLDER_MARKER_RE.test(value),
        false,
        `${lang}.${key} must not contain TODO/TBD/FIXME markers`
      );
      assert.deepEqual(
        placeholderMultiset(value),
        placeholderMultiset(zhTable[key]),
        `${lang}.${key} placeholders must match zh.${key}`
      );
      if (lang === 'en' || lang === 'ru') {
        assert.equal(
          CJK_OR_FULLWIDTH_RE.test(value),
          false,
          `${lang}.${key} must contain zero CJK/fullwidth characters (got: ${JSON.stringify(value)})`
        );
      }
      if (lang === 'zh' || lang === 'en') {
        assert.equal(
          CYRILLIC_RE.test(value),
          false,
          `${lang}.${key} must contain zero Cyrillic characters (got: ${JSON.stringify(value)})`
        );
      }
    }
  }

  // Plural differentiation in Russian + formatText behavior
  assert.notEqual(OVERLAY_STRINGS.ru.headerDoneOne, OVERLAY_STRINGS.ru.headerDoneFew);
  assert.notEqual(OVERLAY_STRINGS.ru.headerDoneFew, OVERLAY_STRINGS.ru.headerDone);
  assert.notEqual(OVERLAY_STRINGS.ru.batchOne, OVERLAY_STRINGS.ru.batchFew);
  assert.notEqual(OVERLAY_STRINGS.ru.batchFew, OVERLAY_STRINGS.ru.batch);
  assert.equal(formatText(OVERLAY_STRINGS.en.headerWorking, 3, OVERLAY_STRINGS.en.statusActing), 'DSH · Step 3 · Acting');
  assert.equal(formatText(OVERLAY_STRINGS.zh.headerWorking, 3, OVERLAY_STRINGS.zh.statusActing), 'DSH · 第 3 步 · 执行中');
  assert.equal(formatText(OVERLAY_STRINGS.ru.headerWorking, 3, OVERLAY_STRINGS.ru.statusActing), 'DSH · шаг 3 · Действует');
  assert.equal(formatText('{0}-{1}-{0}', 'a', 'b'), 'a-b-a');
  assert.equal(formatText('{0}-{1}', 'only'), 'only-');

  results.dictionaryAndPlaceholderParity = {
    locales: LOCALES.length,
    topLevelKeys: zhKeys.length,
    labelTools: zhLabelTools.length,
  };
}

// 2. Soft pause button (progressPauseBtn) + native handoff keys + bidirectional C# parity
{
  assert.equal(Object.isFrozen(HELPER_KEYS), true, 'HELPER_KEYS must be frozen');
  assert.equal(Object.isFrozen(HANDOFF_HELPER_KEYS), true, 'HANDOFF_HELPER_KEYS must be frozen');
  assert.equal(new Set(HELPER_KEYS).size, HELPER_KEYS.length, 'HELPER_KEYS must have no duplicates');
  assert.equal(
    new Set(HANDOFF_HELPER_KEYS).size,
    HANDOFF_HELPER_KEYS.length,
    'HANDOFF_HELPER_KEYS must have no duplicates'
  );
  const overlap = HELPER_KEYS.filter((k) => HANDOFF_HELPER_KEYS.includes(k));
  assert.deepEqual(overlap, [], 'HELPER_KEYS and HANDOFF_HELPER_KEYS must be disjoint');

  // Verify progressPauseBtn exists in HELPER_KEYS and all 3 locales with expected compact labels
  assert.ok(HELPER_KEYS.includes('progressPauseBtn'), 'HELPER_KEYS must include progressPauseBtn');
  assert.equal(OVERLAY_STRINGS.zh.progressPauseBtn, '暂停');
  assert.equal(OVERLAY_STRINGS.en.progressPauseBtn, 'Pause');
  assert.equal(OVERLAY_STRINGS.ru.progressPauseBtn, 'Пауза');

  // Verify all 9 handoff native overlay keys are registered in HANDOFF_HELPER_KEYS
  const expectedHandoffKeys = [
    'handoffTitle',
    'handoffPausedTitle',
    'handoffPrivacyBanner',
    'handoffFocusBtn',
    'handoffCompleteBtn',
    'handoffApproveOnceBtn',
    'handoffStopBtn',
    'handoffResuming',
    'handoffTurnEndedHint',
  ];
  assert.deepEqual([...HANDOFF_HELPER_KEYS].sort(), [...expectedHandoffKeys].sort());

  // Bidirectional parity with scripts/windows-takeover.cs
  const csSource = await readFile(new URL('../scripts/windows-takeover.cs', import.meta.url), 'utf8');
  assert.equal(
    CJK_HAN_RE.test(stripComments(csSource)),
    false,
    'windows-takeover.cs must carry zero hardcoded CJK Han characters outside comments'
  );

  // Forward: every exported helper/handoff key appears literally as "<key>" in C#
  for (const key of [...HELPER_KEYS, ...HANDOFF_HELPER_KEYS]) {
    assert.ok(csSource.includes(`"${key}"`), `scripts/windows-takeover.cs must literally reference "${key}"`);
  }

  // Reverse: every Words.Get / Words.Format / DoneHeaderKey key in C# is exported in HELPER_KEYS or HANDOFF_HELPER_KEYS
  const csKeys = extractCSharpWordKeys(csSource);
  const exportedKeys = new Set([...HELPER_KEYS, ...HANDOFF_HELPER_KEYS]);
  const missingFromExports = [...csKeys].filter((k) => !exportedKeys.has(k)).sort();
  assert.deepEqual(
    missingFromExports,
    [],
    `Every Words.* key in scripts/windows-takeover.cs must be exported in HELPER_KEYS or HANDOFF_HELPER_KEYS (missing: ${missingFromExports.join(', ')})`
  );
  const unusedExported = [...exportedKeys].filter((k) => !csKeys.has(k)).sort();
  assert.deepEqual(
    unusedExported,
    [],
    `Every key in HELPER_KEYS/HANDOFF_HELPER_KEYS must be referenced by Words.* in scripts/windows-takeover.cs (unused: ${unusedExported.join(', ')})`
  );

  // Zero hardcoded CJK in Node overlay consumers
  for (const rel of ['../mcp/activity.mjs', '../mcp/progress-summary.mjs', '../mcp/takeover.mjs']) {
    const src = await readFile(new URL(rel, import.meta.url), 'utf8');
    assert.equal(CJK_HAN_RE.test(stripComments(src)), false, `${rel} must contain zero CJK Han outside comments`);
  }

  // helperStrings & handoffStrings API caching, freezing, and locale mapping
  for (const [tag, expected] of [
    ['zh', 'zh'],
    ['zh-CN', 'zh'],
    ['zh_TW', 'zh'],
    ['en', 'en'],
    ['en-GB', 'en'],
    ['ru', 'ru'],
    ['ru-RU', 'ru'],
    ['fr-FR', 'en'],
    ['', 'en'],
    [null, 'en'],
    [undefined, 'en'],
  ]) {
    assert.equal(overlayLocale(tag), expected, `overlayLocale(${String(tag)})`);
    const hs = helperStrings(tag);
    const hf = handoffStrings(tag);
    assert.equal(Object.isFrozen(hs), true);
    assert.equal(Object.isFrozen(hf), true);
    assert.deepEqual(Object.keys(hs), [...HELPER_KEYS]);
    assert.deepEqual(Object.keys(hf), [...HANDOFF_HELPER_KEYS]);
    assert.equal(hs.progressPauseBtn, OVERLAY_STRINGS[expected].progressPauseBtn);
    assert.equal(hf.handoffStopBtn, OVERLAY_STRINGS[expected].handoffStopBtn);
    assert.equal(hs, helperStrings(expected), 'helperStrings must cache per normalized locale');
    assert.equal(hf, handoffStrings(expected), 'handoffStrings must cache per normalized locale');
    assert.equal(overlayStrings(tag), OVERLAY_STRINGS[expected]);
  }
  assert.ok(typeof systemLocale() === 'string' && systemLocale().length >= 2);

  results.csharpBidirectionalParity = {
    helperKeys: HELPER_KEYS.length,
    handoffKeys: HANDOFF_HELPER_KEYS.length,
    csWordKeys: csKeys.size,
  };
}

// 3. TakeoverControl.withWords() wires progressPauseBtn & handoff keys cleanly per locale
{
  for (const lang of LOCALES) {
    const fakeCtrl = {
      locale: lang,
      config: { cursorIndicatorEnabled: true, desktopTarget: 'less' },
      compactWindowWanted: false,
    };
    const progressSent = TakeoverControl.prototype.withWords.call(fakeCtrl, 'progress', { enabled: true });
    assert.equal(
      progressSent.strings.progressPauseBtn,
      OVERLAY_STRINGS[lang].progressPauseBtn,
      `progress command must send ${lang}.progressPauseBtn`
    );
    assert.deepEqual(Object.keys(progressSent.strings), [...HELPER_KEYS]);

    const handoffSent = TakeoverControl.prototype.withWords.call(fakeCtrl, 'handoff', { active: true });
    assert.equal(
      handoffSent.strings.progressPauseBtn,
      OVERLAY_STRINGS[lang].progressPauseBtn,
      `handoff command must preserve ${lang}.progressPauseBtn`
    );
    for (const key of HANDOFF_HELPER_KEYS) {
      assert.equal(
        handoffSent.strings[key],
        OVERLAY_STRINGS[lang][key],
        `handoff command must send ${lang}.${key}`
      );
    }
  }
  results.takeoverWithWordsWiring = true;
}

// 4. Compiled mcp/client.js defaultIndicatorTexts & package.json "files" contract
{
  const clientSource = await readFile(new URL('../mcp/client.js', import.meta.url), 'utf8');
  let definition;
  vm.runInNewContext(
    clientSource.replace('return {apply,inject:', 'return {apply,defaultIndicatorTexts,inject:'),
    { window: { __ModuleLoader__: { load: (d) => (definition = d) } } }
  );
  assert.ok(definition && typeof definition.factory === 'function', 'mcp/client.js must export a module definition');
  const clientIndicatorDefaults = Array.from(definition.factory(() => ({})).defaultIndicatorTexts);
  assert.deepEqual(
    clientIndicatorDefaults,
    [...DEFAULT_INDICATOR_TEXT_LIST],
    'DEFAULT_INDICATOR_TEXT_LIST must match compiled mcp/client.js 100%'
  );
  assert.equal(DEFAULT_INDICATOR_TEXT_LIST.length, 9, '3 current defaults + 6 legacy defaults');
  for (const lang of LOCALES) {
    assert.ok(DEFAULT_INDICATOR_TEXT_LIST.includes(OVERLAY_STRINGS[lang].indicatorDefault));
    assert.equal(isDefaultIndicatorText(OVERLAY_STRINGS[lang].indicatorDefault), true);
    assert.equal(
      indicatorText(OVERLAY_STRINGS.zh.indicatorDefault, lang),
      OVERLAY_STRINGS[lang].indicatorDefault
    );
  }
  assert.equal(isDefaultIndicatorText('Custom user indicator'), false);
  assert.equal(indicatorText('Custom user indicator', 'ru'), 'Custom user indicator');

  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(pkg.files.includes('mcp/overlay-strings.mjs'), 'package.json files must include mcp/overlay-strings.mjs');
  assert.ok(
    pkg.files.includes('scripts/windows-takeover.cs'),
    'package.json files must include scripts/windows-takeover.cs'
  );
  results.clientAndPackageContract = { defaultIndicatorCount: DEFAULT_INDICATOR_TEXT_LIST.length };
}

// 5. Compact copy budget guard + real Windows GDI+ 100%/150%/200% DPI & min-window fit verification
{
  const budgets = {
    progressPauseBtn: { zh: 4, en: 10, ru: 10 },
    handoffFocusBtn: { zh: 8, en: 18, ru: 18 },
    handoffCompleteBtn: { zh: 10, en: 20, ru: 22 },
    handoffApproveOnceBtn: { zh: 8, en: 18, ru: 22 },
    handoffStopBtn: { zh: 6, en: 14, ru: 16 },
    handoffTitle: { zh: 12, en: 24, ru: 26 },
    handoffPausedTitle: { zh: 10, en: 20, ru: 24 },
    handoffPrivacyBanner: { zh: 32, en: 72, ru: 74 },
    handoffResuming: { zh: 26, en: 56, ru: 60 },
    handoffTurnEndedHint: { zh: 32, en: 68, ru: 74 },
  };
  for (const [key, limits] of Object.entries(budgets)) {
    for (const lang of LOCALES) {
      const text = OVERLAY_STRINGS[lang][key];
      const len = [...text].length;
      assert.ok(
        len <= limits[lang],
        `${lang}.${key} exceeds compact copy budget (${len} > ${limits[lang]}): ${JSON.stringify(text)}`
      );
    }
  }

  let gdiChecked = false;
  if (process.platform === 'win32') {
    const payload = JSON.stringify(
      Object.fromEntries(
        LOCALES.map((lang) => [
          lang,
          {
            progressPauseBtn: OVERLAY_STRINGS[lang].progressPauseBtn,
            handoffTitle: OVERLAY_STRINGS[lang].handoffTitle,
            handoffPausedTitle: OVERLAY_STRINGS[lang].handoffPausedTitle,
            handoffPrivacyBanner: OVERLAY_STRINGS[lang].handoffPrivacyBanner,
            handoffFocusBtn: OVERLAY_STRINGS[lang].handoffFocusBtn,
            handoffCompleteBtn: OVERLAY_STRINGS[lang].handoffCompleteBtn,
            handoffApproveOnceBtn: OVERLAY_STRINGS[lang].handoffApproveOnceBtn,
            handoffStopBtn: OVERLAY_STRINGS[lang].handoffStopBtn,
          },
        ])
      )
    );
    const psScript = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
$data = ConvertFrom-Json $env:WCU_PARITY_STRINGS_JSON
$bmp = New-Object System.Drawing.Bitmap(1, 1)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$single = [System.Drawing.StringFormat]::GenericTypographic.Clone()
$single.FormatFlags = $single.FormatFlags -bor [System.Drawing.StringFormatFlags]::NoWrap -bor [System.Drawing.StringFormatFlags]::MeasureTrailingSpaces
$wrapped = [System.Drawing.StringFormat]::GenericTypographic.Clone()
$wrapped.Trimming = [System.Drawing.StringTrimming]::EllipsisCharacter

$failures = @()
$cases = @(
  @{ name = '100pct_360x240'; w = 360; h = 240; scale = 1.0; checkBanner = $true },
  @{ name = '150pct_540x360'; w = 540; h = 360; scale = 1.5; checkBanner = $true },
  @{ name = '200pct_720x480'; w = 720; h = 480; scale = 2.0; checkBanner = $true },
  @{ name = 'min_240x160';    w = 240; h = 160; scale = 1.0; checkBanner = $false }
)
foreach ($c in $cases) {
  $hs = [Math]::Max(0.72, [Math]::Min($c.scale, [Math]::Min($c.w / 340.0, $c.h / 220.0)))
  $padX = [int][Math]::Round(12 * $hs)
  $gap = [int][Math]::Round(6 * $hs)
  $innerW = [Math]::Max([int][Math]::Round(120 * $hs), $c.w - 2 * $padX)
  $col2W = [int](($innerW - $gap) / 2)
  $col2TextAvail = $col2W - [int][Math]::Round(8 * $hs)
  $btnFont = New-Object System.Drawing.Font('Microsoft YaHei UI', [float](12.0 * $hs), [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
  $titleFont = New-Object System.Drawing.Font('Microsoft YaHei UI', [float](13.5 * $hs), [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
  $badgeFont = New-Object System.Drawing.Font('Microsoft YaHei UI', [float](10.5 * $hs), [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
  $bannerTextW = [Math]::Max(20, $innerW - [int][Math]::Round(14 * $hs))
  $bannerMaxTextH = [int][Math]::Round(34 * $hs) - [int][Math]::Round(6 * $hs)

  foreach ($lang in @('zh', 'en', 'ru')) {
    $tbl = $data.$lang
    foreach ($btnKey in @('handoffFocusBtn', 'handoffCompleteBtn', 'handoffApproveOnceBtn', 'handoffStopBtn', 'progressPauseBtn')) {
      $tw = [int][Math]::Ceiling($g.MeasureString($tbl.$btnKey, $btnFont, 2000, $single).Width)
      if ($tw -gt $col2TextAvail) {
        $failures += "$($c.name):$lang.$btnKey width $tw > col2TextAvail $col2TextAvail"
      }
    }
    foreach ($titleKey in @('handoffTitle', 'handoffPausedTitle')) {
      $tw = [int][Math]::Ceiling($g.MeasureString($tbl.$titleKey, $titleFont, $innerW, $single).Width)
      $maxTitleW = $innerW - [int][Math]::Round(24 * $hs)
      if ($tw -gt $maxTitleW) {
        $failures += "$($c.name):$lang.$titleKey width $tw > maxTitleW $maxTitleW"
      }
    }
    if ($c.checkBanner) {
      $bh = [int][Math]::Ceiling($g.MeasureString($tbl.handoffPrivacyBanner, $badgeFont, $bannerTextW, $wrapped).Height)
      if ($bh -gt $bannerMaxTextH) {
        $failures += "$($c.name):$lang.handoffPrivacyBanner height $bh > bannerMaxTextH $bannerMaxTextH"
      }
    }
  }
  $btnFont.Dispose(); $titleFont.Dispose(); $badgeFont.Dispose()
}
$single.Dispose(); $wrapped.Dispose(); $g.Dispose(); $bmp.Dispose()
Write-Output (ConvertTo-Json @{ ok = ($failures.Count -eq 0); failures = $failures } -Compress)
`;
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    const ps = spawnSync(
      process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      {
        env: { ...process.env, WCU_PARITY_STRINGS_JSON: payload },
        encoding: 'utf8',
        windowsHide: true,
        timeout: 20000,
      }
    );
    assert.equal(ps.status, 0, `GDI+ DPI layout probe failed (exit=${ps.status}): ${ps.stderr}`);
    const lastLine = (ps.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop();
    assert.ok(lastLine, `GDI+ DPI layout probe produced empty stdout (stderr=${ps.stderr})`);
    const parsed = JSON.parse(lastLine);
    assert.deepEqual(parsed.failures, [], `Native overlay GDI+ fit failures: ${JSON.stringify(parsed.failures)}`);
    assert.equal(parsed.ok, true);
    gdiChecked = true;
  }

  results.copyAndDpiGuard = { budgetedKeys: Object.keys(budgets).length, gdiChecked };
}

console.log(JSON.stringify({ passed: true, suite: 'v7-w5-overlay-strings-parity', ...results }));
