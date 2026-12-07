import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { stat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

const workerFile = fileURLToPath(new URL('../scripts/visual-controls.py', import.meta.url));
const stale = () => new Error('WCU_VISUAL_STALE: observe the window again; its image, position or controls changed.');
const maxPng = 24 * 1024 * 1024;
const visualMargin = 6;

function paeth(left, above, diagonal) {
  const estimate = left + above - diagonal;
  const a = Math.abs(estimate - left), b = Math.abs(estimate - above), c = Math.abs(estimate - diagonal);
  if (a <= b && a <= c) return left;
  return b <= c ? above : diagonal;
}

// PowerShell screenshots use non-interlaced 8-bit RGB/RGBA PNGs. Other
// encodings can still use the whole-image check. Bound the decompressed size
// independently of the capture's compressed-byte limit.
function windowPixels(bytes) {
  if (bytes.length < 33 || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  const channels = bytes[25] === 6 ? 4 : bytes[25] === 2 ? 3 : 0;
  if (!width || width > 1280 || !height || height > 16384 || !channels || bytes[24] !== 8 ||
      bytes[26] || bytes[27] || bytes[28] || width * height > 8_000_000) return null;
  const chunks = [];
  for (let offset = 33; offset + 12 <= bytes.length;) {
    const next = offset + 12 + bytes.readUInt32BE(offset);
    if (next > bytes.length) return null;
    const kind = bytes.toString('ascii', offset + 4, offset + 8);
    if (kind === 'IEND') break;
    if (kind === 'IDAT') chunks.push(bytes.subarray(offset + 8, next - 4));
    offset = next;
  }
  const stride = width * channels, rowSize = stride + 1, maxOutputLength = rowSize * height;
  let rows;
  try { rows = inflateSync(Buffer.concat(chunks), { maxOutputLength }); }
  catch { return null; }
  if (rows.length !== maxOutputLength) return null;
  for (let y = 0; y < height; y++) {
    const start = y * rowSize + 1, filter = rows[start - 1];
    if (filter === 0) continue;
    if (filter > 4) return null;
    for (let x = 0; x < stride; x++) {
      const i = start + x;
      const left = x >= channels ? rows[i - channels] : 0;
      const above = y ? rows[i - rowSize] : 0;
      const diagonal = y && x >= channels ? rows[i - rowSize - channels] : 0;
      const predicted = filter === 1 ? left : filter === 2 ? above : filter === 3 ? (left + above) >> 1 : paeth(left, above, diagonal);
      rows[i] += predicted;
    }
  }
  return { width, height, channels, rowSize, rows };
}

function regionDigest(pixels, { left, top, width, height }) {
  const hash = createHash('sha256');
  const row = Buffer.allocUnsafe(width * 4);
  for (let y = top; y < top + height; y++) {
    for (let x = 0, src = y * pixels.rowSize + left * pixels.channels + 1; x < row.length; x += 4, src += pixels.channels) {
      // System.Drawing reads the same pixels as 32-bit BGRA.
      row[x] = pixels.rows[src + 2];
      row[x + 1] = pixels.rows[src + 1];
      row[x + 2] = pixels.rows[src];
      row[x + 3] = pixels.channels === 4 ? pixels.rows[src + 3] : 255;
    }
    hash.update(row);
  }
  return hash.digest('hex');
}

function controlRegion(pixels, bounds, box) {
  const sx = pixels.width / bounds.width, sy = pixels.height / bounds.height;
  const left = Math.max(0, Math.floor((box.x - bounds.x - visualMargin) * sx));
  const top = Math.max(0, Math.floor((box.y - bounds.y - visualMargin) * sy));
  const right = Math.min(pixels.width, Math.ceil((box.x + box.width - bounds.x + visualMargin) * sx));
  const bottom = Math.min(pixels.height, Math.ceil((box.y + box.height - bounds.y + visualMargin) * sy));
  if (right <= left || bottom <= top) return null;
  const region = { left, top, width: right - left, height: bottom - top, imageWidth: pixels.width, imageHeight: pixels.height };
  return { ...region, digest: regionDigest(pixels, region) };
}

// Where the setup guide puts its Python environment and, when Hugging Face
// cannot be reached directly, the models it prepares (the worker checks their
// SHA-256 before loading them, so a download mirror cannot swap them).
export function visionPaths(env = process.env) {
  const local = process.platform === 'win32' && env.LOCALAPPDATA;
  return {
    python: local ? path.join(local, 'dsh-vision', 'Scripts', 'python.exe') : undefined,
    models: local ? path.join(local, 'dsh-vision', 'models') : undefined,
    worker: workerFile,
  };
}
// The Python a blank setting uses: WCU_VISION_PYTHON, then the guide's
// environment, then python on PATH.
export function visionPython(configured, env = process.env) {
  const prepared = visionPaths(env).python;
  return configured || env.WCU_VISION_PYTHON || (prepared && existsSync(prepared) ? prepared : 'python');
}
// WCU_VISION_MODELS wins; otherwise the guide's prepared folder once it holds the detector.
export function visionModels(env = process.env) {
  if (env.WCU_VISION_MODELS) return env.WCU_VISION_MODELS;
  const prepared = visionPaths(env).models;
  return prepared && existsSync(path.join(prepared, 'detector.pt')) ? prepared : undefined;
}

// One request at a time. The settings page never starts Python or loads
// weights; only its explicit "Check environment" runs Python, to read versions.
export class LocalVisualParser {
  constructor(python) {
    this.python = visionPython(python, { ...process.env, WCU_VISION_PYTHON: '' });
  }
  parse(image,region,controls,words,request) {
    if (this.pending) throw new Error('Visual parser is busy');
    clearTimeout(this.idle);
    if (!this.child) {
      const models = visionModels();
      const child = spawn(this.python, ['-u', workerFile], { windowsHide: true, cwd: process.env.TEMP,
        stdio: ['pipe','pipe','ignore'], env: {...process.env, ...(models ? {WCU_VISION_MODELS: models} : {}), HF_HUB_DISABLE_IMPLICIT_TOKEN:'1',PYTHONDONTWRITEBYTECODE:'1',PYTHONUTF8:'1'} });
      this.child = child;
      let buffer = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', part => {
        if (this.child !== child) return;
        buffer += part;
        if (buffer.length > 65536) return this.close('Invalid visual parser response');
        if (!buffer.includes('\n')) return;
        try {
          const result = JSON.parse(buffer);
          buffer = '';
          if (result.error) return this.close(String(result.error));
          if (!Array.isArray(result.controls)) throw new Error('Missing visual controls');
          this.pending?.resolve(result);
          this.pending = undefined;
          clearTimeout(this.deadline);
          this.idle = setTimeout(() => this.close(), 120000);
          this.idle.unref();
        } catch (err) { this.close(err.message); }
      });
      const failed = err => { if (this.child === child) this.close(err?.message || 'Visual parser exited'); };
      child.once('error', failed);
      child.once('close', () => failed());
      child.stdin.on('error', failed);
    }
    return new Promise((resolve,reject) => {
      const settled=fn=>value=>{if (request) delete request.cancelVision; fn(value);};
      this.pending = {resolve:settled(resolve),reject:settled(reject)};
      if (request) request.cancelVision=()=>this.close('COMPUTER_USE_CANCELLED');
      this.deadline = setTimeout(() => this.close('Local model startup or inference timed out'), 15 * 60_000);
      this.deadline.unref();
      this.child.stdin.write(JSON.stringify({image:image.toString('base64'),region,controls,words})+'\n');
    });
  }
  close(reason = 'Visual parser stopped') {
    clearTimeout(this.idle);
    clearTimeout(this.deadline);
    const child = this.child;
    this.child = undefined;
    child?.kill();
    this.pending?.reject(new Error(reason));
    this.pending = undefined;
  }
}

