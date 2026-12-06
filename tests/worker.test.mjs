import test from 'node:test';
import assert from 'node:assert/strict';
import plugin, { AudioJobStore } from '../src/worker.ts';

const actions = new Map();
const data = new Map();
let reads = 0;
await plugin.definition.setup({
  config: { get: async companyId => ({
    backend: 'python', sttPython: '/missing-voice-test-runtime',
    ...(companyId === 'company-hands-free' ? { localHandsFree: true } : {}),
  }) },
  actions: { register: (key, action) => actions.set(key, action) },
  data: { register: (key, reader) => data.set(key, reader) },
  issues: { get: async () => { reads++; return null; }, listComments: async () => [] },
});
const auth = { companyId: 'company-a', actor: { type: 'user', userId: 'user-a' } };
const request = { companyId: 'company-a', audioBase64: 'AA==', mimeType: 'audio/wav', language: 'de' };

function fakeClock() {
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeout(callback) { const id = nextId++; timers.set(id, callback); return id; },
    clearTimeout(id) { timers.delete(id); },
    tick() { const pending = [...timers.values()]; timers.clear(); for (const callback of pending) callback(); },
    get size() { return timers.size; },
  };
}

test('completed audio jobs are delivered atomically and release their expiry timer', async () => {
  const clock = fakeClock();
  const store = new AudioJobStore({ ttlMs: 100, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout, createId: () => 'job-ready' });
  const { jobId } = store.start('company-a', 'user-a', async () => ({ text: 'sensitive transcript', audioBase64: 'sensitive wav' }));
  await new Promise(setImmediate);

  assert.deepEqual(store.poll('company-a', 'user-a', jobId), {
    status: 'ready', result: { text: 'sensitive transcript', audioBase64: 'sensitive wav' },
  });
  assert.equal(store.size, 0);
  assert.equal(clock.size, 0);
  assert.throws(() => store.poll('company-a', 'user-a', jobId), /not found/);
});

test('failed audio jobs are delivered once and release their expiry timer', async () => {
  const clock = fakeClock();
  const store = new AudioJobStore({ ttlMs: 100, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout, createId: () => 'job-error' });
  const { jobId } = store.start('company-a', 'user-a', async () => { throw new Error('provider detail'); });
  await new Promise(setImmediate);

  assert.deepEqual(store.poll('company-a', 'user-a', jobId), {
    status: 'error', error: 'Local audio processing failed; check the Voice plugin configuration',
  });
  assert.equal(store.size, 0);
  assert.equal(clock.size, 0);
  assert.throws(() => store.poll('company-a', 'user-a', jobId), /not found/);
});

test('audio jobs expire without a later action and clean up after pending work settles', async () => {
  const clock = fakeClock();
  let finish;
  const store = new AudioJobStore({ ttlMs: 100, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout, createId: () => 'job-expiring' });
  const { jobId } = store.start('company-a', 'user-a', signal => new Promise(resolve => {
    finish = resolve;
    signal.addEventListener('abort', () => resolve({ text: 'must not be retained' }), { once: true });
  }));
  await new Promise(setImmediate);

  clock.tick();
  assert.equal(clock.size, 0);
  await new Promise(setImmediate);
  assert.equal(store.size, 0);
  assert.throws(() => store.poll('company-a', 'user-a', jobId), /not found/);
  finish?.({ text: 'too late' });
});

test('worker rejects company spoofing and agent calls before reading task data', async () => {
  await assert.rejects(actions.get('voice-transcribe')({ ...request, companyId: 'company-b' }, auth), /authenticated company user/);
  await assert.rejects(actions.get('voice-speak-comment')({ companyId: 'company-a', issueId: 'i', commentId: 'c' }, { ...auth, actor: { type: 'agent' } }), /authenticated company user/);
  assert.equal(reads, 0);
});

test('audio job status and cancellation require the original company and user', async () => {
  const { jobId } = await actions.get('voice-transcribe')(request, auth);
  assert.equal(typeof jobId, 'string');
  const params = { companyId: 'company-a', jobId };
  const other = { ...auth, actor: { type: 'user', userId: 'user-b' } };
  await assert.rejects(actions.get('voice-poll')(params, other), /not found/);
  await assert.rejects(actions.get('voice-cancel')(params, other), /not found/);
  assert.deepEqual(await actions.get('voice-cancel')(params, auth), { cancelled: true });
  await assert.rejects(actions.get('voice-poll')(params, auth), /not found/);
});

test('hands-free streams require the matching human company, an enabled setting and a local model', async () => {
  const start = actions.get('voice-stream-start');
  const update = actions.get('voice-stream-update');
  const health = data.get('voice-health');
  await assert.rejects(start({ companyId: 'company-b' }, auth), /authenticated company user/);
  await assert.rejects(start({ companyId: 'company-a' }, auth), /deaktiviert/);
  assert.equal((await health({ companyId: 'company-a' })).localHandsFree, false);
  const enabled = { companyId: 'company-hands-free' };
  assert.equal((await health(enabled)).localHandsFree, true);
  await assert.rejects(start(enabled, { ...auth, ...enabled }), /not configured/);
  await assert.rejects(update({ companyId: 'company-a', streamId: 'unknown', command: 'audio', audioBase64: 'AA==' }, auth), /not found/);
});

test('Realtime connections require a matching company user and explicit provider configuration', async () => {
  const connect = actions.get('voice-realtime-connect');
  await assert.rejects(connect({ companyId: 'company-b' }, auth), /authenticated company user/);
  await assert.rejects(connect({ companyId: 'company-a' }, auth), /deaktiviert/);
});

test('Voice configuration testing tells the user how to attach the missing Realtime secret', async () => {
  const missing = await plugin.definition.onValidateConfig({ generalVoiceBackend: 'openai' });
  assert.equal(missing.ok, false);
  assert.match(missing.errors[0], /Paperclip-Secret.*speichere/);
  assert.equal((await plugin.definition.onValidateConfig({ generalVoiceBackend: 'local' })).ok, true);
});

test('shutdown retires pending audio jobs without replaying provider work', async () => {
  const { jobId } = await actions.get('voice-transcribe')(request, auth);
  await plugin.definition.onShutdown();
  await assert.rejects(actions.get('voice-poll')({ companyId: 'company-a', jobId }, auth), /not found/);
});
