import {createHash,webcrypto,randomBytes} from 'node:crypto';
import assert from 'node:assert/strict';import fs from 'node:fs';import vm from 'node:vm';
const source=fs.readFileSync(new URL('../mcp/client.js',import.meta.url),'utf8');
const savedAdvisories=new Map();
let definition;
const context={crypto:webcrypto,TextEncoder,window:{__ModuleLoader__:{load:d=>definition=d}},
  localStorage:{getItem:k=>savedAdvisories.get(k),setItem:(k,v)=>savedAdvisories.set(k,v),removeItem:k=>savedAdvisories.delete(k)}};
vm.runInNewContext(source.replace('return {apply,inject:', 'return {apply,dictionaries,composerTrigger,readReleaseAdvisory,claimAdvisory,advisoryMatches,noticeCommand,visibleAdvisory,inject:'),context);
const fresh=()=>definition.factory(()=>({}));
const dict=fresh().dictionaries;
assert.deepEqual(Object.keys(dict.zh).sort(),Object.keys(dict.en).sort());
const pkg=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url)));
// Use the shipped parser and a fresh client for each simulated restart.
{
  const {readReleaseAdvisory:parse,claimAdvisory:claim,visibleAdvisory:visible}=fresh();
  Object.assign(context,{document:{hidden:false},innerWidth:900,innerHeight:600});
  const rect={top:100,bottom:154,left:24,right:584,width:560,height:54};
  const node={isConnected:true,getClientRects:()=>[rect],getBoundingClientRect:()=>rect};
  assert.ok(visible(node,true));
  assert.equal(visible(node,false),false,'Clipped by a parent');
  context.document.hidden=true;
  assert.equal(visible(node,true),false);
  context.document.hidden=false;
  Object.assign(rect,{bottom:100,right:24,width:0,height:0});
  assert.equal(visible(node,true),false,'A collapsed pane still has a bounding rect');
  delete context.document;delete context.innerWidth;delete context.innerHeight;
  if('wcuAdvisory' in pkg){
    const entry=pkg.wcuAdvisory;
    assert.ok(parse(pkg,entry?.minVersion??entry?.maxVersion??pkg.version,Date.parse(entry?.startsAt)),'Invalid release advisory');
    assert.ok(Date.parse(entry.expiresAt)>Date.now(),'Remove the expired release advisory');
  }
  const now=Date.parse('2027-01-02T00:00:00Z');
  const example={id:'example-1',kind:'security',startsAt:'2027-01-02T00:00:00Z',expiresAt:'2027-01-03T00:00:00Z'};
  const manifest={name:'dsh-computer-use-win',version:'1.0.0'};
  const check=(patch={},installed='1.0.0',time=now)=>parse({...manifest,wcuAdvisory:{...example,...patch}},installed,time);
  assert.equal(check().kind,'security');
  assert.equal(check({},'1.0.0',now-1),null);
  assert.ok(check({},'1.0.0',now+86399999));
  assert.equal(check({},'1.0.0',now+86400000),null);
  const range={minVersion:'1.0.0-rc.2',maxVersion:'1.0.0'};
  for(const v of ['1.0.0-rc.2','1.0.0-rc.10','1.0.0'])assert.ok(check(range,v),v);
  for(const v of ['1.0.0-rc.1','1.0.1','1.0.0-rc.02','not-a-version'])assert.equal(check(range,v),null,v);
  assert.equal(parse({...manifest,name:'other',wcuAdvisory:example},'1.0.0',now),null);
  assert.equal(parse({...manifest,version:'1.0.0\n',wcuAdvisory:example},'1.0.0',now),null);
  assert.equal(parse(manifest,'1.0.0',now),null);
  for(const bad of [{id:'x'.repeat(49)},{id:'<b>'},{id:'a\u202eb'},{id:'a\0b'},{kind:'constructor'},
    {kind:['support']},{zh:'text'},{url:'https://example.org'},{script:'alert(1)'},{extra:0},
    {minVersion:'01.2.3'},{maxVersion:null},{maxVersion:'1.0.0-rc..2'},{minVersion:'1.1.0',maxVersion:'0.9.0'},
    {startsAt:'2026-02-31T00:00:00Z'},{expiresAt:'2030-01-02T00:00:00Z'},{expiresAt:1}])assert.equal(check(bad),null);
  const known='a'.repeat(64),other='b'.repeat(64);
  for(const bad of [{minDsh:'~0.4'},{maxDsh:'0.4.0-rc.01'},{minDsh:'0.4.1',maxDsh:'0.4.0'},
    {browser:'*'},{feature:'chat'},{feature:'desktop',browser:'edge'},{audienceSha256:'a@b.org'},
    {clientSha256:'0'.repeat(63)},{clientSha256:[known]},{kind:'integrity'},{officialClientSha256:known},
    {kind:'integrity',officialClientSha256:known},{kind:'integrity',officialClientSha256:known,clientSha256:other,minVersion:'1.0.0',maxVersion:'1.0.0'}])
    assert.equal(check(bad),null,JSON.stringify(bad));
  const view={browserEnabled:true,browserApp:'edge',computerUseEnabled:false};
  const facts={dshVersion:'0.4.0-rc.2',clientSha256:known};
  const scope={minDsh:'0.4.0-rc.2',maxDsh:'0.4.0',feature:'browser',browser:'edge'};
  const matches=(rule,local=facts,settings=view,connected=[],extension=true)=>{
    const parsed=check(rule);
    assert.ok(parsed);
    return fresh().advisoryMatches({...parsed,end:Date.now()+60000},local,settings,connected,extension);
  };
  assert.equal(matches(scope),true);
  assert.equal(matches(scope,{}),false);
  for(const v of ['0.4.0-rc.1','0.4.1','unknown'])assert.equal(matches(scope,{dshVersion:v}),false);
  assert.equal(matches(scope,{dshVersion:'0.4.0'}),true);
  assert.equal(matches(scope,facts,{...view,browserEnabled:false}),false);
  assert.equal(matches({feature:'desktop'}),false);
  assert.equal(matches({feature:'desktop'},facts,{computerUseEnabled:true}),true);
  const fx={...scope,browser:'firefox',feature:'extension'};
  assert.equal(matches(fx,facts,view,[{id:'firefox'}]),true);
  assert.equal(matches(fx,facts,view,[{id:'firefox'}],false),false);
  assert.equal(matches(fx),false);
  assert.equal(matches({...scope,clientSha256:known}),true);
  assert.equal(matches({...scope,clientSha256:other}),false);
  assert.equal(matches({...scope,clientSha256:known},{}),false);
  const difference={kind:'integrity',minVersion:'1.0.0',maxVersion:'1.0.0',officialClientSha256:known};
  assert.equal(matches(difference),false);
  assert.equal(matches(difference,{}),false);
  assert.equal(matches(difference,{clientSha256:other}),true);
  assert.equal(matches({audienceSha256:known}),false);
  const code='cuwin-'+example.id+'-'+randomBytes(16).toString('hex');
  const audience={audienceSha256:createHash('sha256').update(code).digest('hex')};
  const join=query=>fresh().noticeCommand(query,k=>dict.en[k]);
  for(const query of ['','notice code','接收码','CUWIN-abc','cuwin-x-'+known])assert.equal(join(query),null);
  const subscription=join(code.toUpperCase());
  assert.ok(subscription);
  assert.equal(matches(audience),false,'Searching alone does not opt in');
  await subscription.run();
  assert.ok(matches(audience));
  assert.equal(matches({...audience,id:'other-notice'}),false);
  assert.equal(matches({...audience,audienceSha256:other}),false);
  const receiptKey='dsh-computer-use-win.notice-code.v1';
  const stored=savedAdvisories.get(receiptKey);
  assert.ok(stored&&!stored.includes(code)&&!stored.includes(code.slice(-32)));
  for(const query of ['接收码','停用接收码','notice code','Remove notice code'])assert.equal(join(query)?.title,dict.en.releaseLeave);
  await join('接收码').run();
  assert.equal(matches(audience),false);
  savedAdvisories.set(receiptKey,JSON.stringify({...JSON.parse(stored),id:[example.id]}));
  assert.equal(join('notice code'),null);
  savedAdvisories.set(receiptKey,JSON.stringify({...JSON.parse(stored),until:Date.now()-1}));
  assert.equal(matches(audience),false);
  assert.equal(savedAdvisories.has(receiptKey),false);
  const item={id:example.id,end:Date.now()+60000};
  assert.ok(claim(item));
  assert.equal(fresh().claimAdvisory(item),false,'Restart retains seen IDs');
  context.localStorage={getItem(){throw Error('blocked')},setItem(){throw Error('full')}};
  const fallback=fresh();
  await join(code).run();
  assert.equal(matches(audience),false);
  assert.ok(fallback.claimAdvisory(item));
  assert.equal(fallback.claimAdvisory(item),false,'Use memory when storage is unavailable');
  assert.ok(fallback.claimAdvisory({...item,id:'new-id'}));
}