function sameBox(a,b) {
  if (!a || !b) return false;
  const w=Math.max(0, Math.min(a.x+a.width,b.x+b.width)-Math.max(a.x,b.x));
  const h=Math.max(0, Math.min(a.y+a.height,b.y+b.height)-Math.max(a.y,b.y));
  const overlap=w*h, smaller=Math.min(a.width*a.height,b.width*b.height);
  if (overlap > 0.55*(a.width*a.height+b.width*b.height-overlap)) return true;
  // A detector can report the glyph and its enclosing button separately.
  return overlap >= 0.9*smaller && smaller >= 0.15*Math.max(a.width*a.height,b.width*b.height) &&
    Math.abs(a.x+a.width/2-b.x-b.width/2) <= 0.25*Math.min(a.width,b.width) &&
    Math.abs(a.y+a.height/2-b.y-b.height/2) <= 0.25*Math.min(a.height,b.height);
}

async function observationFrame(raw, localPath) {
  const shot=raw?.screenshot, window=raw?.windowObservation, bounds=shot?.bounds;
  if (!Number(window?.hwnd) || !Number(window?.processId) || raw.targetResponsive===false || shot?.occludedPossible ||
      shot?.minimized || shot?.windowCaptureFailed || !['screen-region','printwindow'].includes(shot?.method) ||
      !bounds || ![bounds.x,bounds.y,bounds.width,bounds.height].every(Number.isFinite) || bounds.width<=0 || bounds.height<=0) {
    throw new Error('A visible, unobstructed window capture is required');
  }
  let bytes;
  if (typeof shot.base64==='string' && shot.base64.length<=Math.ceil(maxPng/3)*4) bytes=Buffer.from(shot.base64,'base64');
  else if (shot.path && (await stat(localPath(shot.path))).size<=maxPng) bytes=await readFile(localPath(shot.path));
  if (!bytes || bytes.length>maxPng || !bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) throw new Error('Window PNG unavailable');
  const target={nativeWindowHandle:Number(window.hwnd),processId:Number(window.processId)};
  const digest=createHash('sha256').update(bytes).digest('hex');
  const key=JSON.stringify([target,bounds.x,bounds.y,bounds.width,bounds.height,digest]);
  return {key,digest,bytes,target,bounds,token:window.token,imageScale:shot.imageScale,method:shot.method};
}

