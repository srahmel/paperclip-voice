import test from 'node:test';
import assert from 'node:assert/strict';
import { stopVoiceSessionResources } from '../src/lib/voice-session.mjs';

test('closing a running Voice panel invalidates polling and stops capture, streams and timers', () => {
  const calls = [];
  let active = true;
  const recorder = { state: 'recording', onstop: () => undefined, stop: () => calls.push('recorder') };
  const stream = { getTracks: () => [{ stop: () => calls.push('track-1') }, { stop: () => calls.push('track-2') }] };
  const audioContext = { close: async () => { calls.push('audio-context'); } };

  stopVoiceSessionResources({
    invalidate: () => { active = false; calls.push('invalidate'); },
    localConversation: () => calls.push('local-stream'),
    realtimeConversation: { stop: () => calls.push('realtime-stream') },
    silenceTimer: 1,
    monitorTimer: 2,
    clearInterval: timer => calls.push(`timer-${timer}`),
    recorder,
    playingSource: { stop: () => calls.push('playback') },
    stream,
    audioContext,
  });

  assert.equal(active, false);
  assert.equal(recorder.onstop, null);
  assert.deepEqual(calls, [
    'invalidate', 'local-stream', 'realtime-stream', 'timer-1', 'timer-2',
    'recorder', 'playback', 'track-1', 'track-2', 'audio-context',
  ]);
});
