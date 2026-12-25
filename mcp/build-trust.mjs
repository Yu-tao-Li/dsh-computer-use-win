import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {lstatSync, realpathSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {trustedRequest} from './diagnostics.mjs';
import {classifyDesktopDangerousAction} from './policy.mjs';

// The settings request never supplies a path. The native dialog and confirmation
// are local to the Windows user. Nothing is written to a settings file or sent to a VM.
async function pickDirectory(recursive, english) {
  const code = `
    $ErrorActionPreference='Stop'
    [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
    $principal=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
      [Console]::Write('ELEVATED')
      return
    }
    Add-Type -AssemblyName System.Windows.Forms
    $guard=[Threading.Mutex]::new($false, ('Local\\CUWinBuildPicker-' + $PID))
    $owner=[Windows.Forms.Form]::new()
    $dialog=[Windows.Forms.FolderBrowserDialog]::new()
    $dialog.ShowNewFolderButton=$false
    $dialog.Description='CUWin · ${english?'Select a dedicated build output folder':'选择专用的构建输出目录'}'
    try {
      $owner.FormBorderStyle='None'
      $owner.Size=[Drawing.Size]::new(1,1)
      $owner.StartPosition='CenterScreen'
      $owner.TopMost=$true
      $owner.ShowInTaskbar=$false
      $owner.Opacity=0
      $owner.Show()
      if ($dialog.ShowDialog($owner) -ne 'OK') { return }
      $p=$dialog.SelectedPath
      foreach($kind in 'DesktopDirectory','MyDocuments','MyPictures','MyVideos','MyMusic','UserProfile','CommonDesktopDirectory','CommonDocuments'){
        if ($p -eq [Environment]::GetFolderPath($kind)) { throw 'Choose a dedicated output folder' }
      }
      $disk=[IO.DriveInfo]::new([IO.Path]::GetPathRoot($p))
      if ($disk.DriveType -ne 'Fixed' -or $disk.DriveFormat -ne 'NTFS') {throw 'Local NTFS required'}
      $message=$p+[Environment]::NewLine+'${english ? (recursive?'Include subfolders.':'This folder only.')+' All full-access chats in this DSH instance can run EXEs here without prompting. Anyone with write access can replace them. Allow until DSH exits?' : (recursive?'包含子目录。':'仅此目录。')+'本次 DSH 运行期间，所有完全权限对话均可免确认启动其中的 EXE。任何有写入权限的程序都能替换它们。是否允许？'}'
      if ([Windows.Forms.MessageBox]::Show($owner,$message,'CUWin','YesNo','Warning','Button2') -eq 'Yes') {[Console]::Write($p)}
    } finally { $dialog.Dispose(); $owner.Dispose(); $guard.Dispose() }
`;
  const {stdout} = await promisify(execFile)(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoProfile','-NonInteractive','-STA','-EncodedCommand',Buffer.from(code,'utf16le').toString('base64')],
    {windowsHide:true, timeout:120000, maxBuffer:4096});
  return stdout;
}

function identity(p, directory) {
  if (typeof p !== 'string' || !/^[a-z]:\\/i.test(p) || p.length > 250 ||
      /[\/:*?"<>|%\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(p.slice(2)) ||
      p.slice(3).split('\\').some(s => !s || /[. ]$/.test(s))) return null;
  // Exact spelling also excludes short names, redirected DOS drives and aliases.
  if (realpathSync.native(p) !== p) return null;
  const st = lstatSync(p, {bigint:true});
  if (!st.ino || (directory ? !st.isDirectory() : !st.isFile() || st.nlink !== 1n || st.size < 64n)) return null;
  return st.dev + ':' + st.ino;
}

// The picker can select a parent folder. Don't let a recursive grant include
// host state, sign-in startup programs or the user's application data.
function restricted(root, recursive) {
  const env = process.env;
  // Match known profile roots, not an unrelated project named build\desktop.
  const home = env.USERPROFILE && realpathSync.native(env.USERPROFILE);
  if (!home || [home,path.dirname(home),env.PUBLIC,
      ...['Desktop','Documents','Pictures','Videos','Music'].map(name=>path.join(home,name))]
      .some(p=>p && p.toLowerCase()===root.toLowerCase())) return true;
  const paths = [env.APPDATA,env.LOCALAPPDATA,env.ProgramData,env.SystemRoot,env.DSH_HOME,env.WCU_DATA_DIR,
    env.TEMP,env.TMP,env.WCU_DOWNLOADS_DIR,env.WCU_BROWSER_DOWNLOADS,env.WCU_DOWNLOAD_DIR,
    env.USERPROFILE && path.join(env.USERPROFILE,'AppData'),
    env.USERPROFILE && path.join(env.USERPROFILE,'.dsh')];
  const dir = root.toLowerCase()+'\\';
  const overlaps = p => {
    const base = p.toLowerCase().replace(/\\+$/,'')+'\\';
    return dir.startsWith(base) || (recursive && base.startsWith(dir));
  };
  return paths.some(p => {
    if (!p) return false;
    const absolute = path.resolve(p);
    if (!/^[a-z]:\\/i.test(absolute) || overlaps(absolute)) return true;
    // Environment variables can use short names or a redirected profile.
    // Also handle a not-yet-created leaf below an existing junction.
    let probe = absolute;
    for (;;) {
      try { return overlaps(path.join(realpathSync.native(probe),path.relative(probe,absolute))); }
      catch (error) {
        if (error.code !== 'ENOENT' || path.dirname(probe) === probe) return true;
        probe = path.dirname(probe);
      }
    }
  });
}

export function matchBuild(rule, args) {
  try {
    const p = args.target;
    if (!rule || typeof p !== 'string' || !/\.exe$/i.test(p) || args.arguments || args.workingDirectory ||
        !p.startsWith(rule.root + '\\') || (!rule.recursive && path.win32.dirname(p) !== rule.root)) return null;
    if (restricted(rule.root,rule.recursive) || identity(rule.root,true) !== rule.rootId) return null;
    const fileId = identity(p,false);
    if (!fileId) return null;
    try { lstatSync(p + ':Zone.Identifier'); return null; }
    catch (e) { if (e.code !== 'ENOENT') return null; }
    return {id:rule.id, root:rule.root, rootId:rule.rootId, fileId, recursive:rule.recursive};
  } catch { return null; }
}

export function createBuildTrust({available, english, busy = () => false, pick = pickDirectory}) {
  const rules = new Map();
  let choosing = false;
  let generation = 0;
  const clear = () => { ++generation; rules.clear(); };
  return {
    clear,
    get choosing() { return choosing; },
    // Explain a rejected request without returning folder names to the model.
    missReason(target) {
      if (!available()) return 'unavailable';
      if (!rules.size) return 'empty';
      for (const r of rules.values()) {
        if (typeof target !== 'string' || !target.startsWith(r.root + '\\')) continue;
        if (r.recursive || path.win32.dirname(target) === r.root) return 'check';
      }
      return 'outside';
    },
    match(args) {
      if (!available()) return null;
      for (const rule of rules.values()) {
        const grant = matchBuild(rule,args);
        if (grant) return grant;
      }
      return null;
    },
    async handle(request,response) {
      const send = (status, data = {}) => {
        response.writeHead(status, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
        response.end(JSON.stringify(data));
      };
      if (!trustedRequest(request)) return send(403);
      const op = request.headers['x-wcu-build'];
      if (request.method === 'POST') {
        if (op === 'pick' || op === 'tree') {
          if (choosing || busy()) return send(409,{error:'BUSY'});
          if (!available() || rules.size >= 8) return send(409);
          choosing = true;
          try {
            const recursive = op === 'tree';
            const before = generation;
            const root = await pick(recursive,english());
            if (root === 'ELEVATED') return send(403,{error:'ELEVATED'});
            if (root && (before !== generation || busy() || !available())) return send(409,{error:'BUSY'});
            if (root && !response.destroyed) {
              const rootId = identity(root,true);
              const probe = classifyDesktopDangerousAction({tool:'launch_app',args:{target:root+'\\check.exe'}});
              if (!rootId || restricted(root,recursive)
                  || probe.locationKind !== 'untrusted_local_exe') return send(400);
              for (const [id,r] of rules) if (r.rootId === rootId) rules.delete(id);
              const id = randomUUID();
              rules.set(id,{id,root,rootId,recursive});
            }
          } catch { return send(400); }
          finally { choosing = false; }
        } else if (op === 'clear') clear();
        else if (!rules.delete(op)) return send(400);
      } else if (request.method !== 'GET') return send(405);
      else if (op === 'status') return send(200,{active:rules.size>0});
      return send(200,{rules:[...rules.values()].map(({id,root,recursive})=>({id,root,recursive}))});
    },
  };
}