for(const locale of ['zh','en']){
  const { signInStepHidden, browserVisible }=dict[locale];
  assert.ok(signInStepHidden.includes(browserVisible),`${locale} sign-in guide must use the window toggle label`);
  const {composerOn,composerMenuLabel,composerStatusRecording,composerStatusHandoff}=dict[locale];
  for(const Tooltip of [undefined,function Tooltip(){}]){
    const {composerTrigger}=definition.factory(id=>id==='react'?{createElement:(type,props,...children)=>({type,props,children})}:{Tooltip});
    for(const status of [null,composerStatusRecording,composerStatusHandoff]){
      const title=composerOn+' · '+composerMenuLabel;
      const suffix=status?' · '+status:'';
      const ref={},onKeyDown=()=>{};
      const children=[{type:'icon'},'CUWin',{type:'chevron'}];
      for(const state of [{},{'aria-expanded':true},{disabled:true}]){
        const hint=state.disabled?dict[locale].composerGlobalOffTitle:title;
        const tree=composerTrigger({title:hint,'aria-label':composerOn,ref,onKeyDown,...state},status,...children);
        const button=Tooltip?tree.children[0]:tree;
        assert.equal(tree.type,Tooltip||'button');
        assert.equal(button.type,'button');
        assert.deepEqual(button.children,children);
        assert.equal(button.props['aria-label'],composerOn+suffix);
        assert.equal(button.props.title,Tooltip&&!state.disabled?undefined:hint+suffix);
        if(Tooltip){
          assert.equal(tree.props.label,hint+suffix);
          assert.equal(tree.props.disabled,Boolean(state['aria-expanded']||state.disabled));
        }
        assert.equal(button.props.disabled,state.disabled);
        assert.equal(button.props['aria-expanded'],state['aria-expanded']);
        assert.equal(button.props.ref,ref);
        assert.equal(button.props.onKeyDown,onKeyDown);
      }
    }
  }
}
const errors=[];
for(const [locale,entries] of Object.entries(dict))for(const [key,value] of Object.entries(entries)){
  let limit;
  if(/(?:Hint)$/.test(key))limit=locale==='zh'?45:140;
  if(/(?:Info)$/.test(key))limit=locale==='zh'?50:160;
  if(/^(?:attachStep[12]|attachRisk[12]|signInStep\w+|signInRisk[123]|firefoxNotice|modeQuietNote\d|hypervStep\d|winrmStep\d|wsbStep\d)$/.test(key))limit=locale==='zh'?60:170;
  if(/^(?:progressSync|previewTitle|clearShortcutTitle)$/.test(key))limit=locale==='zh'?30:100;
  if(/^(?:progressModeSource|progressModeSummary|browserApp_\w+)$/.test(key))limit=locale==='zh'?16:28;
  if(limit&&[...value].length>limit)errors.push(`${locale}.${key}: ${[...value].length}>${limit}`);
}
assert.deepEqual(errors,[],'UI copy must fit its display budget');
assert.equal(source.includes('Object.assign(dictionaries'),false,'Locale dictionary has one definition');
for(const match of source.matchAll(/\bt\('([^']+)'\)/g))assert.ok(match[1] in dict.zh,'Missing UI string '+match[1]);
const version=pkg.version;
assert.equal(source.match(/const PLUGIN_VERSION = '([^']+)'/)[1],version);

const readText = rel => fs.readFileSync(new URL('../' + rel, import.meta.url), 'utf8');
const extractPlaceholders = message => [...new Set(String(message).match(/\$[A-Z0-9_]+\$/g) || [])].sort();
const extractBracedTokens = message => [...new Set(String(message).match(/\{\d+\}/g) || [])].sort();

function validateExtensionLocaleSet(dir, { minPlugin, minEdgeStore, requireFirefox = false }) {
  const file = name => readText(dir + '/' + name);
  const popup = file('popup.html');
  const manifest = JSON.parse(file('manifest.json'));
  const english = JSON.parse(file('_locales/en/messages.json'));
  const chinese = JSON.parse(file('_locales/zh_CN/messages.json'));
  const byLocale = { en: english, zh_CN: chinese };

  assert.equal(manifest.description, '__MSG_description__', `${dir} manifest.description must use __MSG_description__`);
  assert.equal(manifest.name, '__MSG_name__', `${dir} manifest.name must use __MSG_name__`);
  assert.equal(manifest.action.default_title, '__MSG_name__', `${dir} manifest.action.default_title must use __MSG_name__`);
  if (requireFirefox) {
    assert.equal(manifest.sidebar_action.default_title, '__MSG_name__', `${dir} manifest.sidebar_action.default_title must use __MSG_name__`);
  }
  assert.match(popup, /href="https:\/\/github\.com\/Yu-tao-Li\/dsh-computer-use-win"/);

  const enKeys = Object.keys(english).sort();
  const zhKeys = Object.keys(chinese).sort();
  assert.deepEqual(zhKeys, enKeys, `${dir} en and zh_CN must have 100% key parity`);

  for (const key of enKeys) {
    const enMsg = english[key].message;
    const zhMsg = chinese[key].message;
    assert.equal(typeof enMsg, 'string', `${dir} en.${key} message must be a string`);
    assert.equal(typeof zhMsg, 'string', `${dir} zh_CN.${key} message must be a string`);
    const enTokens = extractPlaceholders(enMsg);
    const zhTokens = extractPlaceholders(zhMsg);
    assert.deepEqual(zhTokens, enTokens, `${dir} ${key} must have 100% $PLACEHOLDER$ parity`);
    const enDefs = Object.keys(english[key].placeholders || {}).map(s => s.toUpperCase()).sort();
    const zhDefs = Object.keys(chinese[key].placeholders || {}).map(s => s.toUpperCase()).sort();
    assert.deepEqual(zhDefs, enDefs, `${dir} ${key} placeholders map must match between en and zh_CN`);
    assert.deepEqual(enTokens.map(t => t.slice(1, -1)), enDefs, `${dir} ${key} $PLACEHOLDER$ tokens must match placeholders definitions`);
    assert.deepEqual(extractBracedTokens(zhMsg), extractBracedTokens(enMsg), `${dir} ${key} numbered placeholders must match`);
  }

  for (const locale of ['en', 'zh_CN']) {
    const strings = byLocale[locale];
    const displayName = locale === 'en' ? 'Computer Use Win Browser Connector' : 'Computer Use Win 浏览器连接扩展';
    assert.equal(strings.name.message, displayName, `${dir} ${locale} brand name mismatch`);
    assert.match(strings.name.message, /Computer Use Win/);
    assert.deepEqual(Object.keys(strings.tab_approval_hint.placeholders).sort(), ['action', 'name']);
    for (const match of popup.matchAll(/data-text="([^"]+)"/g)) {
      assert.ok(strings[match[1]]?.message, `${dir} ${locale} lacks popup text for ${match[1]}`);
    }
    assert.match(strings.description.message, /Windows/);
    assert.match(strings.description.message, locale === 'en' ? /Windows apps/ : /Windows 应用/);
    assert.ok([...strings.description.message].length <= 132, `${dir} ${locale} store summary must fit 132 chars`);
    assert.match(strings.popup_companion_link.message, /Computer Use Win/);
    assert.match(strings.popup_companion_link_edge_store.message, /Computer Use Win/);
    const minimumPlugin = locale === 'en' ? `${minPlugin} or later` : `${minPlugin} 及以上`;
    assert.ok(strings.popup_companion_link.message.includes(minimumPlugin), `${dir} ${locale} must keep min version ${minPlugin}`);
    const edgeStoreMinimum = locale === 'en' ? `${minEdgeStore} or later` : `${minEdgeStore} 及以上`;
    assert.ok(strings.popup_companion_link_edge_store.message.includes(edgeStoreMinimum), `${dir} ${locale} must keep store min version ${minEdgeStore}`);

    if (requireFirefox) {
      assert.match(strings.description.message, /DeepSeek Harness.*Antigravity.*WorkBuddy.*TRAE.*opencode/);
      assert.match(strings.description.message, /Firefox/);
    } else {
      assert.match(strings.description.message, /DeepSeek Harness.*DSH.*Antigravity.*WorkBuddy.*TRAE.*opencode/);
      assert.match(strings.description.message, locale === 'en' ? /at once/ : /同时连接/);
      assert.match(strings.description.message, locale === 'en' ? /browser/ : /浏览器/);
    }
  }
  return enKeys.length;
}

