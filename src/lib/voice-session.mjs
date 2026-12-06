/** Stop every browser resource that can continue processing a Voice session after its panel closes. */
export function stopVoiceSessionResources({
  invalidate,
  localConversation,
  realtimeConversation,
  silenceTimer,
  monitorTimer,
  clearInterval: clear = clearInterval,
  recorder,
  playingSource,
  stream,
  audioContext,
}) {
  invalidate();
  localConversation?.();
  realtimeConversation?.stop();
  if (silenceTimer != null) clear(silenceTimer);
  if (monitorTimer != null) clear(monitorTimer);
  if (recorder && recorder.state !== 'inactive') {
    recorder.onstop = null;
    recorder.stop();
  }
  playingSource?.stop();
  stream?.getTracks().forEach(track => track.stop());
  void audioContext?.close().catch(() => undefined);
}
