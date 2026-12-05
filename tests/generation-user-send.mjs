import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initAppContext } from '../src/host/appContext.js';
import { bindHostLifecycleEvents } from '../src/host/lifecycleEvents.js';
import { generationLifecycle } from '../src/host/generationLifecycle.js';
import { maybeNotifyAiRewriteReadyFromStreamingText, resetAiRewriteRuntimeState, runAiRewriteForMessageNow } from '../src/aiRewrite/runtime.js';
import { getMessageWriteCoordinator } from '../src/integrations/messageWriteCoordinator.js';
import { defaultSettings, defaultAiRewriteSettings, extensionName } from '../src/settings/defaults.js';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) {
    for (let i = 0; i < 200; i++) { if (fn()) return; await pause(10); }
    throw Error('automatic rewrite did not reach expected state');
}
function fixture() {
    resetAiRewriteRuntimeState();
    generationLifecycle.cancelActive('fixture-reset');
    globalThis.window = { addEventListener() {} };
    globalThis.CultivationRuleRouter = {};
    globalThis.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
        createElement: () => ({ textContent: '', get innerHTML() { return this.textContent; } }) };
    const listeners = new Map();
    const events = { on(name, fn) { listeners.set(name, fn); }, makeFirst() {}, makeLast() {} };
    const chat = [{ is_user: false, mes: 'previous' }];
    const host = { chat, chatId: 'start-send', updateMessageBlock() {}, saveChat: async () => {}, getRequestHeaders: () => ({}) };
    const settings = structuredClone(defaultSettings);
    Object.assign(settings, { logLevel: 0, scopeTags: [], rules: [{ enabled: true, subRules: [{ enabled: true,
        mode: 'text', rewriteMode: 'ai', targets: ['极其'], replacements: [''] }] }],
        aiRewrite: { ...defaultAiRewriteSettings, enabled: true, autoTriggerEnabled: true, xmlScopeTag: '',
            baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture', model: 'fixture', maxRetries: 0 } });
    const types = Object.fromEntries(['GENERATION_STARTED', 'GENERATION_ENDED', 'GENERATION_STOPPED', 'MESSAGE_SENT', 'MESSAGE_RECEIVED', 'MESSAGE_SWIPED'].map(n => [n, n]));
    initAppContext({ chat, extension_settings: { [extensionName]: settings }, eventSource: events, event_types: types,
        getSillyTavernContext: () => host, saveChat: host.saveChat, saveSettingsDebounced() {} });
    generationLifecycle.configure({ getCurrentChatId: () => 'host:start-send', getCurrentChat: () => chat });
    bindHostLifecycleEvents();
    return { chat, host, settings, emit: (event, ...args) => listeners.get(event)?.(...args),
        send() { chat.push({ is_user: true, mes: 'user' }); listeners.get('MESSAGE_SENT')(chat.length - 1); } };
}
const reply = () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ 'hit-1': '他认真地检查桌面。' }) } }] }) });

for (const order of ['start-before-send', 'send-before-start']) test(`${order}: automatic AI runs once from real lifecycle events`, async () => {
    const f = fixture(); let requests = 0;
    globalThis.fetch = async () => { requests++; return reply(); };
    if (order === 'send-before-start') f.send();
    f.emit('GENERATION_STARTED', 'normal', {}, false);
    const session = generationLifecycle.getActive();
    if (order === 'start-before-send') f.send();
    assert.equal(generationLifecycle.getActive(), session);
    const message = { is_user: false, mes: '他极其认真地检查桌面。', extra: { qqj_v3_recall_receipt: { keep: true } } };
    f.chat.push(message);
    f.emit('GENERATION_ENDED', f.chat.length);
    f.emit('MESSAGE_RECEIVED', f.chat.length - 1, 'normal');
    await until(() => message.mes === '他认真地检查桌面。');
    assert.equal(requests, 1);
    assert.deepEqual(message.extra.qqj_v3_recall_receipt, { keep: true });
    resetAiRewriteRuntimeState();
});

