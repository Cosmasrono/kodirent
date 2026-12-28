const { launch, pause } = require('./cdp.cjs');

const fixture = {
  demo: true, paybill: '123456',
  properties: [{ id: 1, name: 'Acacia Court', location: 'Kilimani', wifi_name: 'Acacia residents', wifi_password: 'example', wifi_policy: 'approve', units: 2, occupied: 1, collected: 12500, billed: 25000 }],
  units: [{ id: 1, property_id: 1, label: 'A01', kind: 'One bedroom', occupied: 1, rent: 25000 }, { id: 2, property_id: 1, label: 'A02', kind: 'Bedsitter', occupied: 0, rent: 12000 }],
  leases: [{ id: 1, unit_id: 1, property: 'Acacia Court', room: 'A01', tenant: 'Alex Kamau', phone: '0712345678', ref: 'ACA-A01', start_date: '2026-01-01', end_date: null, owed: 12500, credit: 0 }],
  bills: [{ id: 1, lease_id: 1, kind: 'Rent', period: '2026-11', amount: 25000, paid: 12500, balance: 12500, due: '2026-11-05' }],
  payments: [{ id: 1, lease_id: 1, amount: 12500, status: 'Paid', source: 'M-Pesa', receipt: 'QA123456', account_ref: 'ACA-A01' }, { id: 2, lease_id: 1, amount: 3000, status: 'Needs Review', source: 'PayBill' }],
  tickets: [{ id: 1, lease_id: 1, category: 'Plumbing', description: 'Kitchen tap needs a repair', status: 'Submitted', property: 'Acacia Court', room: 'A01', photos: [], updates: [] }],
  messages: [], wifi_requests: [], allocations: [], settings: { auto_billing: false }, wifi: { status: 'Approved', name: 'Acacia residents', password: 'example' },
};

async function main() {
  const cdp = await launch();
  let role = 'login';
  const errors = [];
  cdp.on('Runtime.exceptionThrown', ({ exceptionDetails }) => errors.push(exceptionDetails.exception?.description || exceptionDetails.text));
  cdp.on('Fetch.requestPaused', async ({ requestId, request }) => {
    const pathname = new URL(request.url).pathname;
    let status = 200;
    let body;
    if (request.method !== 'GET') { status = 418; body = { error: 'QA blocked this change.' }; }
    else if (pathname === '/api/session') {
      status = role === 'login' ? 401 : 200;
      body = role === 'login' ? { error: 'Not signed in.' } : { user: { id: 1, name: 'Alex Kamau', phone: '+254712345678', role } };
    } else if (pathname === '/api/dashboard') body = fixture;
    else if (pathname === '/api/ledger') body = { trial: [], income: [], journal: [], balanced: true };
    else body = { lines: [], owed: 12500, credit: 0, depositPaid: 25000 };
    await cdp.call('Fetch.fulfillRequest', { requestId, responseCode: status, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(body)).toString('base64') });
  });
  await cdp.call('Fetch.enable', { patterns: [{ urlPattern: '*://localhost:3000/api/*' }] });
  try {
    for (const [mode, width, height] of [['login', 1440, 1000], ['login', 390, 844], ['admin', 1440, 1000], ['admin', 320, 740], ['tenant', 390, 844], ['owner', 320, 740], ['caretaker', 320, 740]]) {
      role = mode;
      await cdp.call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
      await cdp.call('Page.navigate', { url: 'http://localhost:3000' });
      for (let i = 0; i < 100; i++) {
        if (await cdp.evaluate('Boolean(document.querySelector(".login-card, .shell"))').catch(() => false)) break;
        await pause(200);
      }
      await pause(400);
      const state = await cdp.evaluate(`({title: document.title, headings: [...document.querySelectorAll('h1,h2')].map(x=>x.textContent), scrollWidth: document.documentElement.scrollWidth, innerWidth, hasForm: !!document.querySelector('.login-card'), hasShell: !!document.querySelector('.shell'), overflowing: [...document.querySelectorAll('body *')].filter(x=> { const r=x.getBoundingClientRect(); return r.width>0 && (r.right>innerWidth+1 || r.left < -1) && getComputedStyle(x).position!=='fixed' }).slice(0,8).map(x=>({tag:x.tagName, class:x.className})) })`);
      console.log(JSON.stringify({ mode, width, ...state }));
      await cdp.screenshot(`${mode}-${width}.png`);
    }
    console.log(JSON.stringify({ errors }));
  } finally { await cdp.close(); }
}

module.exports = { fixture };
if (require.main === module) main().catch((error) => { console.error(error); process.exitCode = 1; });
