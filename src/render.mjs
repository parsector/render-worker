import { withBrowser } from './browser.mjs';
import { failure } from './protocol.mjs';
import { parseUrl, validateUrl, loadResource } from './policy.mjs';
import { requestPinned } from './transport.mjs';
import { createSignals } from './signals.mjs';
import { screenshot } from './ops/screenshot.mjs';
import { extract } from './ops/extract.mjs';
import { readPage } from './ops/readPage.mjs';
import { screen } from './ops/screen.mjs';

const operations = {screenshot, extract, readPage, screen};

function kindOf(request, page) {
  const type = request.resourceType();
  if (type === 'document') {
    try { return request.frame() === page.mainFrame() ? 'document' : 'frame'; }
    catch { return 'frame'; }
  }
  return ['image', 'script'].includes(type) ? type : 'xhr';
}

function frameRedirect(url) {
  const target = url.href.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  return {status: 200, contentType: 'text/html',
    body: `<meta http-equiv="refresh" content="0;url=${target}">`};
}

async function render(context, initial, job, {validate, send, proxySocket, signal}) {
  const [page] = context.pages();
  const triage = job.operation === 'screen';
  const signals = createSignals();
  if (triage) await signals.attach(page, context);
  let expected = initial, redirect, mainError, headerCsp, stoppedAt;

  // Playwright's ordinary route callback only sees the first request in a
  // native redirect chain. Never hand a Location redirect back to Chromium.
  await context.route('**/*', async route => {
    const req = route.request();
    const kind = kindOf(req, page);
    const main = kind === 'document';
    let pin;
    try {
      const url = parseUrl(req.url());
      if (main && expected && expected.url.href.split('#')[0] === url.href.split('#')[0]) {
        pin = expected;
        expected = undefined;
      } else {
        pin = await validate(url.href);
      }
      const method = req.method();
      const response = await loadResource(pin, {
        document: main || kind === 'frame', signal, validate,
        onDestination: (target, blocked) => signals.destination(target, kind, blocked),
        onRedirect: signals.redirect,
        send: (target, hop) => send(target, {
          proxySocket, signal, method: hop ? 'GET' : method,
          headers: req.headers(), body: hop ? null : req.postDataBuffer(),
        }),
      });
      if (response.redirect) {
        if (!main) return await route.fulfill(frameRedirect(response.redirect.url));
        redirect = response.redirect;
        return await route.abort();
      }
      if (main) {
        headerCsp = !!response.headers['content-security-policy'];
        if (/^attachment\b/i.test(response.headers['content-disposition'])) {
          signals.observe('download_triggered');
          stoppedAt = pin.url.href;
          throw failure('navigation_failed');
        }
      }
      await route.fulfill(response);
    } catch (error) {
      if (!pin) {
        try { signals.destination(new URL(req.url()), kind, true); } catch {}
      }
      if (error.code === 'blocked_address') {
        signals.observe('blocked_address');
        if (main && pin) stoppedAt = pin.url.href;
      }
      if (main) mainError = error.status ? error : failure('navigation_failed');
      await route.abort().catch(() => {});
    }
  });
  await context.routeWebSocket('**/*', async ws => {
    // Observe the page-side WebSocket, without opening a network connection.
    signals.observe('websocket_open');
    await ws.close().catch(() => {});
  });

  for (let hop = 0; hop <= 20; hop++) {
    signal.throwIfAborted();
    try {
      await page.goto(expected.url.href, {waitUntil: 'load', timeout: job.timeoutMs});
    } catch (error) {
      if (!redirect && !mainError) {
        mainError = failure(error.name === 'TimeoutError' ? 'timeout' : 'navigation_failed');
      }
    }
    if (mainError) {
      if (triage && stoppedAt) {
        return {...signals.result(job.options.includeSignals), finalUrl: stoppedAt, truncated: false,
          untrusted: true, ...(job.options.includeContent ? {content: ''} : {})};
      }
      throw mainError;
    }
    if (redirect) {
      expected = redirect;
      redirect = undefined;
      continue;
    }
    parseUrl(page.url());
    const result = await operations[job.operation](page, job.options, signals, headerCsp);
    parseUrl(result.finalUrl);
    if (mainError) throw mainError;
    return result;
  }
  throw failure('navigation_failed');
}

export function operationHandler({
  ready, lookup, proxySocket, browser = withBrowser, send = requestPinned,
  validate = input => validateUrl(input, lookup),
}) {
  return async (job, signal) => {
    const check = input => validate(input, signal);
    const pin = job.operation === 'readiness' ? null : await check(job.url);
    signal.throwIfAborted();
    let status;
    try {
      status = await ready(signal);
      if (!status.ready || !status.sandboxVerified) throw failure('sandbox_probe_failed');
    } catch {
      throw failure('sandbox_probe_failed');
    }
    if (!pin) return status;
    signal.throwIfAborted();
    const options = {
      signal, viewport: job.options.viewport, timeoutMs: job.timeoutMs,
      observeWorkers: job.operation === 'screen',
    };
    return browser(options, context => render(context, pin, job, {validate: check, send, proxySocket, signal}));
  };
}
