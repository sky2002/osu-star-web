import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

// The packaged counter puts the ladder next to player.js. Resolve that one dependency
// against its source location to run the same module without producing a release archive.
const source = await readFile(new URL('../tosu-legacy/player.js', import.meta.url), 'utf8');
const bundled = "'./js/acc-ladder.js'";
assert.equal(source.split(bundled).length, 2);
const ladder = new URL('../docs/js/acc-ladder.js', import.meta.url).href;
const testSource = source.replace(bundled, JSON.stringify(ladder));
export const player = await import('data:text/javascript;base64,' + Buffer.from(testSource).toString('base64'));
