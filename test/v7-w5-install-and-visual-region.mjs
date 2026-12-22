import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import {
  buildNativeHostProbeCommand,
  compileWithCsc,
  cscPath,
  probeNativeHost,
} from '../mcp/browser-extension-install.mjs';
import {
  VisualControls,
  buildVisualRegionClip,
  mapVisualBoxToScreen,
  mapVisualPointToScreen,
} from '../mcp/visual-controls.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const pngSig = Buffer.from('89504e470d0a1a0a', 'hex');

function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

// Fast synthetic solid/split RGBA PNG generator supporting >1280px high-res crops.
function renderSplitPng(width, height, leftColor, rightColor, splitX = Math.floor(width / 2)) {
  const stride = width * 4 + 1;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // 8-bit depth
  header[9] = 6; // RGBA
  const rowTemplate = Buffer.alloc(stride);
  rowTemplate[0] = 0; // filter None
  for (let x = 0; x < width; x++) {
    const c = x < splitX ? leftColor : rightColor;
    const off = 1 + x * 4;
    rowTemplate[off] = c[0];
    rowTemplate[off + 1] = c[1];
    rowTemplate[off + 2] = c[2];
    rowTemplate[off + 3] = 255;
  }
  const rows = Buffer.allocUnsafe(height * stride);
  for (let y = 0; y < height; y++) rowTemplate.copy(rows, y * stride);
  return Buffer.concat([
    pngSig,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(rows, { level: 1 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ============================================================================
// 1. browser-extension-install.mjs zero-flash probe & subprocess audit
// ============================================================================
{
  const probeCmd = buildNativeHostProbeCommand();
  assert.match(probeCmd, /\$start\.UseShellExecute\s*=\s*\$false/, 'probe must disable ShellExecute');
  assert.match(probeCmd, /\$start\.CreateNoWindow\s*=\s*\$true/, 'probe ProcessStartInfo must set CreateNoWindow = $true');
  assert.match(
    probeCmd,
    /\$start\.WindowStyle\s*=\s*\[Diagnostics\.ProcessWindowStyle\]::Hidden/,
    'probe ProcessStartInfo must set WindowStyle = Hidden'
  );

  const installSrc = readFileSync(path.join(repoRoot, 'mcp', 'browser-extension-install.mjs'), 'utf8');
  const execFileCalls = [...installSrc.matchAll(/execFile\([\s\S]*?\)\s*\)/g)];
  assert.ok(execFileCalls.length >= 5, `expected at least 5 execFile calls, found ${execFileCalls.length}`);
  for (const match of execFileCalls) {
    assert.match(match[0], /windowsHide:\s*true/, `every execFile call must keep windowsHide: true -> ${match[0].slice(0, 120)}`);
  }
  // openBrowserStore must remain a normal detached GUI launch without windowsHide.
  const openStoreBlock = installSrc.slice(
    installSrc.indexOf('function openBrowserStore'),
    installSrc.indexOf('export function extensionSetupAllowed')
  );
  assert.match(openStoreBlock, /spawn\(file,\s*\[url\],\s*\{\s*detached:\s*true,\s*stdio:\s*'ignore'\s*\}\)/);
  assert.doesNotMatch(openStoreBlock, /windowsHide:\s*true/, 'openBrowserStore must not hide the user browser window');
  assert.match(installSrc, /'-WindowStyle',\s*'Hidden',\s*'-Command',\s*command/, 'probe PowerShell invocation should pass -WindowStyle Hidden');

  if (process.platform === 'win32') {
    const scratch = mkdtempSync(path.join(os.tmpdir(), 'wcu-w5-probe-'));
    try {
      const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
      const missingExe = path.join(scratch, 'does-not-exist.exe');
      const missingOut = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', probeCmd], {
        env: { ...process.env, WCU_BROWSER_HOST_PROBE: missingExe },
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30000,
      }).trim();
      assert.equal(Number(missingOut), 2, 'PowerShell probe command must run cleanly and report ERROR_FILE_NOT_FOUND (2)');

      const badExe = path.join(scratch, 'not-a-pe.exe');
      writeFileSync(badExe, 'plain text fixture, not a PE binary');
      const badOut = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', probeCmd], {
        env: { ...process.env, WCU_BROWSER_HOST_PROBE: badExe },
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30000,
      }).trim();
      assert.ok(
        [193, 216].includes(Number(badOut)),
        `PowerShell probe command must report ERROR_BAD_EXE_FORMAT (193) or ERROR_EXE_MACHINE_TYPE_MISMATCH (216), got ${badOut}`
      );
      assert.equal(await probeNativeHost(badExe), 'launch-failed', 'probeNativeHost must classify invalid binary as launch-failed via hidden PowerShell fallback');

      if (cscPath()) {
        const stubCs = path.join(scratch, 'probe-stub.cs');
        const stubExe = path.join(scratch, 'probe-stub.exe');
        writeFileSync(stubCs, 'class ProbeStub { static int Main(string[] args) { return args.Length > 0 && args[0] == "--probe" ? 0 : 1; } }\n');
        await compileWithCsc(stubCs, stubExe);
        assert.equal(await probeNativeHost(stubExe), null, 'probeNativeHost must return null for a valid --probe host');
        const okOut = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', probeCmd], {
          env: { ...process.env, WCU_BROWSER_HOST_PROBE: stubExe },
          encoding: 'utf8',
          windowsHide: true,
          timeout: 30000,
        }).trim();
        assert.equal(okOut, '', 'PowerShell probe command must launch valid host hidden with no Win32Exception output');

        const failStubCs = path.join(scratch, 'probe-fail-stub.cs');
        const failStubExe = path.join(scratch, 'probe-fail-stub.exe');
        writeFileSync(failStubCs, 'class ProbeFailStub { static int Main(string[] args) { return 7; } }\n');
        await compileWithCsc(failStubCs, failStubExe);
        assert.throws(
          () => execFileSync(ps, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', probeCmd], {
            env: { ...process.env, WCU_BROWSER_HOST_PROBE: failStubExe },
            encoding: 'utf8',
            windowsHide: true,
            timeout: 30000,
          }),
          'PowerShell probe command must exit non-zero when probed host exits non-zero'
        );
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  // Deterministic probeNativeHost PowerShell fallback classification tests:
  // When direct execFile fails with a non-numeric spawn error and PowerShell fallback succeeds
  // cleanly (exit 0, empty stdout), probeNativeHost MUST return null (healthy), not 'launch-failed'.
  {
    const mkMockExecFile = (psOutcome) => (file, _args, _opts, cb) => {
      if (file === 'C:\\fake\\browser-host.exe') {
        const err = new Error('spawn UNKNOWN');
        err.code = 'UNKNOWN';
        cb(err, '');
        return;
      }
      cb(psOutcome.error ?? null, psOutcome.stdout ?? '');
    };
    assert.equal(
      await probeNativeHost('C:\\fake\\browser-host.exe', { execFile: mkMockExecFile({ error: null, stdout: '' }) }),
      null,
      'probeNativeHost must return null when PowerShell fallback succeeds cleanly'
    );
    for (const policyCode of ['577', '1260', '4551']) {
      assert.equal(
        await probeNativeHost('C:\\fake\\browser-host.exe', { execFile: mkMockExecFile({ error: null, stdout: `${policyCode}\r\n` }) }),
        'policy-blocked',
        `probeNativeHost must classify Win32 ${policyCode} as policy-blocked`
      );
    }
    assert.equal(
      await probeNativeHost('C:\\fake\\browser-host.exe', { execFile: mkMockExecFile({ error: null, stdout: '193\r\n' }) }),
      'launch-failed',
      'probeNativeHost must classify non-policy Win32 errors as launch-failed'
    );
    assert.equal(
      await probeNativeHost('C:\\fake\\browser-host.exe', { execFile: mkMockExecFile({ error: new Error('ps exit 1'), stdout: '' }) }),
      'launch-failed',
      'probeNativeHost must classify non-zero PowerShell fallback exit (non-zero target exit / timeout) as launch-failed'
    );
  }
}