test('next user during pending AI cancels without changing stable memory content', async () => {
    const f = fixture(); let entered = false, release;
    const blocked = new Promise(resolve => { release = resolve; });
    globalThis.fetch = async () => { entered = true; await blocked; return reply(); };
    f.emit('GENERATION_STARTED', 'normal', {}, false); f.send();
    const message = { is_user: false, mes: '他极其认真地检查桌面。', extra: { qqj_v3_recall_receipt: { keep: true } } };
    f.chat.push(message); f.emit('GENERATION_ENDED', f.chat.length); f.emit('MESSAGE_RECEIVED', f.chat.length - 1, 'normal');
    await until(() => entered);
    f.send(); assert.equal(generationLifecycle.getActive(), null);
    release(); await pause(150);
    assert.equal(message.mes, '他极其认真地检查桌面。');
    assert.deepEqual(message.extra.qqj_v3_recall_receipt, { keep: true });
    resetAiRewriteRuntimeState();
});

for (const mode of ['swipe', 'regenerate', 'continue']) test(`${mode}: user send still cancels`, () => {
    const f = fixture(); f.emit('GENERATION_STARTED', mode, {}, false); f.send();
    assert.equal(generationLifecycle.getActive(), null);
});
test('only one initiating append is allowed', () => {
    const f = fixture(); f.emit('GENERATION_STARTED', 'normal', {}, false); f.send();
    assert.ok(generationLifecycle.getActive()); f.send(); assert.equal(generationLifecycle.getActive(), null);
});
for (const event of ['GENERATION_ENDED', 'GENERATION_STOPPED']) test(`${event}: does not leave an unused send exemption`, () => {
    const f = fixture(); f.emit('GENERATION_STARTED', 'normal', {}, false); f.emit(event, f.chat.length); f.send();
    assert.equal(generationLifecycle.getActive(), null);
});
test('dry-run cannot create a generation or send exemption', () => {
    const f = fixture(); f.emit('GENERATION_STARTED', 'normal', {}, true); f.send();
    assert.equal(generationLifecycle.getActive(), null);
});
test('dry-run during a real start preserves its initiating message boundary', () => {
    const f = fixture(); f.emit('GENERATION_STARTED', 'normal', {}, false);
    const session = generationLifecycle.getActive();
    f.emit('GENERATION_STARTED', 'normal', {}, true); f.send();
    assert.equal(generationLifecycle.getActive(), session);
});
for (const mutation of ['replace-tail', 'edit-tail', 'extra-append', 'change-chat', 'automatic-trigger']) test(`${mutation}: cannot consume the initiating send exemption`, () => {
    const f = fixture(); f.emit('GENERATION_STARTED', 'normal', { automatic_trigger: mutation === 'automatic-trigger' }, false);
    if (mutation === 'replace-tail') f.chat[0] = { is_user: false, mes: 'replacement' };
    if (mutation === 'edit-tail') f.chat[0].mes = 'changed';
    if (mutation === 'extra-append') f.chat.push({ is_user: false, mes: 'another' });
    if (mutation === 'change-chat') f.host.chatId = 'different';
    f.send(); assert.equal(generationLifecycle.getActive(), null);
});

for (const navigate of [false, true]) test(`non-streaming new Swipe receipt before slot allocation completes, navigate=${navigate}`, async () => {
    const f = fixture();
    f.send();
    const message = { is_user: false, mes: 'second', swipes: ['first', 'second'], swipe_id: 2, extra: {} };
    f.chat.push(message);
    const original = '他极其认真地检查桌面。';
    let requests = 0;
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    globalThis.fetch = async () => { requests++; await pending; return reply(); };
    f.emit('GENERATION_STARTED', 'swipe', {}, false);
    f.emit('GENERATION_ENDED', f.chat.length);
    message.swipes.length++;
    message.mes = original;
    f.emit('MESSAGE_RECEIVED', 2, 'swipe');
    message.swipes[2] = original;
    await until(() => requests === 1);
    if (navigate) {
        message.swipe_id = 1;
        message.mes = message.swipes[1];
        f.emit('MESSAGE_SWIPED', 2);
    }
    release();
    if (navigate) {
        await pause(100);
        assert.equal(message.mes, 'second');
        assert.equal(message.swipes[2], original);
    } else {
        await until(() => message.mes === '他认真地检查桌面。');
        assert.equal(message.swipes[2], message.mes);
    }
    assert.deepEqual(message.swipes.slice(0, 2), ['first', 'second']);
    assert.equal(requests, 1);
    resetAiRewriteRuntimeState();
});