function relativeBox(box, area) {
  return [(box.x-area.x)/area.width,(box.y-area.y)/area.height,
    (box.x+box.width-area.x)/area.width,(box.y+box.height-area.y)/area.height];
}

function nativeBoxes(result) {
  const boxes=[];
  const visit=node=>{
    if (!node) return;
    if (node.name?.trim() && !node.isOffscreen && node.boundingBox?.width>0 && node.boundingBox?.height>0 &&
        ['Button','CheckBox','ComboBox','Edit','Hyperlink','ListItem','MenuItem','RadioButton','Slider','Spinner','SplitButton','TabItem','Text','TreeItem'].includes(node.controlType)) boxes.push(node.boundingBox);
    for (const child of node.children || []) visit(child);
  };
  visit(result.tree);
  for (const row of result.results || []) visit(row);
  return boxes;
}

function displayControls(detections,bounds) {
  const controls=[];
  const rank = d => d.source==='ocr' ? 0 : d.labelSource==='windowsGlyph' ? 1 : 2;
  for (const d of detections.slice(0,48).sort((a,b)=>rank(a)-rank(b))) {
    if (!Array.isArray(d.bbox) || d.bbox.length!==4 || !d.bbox.every(n=>Number.isFinite(n)&&n>=0&&n<=1)) continue;
    const [l,t,r,b]=d.bbox;
    const x=Math.round(bounds.x+l*bounds.width), y=Math.round(bounds.y+t*bounds.height);
    const box={x,y,width:Math.round(bounds.x+r*bounds.width)-x,height:Math.round(bounds.y+b*bounds.height)-y};
    if (box.width<2 || box.height<2 || controls.some(c=>sameBox(c.boundingBox,box))) continue;
    const source=d.source==='ocr'?'ocr':'vision';
    controls.push({source,controlType:source==='ocr'?'Text':'Custom',labelSource:source==='ocr'?'ocr':d.labelSource==='windowsGlyph'?'windowsGlyph':'caption',
      id:'visual-'+randomUUID(),name:String(d.name || 'Unlabelled control').slice(0,160),boundingBox:box});
  }
  // Drop a surrounding toolbar when the detector also found separate buttons
  // inside it. Its center can be empty space between two actionable icons.
  return controls.filter(({boundingBox:outer}) => {
    const inside=controls.map(c=>c.boundingBox).filter(b=>b!==outer &&
      b.x>=outer.x && b.y>=outer.y && b.x+b.width<=outer.x+outer.width &&
      b.y+b.height<=outer.y+outer.height);
    return !inside.some((a,i)=>inside.slice(i+1).some(b=>
      a.x+a.width<=b.x || b.x+b.width<=a.x || a.y+a.height<=b.y || b.y+b.height<=a.y));
  });
}