// ============================================================================
// 2. buildVisualRegionClip & screen = origin + local / scale helpers
// ============================================================================
{
  const clip4k = buildVisualRegionClip([0.25, 0.25, 0.5, 0.5], { x: 0, y: 0, width: 3840, height: 2160 });
  assert.deepEqual(clip4k, { x: 960, y: 540, width: 960, height: 540 });
  assert.deepEqual(Object.keys(clip4k), ['x', 'y', 'width', 'height'], 'clip keys must strictly match screenshot clip schema');
  assert.ok(Object.values(clip4k).every(Number.isInteger), 'clip coordinates must be integer physical pixels');

  // Negative multi-monitor screen space vs window-relative space.
  const multiWin = { x: -1920, y: 100, width: 3840, height: 2160 };
  assert.deepEqual(
    buildVisualRegionClip([0.25, 0.25, 0.75, 0.75], multiWin),
    { x: -960, y: 640, width: 1920, height: 1080 }
  );
  assert.deepEqual(
    buildVisualRegionClip([0.25, 0.25, 0.75, 0.75], multiWin, { space: 'window' }),
    { x: 960, y: 540, width: 1920, height: 1080 }
  );

  // Fractional Floor/Ceil rounding stays strictly inside windowBounds.
  assert.deepEqual(
    buildVisualRegionClip([0.3333, 0.3333, 0.6667, 0.6667], { x: 100, y: 50, width: 1000, height: 500 }),
    { x: 433, y: 216, width: 334, height: 168 }
  );

  // Ultra-narrow slivers expand to >= 4x4 physical pixels while staying clamped inside the window.
  const centerSliver = buildVisualRegionClip([0.5, 0.5, 0.5005, 0.5005], { x: 0, y: 0, width: 1000, height: 1000 });
  assert.equal(centerSliver.width, 4);
  assert.equal(centerSliver.height, 4);
  assert.ok(centerSliver.x >= 0 && centerSliver.x + centerSliver.width <= 1000);
  assert.ok(centerSliver.y >= 0 && centerSliver.y + centerSliver.height <= 1000);

  const cornerSliver = buildVisualRegionClip([0.999, 0.999, 1, 1], { x: 10, y: 20, width: 1000, height: 1000 });
  assert.deepEqual(cornerSliver, { x: 1006, y: 1016, width: 4, height: 4 });

  const topLeftSliver = buildVisualRegionClip([0, 0, 0.001, 0.001], { x: -500, y: -300, width: 1000, height: 1000 });
  assert.deepEqual(topLeftSliver, { x: -500, y: -300, width: 4, height: 4 });

  const tinyWinClip = buildVisualRegionClip([0, 0, 0.5, 0.5], { x: 0, y: 0, width: 3, height: 2 });
  assert.deepEqual(tinyWinClip, { x: 0, y: 0, width: 3, height: 2 });

  // Invalid inputs return null cleanly.
  for (const badRegion of [null, undefined, [], [0, 0, 1], [-0.1, 0, 0.5, 0.5], [0, 0, 1.1, 0.5], [0.5, 0, 0.5, 1], [0.6, 0, 0.4, 1], [0, NaN, 1, 1]]) {
    assert.equal(buildVisualRegionClip(badRegion, multiWin), null);
  }
  for (const badBounds of [null, undefined, {}, { x: 0, y: 0, width: 0, height: 100 }, { x: 0, y: 0, width: 100, height: -10 }, { x: NaN, y: 0, width: 100, height: 100 }]) {
    assert.equal(buildVisualRegionClip([0, 0, 0.5, 0.5], badBounds), null);
  }
  assert.equal(buildVisualRegionClip([0, 0, 0.5, 0.5], multiWin, { space: 'bogus' }), null);

  // mapVisualPointToScreen & mapVisualBoxToScreen: screen = origin + local / scale
  assert.deepEqual(
    mapVisualPointToScreen({ x: 480, y: 540 }, { origin: { x: 960, y: 540 }, imageScale: 2 }),
    { x: 1200, y: 810 }
  );
  assert.deepEqual(
    mapVisualBoxToScreen({ x: 160, y: 180, width: 80, height: 90 }, { origin: { x: -960, y: 640 }, imageScale: 5 / 6 }),
    { x: -768, y: 856, width: 96, height: 108 }
  );
  assert.deepEqual(
    mapVisualBoxToScreen({ x: 100, y: 60, width: 40, height: 40 }, { bounds: { x: 2400, y: 120, width: 320, height: 200 }, imageScale: 2 }),
    { x: 2450, y: 150, width: 20, height: 20 }
  );
  assert.equal(mapVisualPointToScreen({ x: 10, y: 20 }, { origin: { x: 0, y: 0 }, imageScale: 0 }), null);
  assert.equal(mapVisualBoxToScreen({ x: 10, y: 20, width: 0, height: 10 }, { origin: { x: 0, y: 0 }, imageScale: 1 }), null);
}