for (const streaming of [false, true]) test(`Studio-owned first draft keeps program mappings and skips automatic AI, streaming=${streaming}`, async t => {
    const f = fixture();
    f.settings.rules[0].subRules.push({
        enabled: true, mode: 'text', rewriteMode: 'program', targets: ['桌面'], replacements: ['桌板'],
    });
    if (streaming) f.settings.aiRewrite.xmlScopeTag = 'content';
    const wrap = text => streaming ? `<content>${text}</content>` : text;
    const message = { is_user: false, mes: wrap('他极其认真地检查桌面。'), extra: { qqj_v3_recall_receipt: { keep: true } } };
    const runtimeKey = Symbol.for('st.auto-rewrite-studio.runtime');
    let probes = 0;
    globalThis[runtimeKey] = {
        willAutoRewriteDraft: (chat, index, target) => {
            assert.equal(chat, f.chat);
            assert.equal(index, 2);
            assert.equal(target, message);
            probes++;
            return true;
        },
    };
    t.after(() => { delete globalThis[runtimeKey]; resetAiRewriteRuntimeState(); });
    const request = t.mock.method(globalThis, 'fetch', async () => reply());

    f.emit('GENERATION_STARTED', 'normal', {}, false);
    f.send();
    f.chat.push(message);
    if (streaming) {
        maybeNotifyAiRewriteReadyFromStreamingText(2, message.mes, { hostCommitted: true });
        await pause(0);
        assert.equal(request.mock.callCount(), 0);
    }
    f.emit('GENERATION_ENDED', f.chat.length);
    f.emit('MESSAGE_RECEIVED', 2, 'normal');
    await getMessageWriteCoordinator().run(f.chat, 'test-barrier', () => {});

    assert.equal(message.mes, wrap('他极其认真地检查桌板。'));
    assert.equal(request.mock.callCount(), 0);
    assert.ok(probes > 0);
    const automaticProbes = probes;
    await runAiRewriteForMessageNow(2, { manual: true });
    assert.equal(request.mock.callCount(), 1);
    assert.equal(probes, automaticProbes);
    assert.deepEqual(message.extra.qqj_v3_recall_receipt, { keep: true });
});

for (const throws of [false, true]) test('automatic AI remains available without a Studio claim, probeThrows=' + throws, async t => {
    const f = fixture();
    const runtimeKey = Symbol.for('st.auto-rewrite-studio.runtime');
    const probe = t.mock.fn(() => {
        if (throws) throw new Error('Studio unavailable');
        return false;
    });
    globalThis[runtimeKey] = { willAutoRewriteDraft: probe };
    t.after(() => { delete globalThis[runtimeKey]; resetAiRewriteRuntimeState(); });
    const request = t.mock.method(globalThis, 'fetch', async () => reply());

    f.emit('GENERATION_STARTED', 'normal', {}, false);
    f.send();
    const message = { is_user: false, mes: '他极其认真地检查桌面。', extra: {} };
    f.chat.push(message);
    f.emit('GENERATION_ENDED', f.chat.length);
    f.emit('MESSAGE_RECEIVED', 2, 'normal');
    await until(() => message.mes === '他认真地检查桌面。');
    assert.ok(probe.mock.callCount() > 0);
    assert.equal(request.mock.callCount(), 1);
});
