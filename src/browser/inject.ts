/**
 * The small functions Clipy runs inside a page, as source text. They run in an
 * isolated world: they see the page's elements, but the page's own scripts
 * cannot see or replace them, and nothing here changes the page except the
 * field a command names. What they return is data from a stranger's website.
 *
 * Each is called with the element as `this` (Runtime.callFunctionOn).
 */

/** Shared helpers, prefixed to the functions that need them. */
const HELPERS = `
const up = (n) => n.assignedSlot || n.parentElement || (n.getRootNode && n.getRootNode().host) || null;
const closest = (n, test) => { for (let e = n; e; e = up(e)) if (test(e)) return e; return null; };
const clean = (s, max) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim().slice(0, max);
const CONTROL = 'a[href],area[href],button,input:not([type=hidden]),select,textarea,summary,option,label,[contenteditable=""],[contenteditable=true],[role=button],[role=link],[role=checkbox],[role=radio],[role=switch],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=tab],[role=treeitem],[role=textbox],[role=searchbox],[role=combobox],[role=slider],[role=spinbutton]';
const isControl = (e) => e.matches(CONTROL);
const isPasswordField = (e) => e.localName === 'input' && (e.type === 'password' || /\\b(?:current-password|new-password)\\b/.test(e.autocomplete || '') || getComputedStyle(e).webkitTextSecurity !== 'none' && !!getComputedStyle(e).webkitTextSecurity);
const isSecretField = (e) => isPasswordField(e) || (e.localName === 'input' && /\\b(?:one-time-code|cc-number|cc-csc)\\b/.test(e.autocomplete || ''));
`;

/** The nearest control the element belongs to, or itself when there is none. */
export const CONTROL_OF = `function() {${HELPERS}
  let e = this.nodeType === 1 ? this : this.parentElement;
  let c = closest(e, isControl);
  if (c && c.localName === 'label' && c.control) return c.control;
  if (c) return c;
  // A plain element made clickable: the outermost one that still shows a hand.
  let hand = null;
  for (let n = e; n && n !== document.body; n = up(n)) { if (getComputedStyle(n).cursor === 'pointer') hand = n; else break; }
  return hand || e;
}`;

/** Everything the gate and the person need to know about the element. */
export const DESCRIBE = `function() {${HELPERS}
  const e = this;
  const box = e.getBoundingClientRect();
  const style = getComputedStyle(e);
  const names = [];
  const add = (s) => { const v = clean(s, 160); if (v && !names.includes(v)) names.push(v); };
  add(e.getAttribute('aria-label'));
  if (e.labels) for (const l of e.labels) add(l.innerText);
  const isInput = e.localName === 'input' || e.localName === 'textarea' || e.localName === 'select';
  if (!isInput && !e.isContentEditable) add(e.innerText);
  if (e.localName === 'input' && ['submit', 'button', 'reset'].includes(e.type)) add(e.value);
  add(e.getAttribute('placeholder')); add(e.title); add(e.getAttribute('alt'));
  for (const img of e.querySelectorAll('img[alt],svg title')) add(img.getAttribute('alt') || img.textContent);
  add(e.getAttribute('name')); add(e.id); add(e.getAttribute('data-testid')); add(e.getAttribute('formaction'));
  const dlg = closest(e, (n) => n.localName === 'dialog' || /^(?:dialog|alertdialog)$/.test(n.getAttribute('role') || '') || n.getAttribute('aria-modal') === 'true');
  const editable = e.isContentEditable || e.localName === 'textarea' || (e.localName === 'input' && !['button','submit','reset','checkbox','radio','file','image','range','color','hidden'].includes(e.type));
  const link = closest(e, (n) => n.localName === 'a' && n.href);
  const form = e.form || closest(e, (n) => n.localName === 'form');
  return {
    tag: e.localName, type: e.localName === 'input' ? e.type : '', names,
    password: isPasswordField(e), secret: isSecretField(e), editable, multiline: e.localName === 'textarea' || e.isContentEditable,
    control: isControl(e), pointer: style.cursor === 'pointer',
    disabled: !!e.disabled || e.getAttribute('aria-disabled') === 'true' || !!closest(e, (n) => n.inert),
    readOnly: !!e.readOnly,
    visible: box.width > 0 && box.height > 0 && style.visibility !== 'hidden',
    href: link ? String(link.href) : '', download: !!(link && link.hasAttribute('download')),
    submits: !!form && ((e.localName === 'button' && e.type === 'submit') || (e.localName === 'input' && ['submit','image'].includes(e.type))),
    inForm: !!form,
    dialog: dlg ? clean(dlg.innerText, 400) : '',
    connected: e.isConnected, url: location.href, title: clean(document.title, 160),
  };
}`;

