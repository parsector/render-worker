import { boundedText, visibleText } from './readPage.mjs';

export async function screen(page, {includeSignals, includeContent, maxLength}, signals, headerCsp) {
  await signals.inspect(page, headerCsp);
  const result = {...signals.result(includeSignals), finalUrl: page.url(), truncated: false, untrusted: true};
  if (includeContent) {
    const {data, truncated} = boundedText(await visibleText(page), maxLength);
    result.content = data;
    result.truncated = truncated;
  }
  return result;
}
