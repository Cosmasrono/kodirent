const { launch, pause } = require('./cdp.cjs');
const { fixture } = require('./ui-review.cjs');

async function main() {
  const cdp = await launch();
  let role = 'login';
  let failDashboard = false;
  const errors = [];
  const mutations = [];
  cdp.on('Runtime.exceptionThrown', ({ exceptionDetails }) => errors.push(exceptionDetails.exception?.description || exceptionDetails.text));
  cdp.on('Fetch.requestPaused', async ({ requestId, request }) => {
    const pathname = new URL(request.url).pathname;
    let status = 200;
    let body;
    if (request.method !== 'GET') { status = 418; body = { error: 'QA blocked this change.' }; mutations.push(pathname); }
    else if (pathname === '/api/session') {
      status = role === 'login' ? 401 : 200;
      body = role === 'login' ? { error: 'Not signed in.' } : { user: { id: 1, name: 'Alex Kamau', phone: '+254712345678', role } };
    } else if (pathname === '/api/dashboard') { status = failDashboard ? 503 : 200; body = failDashboard ? { error: 'Please check your connection and try again.' } : fixture; }
    else if (pathname === '/api/ledger') body = { trial: [], income: [], journal: [], balanced: true };
    else body = { lines: [], owed: 12500, credit: 0, depositPaid: 25000 };
    await cdp.call('Fetch.fulfillRequest', { requestId, responseCode: status, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(body)).toString('base64') });
  });
  await cdp.call('Fetch.enable', { patterns: [{ urlPattern: '*://localhost:3000/api/*' }] });
  const waitFor = async (expression) => {
    for (let i = 0; i < 100; i++) { if (await cdp.evaluate(expression).catch(() => false)) return; await pause(100); }
    throw new Error('Wait timed out: ' + expression);
  };
  const assert = async (name, expression) => {
    const result = await cdp.evaluate(expression);
    console.log(JSON.stringify({ test: name, passed: !!result }));
    if (!result) throw new Error('Failed: ' + name);
  };
  const click = async (selector, text) => {
    await cdp.evaluate(`(() => { const node = [...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>n.textContent.trim()===${JSON.stringify(text)}); if(!node) throw new Error('No matching button'); node.focus(); node.click(); })()`);
    await pause(200);
  };
  const fill = async (selector, value) => {
    await cdp.evaluate(`(() => { const node=document.querySelector(${JSON.stringify(selector)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(node,${JSON.stringify(value)}); node.dispatchEvent(new Event('input',{bubbles:true})); })()`);
    await pause(150);
  };
  const key = async (key, modifiers = 0) => {
    await cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, modifiers, windowsVirtualKeyCode: key === 'Tab' ? 9 : 27 });
    await cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, modifiers, windowsVirtualKeyCode: key === 'Tab' ? 9 : 27 });
    await pause(100);
  };
  const navigate = async (mode, width = 390, height = 844) => {
    role = mode;
    await cdp.call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    await cdp.call('Page.navigate', { url: 'http://localhost:3000' });
    await waitFor(mode === 'login' ? "!!document.querySelector('.login-card')" : "!!document.querySelector('.shell') && !document.querySelector('.progress')");
    await pause(200);
  };
  try {
    await navigate('login');
    await click('.login-card button[type=submit]', 'Sign in');
    await assert('Empty sign-in focuses phone and associates error', "document.activeElement.id==='phone' && document.querySelector('#phone').getAttribute('aria-invalid')==='true' && document.querySelector('#signin-error').textContent.includes('mobile')");
    await fill('#phone', '0712345678');
    await fill('#pin', '12');
    await click('.login-card button[type=submit]', 'Sign in');
    await assert('Short PIN focuses PIN', "document.activeElement.id==='pin' && document.querySelector('#signin-error').textContent.includes('4-digit')");
    await click('.credential-toggle', 'Show');
    await assert('Show PIN toggles visibility', "document.querySelector('#pin').type==='text'");
    await click('.mode-switch button', 'Create account');
    await assert('Registration adds email and PIN confirmation, hides PIN', "!!document.querySelector('#email') && !!document.querySelector('#confirm-pin') && document.querySelector('#pin').type==='password'");
    await click('.login-card button[type=submit]', 'Create account');
    await assert('Registration focuses invalid email', "document.activeElement.id==='email'");
    await fill('#email', 'test@example.com');
    await fill('#pin', '4962');
    await fill('#confirm-pin', '4963');
    await click('.login-card button[type=submit]', 'Create account');
    await assert('PIN mismatch focuses confirmation', "document.activeElement.id==='confirm-pin' && document.querySelector('#signin-error').textContent.includes('match')");
    await cdp.screenshot('registration-validation-390.png');

    await navigate('admin', 320, 740);
    await click('.nav-item', 'Properties');
    await assert('Properties list shows both rooms', "document.querySelectorAll('.tiles .tile').length===2");
    await fill('#property-search', 'A02');
    await assert('Room search returns matching room', "document.querySelectorAll('.tiles .tile').length===1 && document.querySelector('.tiles .tile').textContent.includes('A02')");
    await click('.filter-tabs button', 'Occupied');
    await assert('Combined status and search show useful empty state', "document.querySelector('.empty').textContent.includes('No rooms match')");
    await click('.empty button', 'Clear filters');
    await click('.filter-tabs button', 'Vacant');
    await assert('Vacant filter shows only vacant room', "document.querySelectorAll('.tiles .tile').length===1 && document.querySelector('.tiles .tile').textContent.includes('A02')");
    await click('.filter-tabs button', 'All rooms');
    await fill('#property-search', 'Alex');
    await assert('Tenant search finds occupied room', "document.querySelectorAll('.tiles .tile').length===1 && document.querySelector('.tiles .tile').textContent.includes('A01')");
    await click('.credential-toggle', 'Clear');
    await cdp.screenshot('properties-320.png');
    await assert('320px properties has no horizontal overflow', 'document.documentElement.scrollWidth<=innerWidth');
    await click('.actions button', 'Add property');
    await assert('Dialog focuses first field and locks scroll', "document.activeElement.tagName==='INPUT' && document.body.style.overflow==='hidden'");
    await key('Tab', 8);
    await assert('Shift Tab wraps to final dialog action', "document.activeElement.matches('.dialog button[type=submit]')");
    await key('Tab');
    await assert('Tab wraps to first dialog field', "document.activeElement.matches('.dialog input')");
    await click('.dialog button[type=submit]', 'Continue');
    await assert('Dialog validation focuses first invalid field', "document.activeElement.matches('.dialog input[aria-invalid=true]') && !!document.getElementById(document.activeElement.getAttribute('aria-describedby'))");
    await cdp.screenshot('dialog-validation-320.png');
    await key('Escape');
    await assert('Escape closes dialog and restores trigger focus/scroll', "!document.querySelector('.dialog') && document.activeElement.textContent.trim()==='Add property' && document.body.style.overflow!== 'hidden'");

    for (const width of [320, 390, 768, 1440]) {
      await cdp.call('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      await pause(100);
      for (const label of ['Home','Properties','Payments','Requests','Accounts']) {
        await click('.nav-item', label);
        await assert(`${label} at ${width}px has no horizontal overflow`, 'document.documentElement.scrollWidth<=innerWidth');
      }
    }

    await navigate('tenant');
    await click('.balance .btn-light', 'Pay KSh 12,500 with M-Pesa');
    await assert('Tenant payment opens prefilled amount and phone', "[...document.querySelectorAll('.dialog input')].some(x=>x.value==='12500') && [...document.querySelectorAll('.dialog input')].some(x=>x.value==='0712345678')");
    await key('Escape');
    await assert('Payment cancel returns to Pay button', "document.activeElement.textContent.includes('Pay KSh 12,500')");

    failDashboard = true;
    await navigate('admin');
    await assert('Dashboard failure shows retry and no misleading overview', "document.querySelector('.page-message').textContent.includes('Try again') && !document.querySelector('.overview-panel')");
    failDashboard = false;
    await click('.page-message button', 'Try again');
    await waitFor("!!document.querySelector('.overview-panel')");
    await assert('Retry recovers dashboard', "!document.querySelector('.page-message') && !!document.querySelector('.overview-panel')");
    console.log(JSON.stringify({ errors, mutations }));
  } finally { await cdp.close(); }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
