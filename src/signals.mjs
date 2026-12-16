import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';

const severity = new Map();
for (const [level, codes] of Object.entries({
  high: ['blocked_address', 'cross_origin_form', 'download_triggered', 'clipboard_write',
    'clipboard_read', 'hidden_form_action'],
  warn: ['password_field', 'dialog_prompt', 'popup_blocked', 'permission_request',
    'eval_heavy', 'meta_refresh'],
  info: ['redirect_chain', 'auth_wall', 'consent_overlay', 'many_external_scripts',
    'iframe_mixed', 'no_csp', 'service_worker', 'websocket_open'],
})) for (const code of codes) severity.set(code, level);

export function verdict(signals) {
  if (signals.some(s => s.severity === 'high')) return 'suspicious';
  return signals.some(s => s.severity === 'warn') ? 'notable' : 'clean';
}

const rules = new Set(readFileSync(new URL('./public_suffix_list.dat', import.meta.url), 'utf8')
  .split('\n').filter(line => line && !line.startsWith('//')).map(line => domainToASCII(line)));

function domain(url) {
  const host = new URL(url).hostname.replace(/\.$/, '');
  if (isIP(host) || host.startsWith('[')) return host;
  const labels = host.split('.');
  for (let i = 0; i < labels.length - 1; i++) {
    const suffix = labels.slice(i).join('.');
    if (rules.has('!' + suffix)) return suffix;
    if (rules.has(suffix) || rules.has('*.' + labels.slice(i + 1).join('.'))) {
      return labels.slice(Math.max(0, i - 1)).join('.');
    }
  }
  return labels.slice(-2).join('.');
}

// Serialized by Playwright. Only closed signal codes leave the document.
export function inspectDocument(doc, headerCsp) {
  const found = new Set();
  try {
    const origin = new URL(doc.URL).origin;
    const external = value => value && new URL(value, doc.baseURI).origin !== origin;
    const scripts = new Set();
    let csp = headerCsp, dynamic = 0;
    for (const node of doc.querySelectorAll('form,input,iframe,script,meta,[class],[id],[aria-label]')) {
      try {
        const get = name => node.getAttribute(name) ?? '';
        const markers = ['id','class','aria-label'].map(get).join(' ');
        if (/log[-_ ]?in|sign[-_ ]?in|paywall|auth[-_ ]?wall/i.test(markers)) found.add('auth_wall');
        if (/consent|cookie[-_ ]?(?:banner|notice|bar|policy)|onetrust-banner/i.test(markers)) found.add('consent_overlay');
        switch (node.localName) {
          case 'input':
            if (get('type').toLowerCase() === 'password') {
              found.add('password_field');
              if (external(node.form?.getAttribute('action'))) found.add('cross_origin_form');
            }
            break;
          case 'form':
            if (external(get('action'))) found.add('hidden_form_action');
            break;
          case 'iframe':
            if (external(get('src'))) found.add('iframe_mixed');
            break;
          case 'script':
            if (get('src')) {
              if (external(get('src'))) scripts.add(new URL(get('src'), doc.baseURI).origin);
            } else {
              const source = node.textContent;
              dynamic += source.match(/\b(?:eval|Function)\s*\(/g)?.length ?? 0;
              if (source.length >= 10000 && /[A-Za-z0-9+/]{512}|(?:\\x[0-9a-f]{2}){32}/i.test(source)) found.add('eval_heavy');
            }
            break;
          case 'meta':
            if (get('http-equiv').toLowerCase() === 'refresh') found.add('meta_refresh');
            if (get('http-equiv').toLowerCase() === 'content-security-policy' && get('content')) csp = true;
        }
      } catch { /* Skip detached nodes or malformed attributes. */ }
    }
    if (!csp) found.add('no_csp');
    if (scripts.size > 20) found.add('many_external_scripts');
    if (dynamic >= 3) found.add('eval_heavy');
  } catch { /* The frame may have navigated. */ }
  return [...found];
}

// Runs at document creation in every frame. Never send arguments or return values.
export function observeAPIs(win, report) {
  const emit = code => {
    try { Promise.resolve(report(code)).catch(() => {}); } catch {}
  };
  function wrap(target, name, before, success) {
    try {
      const original = target[name];
      if (typeof original !== 'function') return;
      target[name] = function (...args) {
        if (before) emit(before);
        const result = original.apply(this, args);
        if (success) Promise.resolve(result).then(value => {
          if (success !== 'service_worker' || value?.scope) emit(success);
        }, () => {});
        return result;
      };
    } catch {}
  }
  try {
    win.open = () => { emit('popup_blocked'); return null; };
  } catch {}
  const nav = win.navigator;
  for (const [object, method] of [['geolocation','getCurrentPosition'], ['geolocation','watchPosition'],
    ['mediaDevices','getUserMedia']]) {
    try { wrap(nav[object], method, 'permission_request'); } catch {}
  }
  try { wrap(win.Notification, 'requestPermission', 'permission_request'); } catch {}
  for (const method of ['write','writeText','read','readText']) {
    try { wrap(nav.clipboard, method, 'permission_request', method.startsWith('write') ? 'clipboard_write' : 'clipboard_read'); } catch {}
  }
  try { wrap(nav.serviceWorker, 'register', null, 'service_worker'); } catch {}
  let count = 0;
  const record = () => { if (++count === 3) emit('eval_heavy'); };
  for (const key of ['Function', 'eval']) {
    try {
      win[key] = new Proxy(win[key], {
        apply(fn, self, args) { record(); return Reflect.apply(fn, self, args); },
        construct(fn, args, ctor) { record(); return Reflect.construct(fn, args, ctor); },
      });
    } catch {}
  }
}

export function createSignals() {
  const seen = new Set(), destinations = [], redirects = [];
  let destinationsTruncated = false;
  function observe(code) {
    if (severity.has(code)) seen.add(code);
  }
  function listen(source, event, code, action) {
    source.on(event, value => {
      observe(code);
      try { Promise.resolve(value[action]?.()).catch(() => {}); } catch {}
    });
  }
  return {
    observe,
    async attach(page, context) {
      listen(page, 'dialog', 'dialog_prompt', 'dismiss');
      listen(page, 'download', 'download_triggered', 'cancel');
      listen(page, 'popup', 'popup_blocked', 'close');
      listen(page, 'websocket', 'websocket_open');
      listen(context, 'serviceworker', 'service_worker');
      try {
        await context.exposeBinding('__workerObservation', (_, code) => observe(code));
        await context.addInitScript(`(${observeAPIs})(window, window.__workerObservation)`);
      } catch {}
    },
    async inspect(page, headerCsp) {
      try {
        const codes = await page.evaluate(`(${inspectDocument})(document, ${!!headerCsp})`);
        codes.forEach(observe);
      } catch {}
    },
    destination(url, kind, blocked) {
      if (destinations.length === 200) destinationsTruncated = true;
      else destinations.push({host: url.hostname, kind, blocked});
    },
    redirect(hop, main = true) {
      if (main) redirects.push(hop);
      try {
        if (redirects.length > 2 || domain(hop.from) !== domain(hop.to)) observe('redirect_chain');
      } catch {}
    },
    result(includeSignals = true) {
      const signals = [...seen].map(code => ({code, severity: severity.get(code), detail: code}));
      return {verdict: verdict(signals), ...(includeSignals ? {signals} : {}),
        redirects, destinations, destinationsTruncated};
    },
  };
}