/** The button Return would press in this field's form, or null. */
export const DEFAULT_BUTTON = `function() {${HELPERS}
  const form = this.form || closest(this, (n) => n.localName === 'form');
  if (!form) return null;
  for (const e of form.elements) if (!e.disabled && ((e.localName === 'button' && e.type === 'submit') || (e.localName === 'input' && (e.type === 'submit' || e.type === 'image')))) return e;
  return null;
}`;

/** Is the thing under the pointer this element, or a part of it that is not a control of its own? */
export const RECEIVES = `function(hit) {${HELPERS}
  let h = hit && hit.nodeType !== 1 ? hit.parentElement || (hit.getRootNode && hit.getRootNode().host) : hit;
  const what = (n) => (n.localName + ' ' + JSON.stringify(clean(n.getAttribute('aria-label') || n.innerText || n.id, 60)));
  if (!h) return { ok: false, by: 'nothing' };
  if (this.labels && [...this.labels].some((l) => l === h || l.contains(h))) return { ok: true };
  for (let n = h; n; n = up(n)) {
    if (n === this) return { ok: true };
    if (isControl(n) && !(n.localName === 'label' && n.control === this)) return { ok: false, inner: closest(n, (x) => x === this) !== null, by: what(n) };
  }
  return { ok: false, by: what(h) };
}`;

/** Focuses the field and selects what is in it, so typed text replaces it. */
export const FOCUS_AND_SELECT = `function(selectAll) {
  this.focus({ preventScroll: true });
  if (!selectAll) return true;
  if (this.isContentEditable) {
    const range = document.createRange(); range.selectNodeContents(this);
    const s = getSelection(); s.removeAllRanges(); s.addRange(range);
  } else if (this.select) { this.select(); }
  return true;
}`;

/** For fields a keyboard cannot fill as text (dates, sliders, colours). */
export const SET_VALUE = `function(value) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  set.call(this, value);
  this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return this.value;
}`;

export const FIELD_VALUE = `function() { return this.isContentEditable ? this.innerText : this.value; }`;

export const OPTIONS = `function() { return this.localName === 'select' ? [...this.options].map((o) => ({ value: o.value, label: o.label.replace(/\\s+/g, ' ').trim(), disabled: o.disabled })) : null; }`;

export const SELECT_OPTIONS = `function(indexes) {
  const wanted = new Set(indexes);
  [...this.options].forEach((o, i) => { o.selected = wanted.has(i); });
  this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return [...this.selectedOptions].map((o) => o.label.trim());
}`;

/** Every match of a CSS selector, through open shadow roots. */
export const QUERY_ALL = `(selector, limit) => {
  const out = [];
  const walk = (root) => {
    for (const e of root.querySelectorAll(selector)) { if (out.length >= limit) return; out.push(e); }
    for (const e of root.querySelectorAll('*')) { if (out.length >= limit) return; if (e.shadowRoot) walk(e.shadowRoot); }
  };
  walk(document);
  return out;
}`;

