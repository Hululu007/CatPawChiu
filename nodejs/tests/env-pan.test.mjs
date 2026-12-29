/**
 * 宿主网盘账号中心 ENV 适配：ENV 优先、本地兜底、续期回写。
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ENV_CREDENTIAL_KEYS, envCredential, getCredential, setCredential} from '../src/util/credential-store.js';

function fakeServer(store = {}) {
    return {
        db: {
            async getObjectDefault(path, def) {
                return path in store ? store[path] : def;
            },
            async push(path, value) {
                store[path] = value;
            },
        },
        store,
    };
}

test('ENV 键名与 drpy-node 一致', () => {
    assert.equal(ENV_CREDENTIAL_KEYS['pan/quark/cookie'], 'quark_cookie');
    assert.equal(ENV_CREDENTIAL_KEYS['pan/uc/cookie'], 'uc_cookie');
    assert.equal(ENV_CREDENTIAL_KEYS['pan/uc/tvToken'], 'uc_tv_token');
    assert.equal(ENV_CREDENTIAL_KEYS['pan/115/cookie'], 'pan115_cookie');
    assert.equal(ENV_CREDENTIAL_KEYS['pan/ali/token'], 'ali_token');
});

test('无 ENV 时行为不变，走本地凭证', async () => {
    delete globalThis.ENV;
    const server = fakeServer({'/credentials/pan/quark/cookie': '__pus=local'});
    assert.equal(await getCredential(server, 'pan/quark/cookie'), '__pus=local');
    assert.equal(envCredential('quark_cookie'), '');
});

test('ENV 有值时优先于本地配置', async () => {
    globalThis.ENV = {get: (k) => (k === 'quark_cookie' ? '__pus=env' : '')};
    const server = fakeServer({'/credentials/pan/quark/cookie': '__pus=local'});
    assert.equal(await getCredential(server, 'pan/quark/cookie'), '__pus=env');
    delete globalThis.ENV;
});

test('ENV 空值时回落本地凭证', async () => {
    globalThis.ENV = {get: () => ''};
    const server = fakeServer({'/credentials/pan/uc/cookie': '__pus=local'});
    assert.equal(await getCredential(server, 'pan/uc/cookie'), '__pus=local');
    delete globalThis.ENV;
});

test('ENV 抛错不影响本地凭证', async () => {
    globalThis.ENV = {get: () => { throw new Error('host gone'); }};
    const server = fakeServer({'/credentials/pan/115/cookie': 'UID=42'});
    assert.equal(await getCredential(server, 'pan/115/cookie'), 'UID=42');
    delete globalThis.ENV;
});

test('续期写入同时回写 ENV', async () => {
    const written = [];
    globalThis.ENV = {get: () => '', set: (k, v) => written.push([k, v])};
    const server = fakeServer();
    await setCredential(server, 'pan/quark/cookie', '__pus=renewed');
    assert.deepEqual(written, [['quark_cookie', '__pus=renewed']]);
    assert.equal(server.store['/credentials/pan/quark/cookie'], '__pus=renewed');
    delete globalThis.ENV;
});