const chromiumExtKeys = validateExtensionLocaleSet('extension', { minPlugin: '0.6.6', minEdgeStore: '0.6.7', requireFirefox: false });
const firefoxExtKeys = validateExtensionLocaleSet('extension-firefox', { minPlugin: '0.7.1', minEdgeStore: '0.7.1', requireFirefox: true });

// 3-surface shared terminology gate: prevent rebound of banned internal jargon and retired terms
// across DSH client strings, standalone Web UI, Chromium & Firefox extension locales, and turn report.
const BANNED_TERMINOLOGY = [
  { id: 'untrustedPageText', re: /untrustedPageText/i },
  { id: 'autoInvokeAllowed:false', re: /autoInvokeAllowed\s*:\s*false/i },
  { id: 'allowed=true', re: /\ballowed=true\b/i },
  { id: 'locked=false', re: /\blocked=false\b/i },
  { id: '工作流与配方工作台', re: /工作流与配方工作台/ },
  { id: '持久锁定', re: /持久锁定/ },
  { id: '下载追踪', re: /下载追踪/ },
  { id: 'WebMCP 只读探测', re: /WebMCP\s*只读探测/i },
  { id: '连接体检', re: /连接体检/ },
  { id: '重新体检', re: /重新体检/ },
  { id: '分层诊断', re: /分层诊断/ },
  { id: '懒启动', re: /懒启动/ },
  { id: '自我学习', re: /自我学习/ },
  { id: '始终不挡点击', re: /始终不挡点击/ },
  { id: '穿透鼠标', re: /穿透鼠标/ },
  { id: '续跑句', re: /续跑句/ },
  { id: '清理残留浏览器', re: /清理残留浏览器/ },
  { id: '脏编辑账本', re: /脏编辑账本/ },
  { id: '跨端文件交接带', re: /跨端文件交接带/ },
  { id: '已磁盘验真', re: /已磁盘验真/ },
  { id: 'Untrusted page data', re: /Untrusted page data/ },
  { id: '自动检测', re: /自动检测/ },
  { id: 'Connection checkup', re: /Connection checkup/i },
  { id: 'Connection doctor', re: /Connection doctor/i },
  { id: 'Local extension bridge', re: /Local extension bridge/i },
  { id: '托管浏览器', re: /托管浏览器/ },
  { id: 'Your browser', re: /\bYour browser\b/ },
  { id: '前台操控', re: /前台操控/ },
  { id: 'Self-learning', re: /Self-learning/i },
  { id: 'Dry run', re: /\bDry run\b/i },
  { id: '试跑', re: /试跑/ },
  { id: '暂停接管', re: /暂停接管/ },
  { id: '已附着', re: /已附着/ },
  { id: '所有设置已同步', re: /所有设置已同步/ },
  { id: '本地桥接宿主清单', re: /本地桥接宿主清单/ },
  { id: 'primary broker failover', re: /primary broker failover/i },
  { id: '解除调试取消锁定', re: /解除调试取消锁定/ },
  { id: 'Balanced task borrow', re: /Balanced task borrow/i },
  { id: 'Windows Computer Use', re: /Windows Computer Use/ },
];