/** The focused element, through shadow roots. An iframe means: look inside it. */
export const ACTIVE = `() => {
  let e = document.activeElement;
  while (e && e.shadowRoot && e.shadowRoot.activeElement) e = e.shadowRoot.activeElement;
  return e && e !== document.body && e !== document.documentElement ? e : null;
}`;

/** Reads for \`get\`. Secret and hidden fields never give up a value. \`boxes\`
 *  are the editable boxes that hold a password. */
export const READ = `function(what, name, ...boxes) {${HELPERS}
  if (closest(this, (n) => boxes.includes(n))) return '(hidden)';
  const secret = (e) => isSecretField(e) || (e.localName === 'input' && e.type === 'hidden');
  switch (what) {
    case 'text': return this.innerText ?? this.textContent;
    case 'value': return secret(this) ? null : this.isContentEditable ? this.innerText : this.value ?? null;
    case 'attr': return name.toLowerCase() === 'value' && secret(this) ? null : this.getAttribute(name);
    case 'html': {
      const copy = this.cloneNode(true);
      const live = [this, ...this.querySelectorAll('*')], made = [copy, ...copy.querySelectorAll('*')];
      // Pages build password and code fields out of plain ones and name them any
      // way they like, so no typed field shows what is in it here. \`get value\`
      // reads one field, after Clipy has judged it.
      const PICKED = ['button','submit','reset','image','checkbox','radio','range','color','date','time','month','week','datetime-local'];
      live.forEach((e, i) => {
        const m = made[i];
        if (boxes.includes(e)) { m.textContent = '(hidden)'; return; }
        if (e.localName === 'textarea') { if (m.textContent) m.textContent = '(use get value)'; }
        else if (e.localName !== 'input' || !m.hasAttribute('value')) return;
        else if (secret(e)) m.removeAttribute('value');
        else if (m.getAttribute('value') && !PICKED.includes(e.type)) m.setAttribute('value', '(use get value)');
      });
      return copy.outerHTML;
    }
    case 'box': { const b = this.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height }; }
  }
}`;

/** Elements that act on a click without saying so in the accessibility tree. */
export const HAND_ELEMENTS = `(limit) => {${HELPERS}
  const out = [];
  const walk = (root) => {
    for (const e of root.querySelectorAll('*')) {
      if (out.length >= limit) return;
      if (e.shadowRoot) walk(e.shadowRoot);
      if (!(e instanceof HTMLElement) || getComputedStyle(e).cursor !== 'pointer' && !e.hasAttribute('onclick')) continue;
      if (closest(e, isControl)) continue;
      const parent = up(e);
      if (parent && getComputedStyle(parent).cursor === 'pointer' && !e.hasAttribute('onclick')) continue;
      const b = e.getBoundingClientRect();
      if (b.width > 0 && b.height > 0) out.push(e);
    }
  };
  walk(document);
  return out;
}`;

/** Fields a person signs in with, visible right now. */
export const SIGNIN_FIELDS = `() => {${HELPERS}
  let n = 0;
  const walk = (root) => {
    for (const e of root.querySelectorAll('input')) {
      const b = e.getBoundingClientRect();
      if (b.width > 0 && b.height > 0 && (isPasswordField(e) || /\\bone-time-code\\b/.test(e.autocomplete || ''))) n++;
    }
    for (const e of root.querySelectorAll('*')) if (e.shadowRoot) walk(e.shadowRoot);
  };
  walk(document);
  return n;
}`;

/** Counts the page's changes from the first time it is called. Clipy's own world keeps the count, so the page cannot see it. */
export const CHANGES = `() => {
  if (globalThis.clipyChanges === undefined) {
    globalThis.clipyChanges = 0;
    new MutationObserver(() => { globalThis.clipyChanges++; }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'open', 'disabled', 'aria-expanded', 'aria-hidden', 'aria-busy', 'class'] });
  }
  if (!globalThis.clipyWords) globalThis.clipyWords = !!document.body && document.body.innerText.trim().length >= 40;
  return { changes: globalThis.clipyChanges, words: globalThis.clipyWords };
}`;
