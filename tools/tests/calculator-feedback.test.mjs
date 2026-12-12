import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { transformSync } from 'esbuild';

// Compile the actual browser module, including its Vite development constant.
const source = transformSync(readFileSync(new URL('../../src/scripts/calculator-feedback.ts', import.meta.url), 'utf8'), {
  loader: 'ts', format: 'cjs', define: { 'import.meta.env.DEV': 'true' },
}).code;

// Emulates just the selector forms the controller uses: "a, b" lists, plain tokens, and X:not(Y).
function matchesKinds(kinds, selector) {
  return selector.split(/,\s*/).some((part) => {
    const not = part.match(/^(.*):not\((.*)\)$/);
    return not ? kinds.has(not[1]) && !kinds.has(not[2]) : kinds.has(part);
  });
}
const GRADE_BOX = ['input', 'input[type="text"]', 'input[data-grade]', '[data-grade]'];
const NAME_BOX = ['input', 'input[type="text"]'];
const MIX_BUTTON = ['button', '.mix-btn'];
const RESET_BUTTON = ['button', '[data-mix-reset]'];

function fixture({ crypto = { randomUUID: () => 'test-instance' }, checkVisibility = true, visibility = 'visible', viewport = {}, rect = {}, noSummary = false } = {}) {
  const frames = [];
  const timers = new Map();
  const events = [];
  const listeners = new Map();
  const viewportListeners = new Map();
  let now = 0;
  let timerId = 0;
  const element = (bounds = {}) => ({
    hidden: true, textContent: '',
    getBoundingClientRect: () => ({ top: 70, bottom: 90, left: 20, right: 100, width: 80, height: 20, ...bounds }),
    ...(checkVisibility ? { checkVisibility: () => visibility === 'visible' } : {}),
    addEventListener() {},
  });
  const primary = element(), secondary = element(), link = element();
  const summary = element({ top: 64, bottom: 130, left: 16, right: 359 });
  summary.querySelector = selector => selector.includes('primary') ? primary : selector.includes('secondary') ? secondary : link;
  const root = { querySelector: () => (noSummary ? null : summary), addEventListener: (type, listener) => listeners.set(type, listener) };
  // What the controller builds when a page has no summary bar: never attached, never shown.
  const standIn = element({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 });
  standIn.querySelector = summary.querySelector;
  standIn.checkVisibility = () => false;
  class Element {
    constructor(kinds) { this.kinds = kinds && new Set(kinds); }
    closest() { return this; }
    matches(selector) { return this.kinds ? matchesKinds(this.kinds, selector) : selector.includes('input[type="number"]'); }
  }
  const visualViewport = { offsetTop: 0, offsetLeft: 0, height: 700, width: 375, ...viewport, addEventListener: (type, listener) => viewportListeners.set(type, listener) };
  const sandbox = {
    module: { exports: {} }, exports: {}, crypto, Element, HTMLInputElement: Element,
    matchMedia: () => ({ matches: true }), innerHeight: 700, innerWidth: 375,
    setTimeout: (callback, delay) => { const id = ++timerId; timers.set(id, { callback, due: now + delay }); return id; },
    clearTimeout: id => timers.delete(id), performance: { now: () => now },
    requestAnimationFrame: callback => { frames.push(callback); return 1; },
    addEventListener() {}, getComputedStyle: () => ({ visibility }),
    location: { origin: 'http://localhost:4321', pathname: '/', hostname: 'localhost' },
    window: { visualViewport, dispatchEvent: event => events.push(event.detail) },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
    document: { hidden: false, referrer: '', createElement: () => standIn, querySelector: () => ({ getBoundingClientRect: () => ({ bottom: 56 }) }), addEventListener() {} },
    IntersectionObserver: class { observe() {} },
  };
  sandbox.exports = sandbox.module.exports;
  vm.runInNewContext(source, sandbox);
  const feedback = sandbox.module.exports.createCalculatorFeedback({ root, calculator: 'test', result: element(), numbers: [element(rect)] });
  const state = { validity: 'complete', mode: 'test', primary: 'GPA 3.5', signature: 'initial', includedRows: 1, excludedRows: 0 };
  function flush() { while (frames.length) frames.shift()(); }
  feedback.update(state);
  flush();
  return {
    summary, events, viewportListeners,
    edit() {
      listeners.get('input')({ type: 'input', isTrusted: true, target: new Element() });
      feedback.update({ ...state, signature: 'edited' });
      flush();
    },
    // A trusted event on an element described by `kinds`, then a changed result like a real edit.
    fire(type, kinds, { change = false } = {}) {
      listeners.get(type)({ type, isTrusted: true, target: new Element(kinds) });
      if (change) { feedback.update({ ...state, signature: 'edited' }); flush(); }
    },
    feedback,
    tick(duration) {
      const end = now + duration;
      while (true) {
        const next = [...timers].filter(([, timer]) => timer.due <= end).sort((a, b) => a[1].due - b[1].due)[0];
        if (!next) break;
        timers.delete(next[0]); now = next[1].due; next[1].callback(); flush();
      }
      now = end;
    },
  };
}

