import test from 'node:test';
import assert from 'node:assert/strict';

import { PAN_MODES, normalizePlayModes, panPlayMode, playModeForFlag, panChunkSettings } from '../src/util/play-mode.js';

test('夸克已移除免扫：模式选项只剩无限/原画，旧配置里的 free 自动归一化', () => {
    assert.deepEqual(PAN_MODES.quark, ['infinite', 'raw']);
    assert.deepEqual(normalizePlayModes('quark', { playModes: ['free'] }), ['infinite']);
    assert.deepEqual(normalizePlayModes('quark', { playModes: ['free', 'infinite'] }), ['infinite']);
    assert.deepEqual(normalizePlayModes('quark', { playModes: ['free', 'raw'] }), ['raw']);
    assert.deepEqual(normalizePlayModes('quark', { playModes: ['free', 'infinite', 'raw'] }), ['infinite', 'raw']);
});

test('夸克线路名含「免扫」时不再进入游客通道，按普通模式走', () => {
    globalThis.Pans = [{ key: 'quark', playModes: ['free', 'infinite'] }];
    const m = panPlayMode('quark');
    assert.equal(m.free, false);
    assert.equal(m.infinite, true);
    const f = playModeForFlag('夸克免扫', 'quark');
    assert.equal(f.free, false);
    assert.equal(f.infinite, true);
});

test('优汐免扫不受影响', () => {
    globalThis.Pans = [{ key: 'uc', playModes: ['free'] }];
    assert.deepEqual(PAN_MODES.uc, ['free', 'infinite', 'raw']);
    const f = playModeForFlag('优汐免扫', 'uc');
    assert.equal(f.free, true);
    assert.equal(f.infinite, false);
});

test('夸克默认分片/并发改为 128KB×32，旧默认 512KB×96 与 256KB×24 自动迁移且并发封顶 32', () => {
    assert.deepEqual(panChunkSettings('quark', {}), { chunkKB: 128, pool: 32 });
    assert.deepEqual(panChunkSettings('quark', { chunkKB: 512, pool: 96 }), { chunkKB: 128, pool: 32 });
    assert.deepEqual(panChunkSettings('quark', { chunkKB: 256, pool: 24 }), { chunkKB: 128, pool: 32 });
    assert.deepEqual(panChunkSettings('quark', { chunkKB: 512, pool: 64 }), { chunkKB: 512, pool: 32 });
    assert.deepEqual(panChunkSettings('quark', { chunkKB: 256, pool: 32 }), { chunkKB: 256, pool: 32 });
    assert.deepEqual(panChunkSettings('quark', { chunkKB: 256, pool: 16 }), { chunkKB: 256, pool: 16 });
    globalThis.Pans = [{ key: 'quark', playModes: ['infinite'], chunkKB: 512, pool: 96 }];
    const m = panPlayMode('quark');
    assert.equal(m.chunkKB, 128);
    assert.equal(m.pool, 32);
});
