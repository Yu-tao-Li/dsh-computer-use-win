// Local, reviewed page operations shared by the Chromium companion and the store extension.
// Arguments travel separately as data. The extension never receives executable page source.
{
// Also serialized into the Chromium and BiDi page functions. Keep this
// function self-contained so neither channel can accidentally return secrets.
function readSafeValue(element) {
  if (!element) return '';
  const type = String(element.type ?? '').toLowerCase();
  const autocomplete = String(element.getAttribute?.('autocomplete') ?? element.autocomplete ?? '').toLowerCase().split(/\s+/);
  const sensitive = type === 'password' || autocomplete.some(item => /^(?:current-password|new-password|one-time-code|cc-number|cc-csc)$/.test(item));
  if (sensitive) return '[redacted; length=' + String(element.value ?? '').length + ']';
  if (element.tagName === 'SELECT') return [...element.selectedOptions].map(option => option.text.trim()).join(', ');
  if (type === 'checkbox' || type === 'radio') return element.checked ? 'checked' : 'unchecked';
  if (type === 'file') return [...element.files].map(file => file.name).join(', ');
  return 'value' in element && typeof element.value === 'string' ? element.value : (element.innerText ?? element.textContent ?? '');
}

const QUIET_SCRIPT = `new Promise(resolve => {
  let timer; const done = () => { observer.disconnect(); clearTimeout(timer); resolve(true); };
  const observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(done, 100); });
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  timer = setTimeout(done, 100); setTimeout(done, 1000);
})`;

const EDIT_KIND = `function () {
  if (this.matches(':disabled') || this.getAttribute('aria-disabled') === 'true') return 'disabled';
  const tag = this.tagName;
  if (tag === 'SELECT') return 'select';
  if (tag === 'TEXTAREA') return this.readOnly ? 'readonly' : 'text';
  if (tag === 'INPUT') {
    const type = (this.type || 'text').toLowerCase();
    if (type === 'checkbox' || type === 'radio') return type;
    if (type === 'file') return 'file';
    if (['button', 'submit', 'reset', 'image', 'hidden'].includes(type)) return 'other';
    if (this.readOnly) return 'readonly';
    if (['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range'].includes(type)) return 'value';
    return 'text';
  }
  if (this.getAttribute('aria-readonly') === 'true') return 'readonly';
  return this.isContentEditable ? 'editable' : 'other';
}`;

const DISABLED = `function () {
  const element = this.nodeType === 1 ? this : this.parentElement;
  return Boolean(element?.closest(':disabled, [aria-disabled="true"]'));
}`;

const OPTION_PICK = `function () {
  const element = this.nodeType === 1 ? this : this.parentElement;
  const option = element?.closest('option'), select = option?.closest('select');
  if (!option || !select || select.multiple || select.size > 1) return null;
  if (option.disabled || option.closest('optgroup')?.disabled || select.matches(':disabled')) return { disabled: option.text.trim() };
  if (select.selectedIndex !== option.index) {
    select.selectedIndex = option.index;
    select.dispatchEvent(new Event('input', { bubbles: true })); select.dispatchEvent(new Event('change', { bubbles: true }));
  }
  return { chose: option.text.trim() };
}`;

const LABEL_CONTROL = `function () {
  const element = this.nodeType === 1 ? this : this.parentElement;
  if (!element || /^(INPUT|TEXTAREA|SELECT)$/.test(element.tagName) || element.isContentEditable) return null;
  return element.closest('label')?.control ?? null;
}`;

const SELECT_ALL = `function () {
  if (typeof this.select === 'function') { this.select(); return; }
  const range = document.createRange(); range.selectNodeContents(this);
  const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
}`;

const SELECT_OPTION = `function (wanted) {
  const options = [...this.options];
  const off = option => option.disabled || (option.parentElement?.tagName === 'OPTGROUP' && option.parentElement.disabled);
  const listed = () => options.slice(0, 40).map(o => o.text.trim() + (off(o) ? ' (disabled)' : ''));
  const names = this.multiple ? wanted.split(/\\r?\\n|\\|/).map(name => name.trim()).filter(Boolean) : [wanted];
  const find = name => options.find(o => o.value === name) || options.find(o => o.text.trim() === name) || options.find(o => o.text.trim().toLowerCase() === name.toLowerCase());
  const picked = names.map(find);
  if ((!this.multiple && !picked.length) || picked.some(option => !option)) return { ok: false, options: listed() };
  if (picked.some(off)) return { ok: false, disabled: picked.filter(off).map(o => o.text.trim()), options: listed() };
  if (this.multiple) for (const option of options) option.selected = picked.includes(option);
  else this.value = picked[0].value;
  this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true };
}`;

const ACCEPTS = `function (value) {
  if (this.tagName !== 'INPUT' || value === '' || !['number', 'date', 'time', 'datetime-local', 'month', 'week', 'color'].includes(this.type)) return true;
  const probe = document.createElement('input'); probe.type = this.type; probe.value = value;
  return probe.value.toLowerCase() === value.toLowerCase();
}`;

const SET_VALUE = `function (value) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(this, value);
  this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true }));
  return this.value;
}`;

const READ_VALUE = `function () { return (${readSafeValue.toString()})(this); }`;

const ON_TARGET = `function (other) {
  const up = node => node.parentNode ?? node.host;
  for (let node = other; node; node = up(node)) if (node === this) return true;
  for (let node = this; node; node = up(node)) if (node === other) return true;
  return false;
}`;

const ELEMENT_FACTS = `function () {
  const element = this.nodeType === 1 ? this : this.parentElement;
  const r = element.getBoundingClientRect();
  const text = String((this.nodeType === 1 ? this.innerText : this.textContent) ?? '').trim();
  return { tag: element.tagName.toLowerCase(), ...(this.nodeType === 3 ? { node: 'text' } : {}), type: element.type || undefined, href: element.href || undefined, placeholder: element.placeholder || undefined,
    value: 'value' in element ? String((${readSafeValue.toString()})(element)).slice(0, 500) : undefined, checked: typeof element.checked === 'boolean' ? element.checked : undefined,
    disabled: element.disabled === true || undefined, text: text.slice(0, 4000) || undefined, ...(text.length > 4000 ? { textLength: text.length } : {}),
    viewportBox: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
    inViewport: r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth };
}`;

const DEEP_FOCUS = `(() => {
  for (let element = document.activeElement; ;) {
    let inner = element?.shadowRoot?.activeElement;
    if (!inner && element?.tagName === 'IFRAME') try { inner = element.contentDocument?.activeElement; } catch { }
    if (!inner || inner === element) return element;
    element = inner;
  }
})()`;

const FOCUSED_FIELD = `(() => {
  const element = ${DEEP_FOCUS};
  if (!element || element.tagName === 'BODY' || !(element.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(element.tagName))) return 'none';
  return element.disabled || element.readOnly ? 'locked' : 'editable';
})()`;

const FOCUSED_VALUE = `(() => { const element = ${DEEP_FOCUS}; return (${readSafeValue.toString()})(element); })()`;

const SCROLL_POSITION = `function () {
  for (let node = this.nodeType === 1 ? this : this.parentElement; node && node !== document.documentElement && node !== document.body; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (/auto|scroll|overlay/.test(style.overflowY + style.overflowX) && (node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth)) return [node.scrollLeft, node.scrollTop];
  }
  return null;
}`;

const INDICATOR_SCRIPT = '(' + function () {
  if (window.top !== window || globalThis.__dshStatus) return;
  const BADGE = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#4176e6"/>' +
    '<path d="M10 6.5v18.2l4.6-4.4 3.2 7 3.2-1.4-3.1-6.8h6.5z" fill="#fff" stroke="#173f94" stroke-width="1.3" stroke-linejoin="round"/></svg>');
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true'); host.setAttribute('data-dsh-browser-status', '');
  host.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important;user-select:none!important;contain:strict!important;';
  const shadow = host.attachShadow({ mode: 'closed' });
  shadow.innerHTML = '<style>.layer{position:absolute;inset:0;overflow:hidden}.layer.capture{display:none}' +
    '.pointer{position:absolute;left:0;top:0;opacity:0;transform:translate(var(--x,50vw),var(--y,50vh));transition:transform .2s cubic-bezier(.2,.8,.2,1),opacity .2s;will-change:transform}' +
    '.pointer.on{opacity:1}.pointer svg{display:block;margin:-3px 0 0 -4px;filter:drop-shadow(0 1px 1.5px #0008) drop-shadow(0 0 5px #5686fe) drop-shadow(0 0 12px #5686fe99)}' +
    '.ring{position:absolute;left:-13px;top:-13px;width:26px;height:26px;border-radius:50%;border:2px solid #5686fe;opacity:0}' +
    '.ring.go{animation:ring .45s ease-out}@keyframes ring{from{opacity:.95;transform:scale(.35)}to{opacity:0;transform:scale(1.4)}}' +
    '@media (prefers-reduced-motion:reduce){.pointer{transition:opacity .2s}.ring.go{animation:none}}</style>' +
    '<div class="layer"><div class="pointer"><div class="ring"></div><svg width="20" height="24" viewBox="0 0 20 24"><path d="M4 3v16.4l4.1-3.9 2.9 6.3 2.9-1.3-2.8-6.1h5.9z" fill="#4176e6" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg></div></div>';
  const layer = shadow.querySelector('.layer'), pointer = shadow.querySelector('.pointer'), ring = shadow.querySelector('.ring');
  // The tab icon: the page's own icon links point at the badge while DSH works
  // and get their addresses back afterwards. A link added for a page without
  // one is turned into a touch icon before it goes, so Chrome drops the badge.
  let saved = null;
  const badge = on => {
    if (on && !saved && document.head) {
      const links = [...document.querySelectorAll('link[rel~="icon"]')];
      saved = links.length ? links.map(link => ({ link, href: link.getAttribute('href') })) : [{ link: document.createElement('link'), created: true }];
      for (const item of saved) { if (item.created) { item.link.rel = 'icon'; document.head.append(item.link); } item.link.href = BADGE; }
    } else if (!on && saved) {
      for (const item of saved) {
        if (item.created) { item.link.rel = 'apple-touch-icon'; setTimeout(() => item.link.remove(), 0); }
        else if (item.link.getAttribute('href') === BADGE) item.href === null ? item.link.removeAttribute('href') : item.link.setAttribute('href', item.href);
      }
      saved = null;
    }
  };
  let state = 'idle';
  // state: 'working' or 'idle'; point: where the next action lands, in CSS
  // pixels of the viewport ({ x, y, click }); 'capture'/'captured' hide and
  // show the pointer around a screenshot.
  globalThis.__dshStatus = (next, point) => {
    if (next === 'capture' || next === 'captured') { layer.classList.toggle('capture', next === 'capture'); return; }
    state = next;
    if (!host.isConnected && document.documentElement) document.documentElement.append(host);
    badge(state === 'working');
    if (point && state === 'working') {
      pointer.style.setProperty('--x', `${Math.round(point.x)}px`); pointer.style.setProperty('--y', `${Math.round(point.y)}px`);
      pointer.classList.add('on');
      if (point.click) { ring.classList.remove('go'); void ring.offsetWidth; ring.classList.add('go'); }
    }
    if (state !== 'working') pointer.classList.remove('on');
  };
  globalThis.__dshIndicator = () => ({ state, pointer: pointer.classList.contains('on'), x: parseFloat(pointer.style.getPropertyValue('--x')), y: parseFloat(pointer.style.getPropertyValue('--y')),
    badge: Boolean(saved), capture: layer.classList.contains('capture') });
  globalThis.__dshStatus('idle');
  document.addEventListener('DOMContentLoaded', () => globalThis.__dshStatus(state), { once: true });
}.toString() + ')();';

