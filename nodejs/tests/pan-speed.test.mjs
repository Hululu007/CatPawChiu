import {test} from 'node:test';
import assert from 'node:assert/strict';
import {AimdController, LatencyTracker, hedged, raceCandidates,
    registerPrewarm, triggerPrewarm, clearPrewarms,
    reportMetrics, getMetrics, clearMetrics} from '../src/util/pan-speed.js';

test('AIMD: 健康样本加性增且不超上限', () => {
    const c = new AimdController({initial: 8, min: 4, max: 16});
    for (let i = 0; i < 200; i++) c.onChunk(128 * 1024, 100);
    assert.equal(c.current(), 16);
});

test('AIMD: 拖尾信号乘性减且不低于下限', () => {
    const c = new AimdController({initial: 32, min: 4, max: 32});
    c.onChunk(128 * 1024, 100); // 建立 EWMA
    for (let i = 0; i < 30; i++) c.onChunk(128 * 1024, 5000);
    assert.ok(c.current() >= 4 && c.current() < 32);
});

test('AIMD: 关闭时恒为上限（旧行为）', () => {
    const c = new AimdController({initial: 8, min: 4, max: 96, enabled: false});
    c.onChunk(1, 99999); c.onError();
    assert.equal(c.current(), 96);
});

test('LatencyTracker P95', () => {
    const t = new LatencyTracker();
    for (let i = 1; i <= 100; i++) t.record(i * 10);
    assert.ok(t.p95() >= 940 && t.p95() <= 1000);
    assert.equal(new LatencyTracker().p95(1234), 1234);
});

test('hedged: 慢首发时对冲胜出', async () => {
    let calls = 0;
    const v = await hedged(async () => {
        calls++;
        await new Promise((r) => setTimeout(r, calls === 1 ? 200 : 10));
        return calls;
    }, 30);
    assert.equal(v, 2);
    assert.equal(calls, 2);
});

test('hedged: 快首发不对冲', async () => {
    let calls = 0;
    const v = await hedged(async () => { calls++; return 'ok'; }, 1000);
    assert.equal(v, 'ok'); assert.equal(calls, 1);
});

test('raceCandidates: 最快候选胜出，单候选不探测', async () => {
    const winner = await raceCandidates(['a', 'b'], async (url) => {
        await new Promise((r) => setTimeout(r, url === 'a' ? 100 : 10));
    });
    assert.equal(winner, 'b');
    let probed = false;
    assert.equal(await raceCandidates(['only'], async () => { probed = true; }), 'only');
    assert.equal(probed, false);
});

test('预热: 进度过 80% 才触发且只触发一次', async () => {
    clearPrewarms();
    let ran = 0;
    registerPrewarm('ep2', async () => { ran++; });
    assert.equal(await triggerPrewarm('ep2', 0.5), false);
    assert.equal(await triggerPrewarm('ep2', 0.85), true);
    assert.equal(await triggerPrewarm('ep2', 0.9), false);
    assert.equal(ran, 1);
});

test('指标: 吞吐与缓存命中累计', () => {
    clearMetrics();
    reportMetrics('quark', {addBytes: 1048576, addChunks: 8, cacheMiss: true, concurrency: 32});
    reportMetrics('quark', {cacheHit: true});
    const [m] = getMetrics();
    assert.equal(m.key, 'quark');
    assert.equal(m.bytes, 1048576);
    assert.equal(m.cacheHits, 1);
    assert.equal(m.cacheMisses, 1);
});
