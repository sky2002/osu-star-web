import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { validateDanReferences } from '../docs/js/dan-reference.js';
import { loadingText, MODEL_NOTE, V4_REFERENCES } from '../docs/js/v4-star.js';

test('the v4 catalog contains both dan groups and the official singles', () => {
  const path = new URL('../docs/data/dan-references-v4.json', import.meta.url);
  const refs = validateDanReferences(JSON.parse(fs.readFileSync(path)), V4_REFERENCES);
  assert.ok(!('placeholder' in refs));
  assert.equal(refs.groups[0].label, 'REFORM 整段');
  assert.equal(refs.groups.flatMap((g) => g.entries).length + refs.reformSingles.entries.length, 95);
  const reform = refs.groups[0].entries;
  for (let i = 1; i < reform.length; i++) {
    assert.ok(reform[i - 1].star <= reform[i].star, `${reform[i - 1].id} should precede ${reform[i].id}`);
  }
  const zeta = reform.find((entry) => entry.id === 'reform-zeta');
  const eta = reform.find((entry) => entry.id === 'reform-eta');
  assert.ok(zeta.star < eta.star);
});

test('the page describes loading resources on demand', () => {
  assert.match(MODEL_NOTE(), /按需加载所选模型的资源/);
  assert.doesNotMatch(MODEL_NOTE(), /\bMB\b/);
  assert.equal(loadingText(), '正在准备计算…');
});

test('engine initialization defers model and ONNX Runtime loading', async () => {
  const { createEngine } = await import('../docs/js/engine.js');
  const unexpectedLoad = path => assert.fail(`Premature resource load: ${path}`);
  const engine = await createEngine({
    getOrt: () => unexpectedLoad('ONNX Runtime'),
    loadRuntime: () => unexpectedLoad('ONNX Runtime wasm'),
    loadBytes: unexpectedLoad,
    loadJson: unexpectedLoad,
  });
  assert.equal(typeof engine.ensureV4, 'function');
});
