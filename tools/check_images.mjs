import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');

export function checkImages(load = read) {
  const rows = load('docs/image-pins.md').split('\n').map(line => line.split(' | '));
  for (const file of ['Dockerfile', 'deploy/Dockerfile.proxy']) {
    const bases = load(file).split('\n').filter(line => /^\s*FROM\s/i.test(line));
    const pins = rows.filter(row => row[0] === '| ' + file);
    if (bases.length !== 1 || pins.length !== 1 ||
        !/^[^\s@]+:[\w.-]+@sha256:[0-9a-f]{64}$/.test(pins[0][1]) ||
        bases[0] !== 'FROM ' + pins[0][1]) {
      throw Error('base_pin_mismatch: ' + file + ' must match docs/image-pins.md');
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) checkImages();
