// "Check environment" for local icon recognition, run from the settings page.
// It answers what the guide's steps need: which Python the setting selects,
// its version, the packages the worker imports, and where the models will
// come from. Python only reports versions here; no model is loaded.
import { spawn } from 'node:child_process';
import { trustedRequest } from './diagnostics.mjs';
import { visionModels, visionPaths, visionPython } from './visual-controls.mjs';

export const VISION_CHECK_ROUTE = '/dsh-computer-use-win/api/vision-check';
const MODEL = 'microsoft/OmniParser-v2.0';
const REVISION = 'f55d0750e5b94db2125ef0b45b0fa4a85ddc59b4';
// The modules scripts/visual-controls.py imports, by their import names.
export const VISION_PACKAGES = Object.freeze(['torch', 'torchvision', 'transformers', 'huggingface_hub', 'PIL', 'numpy', 'timm', 'einops', 'safetensors']);
const PROBE = [
  'import importlib.util, json, os, sys',
  `missing = [m for m in ${JSON.stringify(VISION_PACKAGES)} if importlib.util.find_spec(m) is None]`,
  'cached = None',
  "if 'huggingface_hub' not in missing:",
  '    try:',
  '        from huggingface_hub import try_to_load_from_cache',
  `        cached = isinstance(try_to_load_from_cache(${JSON.stringify(MODEL)}, 'icon_detect_v3/model.pt', revision=${JSON.stringify(REVISION)}), str)`,
  '    except Exception:',
  '        cached = None',
  "print(json.dumps({'version': '%d.%d.%d' % sys.version_info[:3], 'executable': sys.executable, 'missing': missing, 'cached': cached}))",
].join('\n');

// Python 3.11 brings hashlib.file_digest, which checks prepared models; the
// pinned PyTorch 2.7 ships wheels up to 3.13.
export function pythonVersionState(version) {
  const [major, minor] = String(version ?? '').split('.').map(Number);
  if (!Number.isInteger(major) || !Number.isInteger(minor)) return null;
  if (major !== 3 || minor < 11) return 'old';
  return minor > 13 ? 'new' : 'ok';
}

function probePython(python, { timeoutMs = 30000, run = spawn } = {}) {
  return new Promise(resolve => {
    let output = '', settled = false;
    const done = value => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    let child;
    try {
      child = run(python, ['-c', PROBE], { windowsHide: true, cwd: process.env.TEMP || undefined,
        stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1' } });
    } catch { return done({ found: false }); }
    const timer = setTimeout(() => { try { child.kill(); } catch {} done({ found: false, timedOut: true }); }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-8192); });
    child.once('error', () => done({ found: false }));
    child.once('close', code => {
      // The Windows "python" alias that opens the Microsoft Store prints no JSON.
      try {
        const result = JSON.parse(output.trim().split(/\r?\n/).at(-1));
        if (code === 0 && typeof result?.version === 'string') return done({ found: true, ...result });
      } catch {}
      done({ found: false });
    });
  });
}

async function reachable(endpoint, { timeoutMs = 6000, request = fetch } = {}) {
  try {
    const response = await request(endpoint.replace(/\/+$/, '') + '/api/models/' + MODEL + '/revision/' + REVISION,
      { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
    return response.status < 500;
  } catch { return false; }
}

export async function checkVisionEnvironment({ settings = {}, env = process.env, probe = probePython, reach = reachable } = {}) {
  const paths = visionPaths(env);
  const python = visionPython(settings.visualPython, env);
  const found = await probe(python);
  const prepared = visionModels(env);
  const endpoint = env.HF_ENDPOINT || 'https://huggingface.co';
  const models = prepared ? 'prepared' : found.cached === true ? 'cached' : 'download';
  return {
    ok: true,
    python: { path: python, found: Boolean(found.found), version: found.version ?? null, executable: found.executable ?? null,
      versionState: found.found ? pythonVersionState(found.version) : null },
    missing: Array.isArray(found.missing) ? found.missing.filter(name => VISION_PACKAGES.includes(name)) : null,
    models, modelsFolder: prepared ?? null, preparedFolder: paths.models ?? null, worker: paths.worker,
    endpoint, reachable: models === 'download' ? await reach(endpoint) : null,
  };
}

export function createVisionCheckHandler({ settings = () => ({}), check = checkVisionEnvironment } = {}) {
  let running;
  return async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(body));
    };
    if (!trustedRequest(request)) return send(403, { ok: false });
    // The paths the guide's commands need, without starting Python.
    if (request.method === 'GET') {
      const paths = visionPaths();
      return send(200, { ok: true, preparedFolder: paths.models ?? null, worker: paths.worker });
    }
    if (request.method !== 'POST') return send(405, { ok: false });
    try {
      running ??= check({ settings: settings() }).finally(() => { running = undefined; });
      return send(200, await running);
    } catch (error) {
      return send(500, { ok: false, error: String(error?.message ?? error).slice(0, 300) });
    }
  };
}
