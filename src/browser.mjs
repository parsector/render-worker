import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function launchChromium(directory, options) {
  const { chromium } = await import('playwright');
  return chromium.launchPersistentContext(directory, options);
}

export async function withBrowser({
  launch = launchChromium, viewport, signal, timeoutMs = 15000, observeWorkers = false, onDisconnect,
}, job) {
  signal?.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), 'render-worker-'));
  let context, cancel, browser;
  try {
    signal?.throwIfAborted();
    const proxy = process.env.RENDER_PROXY_URL;
    const exception = proxy ? ', EXCLUDE ' + new URL(proxy).hostname : '';
    context = await launch(directory, {
      channel: 'chromium', headless: true, chromiumSandbox: true,
      timeout: timeoutMs, viewport, acceptDownloads: false, serviceWorkers: observeWorkers ? 'allow' : 'block',
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      env: {HOME: directory, TMPDIR: directory, PATH: process.env.PATH, LANG: 'C.UTF-8'},
      // Chromium must never resolve or directly fetch an unhandled request.
      args: ['--disable-gpu', '--disable-quic', '--disable-background-networking',
        '--proxy-server=' + (proxy ?? 'http://unreachable.invalid:80'), '--proxy-bypass-list=<-loopback>',
        '--host-resolver-rules=MAP * ~NOTFOUND' + exception],
    });
    if (onDisconnect) {
      browser = context.browser();
      browser.once('disconnected', onDisconnect);
      if (!browser.isConnected()) {
        onDisconnect();
        throw Error('Browser disconnected during launch');
      }
    }
    signal?.throwIfAborted();
    const aborted = new Promise((_, reject) => {
      cancel = () => reject(signal.reason);
      signal?.addEventListener('abort', cancel, {once: true});
    });
    return await Promise.race([job(context, directory), aborted]);
  } catch (error) {
    if (!context && !signal?.aborted) onDisconnect?.();
    throw error;
  } finally {
    browser?.off('disconnected', onDisconnect);
    if (cancel) signal?.removeEventListener('abort', cancel);
    try {
      await context?.close();
    } finally {
      await rm(directory, {recursive: true, force: true, maxRetries: 3});
    }
  }
}