// ============================================================================
// 3. High-res (>1280px) pre-cropped visualRegion end-to-end with VisualControls
// ============================================================================
{
  const target = { nativeWindowHandle: 777, processId: 888 };
  const windowBounds = { x: -1920, y: 100, width: 3840, height: 2160 };
  const region = [0.25, 0.25, 0.75, 0.75];
  const expectedClip = buildVisualRegionClip(region, windowBounds);
  assert.deepEqual(expectedClip, { x: -960, y: 640, width: 1920, height: 1080 });

  // 1600x900 PNG (width > 1280, imageScale = 1600/1920 = 0.8333)
  let leftColor = [40, 60, 80];
  let rightColor = [180, 190, 200];
  let currentWindowBounds = { ...windowBounds };
  const captureCalls = [];
  const ocrCalls = [];
  const parserCalls = [];

  const capture = async (_target, _req, options) => {
    captureCalls.push(options);
    const liveClip = options?.region ? buildVisualRegionClip(options.region, currentWindowBounds) : null;
    const activeBounds = liveClip ?? currentWindowBounds;
    const png = renderSplitPng(1600, 900, leftColor, rightColor, 800);
    return {
      windowObservation: { hwnd: 777, processId: 888, token: 'tok-4k' },
      screenshot: {
        method: 'screen-region',
        bounds: activeBounds,
        origin: { x: activeBounds.x, y: activeBounds.y },
        sourceBounds: { ...currentWindowBounds },
        clip: liveClip ?? undefined,
        imageScale: 1600 / activeBounds.width,
        width: 1600,
        height: 900,
        base64: png.toString('base64'),
      },
    };
  };

  const readOcr = async (_target, _req, options) => {
    ocrCalls.push(options);
    return {
      lines: [
        // Inside cropped region [-960..960, 640..1720]
        { text: 'Export', boundingBox: { x: -900, y: 700, width: 120, height: 40 } },
        // Outside cropped region (must be filtered out even if OCR returned it)
        { text: 'Outside', boundingBox: { x: -1800, y: 120, width: 100, height: 30 } },
      ],
    };
  };

  const parser = {
    parse: async (imageBytes, passedRegion, knownBoxes, words) => {
      parserCalls.push({ bytesLength: imageBytes.length, passedRegion, knownBoxes, words });
      return {
        device: 'cpu',
        controls: [
          // Located in the right half of the 1600x900 crop (x in [0.6, 0.7], y in [0.2, 0.3])
          // Physical screen box: x = -960 + 0.6*1920 = 192, y = 640 + 0.2*1080 = 856, w = 192, h = 108
          { bbox: [0.6, 0.2, 0.7, 0.3], name: 'Tiny4KIcon' },
        ],
      };
    },
  };

  const nativeResult = {
    tree: {
      controlType: 'Window',
      boundingBox: windowBounds,
      children: [],
    },
  };

  const visual = new VisualControls(parser, capture, { readOcr });
  const observed = await visual.observe(nativeResult, target, undefined, region, true, true);
  assert.equal(observed.status, 'ready');
  assert.equal(parserCalls.length, 1);
  assert.equal(parserCalls[0].passedRegion, undefined, 'pre-cropped high-res PNG must NOT be double-cropped in Python worker');
  assert.deepEqual(captureCalls[0].clip, expectedClip, 'capture must receive physical clip from buildVisualRegionClip');
  assert.deepEqual(captureCalls[0].region, region, 'capture must receive normalized region');
  assert.deepEqual(ocrCalls[0].clip, expectedClip, 'readOcr must receive physical clip');
  assert.deepEqual(ocrCalls[0].region, region, 'readOcr must receive normalized region');
  assert.equal(parserCalls[0].words.length, 1);
  assert.equal(parserCalls[0].words[0].text, 'Export');

  const icon = observed.controls.find(c => c.name === 'Tiny4KIcon');
  assert.ok(icon, 'high-res cropped icon must be present');
  assert.deepEqual(icon.boundingBox, { x: 192, y: 856, width: 192, height: 108 }, 'cropped detection must map strictly to global physical screen pixels');

  // Verify exact equivalence with screen = origin + local / scale
  const localBox = { x: 0.6 * 1600, y: 0.2 * 900, width: 0.1 * 1600, height: 0.1 * 900 };
  assert.deepEqual(
    mapVisualBoxToScreen(localBox, { origin: { x: -960, y: 640 }, imageScale: 1600 / 1920 }),
    icon.boundingBox
  );

  // Resolve click on high-res >1280px cropped frame:
  const resolved = await visual.resolve('click', { elementId: icon.id });
  assert.equal(resolved.args.x, 192 + 96);
  assert.equal(resolved.args.y, 856 + 54);
  assert.equal(resolved.args._visualGuard.region.imageWidth, 1600, 'windowPixels must decode >1280px PNGs for regionDigest guard');
  assert.equal(resolved.args._visualGuard.region.imageHeight, 900);
  assert.deepEqual(resolved.args._visualGuard.clip, expectedClip);
  assert.deepEqual(resolved.args._visualGuard.visualRegion, region);
  assert.equal(resolved.args._visualGuard.windowDx, (192 + 96) - (-1920));
  assert.equal(resolved.args._visualGuard.windowDy, (856 + 54) - 100);

  // Mutating pixels on the LEFT half (outside icon) must NOT invalidate the control in the RIGHT half.
  leftColor = [230, 10, 10];
  const afterOutsideAnim = await visual.resolve('click', { elementId: icon.id });
  assert.notEqual(afterOutsideAnim.args._visualGuard.digest, resolved.args._visualGuard.digest);
  assert.deepEqual(afterOutsideAnim.args._visualGuard.region, resolved.args._visualGuard.region);

  // Mutating pixels on the RIGHT half (inside icon) MUST throw WCU_VISUAL_STALE.
  rightColor = [15, 240, 15];
  await assert.rejects(visual.resolve('click', { elementId: icon.id }), /WCU_VISUAL_STALE/);
  rightColor = [180, 190, 200];

  // Window move tracking (+200, -50) with pre-cropped region re-capture:
  currentWindowBounds = { x: windowBounds.x + 200, y: windowBounds.y - 50, width: windowBounds.width, height: windowBounds.height };
  const moved = await visual.resolve('click', { elementId: icon.id });
  assert.equal(moved.args.x, 192 + 96 + 200);
  assert.equal(moved.args.y, 856 + 54 - 50);
  assert.deepEqual(moved.args._visualGuard.windowBounds, currentWindowBounds);
  assert.equal(moved.args._visualGuard.windowDx, resolved.args._visualGuard.windowDx, 'windowDx must remain invariant when window moves');
  assert.equal(moved.args._visualGuard.windowDy, resolved.args._visualGuard.windowDy, 'windowDy must remain invariant when window moves');
}

