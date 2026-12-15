// Feasibility spike: does Chromium start WITH its sandbox under the narrow
// profile, and what does chrome://sandbox report through Playwright?
import { chromium } from 'playwright';
import fs from 'node:fs';

const tag = process.env.SPIKE_TAG || 'spike';

function seccompOf(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const get = (k) => (s.match(new RegExp(`^${k}:\\s*(.*)$`, 'm')) || [])[1];
    return { seccomp: get('Seccomp'), filters: get('Seccomp_filters') };
  } catch {
    return null;
  }
}

function selfStatus() {
  const me = seccompOf(process.pid);
  const uid = process.getuid();
  console.log(`[self] uid=${uid} seccomp=${me?.seccomp} filters=${me?.filters}`);
}

function chromeCensus() {
  const rows = [];
  for (const e of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(e)) continue;
    let comm = '';
    try { comm = fs.readFileSync(`/proc/${e}/comm`, 'utf8').trim(); } catch { continue; }
    if (!/chrome/i.test(comm)) continue;
    const s = seccompOf(e);
    rows.push(`${e} ${comm} seccomp=${s?.seccomp} filters=${s?.filters}`);
  }
  return rows;
}

async function main() {
  selfStatus();

  let browser;
  try {
    browser = await chromium.launch({
      channel: 'chromium',
      chromiumSandbox: true,
      headless: true,
      args: ['--no-first-run', '--disable-gpu'],
    });
  } catch (e) {
    console.log(`LAUNCH_FAILED ${String(e).split('\n')[0]}`);
    process.exit(3);
  }

  const page = await browser.newPage();

  // 1. does a normal page render at all
  await page.setContent('<h1 id="h">render-ok</h1>');
  const rendered = await page.textContent('#h');
  const shot = await page.screenshot();
  console.log(`render text=${rendered} screenshot_bytes=${shot.length}`);

  // 2. process census while the browser is alive
  console.log('--- chrome processes ---');
  for (const row of chromeCensus()) console.log(row);

  // 3. what does the gate page say
  try {
    const sb = await browser.newPage();
    await sb.goto('chrome://sandbox/', { waitUntil: 'load', timeout: 15000 });
    await sb.waitForTimeout(1500);
    const text = await sb.evaluate(() => document.body.innerText);
    fs.writeFileSync(`/tmp/sandbox-${tag}.txt`, text);
    console.log('--- chrome://sandbox ---');
    console.log(text.trim().slice(0, 4000));
  } catch (e) {
    console.log(`SANDBOX_PAGE_FAILED ${String(e).split('\n')[0]}`);
  }

  await browser.close();
  console.log('SPIKE_OK');
}

main().catch((e) => {
  console.log(`FATAL ${String(e).split('\n')[0]}`);
  process.exit(4);
});
