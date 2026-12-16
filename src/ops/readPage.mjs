import { errorBody, failure } from '../protocol.mjs';

const MAX_HTML_BYTES = 4 * 1024 * 1024;

export function boundedText(text, maxLength) {
  const clean = text.trim();
  const chars = Array.from(clean.slice(0, 2 * maxLength + 1));
  return {data: chars.slice(0, maxLength).join(''), truncated: chars.length > maxLength};
}

export function textResult(page, text, maxLength, contentType) {
  const result = boundedText(text, maxLength);
  if (!result.data) result.warning = errorBody(failure('extraction_empty')).error;
  return {...result, contentType, finalUrl: page.url(), untrusted: true};
}

export async function visibleText(page) {
  return page.evaluate(() => document.body?.innerText ?? '');
}

export async function readPage(page, {maxLength, format}) {
  if (format === 'html') {
    const data = await page.content();
    if (Buffer.byteLength(data) > MAX_HTML_BYTES) throw failure('too_large');
    return {data, truncated: false, contentType: 'text/html', finalUrl: page.url(), untrusted: true};
  }
  return textResult(page, await visibleText(page), maxLength, 'text/plain');
}
