import assert from 'node:assert/strict';import fs from 'node:fs';import vm from 'node:vm';
const source=fs.readFileSync(new URL('../mcp/client.js',import.meta.url),'utf8');
let definition;vm.runInNewContext(source.replace('return {apply,inject:', 'return {apply,dictionaries,inject:'),{window:{__ModuleLoader__:{load:d=>definition=d}}});
const dict=definition.factory(()=>({})).dictionaries;
assert.deepEqual(Object.keys(dict.zh).sort(),Object.keys(dict.en).sort());
for(const locale of ['zh','en']){
  const { signInStepHidden, browserVisible }=dict[locale];
  assert.ok(signInStepHidden.includes(browserVisible),`${locale} sign-in guide must use the window toggle label`);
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
const version=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url))).version;
assert.equal(source.match(/const PLUGIN_VERSION = '([^']+)'/)[1],version);

const extensionFile = name => fs.readFileSync(new URL('../extension/' + name, import.meta.url), 'utf8');
const popup = extensionFile('popup.html');
const manifest = JSON.parse(extensionFile('manifest.json'));
const english = JSON.parse(extensionFile('_locales/en/messages.json'));
assert.equal(manifest.description, '__MSG_description__');
assert.equal(manifest.name, '__MSG_name__');
assert.equal(manifest.action.default_title, '__MSG_name__');
assert.match(popup, /href="https:\/\/github\.com\/Yu-tao-Li\/dsh-computer-use-win"/);
for (const locale of ['en', 'zh_CN']) {
  const strings = JSON.parse(extensionFile('_locales/' + locale + '/messages.json'));
  const displayName = locale === 'en' ? 'dsh-computer-use-win Browser Connector' : 'dsh-computer-use-win 浏览器连接扩展';
  assert.equal(strings.name.message, displayName);
  assert.match(strings.description.message, /DeepSeek Harness.*DSH.*Antigravity.*WorkBuddy.*TRAE.*opencode/);
  assert.deepEqual(Object.keys(strings.tab_approval_hint.placeholders).sort(), ['action', 'name']);
  assert.deepEqual(Object.keys(strings).sort(), Object.keys(english).sort());
  for (const match of popup.matchAll(/data-text="([^"]+)"/g)) {
    assert.ok(strings[match[1]]?.message, locale + ' lacks popup text for ' + match[1]);
  }
  assert.match(strings.description.message, locale === 'en' ? /at once/ : /同时连接/);
  assert.match(strings.description.message, /Windows/);
  assert.match(strings.name.message, /dsh-computer-use-win/);
  assert.ok([...strings.description.message].length <= 132, 'Store summary must fit in both languages');
  assert.match(strings.popup_companion_link.message, /dsh-computer-use-win/);
  const minimumPlugin = locale === 'en' ? '0.6.6 or later' : '0.6.6 及以上';
  assert.match(strings.description.message, locale === 'en' ? /Windows apps/ : /Windows 应用/);
  assert.ok(strings.popup_companion_link.message.includes(minimumPlugin));
  const edgeStoreMinimum = locale === 'en' ? '0.6.7 or later' : '0.6.7 及以上';
  assert.match(strings.description.message, locale === 'en' ? /browser/ : /浏览器/);
  assert.ok(strings.popup_companion_link_edge_store.message.includes(edgeStoreMinimum));
}
console.log(JSON.stringify({passed:true,localeKeys:Object.keys(dict.zh).length,version,copyBudgets:true}));
