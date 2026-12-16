// Exercise the serialized web operations as well as the BiDi DOM entry point.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import '../extension/page-operations.js';
import { domElement } from '../mcp/browser-bidi-dom.mjs';

class Select {
  nodeType = 1;
  tagName = 'SELECT';
  isConnected = true;
  events = [];
  constructor(items, multiple) {
    this.options = items.map(([text, value, props], i) => ({ text, label: text, value, selected: !i, ...props }));
    this.multiple = multiple;
  }
  matches() { return false; }
  closest() { return null; }
  getAttribute() { return null; }
  get selectedOptions() { return this.options.filter(o => o.selected); }
  get selectedIndex() { return this.options.findIndex(o => o.selected); }
  set selectedIndex(i) { this.options.forEach((o, j) => { o.selected = i === j; }); }
  get value() { return this.selectedOptions[0]?.value ?? ''; }
  set value(v) { this.selectedIndex = this.options.findIndex(o => o.value === v); }
  dispatchEvent(e) { this.events.push(e.type); this.onEvent?.(e.type); return true; }
}

const ops = globalThis.dshPageOperations;
const load = source => vm.runInNewContext('(' + source + ')', { Event, HTMLSelectElement: Select });
const paths = {
  chromium: load(ops.SELECT_OPTION),
  workflow: load(ops.workflowSetValue),
  bidi(value, mode) {
    try { domElement.call(this, 'set', value, mode); return { ok: true }; }
    catch (e) {
      const code = /^BROWSER_([A-Z_]+)/.exec(e.message)?.[1];
      if (!code) throw e;
      return { ok: false, reason: code.toLowerCase() };
    }
  }
};
const collision = [['West','east'], ['North','West']];
for (const [path, set] of Object.entries(paths)) {
  const run = (el, name, mode) => set.call(el, name, mode);
  for (const [name, items, requested, reason] of [
    ['value vs label', collision, 'West', 'option_ambiguous'],
    ['duplicate label', [['Same','1'],['Same','2']], 'Same', 'option_ambiguous'],
    ['duplicate value', [['A','k'],['B','k']], 'k', 'option_ambiguous'],
    ['disabled group', [['A','a'],['B','b',{parentElement:{tagName:'OPTGROUP',disabled:true}}]], 'B', 'option_disabled'],
    ['missing', collision, 'Missing', 'option_not_found']
  ]) test(path + ' rejects ' + name + ' before mutation', () => {
    const el = new Select(items);
    const result = run(el, requested);
    assert.equal(result.ok, false);
    assert.equal(result.reason, reason);
    assert.equal(el.selectedIndex, 0);
    assert.deepEqual(el.events, []);
  });
  for (const [name, items, requested] of [
    ['unique label with repeated value', [['First','1'],['Second','1']], 'Second'],
    ['same node for label and value', [['A','a'],['B','B']], 'B'],
    ['displayed label attribute', [['A','a'],['inner','b',{label:'Visible'}]], 'Visible']
  ]) test(path + ' selects by identity for ' + name, () => {
    const el = new Select(items);
    const result = run(el, requested);
    assert.equal(result.ok, true);
    assert.equal(el.selectedOptions[0], el.options[1]);
    assert.deepEqual(el.events, ['input', 'change']);
    if (path === 'workflow') assert.deepEqual(Object.keys(result), ['ok']);
  });
  for (const change of ['rollback','replace','detach','relabel']) test(path + ' detects ' + change, () => {
    const el = new Select([['A','one'],['B','two']]);
    el.onEvent = type => {
      if (type !== 'change') return;
      if (change === 'rollback') el.selectedIndex = 0;
      if (change === 'replace') el.options[1] = { ...el.options[1] };
      if (change === 'detach') el.isConnected = false;
      if (change === 'relabel') el.options[1].label = 'Other';
    };
    const result = run(el, 'B');
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'value_rejected');
    assert.deepEqual(el.events, ['input','change']);
  });
  test(path + ' does not dispatch change to a detached select', () => {
    const el = new Select(collision);
    el.onEvent = type => { if (type === 'input') el.isConnected = false; };
    assert.equal(run(el, 'North').reason, 'value_rejected');
    assert.deepEqual(el.events, ['input']);
  });
  if (path === 'workflow') continue;
  test(path + ' invalid mode never mutates', () => {
    const el = new Select(collision);
    if (path === 'bidi') assert.throws(() => run(el, 'North', 'typo'), /INVALID_ARGUMENTS/);
    else assert.equal(run(el, 'North', 'typo').reason, 'invalid_arguments');
    assert.deepEqual(el.events, []);
  });
  test(path + ' explicit keys never fall through', () => {
    const el = new Select(collision);
    assert.equal(run(el, 'West', 'value').ok, true);
    assert.equal(el.selectedIndex, 1);
    assert.equal(run(el, 'West', 'label').ok, true);
    assert.equal(el.selectedIndex, 0);
    assert.equal(run(el, 'North', 'value').reason, 'option_not_found');
    assert.equal(run(el, 'east', 'label').reason, 'option_not_found');
    assert.deepEqual(el.events, ['input','change','input','change']);
  });
  test(path + ' validates every member before a multi-select write', () => {
    const el = new Select([...collision, ['South','s'], ['Closed','c',{disabled:true}]], true);
    assert.equal(run(el, 'South|West').reason, 'option_ambiguous');
    assert.equal(run(el, 'South|Closed').reason, 'option_disabled');
    assert.deepEqual(el.events, []);
    assert.deepEqual(el.selectedOptions, [el.options[0]]);
    assert.equal(run(el, ' South | North\nSouth').ok, true);
    assert.deepEqual(el.selectedOptions, el.options.slice(1,3));
    assert.deepEqual(el.events, ['input','change']);
  });
}
