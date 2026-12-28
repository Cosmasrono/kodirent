const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function launch() {
  const directory = __dirname;
  const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  const port = 9333;
  const browser = spawn(chrome, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-gpu-sandbox', '--disable-software-rasterizer', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-extensions',
    `--remote-debugging-port=${port}`, `--user-data-dir=${path.join(directory, 'chrome-profile')}`,
    'about:blank',
  ], { windowsHide: true, stdio: 'ignore' });
  browser.on('error', (error) => console.error(error.message));
  let target;
  for (let i = 0; i < 60; i++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
      target = await response.json();
      break;
    } catch { await pause(250); }
  }
  if (!target) { browser.kill(); throw new Error('Could not connect to headless Chrome.'); }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const pending = new Map();
  const events = new Map();
  let id = 0;
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const request = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(request?.timer);
      if (message.error) request?.reject(new Error(message.error.message));
      else request?.resolve(message.result);
    } else {
      for (const handler of events.get(message.method) || []) Promise.resolve(handler(message.params)).catch((error) => console.error(error.message));
    }
  };
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => { pending.delete(requestId); reject(new Error(`CDP timeout: ${method}`)); }, 30000);
    pending.set(requestId, { resolve, reject, timer });
    ws.send(JSON.stringify({ id: requestId, method, params }));
  });
  const on = (method, handler) => events.set(method, [...(events.get(method) || []), handler]);
  const evaluate = async (expression) => {
    const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text + ': ' + result.exceptionDetails.exception?.description);
    return result.result.value;
  };
  const screenshot = async (filename) => {
    const shot = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(path.join(directory, filename), Buffer.from(shot.data, 'base64'));
  };
  await call('Page.enable');
  await call('Runtime.enable');
  return { call, on, evaluate, screenshot, pause, close: async () => { try { await call('Browser.close'); } catch {} ws.close(); browser.kill(); } };
}

module.exports = { launch, pause };