const expressions = Object.freeze({
  quiet: QUIET_SCRIPT, focusedField: FOCUSED_FIELD, focusedValue: FOCUSED_VALUE, location: 'location.href',
  offset: '[scrollX, scrollY]', viewport: '({width:innerWidth,height:innerHeight})', pixelRatio: 'devicePixelRatio',
  focusedFrame: "document.hasFocus()&&!['IFRAME','FRAME'].includes(document.activeElement?.tagName)"
});
const functions = Object.freeze({
  editKind: EDIT_KIND, disabled: DISABLED, pickOption: OPTION_PICK, labelControl: LABEL_CONTROL, selectAll: SELECT_ALL,
  selectOption: SELECT_OPTION, accepts: ACCEPTS, setValue: SET_VALUE, readValue: READ_VALUE, onTarget: ON_TARGET,
  elementFacts: ELEMENT_FACTS, scrollPosition: SCROLL_POSITION, isConnected: 'function () { return this.isConnected; }',
  label: 'function () { return String(this.innerText ?? this.textContent ?? "").slice(0, 200); }',
  selectParent: 'function () { return (this.nodeType === 1 ? this : this.parentElement).closest("select"); }',
  type: 'function () { return this.type; }', checked: 'function () { return this.checked; }'
});
const containsText = `function (query) {
  const safe = ${readSafeValue.toString()};
  const values = [document.body?.innerText || ''];
  for (const element of document.querySelectorAll('input,textarea,select')) {
    if (element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden') values.push(safe(element));
  }
  return values.join(' ').replace(/\\s+/g, '').toLowerCase().includes(query);
}`;

globalThis.dshPageOperations = Object.freeze({
  QUIET_SCRIPT, EDIT_KIND, DISABLED, OPTION_PICK, LABEL_CONTROL, SELECT_ALL, SELECT_OPTION, ACCEPTS, SET_VALUE, READ_VALUE, ON_TARGET, ELEMENT_FACTS, DEEP_FOCUS, FOCUSED_FIELD, FOCUSED_VALUE, SCROLL_POSITION, INDICATOR_SCRIPT,
  readSafeValue, expressions, functions, containsText
});
}
