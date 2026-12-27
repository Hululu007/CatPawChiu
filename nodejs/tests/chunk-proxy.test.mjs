import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseRange, pickResponseHeaders} from '../src/util/range-util.js';
import {panChunkSettings, normalizePlayModes} from '../src/util/play-mode.js';

test('smart-chunk parseRange: 普通/后缀/越界', () => {
    assert.deepEqual(parseRange('bytes=100-199', 1000),
        {start: 100, end: 199, partial: true, unsatisfiable: false});
    assert.deepEqual(parseRange('bytes=900-', 1000),
        {start: 900, end: 999, partial: true, unsatisfiable: false});
    assert.equal(parseRange('bytes=-100', 1000).start, 900);
    assert.equal(parseRange('bytes=1000-', 1000).unsatisfiable, true);
    assert.equal(parseRange(null, 1000).partial, false);
    assert.equal(parseRange('bytes=500-400', 1000).unsatisfiable, true);
});

test('smart-chunk 响应头白名单不透传敏感头', () => {
    const out = pickResponseHeaders({'content-type': 'video/mp4', 'set-cookie': 'x', 'content-length': '10'});
    assert.deepEqual(Object.keys(out).sort(), ['content-length', 'content-type']);
});

test('play-mode: 夸克旧默认迁移与并发封顶', () => {
    assert.deepEqual(panChunkSettings('quark', {chunkKB: 512, pool: 96}), {chunkKB: 128, pool: 32});
    assert.equal(panChunkSettings('quark', {chunkKB: 128, pool: 96}).pool, 32);
    assert.deepEqual(panChunkSettings('baidu', {}), {chunkKB: 512, pool: 96});
});

test('play-mode: 模式归一化回退默认', () => {
    assert.deepEqual(normalizePlayModes('quark', {}), ['infinite']);
    assert.deepEqual(normalizePlayModes('quark', {playModes: ['raw', 'bogus']}), ['raw']);
});
