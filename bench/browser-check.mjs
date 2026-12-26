// M6 stage C browser check via Chrome DevTools Protocol.
// Drives the built app in headless Chrome: compute, event
// markers, branch, IndexedDB save, page reload, restore,
// resume-from-here, n=7 seek timing and 50x playback fps.
// Usage:
//   node bench/browser-check.mjs <appUrl> <screenshotDir>
/* global console, fetch, WebSocket, setTimeout, process, Buffer */
// Chrome must already run with --remote-debugging-port=9222.

import { writeFileSync, mkdirSync } from 'node:fs';

const appUrl = process.argv[2] ?? 'http://127.0.0.1:4173/';
const shotDir = process.argv[3] ?? '/tmp/m6c-shots';
mkdirSync(shotDir, { recursive: true });

const target = await (
  await fetch(`http://127.0.0.1:9222/json/new?${encodeURIComponent(appUrl)}`, {
    method: 'PUT',
  })
).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve) => ws.addEventListener('open', resolve));

let nextId = 1;
const pending = new Map();
ws.addEventListener('message', (message) => {
  const data = JSON.parse(message.data);
  if (data.id !== undefined && pending.has(data.id)) {
    pending.get(data.id)(data);
    pending.delete(data.id);
  } else if (data.method === 'Page.javascriptDialogOpening') {
    send('Page.handleJavaScriptDialog', { accept: true });
  }
});
function send(method, params = {}) {
  const id = nextId++;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve) => pending.set(id, resolve));
}
async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.result.exceptionDetails) {
    throw new Error(
      JSON.stringify(result.result.exceptionDetails).slice(0, 500),
    );
  }
  return result.result.result.value;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(expression, timeoutMs, label) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await evaluate(expression)) return Date.now() - started;
    await sleep(250);
  }
  throw new Error(`timeout waiting for ${label}: ${expression}`);
}
async function screenshot(name) {
  const result = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(
    `${shotDir}/${name}`,
    Buffer.from(result.result.data, 'base64'),
  );
  console.log(`screenshot ${name}`);
}
const clickText = (text) =>
  evaluate(`(() => {
    const button = [...document.querySelectorAll('button')]
      .find((b) => b.textContent.trim() === ${JSON.stringify(text)} && !b.disabled);
    if (!button) return false;
    button.click();
    return true;
  })()`);
const state = () => evaluate('window.__tectosim?.getState() ?? null');

await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', {
  width: 1600,
  height: 1000,
  deviceScaleFactor: 1,
  mobile: false,
});
await waitFor('window.__tectosim !== undefined', 60_000, 'app boot');
await waitFor(
  "window.__tectosim.getState().computeStatus !== 'initialising'",
  60_000,
  'worker ready',
);
await sleep(500);
await screenshot('01-initial.png');
console.log('initial', await state());

// Compute at the default subdivision until past a checkpoint.
console.log('compute start', await clickText('計算開始'));
await waitFor(
  'window.__tectosim.getState().completedSteps >= 60',
  240_000,
  'compute 60 steps',
);
await clickText('計算一時停止');
await sleep(500);
console.log('computed', await state());
await screenshot('02-computed.png');

// Event marker jump: click the first marker, position and
// camera move to the event.
const markerCount = await evaluate(
  `document.querySelectorAll('.playback-event-marker').length`,
);
console.log('event markers', markerCount);
if (markerCount > 0) {
  await evaluate(`document.querySelector('.playback-event-marker').click()`);
  await sleep(800);
  console.log('after event jump', await state());
  await screenshot('02b-event-jump.png');
}

// Branch from the computed tip, then save to IndexedDB.
await evaluate(
  'document.querySelector(\'button[aria-label="計算済み先端へ"]\').click()',
);
await sleep(500);
console.log('branch', await clickText('分岐して保存'));
// Branching parks the kept history in IndexedDB first.
await waitFor(
  'window.__tectosim.getState().branches >= 1',
  120_000,
  'branch parked',
);
console.log('after branch', await state());
console.log('save', await clickText('IndexedDBに保存'));
await evaluate(`document.querySelector('.control-panel').scrollTop = 100000`);
await sleep(500);
await waitFor(
  `document.body.textContent.includes('保存しました')`,
  120_000,
  'indexeddb save',
);
await screenshot('03-branch-saved.png');

// Reload the page and restore from IndexedDB.
await send('Page.reload');
await waitFor('window.__tectosim !== undefined', 60_000, 'app reboot');
await waitFor(
  `[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === '復元')`,
  60_000,
  'saved list',
);
const beforeRestore = await state();
console.log('before restore', beforeRestore);
console.log('restore', await clickText('復元'));
await waitFor(
  'window.__tectosim.getState().completedSteps >= 60',
  120_000,
  'restore completed steps',
);
await sleep(1000);
console.log('after restore', await state());
await screenshot('04-restored.png');

// Resume-from-here at an earlier position (confirm dialog
// is auto-accepted by the CDP handler above).
await evaluate(`(() => {
  const slider = document.querySelector('.playback-slider');
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype, 'value').set;
  setter.call(slider, '30');
  slider.dispatchEvent(new Event('input', { bubbles: true }));
  slider.dispatchEvent(new Event('change', { bubbles: true }));
  return slider.value;
})()`);
await sleep(500);
console.log('resume', await clickText('ここから再開'));
await waitFor(
  'window.__tectosim.getState().completedSteps === 30',
  60_000,
  'resume to step 30',
);
console.log('after resume', await state());
await screenshot('05-resumed.png');

// n=7: generate a 60 Myr run, compute to completion, then
// measure retained-frame seek time and 50x playback fps
// without computation running concurrently.
await evaluate(`(() => {
  const select = document.querySelector('.generation-section select');
  const setter = Object.getOwnPropertyDescriptor(
    HTMLSelectElement.prototype, 'value').set;
  setter.call(select, '7');
  select.dispatchEvent(new Event('change', { bubbles: true }));
  const duration = document.querySelector(
    '.simulation-section input[type="number"]');
  const inputSetter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype, 'value').set;
  inputSetter.call(duration, '60');
  duration.dispatchEvent(new Event('input', { bubbles: true }));
  duration.dispatchEvent(new Event('change', { bubbles: true }));
  return select.value;
})()`);
await clickText('初期状態を生成');
await waitFor(
  "window.__tectosim.getState().computeStatus === 'ready'",
  120_000,
  'n=7 init',
);
await sleep(1000);
await clickText('計算開始');
await waitFor(
  "window.__tectosim.getState().computeStatus === 'complete'",
  600_000,
  'n=7 compute complete',
);
console.log('n7 computed', await state());
const seekStarted = Date.now();
await evaluate(`(() => {
  const slider = document.querySelector('.playback-slider');
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype, 'value').set;
  setter.call(slider, '20');
  slider.dispatchEvent(new Event('input', { bubbles: true }));
  slider.dispatchEvent(new Event('change', { bubbles: true }));
  return slider.value;
})()`);
await waitFor(
  'window.__tectosim.getState().positionMyr === 20',
  30_000,
  'n=7 seek to 20 Myr',
);
console.log('n7 seek ms', Date.now() - seekStarted, await state());
await screenshot('06-n7-seek.png');

// 50x playback fps from the status bar (compute complete,
// so playback does not compete with the worker).
await clickText('50×');
await clickText('再生');
await sleep(4000);
const fpsText = await evaluate(
  `document.querySelector('.status-bar')?.textContent ?? ''`,
);
console.log('50x status', fpsText);
await screenshot('07-n7-50x.png');
await clickText('一時停止');

ws.close();
console.log('BROWSER_CHECK_DONE');