test('HTTP previews initialize without randomUUID', () => {
  assert.doesNotThrow(() => fixture({ crypto: {} }));
});

test('missing crypto does not block calculation initialization', () => {
  assert.doesNotThrow(() => fixture({ crypto: null }));
});

test('fallback instance IDs still allow the analytics funnel', () => {
  const page = fixture({ crypto: {} });
  page.edit(); page.tick(1450);
  assert.equal(page.events[0].event, 'calculator_started');
  assert.ok(page.events[0].properties.calculator_instance_id);
  assert.equal(page.events.at(-1).event, 'calculator_result_viewed');
});

test('visible results work without checkVisibility', () => {
  assert.equal(fixture({ checkVisibility: false }).summary.hidden, true);
});

test('fallback visibility does not expose CSS-hidden results', () => {
  assert.equal(fixture({ checkVisibility: false, visibility: 'hidden' }).summary.hidden, false);
});

test('a result above a panned visual viewport is not considered visible', () => {
  const page = fixture({ viewport: { offsetTop: 100, height: 100 } });
  assert.equal(page.summary.hidden, false);
  page.edit(); page.tick(2000);
  assert.equal(page.events.filter(event => event.event === 'calculator_result_viewed').length, 0);
});

test('a result inside an offset visual viewport counts after one continuous second', () => {
  const page = fixture({ viewport: { offsetTop: 100, height: 100 }, rect: { top: 140, bottom: 160 } });
  assert.equal(page.summary.hidden, true);
  page.edit(); page.tick(1449);
  assert.equal(page.events.filter(event => event.event === 'calculator_result_viewed').length, 0);
  page.tick(1);
  assert.equal(page.events.at(-1).event, 'calculator_result_viewed');
  assert.equal(page.events.at(-1).properties.surface, 'full');
});

test('a result left of a zoomed visual viewport is not considered visible', () => {
  assert.equal(fixture({ viewport: { offsetLeft: 100, width: 200 } }).summary.hidden, false);
});

test('a result beyond the zoomed right edge is not considered visible', () => {
  assert.equal(fixture({ viewport: { width: 80 } }).summary.hidden, false);
});

test('panning the visual viewport schedules visibility checks', () => {
  assert.equal(typeof fixture().viewportListeners.get('scroll'), 'function');
});

test('a calculator with no summary bar still runs the full funnel', () => {
  const page = fixture({ noSummary: true });
  page.fire('input', GRADE_BOX, { change: true });
  page.tick(1450);
  assert.deepEqual(page.events.map(e => e.event), ['calculator_started', 'calculator_result_updated', 'calculator_result_viewed']);
  assert.equal(page.events.at(-1).properties.surface, 'full');
});

test('without a summary bar a result is never reported as a compact view', () => {
  const page = fixture({ noSummary: true });
  page.fire('input', GRADE_BOX, { change: true });
  page.tick(5000);
  assert.ok(page.events.filter(e => e.event === 'calculator_result_viewed').every(e => e.properties.surface === 'full'));
});

test('grade-mix class-count boxes and + / - buttons start the funnel', () => {
  for (const kinds of [GRADE_BOX, MIX_BUTTON]) {
    const page = fixture({ noSummary: true });
    page.fire(kinds === MIX_BUTTON ? 'click' : 'input', kinds, { change: true });
    page.tick(500);
    assert.equal(page.events[0]?.event, 'calculator_started');
    assert.equal(page.events.filter(e => e.event === 'calculator_result_updated').length, 1);
  }
});

test('name boxes and the reset button do not start the funnel', () => {
  const page = fixture({ noSummary: true });
  page.fire('input', NAME_BOX, { change: true });
  page.fire('click', RESET_BUTTON, { change: true });
  page.tick(2000);
  assert.equal(page.events.length, 0);
});

test('reset after a result does not count as a new result, and edits after it do', () => {
  const page = fixture({ noSummary: true });
  page.fire('input', GRADE_BOX, { change: true });
  page.tick(500);
  const before = page.events.filter(e => e.event === 'calculator_result_updated').length;
  page.feedback.reset();
  page.fire('click', RESET_BUTTON);
  page.tick(2000);
  assert.equal(page.events.filter(e => e.event === 'calculator_result_updated').length, before);
  page.fire('click', MIX_BUTTON, { change: true });
  page.tick(500);
  assert.equal(page.events.filter(e => e.event === 'calculator_started').length, 1, 'started fires once per page load');
  assert.equal(page.events.filter(e => e.event === 'calculator_result_updated').length, before + 1);
});

test('existing calculators still ignore plain text boxes', () => {
  const page = fixture();
  page.fire('input', NAME_BOX, { change: true });
  page.tick(2000);
  assert.equal(page.events.length, 0);
});