// Intentional exemptions:
// - client/strings/{zh,en}.json -> ctxInboxPromptHeader (model-facing untrusted data framing)
// - mcp/client.js -> parseWincuStatus legacy dual-read regexes (not scanned as UI copy)
// - CLI commands (/wincu doctor, wcu-settings, wcu-install) & npm package name (dsh-computer-use-win)
const TERMINOLOGY_KEY_EXEMPTIONS = {
  'client/strings/en.json': new Set(['ctxInboxPromptHeader']),
  'client/strings/zh.json': new Set(['ctxInboxPromptHeader']),
};

const terminologyViolations = [];
const scanTextSurface = (label, text) => {
  for (const rule of BANNED_TERMINOLOGY) {
    if (rule.re.test(text)) terminologyViolations.push(`${label} matched banned term "${rule.id}"`);
  }
};
const scanJsonSurface = (relPath, valueOf) => {
  const parsed = JSON.parse(readText(relPath));
  const exemptKeys = TERMINOLOGY_KEY_EXEMPTIONS[relPath] || new Set();
  for (const [key, entry] of Object.entries(parsed)) {
    if (exemptKeys.has(key)) continue;
    const text = valueOf(entry);
    if (typeof text !== 'string') continue;
    for (const rule of BANNED_TERMINOLOGY) {
      if (rule.re.test(text)) terminologyViolations.push(`${relPath}#${key} matched banned term "${rule.id}"`);
    }
  }
  return parsed;
};

