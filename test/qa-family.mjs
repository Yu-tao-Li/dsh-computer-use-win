import assert from 'node:assert/strict';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import os from 'node:os';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {runFourLayerDoctor} from '../mcp/doctor.mjs';
import {createHostDoctorProbes} from '../mcp/dsh-plugin.mjs';
import {normalizeSettings} from '../mcp/settings.mjs';
import {createBrowserCheckHandler,BROWSER_CHECK_ROUTE} from '../mcp/browser-check.mjs';
const root=await mkdtemp(path.join(os.tmpdir(),'custom-family-'));
const exePath=path.join(root,'Iceweasel.exe');
await writeFile(exePath,'inert path fixture');
await writeFile(path.join(root,'application.ini'),'[App]\nName=Firefox\nCodeName=Iceweasel\nVersion=162.0\nID={ec8030f7-c20a-464f-9b0e-13a3a9e97384}\n');
function makeMockRes() {
  const res = {
    status: 0,
    headers: {},
    body: '',
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers ?? {};
      this.headersSent = true;
    },
    end(chunk) {
      if (chunk !== undefined) this.body += String(chunk);
      this.writableEnded = true;
    },
  };
  return res;
}

function makeMockJsonReq({ method = 'POST', url, headers = {}, body, ...extra } = {}) {
  const payload = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
  const baseHeaders = {
    host: '127.0.0.1:43120',
    origin: 'http://127.0.0.1:43120',
    'x-wcu-request': '1',
    'sec-fetch-site': 'same-origin',
    'content-type': 'application/json',
    ...headers,
  };
  return {
    method,
    url,
    headers: baseHeaders,
    socket: { remoteAddress: '127.0.0.1' },
    ...extra,
    async *[Symbol.asyncIterator]() {
      if (payload) yield Buffer.from(payload, 'utf8');
    },
  };
}

    const probeCtrl = path.join(root, 'doctor-honest-ctrl');
    const extHostDir = path.join(probeCtrl, 'ext-host');
    await mkdir(extHostDir, { recursive: true });
    const cfgFile = path.join(probeCtrl, 'settings.json');
    const stateFile = path.join(probeCtrl, 'state.json');
    const extStateFile = path.join(probeCtrl, 'browser-extension.json');
    await writeFile(cfgFile, '{}', 'utf8');
    await writeFile(extStateFile, JSON.stringify({ browsers: [], listener: { state: 'listening' } }), 'utf8');

    const makeHostProbes = ({ desired = {}, hostState, profilesByBrowser = {}, installed = ['chrome', 'edge'], browserForPath, extDiagOverride, userTabsFile, inWsl = false } = {}) => {
      const norm = normalizeSettings({ computerUseEnabled: true, browserEnabled: true, browserExtension: true, ...desired });
      return createHostDoctorProbes({
        getDesired: () => norm,
        getBridgeDiag: (_s, configured) => ({ registeredToolCount: configured }),
        getConnection: () => ({}),
        getSelectionPending: () => 0,
        root: probeCtrl,
        runtime: {
          configFile: cfgFile,
          stateFile,
          ...(userTabsFile ? { userTabsFile } : {}),
          browserExtension: inWsl ? undefined : {
            secretFile: path.join(extHostDir, 'secret'),
            stateFile: extStateFile,
          },
          browserSignInPending: () => false,
        },
        getExtensionHostResult: () => null,
        ...(extDiagOverride ? { getExtensionDiagnostics: () => extDiagOverride } : {}),
        getExtensionHostState: async () => hostState ?? { registrations: { chrome: true, edge: true }, seen: {} },
        getExtensionInProfiles: async (b) => profilesByBrowser[b] ?? { profiles: 0, installed: false, enabled: false },
        getInstalledBrowsers: () => installed,
        ...(browserForPath ? { getExtensionBrowserForPath: browserForPath } : {}),
        getHandoffSnapshot: () => ({ privacyCurtain: false, state: 'idle' }),
        getHibernationState: () => ({ hibernated: false, hibernationCount: 0 }),
        platform: inWsl ? 'linux' : 'win32',
        inWsl,
      });
    };
const desired={browserApp:'custom',browserPath:exePath};
const report=await runFourLayerDoctor(makeHostProbes({desired}),{deps:{platform:'win32'},locale:'zh'});
const layer=report.layers[2];
const old=process.env.BASELINE==='1';
console.log('FAMILY_DOCTOR',JSON.stringify({code:layer.code,fix:layer.fix?.action??null,healthy:layer.healthy,connected:layer.facts?.connected}));
assert.equal(layer.code,old?'CUSTOM_PROFILE_UNREGISTERED':'CUSTOM_GECKO_EXT_UNSUPPORTED');
assert.equal(layer.fix?.action??null,old?'register_custom_browser':null);
if(!old){assert.equal(layer.healthy,true);assert.equal(layer.facts.connected,false);}
const handler=createBrowserCheckHandler({settings:()=>desired,check:()=>assert.fail('no requests to start a browser')});
const response=makeMockRes();
await handler(makeMockJsonReq({method:'GET',url:BROWSER_CHECK_ROUTE}),response);
assert.equal(response.status,200);
const meta=JSON.parse(response.body);assert.equal(meta.engine,'gecko');
const env={...process.env,ELECTRON_NO_ATTACH_CONSOLE:'1',WCU_SETTINGS_TEST_ROOT:root,FAMILY_META:response.body};
delete env.ELECTRON_RUN_AS_NODE;
const launch=spawnSync(process.env.QA_ELECTRON,[path.join(import.meta.dirname,'qa-family-ui.cjs')],{env,encoding:'utf8',windowsHide:true,timeout:50000});
assert.ifError(launch.error);
console.log(launch.stdout);
if(launch.status!==0)throw new Error(launch.stderr.slice(-1100));
assert.ok(launch.stdout.includes('RESTORED_CHROME true'));