// ============================================================================
// 4. Zoomed (>1x) pre-cropped capture & backend-Region-only capture (no shot.clip)
// ============================================================================
{
  const target = { nativeWindowHandle: 901, processId: 902 };
  const winBounds = { x: 1920, y: 0, width: 1920, height: 1080 };
  const region = [0.25, 0.25, 0.5, 0.5]; // physical clip: { x: 2400, y: 270, width: 480, height: 270 }
  const clip = buildVisualRegionClip(region, winBounds);
  assert.deepEqual(clip, { x: 2400, y: 270, width: 480, height: 270 });

  const zoomedPng = renderSplitPng(960, 540, [30, 30, 30], [210, 210, 210]);
  let sawParserRegion = 'unset';
  const visualZoomed = new VisualControls(
    {
      parse: async (_bytes, passedRegion) => {
        sawParserRegion = passedRegion;
        return {
          device: 'cpu',
          controls: [{ bbox: [0.25, 0.5, 0.5, 0.75], name: 'ZoomedButton' }],
        };
      },
    },
    async () => ({
      windowObservation: { hwnd: 901, processId: 902 },
      screenshot: {
        method: 'screen-region',
        // Simulates Capture-Screenshot -Region which sets bounds to crop without emitting shot.clip/sourceBounds
        bounds: clip,
        origin: { x: clip.x, y: clip.y },
        imageScale: 2.0,
        width: 960,
        height: 540,
        base64: zoomedPng.toString('base64'),
      },
    })
  );

  const res = await visualZoomed.observe({ tree: { controlType: 'Window', boundingBox: winBounds } }, target, undefined, region, false, true);
  assert.equal(res.status, 'ready');
  assert.equal(sawParserRegion, undefined, 'Capture-Screenshot -Region crop must be auto-detected without double-cropping');
  const btn = res.controls[0];
  // screen = origin + local / 2.0:
  // local = { x: 240, y: 270, width: 240, height: 135 } -> screen = { x: 2520, y: 405, width: 120, height: 68 } (round(270+0.75*270)=473, 473-405=68)
  assert.deepEqual(btn.boundingBox, { x: 2520, y: 405, width: 120, height: 68 });
  const click = await visualZoomed.resolve('click', { elementId: btn.id });
  assert.equal(click.args.x, 2520 + 60);
  assert.equal(click.args.y, 405 + 34);
  assert.equal(click.args._visualGuard.imageScale, 2.0);
  assert.equal(click.args._visualGuard.region.imageWidth, 960);

  // Invalid visualRegion returns status: 'unavailable' cleanly.
  const invalidRes = await visualZoomed.observe({ tree: { controlType: 'Window', boundingBox: winBounds } }, target, undefined, [0.8, 0.2, 0.3, 0.9], false, true);
  assert.equal(invalidRes.status, 'unavailable');
  assert.match(invalidRes.reason, /Invalid visualRegion/);
}