export class VisualControls {
  constructor(parser,capture,{localPath=p=>p,readOcr,waitMs=1500}={}) {
    this.parser=parser; this.capture=capture; this.localPath=localPath; this.readOcr=readOcr; this.waitMs=waitMs;
    this.frames=new Map();
  }
  async frame(target,request) {
    const frame=await observationFrame(await this.capture(target,request),this.localPath);
    if (frame.target.nativeWindowHandle!==target.nativeWindowHandle || frame.target.processId!==target.processId) throw stale();
    return frame;
  }
  async observe(result,target,request,region,useOcr=true,explicit=false) {
    try {
      const frame=await this.frame(target,request);
      const cacheKey=JSON.stringify([frame.key,region,useOcr]);
      const b=frame.bounds;
      const area=region ? {x:b.x+region[0]*b.width,y:b.y+region[1]*b.height,width:(region[2]-region[0])*b.width,height:(region[3]-region[1])*b.height} : b;
      const known=nativeBoxes(result);
      const layout=JSON.stringify(known.map(box=>relativeBox(box,area)));
      let entry=this.frames.get(cacheKey);
      if (entry && (Date.now()>entry.expires || (result.tree && entry.layout!==layout))) { this.frames.delete(cacheKey); entry=undefined; }
      if (!entry && this.failure && Date.now()<this.failure.until) throw new Error(this.failure.message);
      if (!entry && this.work?.key!==cacheKey) {
        if (this.work) return {status:'busy'};
        const job=(async()=>{
          const ocrRows=[];
          if (useOcr && this.readOcr) {
            // OCR and model detections must refer to the same window image.
            try {
              const ocr=await this.readOcr(frame.target,request);
              if ((await this.frame(frame.target,request)).key===frame.key) {
                for (const line of (ocr.lines ?? []).slice(0,64)) {
                  const b=line.boundingBox, s=area;
                  if (!b || !line.text || ![b.x,b.y,b.width,b.height].every(Number.isFinite) ||
                      b.width<=0 || b.height<=0 || b.x<s.x || b.y<s.y || b.x+b.width>s.x+s.width || b.y+b.height>s.y+s.height) continue;
                  ocrRows.push({source:'ocr',controlType:'Text',labelSource:'ocr',id:'visual-'+randomUUID(),name:String(line.text).slice(0,160),boundingBox:b});
                }
              }
            } catch (err) { if (request?.cancelled) throw err; }
          }
          if (request?.cancelled) throw new Error('COMPUTER_USE_CANCELLED');
          const words=ocrRows.map(row=>({text:row.name,box:relativeBox(row.boundingBox,area)}));
          const {controls,device}=await this.parser.parse(frame.bytes,region,known.map(box=>relativeBox(box,area)),words,request);
          const detected=displayControls(controls,area);
          const text=ocrRows.filter(n=>n.name.trim().length!==1 || !detected.some(c=>c.labelSource==='windowsGlyph' && sameBox(n.boundingBox,c.boundingBox)));
          const icons=detected.filter(c=>!text.some(n=>sameBox(n.boundingBox,c.boundingBox)));
          const controlsForFrame = [...text, ...icons];
          const pixels = windowPixels(frame.bytes);
          const regions = pixels ? controlsForFrame.map(control => controlRegion(pixels, b, control.boundingBox)) : [];
          const value={controls:controlsForFrame,regions,device,target:frame.target,bounds:b,digest:frame.digest,imageScale:frame.imageScale,method:frame.method,layout,expires:Date.now()+120000};
          this.frames.set(cacheKey,value);
          if (this.frames.size>4) this.frames.delete(this.frames.keys().next().value);
          return value;
        })().catch(err=>{
          if (!request?.cancelled) this.failure={message:err.message,until:Date.now()+15000};
          throw err;
        }).finally(()=>{this.work=undefined;});
        this.work={key:cacheKey,job};
      }
      if (!entry) {
        let timer;
        try { entry=await Promise.race([this.work.job,new Promise(resolve=>{timer=setTimeout(resolve,explicit?90000:this.waitMs);})]); }
        finally { clearTimeout(timer); }
      }
      if (!entry) return {status:'loading',hint:'Local model is processing this window. Observe it again.'};
      if (request?.cancelled) throw new Error('COMPUTER_USE_CANCELLED');
      if (explicit) entry.controls=entry.controls.map(c=>({...c,id:'visual-'+randomUUID()}));
      return {status:'ready',device:entry.device,controls:entry.controls.filter(c=>{
        const b=c.boundingBox, x=b.x+b.width/2, y=b.y+b.height/2;
        return !known.some(n=>sameBox(n,b) || (x>=n.x && x<n.x+n.width && y>=n.y && y<n.y+n.height));
      })};
    } catch (err) {
      if (request?.cancelled) throw err;
      return {status:'unavailable',reason:String(err.message).slice(0,500)};
    }
  }
  async resolve(action,args,request) {
    if (!['click','double_click','element_info'].includes(action)) throw new Error('WCU_VISUAL_ACTION: visual controls support element_info, click and double_click.');
    if (args.x!==undefined || args.y!==undefined || args.windowTitle!==undefined || args.observationToken!==undefined ||
        args.activate) throw new Error('WCU_VISUAL_TARGET: use the visual ID with its original window.');
    for (const entry of this.frames.values()) {
      const index = entry.controls.findIndex(c => c.id === args.elementId);
      if (index < 0 || Date.now() > entry.expires) continue;
      const control = entry.controls[index], region = entry.regions[index];
      for (const key of ['nativeWindowHandle','processId']) if (args[key]!==undefined && Number(args[key])!==entry.target[key]) throw stale();
      let frame;
      try { frame = await this.frame(entry.target,request); }
      catch (error) { if (request?.cancelled) throw error; else throw stale(); }
      if (frame.bounds.width!==entry.bounds.width || frame.bounds.height!==entry.bounds.height ||
          frame.imageScale!==entry.imageScale || frame.method!==entry.method || request?.cancelled || Date.now()>entry.expires) throw stale();
      if (frame.digest !== entry.digest) {
        const pixels = region && windowPixels(frame.bytes);
        if (!pixels || pixels.width !== region.imageWidth || pixels.height !== region.imageHeight || regionDigest(pixels, region) !== region.digest) throw stale();
      }
      const box={...control.boundingBox,x:control.boundingBox.x+frame.bounds.x-entry.bounds.x,y:control.boundingBox.y+frame.bounds.y-entry.bounds.y};
      const x=box.x+Math.floor(box.width/2), y=box.y+Math.floor(box.height/2);
      const {elementId,...rest}=args;
      return {control:{...control,boundingBox:box},args:{...rest,...entry.target,x,y,
        ...(frame.token && {observationToken:frame.token}),dispatch:args.dispatch==='foreground'?'foreground':'background',
        _visualGuard:{digest:frame.digest,region,imageScale:frame.imageScale,width:frame.bounds.width,height:frame.bounds.height,dx:x-frame.bounds.x,dy:y-frame.bounds.y,expires:entry.expires,pid:entry.target.processId}}};
    }
    throw stale();
  }
}
