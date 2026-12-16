export const MAX_REQUEST = 64 * 1024;
export const MAX_RESPONSE = 8 * 1024 * 1024;
export const API_VERSION = '1';
export const OPERATIONS = ['screenshot', 'extract', 'readPage', 'screen'];

const errors = {
  unauthenticated: [401, 'Authentication failed.'],
  version_mismatch: [406, 'Unsupported API version.'],
  unsupported_scheme: [422, 'An HTTP or HTTPS URL is required.'],
  url_credentials: [422, 'URL credentials are forbidden.'],
  unresolvable_host: [422, 'Cannot resolve the host.'],
  blocked_address: [422, 'Destination address is blocked.'],
  invalid_timeout: [422, 'Timeout must be an integer from 1000 to 30000 ms.'],
  unknown_option: [422, 'Unsupported field or option value.'],
  request_too_large: [422, 'Request exceeds 64 KiB.'],
  duplicate_request: [429, 'Request ID already used.'],
  busy: [429, 'Worker is busy.'],
  timeout: [504, 'Request timed out.'],
  navigation_failed: [502, 'Navigation failed.'],
  transport_failed: [502, 'Worker transport failed.'],
  too_many_redirects: [502, 'Redirect limit exceeded.'],
  download_triggered: [422, 'The destination returned a download.'],
  extraction_empty: [200, 'No content was found.'],
  too_large: [413, 'Result exceeds the size limit.'],
  sandbox_probe_failed: [503, 'Sandbox readiness check failed.'],
  internal_error: [500, 'Internal worker error.'],
};

export class RpcError extends Error {
  constructor(code, message, retryAfterMs) {
    super(message ?? errors[code][1]);
    this.code = code;
    this.status = errors[code][0];
    this.retryAfterMs = retryAfterMs;
  }
}
export const failure = (...args) => new RpcError(...args);

