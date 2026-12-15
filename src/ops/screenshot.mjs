import { failure } from '../protocol.mjs';

const MAX_IMAGE = 1536 * 1024;
const MAX_PIXELS = 16 * 1024 * 1024;

function bounds(capture) {
  const main = document.querySelector('main, [role="main"], article') ?? document.body;
  if (capture === 'content' && main) {
    const rect = main.getBoundingClientRect();
    if (rect.width && rect.height) return {
      x: Math.max(0, Math.floor(rect.left + scrollX)), y: Math.max(0, Math.floor(rect.top + scrollY)),
      width: Math.ceil(rect.width), height: Math.ceil(rect.height),
    };
  }
  return {x: 0, y: 0, width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight};
}

export async function screenshot(page, {viewport, capture, format, quality}) {
  const fullPage = capture !== 'viewport';
  const area = fullPage ? await page.evaluate(bounds, capture) : {x: 0, y: 0, ...viewport};
  let truncated = false;
  while (area.width > 0 && area.height > 0) {
    if (area.width * area.height <= MAX_PIXELS && Math.max(area.width, area.height) <= 16384) {
      const clip = fullPage || truncated ? {...area} : undefined;
      const image = await page.screenshot({type: format, quality, fullPage, clip});
      if (image.length <= MAX_IMAGE) {
        return {contentType: 'image/' + format, data: image.toString('base64'),
          finalUrl: page.url(), truncated, untrusted: true};
      }
    }
    truncated = true;
    if (area.width > 2 * area.height) area.width = Math.floor(area.width / 2);
    else area.height = Math.floor(area.height / 2);
  }
  throw failure('too_large');
}