// ============================================================================
// 5. Legacy full-window capture fallback + 3840px boundary check
// ============================================================================
{
  const target = { nativeWindowHandle: 951, processId: 952 };
  const winBounds = { x: 0, y: 0, width: 3840, height: 1080 };
  const region = [0, 0, 0.5, 0.5];
  const expectedClip = buildVisualRegionClip(region, winBounds);
  assert.deepEqual(expectedClip, { x: 0, y: 0, width: 1920, height: 540 });

  // 3840x400 PNG proves width up to 3840 is decoded by windowPixels.
  const full4kWidthPng = renderSplitPng(3840, 400, [50, 50, 50], [200, 200, 200], 1920);
  let legacyParserRegion = null;
  let legacyOcrOptions = null;
  const legacyVisual = new VisualControls(
    {
      parse: async (_bytes, passedRegion) => {
        legacyParserRegion = passedRegion;
        return { device: 'cpu', controls: [{ bbox: [0.25, 0.25, 0.5, 0.75], name: 'LegacyCropIcon' }] };
      },
    },
    // Ignores 3rd arg captureOptions and returns full uncropped window
    async () => ({
      windowObservation: { hwnd: 951, processId: 952 },
      screenshot: {
        method: 'printwindow',
        bounds: winBounds,
        imageScale: 1,
        base64: full4kWidthPng.toString('base64'),
      },
    }),
    {
      readOcr: async (_t, _r, options) => {
        legacyOcrOptions = options;
        return { lines: [] };
      },
    }
  );

  // Even when result omits tree/windowBounds, readOcr still receives clip derived from captured full-window bounds!
  const legacyRes = await legacyVisual.observe({}, target, undefined, region, true, true);
  assert.equal(legacyRes.status, 'ready');
  assert.deepEqual(legacyParserRegion, region, 'uncropped full-window capture must keep forwarding region to parser');
  assert.deepEqual(legacyOcrOptions.region, region);
  assert.deepEqual(legacyOcrOptions.clip, expectedClip);
  // Area is [0..1920, 0..540]; bbox [0.25..0.5, 0.25..0.75] -> { x: 480, y: 135, width: 480, height: 270 }
  assert.deepEqual(legacyRes.controls[0].boundingBox, { x: 480, y: 135, width: 480, height: 270 });
  const legacyResolved = await legacyVisual.resolve('click', { elementId: legacyRes.controls[0].id });
  assert.equal(legacyResolved.args.x, 720);
  assert.equal(legacyResolved.args.y, 270);
  assert.equal(legacyResolved.args._visualGuard.region.imageWidth, 3840, 'windowPixels must support up to 3840px width');
  assert.equal(legacyResolved.args._visualGuard.clip, undefined, 'legacy uncropped resolve must preserve original _visualGuard shape');
}

console.log(JSON.stringify({
  passed: true,
  zeroFlashProbeCommand: true,
  allExecFileWindowsHide: true,
  openBrowserStorePreserved: true,
  buildVisualRegionClip: true,
  screenOriginScaleMapping: true,
  highResPreCroppedObserveResolve: true,
  over1280RegionDigestGuard: true,
  zoomedAndRegionOnlyCrop: true,
}));