const clientZh = scanJsonSurface('client/strings/zh.json', v => v);
const clientEn = scanJsonSurface('client/strings/en.json', v => v);
scanJsonSurface('extension/_locales/zh_CN/messages.json', v => v?.message);
scanJsonSurface('extension/_locales/en/messages.json', v => v?.message);
scanJsonSurface('extension-firefox/_locales/zh_CN/messages.json', v => v?.message);
scanJsonSurface('extension-firefox/_locales/en/messages.json', v => v?.message);
scanTextSurface('mcp/settings-web-ui.mjs', readText('mcp/settings-web-ui.mjs'));
scanTextSurface('mcp/turn-report.mjs', readText('mcp/turn-report.mjs'));

assert.deepEqual(terminologyViolations, [], '3-surface terminology gate must reject banned internal jargon and retired terms');

// Verify intentional backward-compat exemptions remain intact.
assert.match(clientEn.ctxInboxPromptHeader, /untrusted data/i, 'Model-facing ctxInboxPromptHeader exemption stays intact');
assert.match(clientEn.otherClientsPromptTemplate, /\bdsh-computer-use-win\b.*\bwcu-settings\b.*\bwcu-install\b/, 'Package name and CLI commands stay preserved');
assert.match(readText('extension/_locales/en/messages.json'), /\/wincu doctor/, 'CLI command /wincu doctor stays preserved');
assert.match(source, /Desktop Computer Use\|Desktop control/, 'Legacy parseWincuStatus dual-read regex stays preserved in mcp/client.js');

console.log(JSON.stringify({
  passed: true,
  localeKeys: Object.keys(dict.zh).length,
  chromiumExtKeys,
  firefoxExtKeys,
  versionScopedNotices: true,
  terminologyGate: true,
  version,
  copyBudgets: true,
}));