export function errorBody(error) {
  const {code, message, retryAfterMs} = error instanceof RpcError ? error : failure('internal_error');
  return {error: {code, message, ...(retryAfterMs === undefined ? {} : {retryAfterMs})}};
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const bounded = (n, low, high) => Number.isInteger(n) && n >= low && n <= high;
function check(condition, message) {
  if (!condition) throw failure('unknown_option', message);
}
function keys(value, allowed) {
  check(object(value) && Object.keys(value).every(key => allowed.includes(key)));
}

function optionsFor(op, options = {}) {
  const allowed = {
    readiness: [],
    screenshot: ['viewport', 'capture', 'format', 'quality'],
    extract: ['maxLength', 'selector'],
    readPage: ['maxLength', 'format'],
    screen: ['maxLength', 'includeSignals', 'includeContent'],
  };
  keys(options, allowed[op]);
  if (op === 'readiness') return {};
  if (op === 'screenshot') {
    const {viewport = {width: 1280, height: 720}, capture = 'viewport', format = 'png', quality} = options;
    keys(viewport, ['width', 'height']);
    check(bounded(viewport.width, 320, 1920) && bounded(viewport.height, 240, 1200));
    check(['viewport', 'fullPage', 'content'].includes(capture));
    check(['jpeg', 'png'].includes(format));
    check(quality === undefined || (format === 'jpeg' && bounded(quality, 40, 90)));
    return {viewport, capture, format, ...options};
  }
  const {maxLength = 20000, selector, includeContent = true, includeSignals = true} = options;
  if (op === 'readPage') {
    const {format = 'text'} = options;
    check(format === 'text' || format === 'html', 'readPage format must be "text" or "html".');
  }
  check(bounded(maxLength, 1000, 200000));
  check(selector === undefined || (typeof selector === 'string' && selector.trim()));
  check(typeof includeContent === 'boolean' && typeof includeSignals === 'boolean');
  return op === 'screen' ? {maxLength, includeContent, includeSignals} : {maxLength, ...options};
}

export function parseRequest(bytes, identify) {
  if (bytes.length > MAX_REQUEST) throw failure('request_too_large');
  let input;
  try {
    input = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
  } catch {
    throw failure('unauthenticated');
  }
  const caller = identify(input?.auth);
  if (!caller) throw failure('unauthenticated');
  const {apiVersion, requestId, operation, url, timeoutMs = 15000, options} = input;
  const validId = typeof requestId === 'string' && bounded([...requestId].length, 1, 64);
  try {
    if (apiVersion !== API_VERSION) {
      throw failure('version_mismatch', `Worker version "${API_VERSION}" does not match request version ${JSON.stringify(apiVersion) ?? 'missing'}.`);
    }
    keys(input, ['apiVersion', 'requestId', 'auth', 'operation', 'timeoutMs', 'options', 'url']);
    check(validId, 'Request ID must contain 1 to 64 characters.');
    check(operation === 'readiness' || OPERATIONS.includes(operation), 'Unsupported operation.');
    if (operation === 'readiness') check(!Object.hasOwn(input, 'url'), 'Readiness takes no URL.');
    else if (typeof url !== 'string' || !url.trim()) throw failure('unsupported_scheme');
    if (!bounded(timeoutMs, 1000, 30000)) throw failure('invalid_timeout');
    return {caller, requestId, operation, url, timeoutMs, options: optionsFor(operation, options)};
  } catch (error) {
    if (validId) error.requestId = requestId;
    throw error;
  }
}

export function readFrame(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    function finish(error) {
      stream.off('data', onData);
      stream.off('end', incomplete);
      stream.off('close', incomplete);
      stream.off('error', finish);
      if (error) reject(error);
      else resolve(Buffer.concat(chunks, size));
    }
    const incomplete = () => finish(failure('unknown_option', 'Incomplete request line.'));
    function onData(chunk) {
      const lf = chunk.indexOf(10);
      const part = lf < 0 ? chunk : chunk.subarray(0, lf);
      size += part.length;
      if (size > MAX_REQUEST) return finish(failure('request_too_large'));
      chunks.push(part);
      if (lf >= 0) finish();
    }
    stream.once('close', incomplete).once('end', incomplete).once('error', finish).on('data', onData);
  });
}

export function responseFrame(result, requestId) {
  const body = result instanceof Error ? errorBody(result) : {...result};
  if (requestId !== undefined) body.requestId = requestId;
  const encode = () => Buffer.from(JSON.stringify(body) + '\n');
  const frame = encode();
  if (frame.length <= MAX_RESPONSE) return frame;
  // Escaping can push even a 4 MiB document over the wire limit. Never split HTML.
  if (body.contentType === 'text/html') return responseFrame(failure('too_large'), requestId);
  body.truncated = true;
  // Budget against the actual encoded envelope. Measure each redirect once,
  // and never cut inside an object, a Unicode character or an image.
  for (const field of ['redirects', 'destinations', 'content', 'data']) {
    const value = body[field];
    if (!value?.length || (field === 'data' && body.contentType?.startsWith('image/'))) continue;
    if (field === 'destinations') body.destinationsTruncated = true;
    const array = Array.isArray(value);
    body[field] = array ? [] : '';
    let remaining = MAX_RESPONSE - encode().length;
    if (remaining < 0) continue;
    let end = 0;
    for (const item of value) {
      if (array) {
        remaining -= Buffer.byteLength(JSON.stringify(item)) + (end ? 1 : 0);
      } else {
        const c = item.charCodeAt(0);
        const escaped = c < 32 || c === 34 || c === 92 ||
          (item.length === 1 && c >= 0xd800 && c <= 0xdfff);
        remaining -= escaped ? JSON.stringify(item).length - 2 : Buffer.byteLength(item);
      }
      if (remaining < 0) break;
      end += array ? 1 : item.length;
    }
    body[field] = value.slice(0, end);
    return encode();
  }
  return responseFrame(failure('too_large'), requestId);
}
