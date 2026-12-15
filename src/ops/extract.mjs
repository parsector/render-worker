import { textResult } from './readPage.mjs';
import { failure } from '../protocol.mjs';

export function markdown(selector, doc = document) {
  let root;
  try {
    root = selector ? doc.querySelector(selector) :
      doc.querySelector('main, [role="main"], article') ?? doc.body;
  } catch {
    return null;
  }
  if (!root) return '';
  const lines = [];
  let inline = '';
  function flush() {
    if (inline.trim()) lines.push(inline.trim());
    inline = '';
  }
  function visit(node) {
    if (node.nodeType === 3) {
      inline += node.textContent;
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.localName;
    if (['script', 'style', 'template', 'noscript'].includes(tag)) return;
    if (!node.checkVisibility({visibilityProperty: true, opacityProperty: true})) return;
    const heading = /^h[1-6]$/.test(tag);
    if (heading || ['p','li','pre','blockquote'].includes(tag)) {
      flush();
      const prefix = heading ? '#'.repeat(Number(tag[1])) + ' ' :
        tag === 'li' ? '- ' : tag === 'blockquote' ? '> ' : '';
      if (node.innerText?.trim()) lines.push(prefix + node.innerText.trim());
      return;
    }
    const block = ['section','article','div','header','footer','br','tr'].includes(tag);
    if (block) flush();
    for (const child of node.childNodes) visit(child);
    if (block) flush();
  }
  visit(root);
  flush();
  return lines.join('\n\n');
}

export async function extract(page, {selector, maxLength}) {
  const text = await page.evaluate(markdown, selector);
  if (text === null) throw failure('unknown_option', 'Invalid CSS selector.');
  return textResult(page, text, maxLength, 'text/markdown');
}
