import assert from 'node:assert/strict';
import {once} from 'node:events';
import test from 'node:test';
import {Worker} from 'node:worker_threads';
import {readHistory} from '../docs/tizhi/js/v5-import-reader.js';
import {at, database, dbFile, fields, full, hashes} from './fixtures/v5-scores-db.mjs';

const {parseScores} = globalThis.TZ;

test('P0-03: complete scores.db preserves both maps with no failure offset', async () => {
  for (const result of [parseScores(full), await readHistory([dbFile(full)])]) {
    assert.equal(result.integrity, 'complete');
    assert.equal(result.stopOffset, null);
    assert.equal(result.completeCount, 2);
    assert.deepEqual(result.scores.map(s => [s.md5, s.at]), [[hashes[0], at], [hashes[1], at + 1]]);
    assert.deepEqual(result.warnings, []);
  }
});

for (const [name, start, width] of fields) {
  test('P0-03: a short ' + name + ' reports the first unread field and only the complete map', async () => {
    for (let n = 0; n < width; n++) {
      const bytes = full.subarray(0, start + n);
      for (const result of [parseScores(bytes), await readHistory([dbFile(bytes)])]) {
        assert.equal(result.integrity, 'partial');
        assert.equal(result.stopOffset, start);
        assert.equal(result.completeCount, 1);
        assert.deepEqual(result.scores.map(s => s.md5), [hashes[0]]);
        assert.match(result.warnings.join(' '), /成绩库读取中止/);
      }
    }
  });
}

for (const [version, width] of [[20100101, 0], [20130101, 4]]) {
  test('P0-03: native ' + width + '-byte IDs are complete, migrated IDs need a following boundary', async () => {
    const both = {firstVersion:version, firstWidth:width, version, width};
    for (const bytes of [
      database({...both, dbVersion:version}),
      database({firstVersion:version, firstWidth:width}),
    ]) {
      const result = await readHistory([dbFile(bytes)]);
      assert.equal(result.integrity, 'complete');
      assert.equal(result.stopOffset, null);
      assert.equal(result.completeCount, 2);
    }
    for (const bytes of [database({version, width}), database(both)]) {
      const raw = parseScores(bytes);
      assert.equal(raw.scores.length, 2); // preserve the legacy preview
      const result = await readHistory([dbFile(bytes)]);
      for (const read of [raw, result]) {
        assert.equal(read.integrity, 'partial');
        assert.equal(read.stopOffset, bytes.length - width);
        assert.equal(read.completeCount, 1);
      }
      assert.equal(result.scores.length, 1);
      assert.match(result.warnings[0], /末局.*旧式短编号.*截断.*仅能确认前 1 局.*未替换.*完整备份/);
    }
  });
}

test('P0-03: surplus bytes after the declared scores prevent replacement', () => {
  const trailing = parseScores(Buffer.concat([full, Buffer.of(0)]));
  assert.equal(trailing.integrity, 'partial');
  assert.equal(trailing.stopOffset, full.length);
  assert.equal(trailing.completeCount, 2);
  assert.match(trailing.warnings[0], /尾部/);
});

test('P0-03: unreadable and short databases cannot hide behind valid siblings or the warning cap', async () => {
  const noise = Array.from({length:9}, (_, i) => ({
    name:i + '.json', async arrayBuffer() { throw Error('unrelated ' + i); },
  }));
  assert.equal((await readHistory([...noise, dbFile(full)])).integrity, 'complete');
  const broken = dbFile(full.subarray(0, 8));
  const raw = parseScores(full.subarray(0, 8));
  assert.equal(raw.integrity, 'failed');
  assert.equal(raw.stopOffset, 8);
  assert.equal(raw.completeCount, 0);
  await assert.rejects(readHistory([broken]), {integrity:'failed', stopOffset:8, completeCount:0});
  const mixed = await readHistory([...noise, broken, dbFile(full)]);
  assert.equal(mixed.integrity, 'partial');
  assert.equal(mixed.stopOffset, 8);
  assert.equal(mixed.completeCount, 2);
  assert.ok(mixed.warnings.includes(raw.warnings[0]));
  for (const bad of [
    {name:'scores.db', async arrayBuffer() { throw Error('读取失败'); }},
    {name:'scores.db', size:full.length + 1, async arrayBuffer() { return full; }},
    new File(['['], 'scores.json'),
  ]) {
    assert.equal((await readHistory([dbFile(full), bad])).integrity, 'partial');
  }
});

test('P0-03: the import Worker forwards partial and failed reads across structured clone', async t => {
  const url = new URL('../docs/tizhi/js/v5-import-worker.js', import.meta.url);
  const script = `
    import {parentPort, workerData} from 'node:worker_threads';
    globalThis.self = {postMessage(m) { if (!m.progress) parentPort.postMessage(m); }};
    await import(${JSON.stringify(url.href)});
    await self.onmessage({data:{job:'read', files:[new File([workerData], 'scores.db')]}});
  `;
  async function run(bytes) {
    const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(script)), {workerData:bytes});
    t.after(() => worker.terminate());
    const [reply] = await once(worker, 'message');
    return reply;
  }
  const {result} = await run(full.subarray(0, -1));
  assert.equal(result.integrity, 'partial');
  assert.equal(result.hasScoreDb, true);
  assert.equal(result.completeCount, 1);
  assert.equal(result.stopOffset, full.length - 8);
  assert.match(result.warnings[0], /成绩库读取中止/);
  const failed = await run(full.subarray(0, 3));
  assert.equal(failed.integrity, 'failed');
  assert.equal(failed.hasScoreDb, true);
  assert.equal(failed.completeCount, 0);
  assert.equal(failed.stopOffset, 0);
  assert.equal(failed.error, failed.warnings[0]);
});
