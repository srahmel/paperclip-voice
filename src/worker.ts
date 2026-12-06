import { localAudioReady, synthesizeWithPython, transcribeWithPython } from './lib/local-python.mjs';
import { LocalSpeechStream, localStreamReady, MAX_STREAM_CHUNK_BYTES, MAX_STREAM_TURN_BYTES, streamTurnWav } from './lib/local-stream.mjs';
import { randomUUID } from 'node:crypto';
import { definePlugin, runWorker } from '@paperclipai/plugin-sdk';
import { decodeBase64Audio, isAgentComment, isVoiceLanguage, parseConfig, voiceForLanguage } from './lib/voice-utils.mjs';
import { extractVoiceTaskReceipt, voiceConfirmationPrompt, voiceConfirmationStatus } from './lib/voice-confirmation.mjs';
import { spokenComment, synthesizeWithVoicebox, transcribeWithVoicebox, voiceboxHealth } from './lib/voicebox-client.mjs';
import { createRealtimeCall, hangupRealtimeCall, REALTIME_SESSION_MS } from './lib/openai-realtime.mjs';

type JobState = 'pending' | 'ready' | 'error';
type AudioJob = {
  companyId: string;
  ownerId: string;
  state: JobState;
  result?: unknown;
  error?: string;
  expired: boolean;
  expiry?: ReturnType<typeof setTimeout>;
  controller: AbortController;
  settled: Promise<void>;
};

const JOB_TTL_MS = 10 * 60_000;
const MAX_ACTIVE_JOBS = 4;
const MAX_STORED_JOBS = 16;

type AudioJobStoreOptions = {
  ttlMs?: number;
  createId?: () => string;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
};

export class AudioJobStore {
  readonly #jobs = new Map<string, AudioJob>();
  readonly #ttlMs: number;
  readonly #createId: () => string;
  readonly #setTimer: typeof setTimeout;
  readonly #clearTimer: typeof clearTimeout;

  constructor({ ttlMs = JOB_TTL_MS, createId = randomUUID, setTimer = setTimeout, clearTimer = clearTimeout }: AudioJobStoreOptions = {}) {
    this.#ttlMs = ttlMs;
    this.#createId = createId;
    this.#setTimer = setTimer;
    this.#clearTimer = clearTimer;
  }

  get size(): number { return this.#jobs.size; }

  #retire(jobId: string, job: AudioJob): void {
    if (this.#jobs.get(jobId) !== job) return;
    if (job.expiry !== undefined) this.#clearTimer(job.expiry);
    job.expiry = undefined;
    job.result = undefined;
    job.error = undefined;
    this.#jobs.delete(jobId);
  }

  #owned(companyId: string, ownerId: string, jobId: string): AudioJob {
    const job = this.#jobs.get(jobId);
    if (!job || job.companyId !== companyId || job.ownerId !== ownerId || job.expired) throw new Error('Voice job not found');
    return job;
  }

  #expire(jobId: string, job: AudioJob): void {
    if (this.#jobs.get(jobId) !== job) return;
    job.expired = true;
    job.expiry = undefined;
    job.result = undefined;
    job.error = undefined;
    job.controller.abort();
    if (job.state === 'pending') void job.settled.then(() => this.#retire(jobId, job));
    else this.#retire(jobId, job);
  }

  start(companyId: string, ownerId: string, work: (signal: AbortSignal) => Promise<unknown>): { jobId: string } {
    const active = [...this.#jobs.values()].filter((job) => job.state === 'pending' && !job.expired);
    if (active.length >= MAX_ACTIVE_JOBS || active.filter((job) => job.companyId === companyId && job.ownerId === ownerId).length >= 2) {
      throw new Error('Voice processor is busy; try again shortly');
    }
    if (this.#jobs.size >= MAX_STORED_JOBS) {
      const completed = [...this.#jobs].find(([, job]) => job.state !== 'pending');
      if (completed) this.#retire(completed[0], completed[1]);
      else throw new Error('Voice processor is busy');
    }
    const jobId = this.#createId();
    const job: AudioJob = { companyId, ownerId, state: 'pending', expired: false, controller: new AbortController(), settled: Promise.resolve() };
    this.#jobs.set(jobId, job);
    job.expiry = this.#setTimer(() => this.#expire(jobId, job), this.#ttlMs);
    job.expiry.unref?.();
    // Never await inference in a Paperclip bridge action: the worker RPC defaults to 30 seconds.
    job.settled = Promise.resolve().then(() => work(job.controller.signal)).then(
      (result) => { if (this.#jobs.get(jobId) === job && !job.expired) { job.state = 'ready'; job.result = result; } },
      () => { if (this.#jobs.get(jobId) === job && !job.expired) { job.state = 'error'; job.error = 'Local audio processing failed; check the Voice plugin configuration'; } },
    );
    return { jobId };
  }

  poll(companyId: string, ownerId: string, jobId: string): { status: JobState; result?: unknown; error?: string } {
    const job = this.#owned(companyId, ownerId, jobId);
    if (job.state === 'pending') return { status: 'pending' };
    const response = job.state === 'ready'
      ? { status: 'ready' as const, result: job.result }
      : { status: 'error' as const, error: job.error };
    this.#retire(jobId, job);
    return response;
  }

  async cancel(companyId: string, ownerId: string, jobId: string): Promise<void> {
    const job = this.#owned(companyId, ownerId, jobId);
    job.controller.abort();
    await job.settled;
    this.#retire(jobId, job);
  }

  async shutdown(): Promise<void> {
    const pending = [...this.#jobs];
    for (const [, job] of pending) job.controller.abort();
    await Promise.all(pending.map(([, job]) => job.settled));
    for (const [jobId, job] of pending) this.#retire(jobId, job);
  }
}

const audioJobs = new AudioJobStore();
const STREAM_IDLE_MS = 90_000;
type VoiceStream = {
  companyId: string;
  ownerId: string;
  process: LocalSpeechStream;
  config: ReturnType<typeof parseConfig>;
  turnChunks: Buffer[];
  turnBytes: number;
  fallbackJobId?: string;
  expiry?: ReturnType<typeof setTimeout>;
};
const streams = new Map<string, VoiceStream>();
type RealtimeLease = {
  sessionId: string;
  close?: () => Promise<void>;
  expiry?: ReturnType<typeof setTimeout>;
};
const realtimeLeases = new Map<string, RealtimeLease>();
const MISSING_REALTIME_SECRET = 'OpenAI Realtime braucht einen hinterlegten Schlüssel. Wähle unter „OpenAI Realtime API key“ ein Paperclip-Secret aus und speichere die Einstellungen.';
const STATUS_MESSAGES: Record<string, Record<string, string>> = {
  de: {
    submitted: 'Gesendet.',
    waiting: 'Einen Moment bitte.',
    no_speech: 'Ich habe nichts verstanden.',
  },
  en: {
    submitted: 'Sent.',
    waiting: 'One moment, please.',
    no_speech: 'I did not understand.',
  },
  nl: {
    submitted: 'Verzonden.',
    waiting: 'Een moment, alsjeblieft.',
    no_speech: 'Ik heb het niet verstaan.',
  },
  no: {
    submitted: 'Sendt.',
    waiting: 'Et øyeblikk, takk.',
    no_speech: 'Jeg forsto ikke.',
  },
};

function refreshStreamExpiry(stream: VoiceStream) {
  clearTimeout(stream.expiry);
  stream.expiry = setTimeout(() => stream.process.close(), STREAM_IDLE_MS);
  stream.expiry.unref();
}

function requiredString(params: Record<string, unknown>, name: string): string {
  const value = params[name];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Missing ${name}`);
  return value;
}

function allowedLanguage(input: unknown, fallback: string): string {
  return typeof input === 'string' && isVoiceLanguage(input) ? input : fallback;
}

function requireScope(
  params: Record<string, unknown>,
  auth: { companyId: string | null; actor: { type: string; userId: string | null } },
): { companyId: string; ownerId: string } {
  const companyId = requiredString(params, 'companyId');
  if (!auth || auth.companyId !== companyId || auth.actor.type !== 'user') {
    throw new Error('An authenticated company user is required');
  }
  // local_trusted single-operator instances may have no persisted board user id.
  return { companyId, ownerId: auth.actor.userId ?? 'local-board' };
}

const plugin = definePlugin({
  multiCompanyConfig: true,
  async setup(ctx) {
    const configFor = async (companyId: string) => parseConfig(await ctx.config.get(companyId));

    const transcribeAudio = (config: ReturnType<typeof parseConfig>, request: { language: string; audioBase64: string; mimeType: string; signal: AbortSignal; timeoutMs: number }) =>
      config.backend === 'python' ? transcribeWithPython({ config, ...request }) : transcribeWithVoicebox({ baseUrl: config.voiceboxUrl, ...request });
    const synthesizeAudio = (config: ReturnType<typeof parseConfig>, request: { language: string; voice: string; speechRate: number; text: string; signal: AbortSignal; timeoutMs: number }) =>
      config.backend === 'python' ? synthesizeWithPython({ config, ...request }) : synthesizeWithVoicebox({ baseUrl: config.voiceboxUrl, ...request });

    ctx.data.register('voice-health', async (params) => {
      const companyId = requiredString(params, 'companyId');
      const config = await configFor(companyId);
      const { language, localHandsFree, workspaceAccess } = config;
      const health = { language, localHandsFree, workspaceAccess, realtime: config.generalVoiceBackend === 'openai' };
      try {
        const ready = config.backend === 'python' ? localAudioReady(config) : await voiceboxHealth({ baseUrl: config.voiceboxUrl });
        return { ...health, ready, streamingReady: localHandsFree && ready && localStreamReady(config) };
      }
      catch { return { ...health, ready: false }; }
    });

    ctx.actions.register('voice-realtime-connect', async (params, auth) => {
      const { companyId, ownerId } = requireScope(params, auth);
      const config = await configFor(companyId);
      if (config.generalVoiceBackend !== 'openai') throw new Error('OpenAI Realtime ist für diese Organisation deaktiviert.');
      const ref = config.realtimeApiKey;
      if (ref?.type !== 'secret_ref') throw new Error(MISSING_REALTIME_SECRET);
      const scope = `${companyId}/${ownerId}`;
      if (realtimeLeases.has(scope) || realtimeLeases.size >= MAX_ACTIVE_JOBS) {
        throw new Error('Es läuft bereits ein Sprachgespräch. Bitte zuerst beenden.');
      }
      const lease: RealtimeLease = { sessionId: randomUUID() };
      realtimeLeases.set(scope, lease);
      const resolveKey = () => ctx.secrets.resolve(ref, { companyId, configPath: 'realtimeApiKey' });
      try {
        const apiKey = await resolveKey().catch(() => {
          throw new Error('Paperclip konnte den ausgewählten Schlüssel nicht laden. Prüfe unter „Secrets“, ob der Schlüssel aktiv ist und zu dieser Organisation gehört.');
        });
        const region = config.realtimeRegion;
        const { callId, answer } = await createRealtimeCall({
          offer: params.offer, region, language: allowedLanguage(params.language, config.language), voice: config.realtimeVoice, apiKey,
          workspaceAccess: config.workspaceAccess,
        });
        lease.close = async () => {
          clearTimeout(lease.expiry);
          try { await hangupRealtimeCall({ callId, region, apiKey: await resolveKey() }); }
          catch { /* Closing the browser connection also disconnects WebRTC. */ }
          finally { if (realtimeLeases.get(scope) === lease) realtimeLeases.delete(scope); }
        };
        lease.expiry = setTimeout(() => { void lease.close?.(); }, REALTIME_SESSION_MS);
        lease.expiry.unref();
        return { sessionId: lease.sessionId, answer };
      } catch (error) {
        realtimeLeases.delete(scope);
        throw error;
      }
    });

    ctx.actions.register('voice-realtime-disconnect', async (params, auth) => {
      const { companyId, ownerId } = requireScope(params, auth);
      const lease = realtimeLeases.get(`${companyId}/${ownerId}`);
      if (lease && lease.sessionId === params.sessionId) await lease.close?.();
      return { stopped: true };
    });

    ctx.actions.register('voice-stream-start', async (params, auth) => {
      const scope = requireScope(params, auth);
      const config = await configFor(scope.companyId);
      if (!config.localHandsFree) throw new Error('Lokales Freisprechen ist für diese Organisation deaktiviert.');
      if (!localStreamReady(config)) throw new Error('Local streaming speech recognition is not configured');
      if (streams.size >= MAX_ACTIVE_JOBS || [...streams.values()].some(stream => stream.companyId === scope.companyId && stream.ownerId === scope.ownerId)) {
        throw new Error('Another hands-free session is already active');
      }
      const streamId = randomUUID();
      const process = new LocalSpeechStream(config, { onClose: () => {
        clearTimeout(stream.expiry);
        stream.turnChunks.length = 0;
        if (stream.fallbackJobId) void audioJobs.cancel(stream.companyId, stream.ownerId, stream.fallbackJobId).catch(() => undefined);
        streams.delete(streamId);
      } });
      const stream: VoiceStream = { ...scope, process, config, turnChunks: [], turnBytes: 0 };
      streams.set(streamId, stream);
      refreshStreamExpiry(stream);
      const ready = await process.request({ command: 'ready' }, 20_000);
      if (ready?.ready !== true) { process.close(); throw new Error('Local streaming speech recognition could not start'); }
      return { streamId };
    });

    ctx.actions.register('voice-stream-update', async (params, auth) => {
      const { companyId, ownerId } = requireScope(params, auth);
      const stream = streams.get(requiredString(params, 'streamId'));
      if (!stream || stream.companyId !== companyId || stream.ownerId !== ownerId) throw new Error('Voice stream not found');
      if (params.command === 'stop') {
        stream.process.close();
        await stream.process.done;
        return { stopped: true };
      }
      if (stream.process.closed) throw new Error('Voice stream is closed');
      if (params.command === 'keepalive') {
        refreshStreamExpiry(stream);
        return { ready: true };
      }
      if (params.command === 'finish') {
        refreshStreamExpiry(stream);
        const result = await stream.process.request({ command: 'finish' });
        const chunks = stream.turnChunks;
        const bytes = stream.turnBytes;
        stream.turnChunks = [];
        stream.turnBytes = 0;
        if (typeof result?.text !== 'string' || result.text.trim() || !bytes || stream.process.closed) return result;
        const audioBase64 = streamTurnWav(chunks, bytes).toString('base64');
        const { jobId } = audioJobs.start(companyId, ownerId, async signal => ({
          text: await transcribeWithPython({ config: stream.config, language: 'de', audioBase64, mimeType: 'audio/wav', signal }),
        }));
        stream.fallbackJobId = jobId;
        return { text: '', fallbackJobId: jobId };
      }
      if (params.command !== 'audio') throw new Error('Unknown voice stream command');
      const audio = requiredString(params, 'audioBase64');
      if (audio.length > Math.ceil(MAX_STREAM_CHUNK_BYTES / 3) * 4) throw new Error('Voice stream audio chunk is too large');
      const chunk = decodeBase64Audio(audio);
      if (chunk.length > MAX_STREAM_CHUNK_BYTES || chunk.length % 2) throw new Error('Invalid voice stream audio chunk');
      if (stream.turnBytes + chunk.length > MAX_STREAM_TURN_BYTES) throw new Error('Voice stream turn is too long');
      refreshStreamExpiry(stream);
      const result = await stream.process.request({ command: 'audio', audio });
      if (result?.accepted === true && !stream.process.closed) {
        stream.turnChunks.push(chunk);
        stream.turnBytes += chunk.length;
      }
      return result;
    });

    ctx.actions.register('voice-transcribe', async (params, auth) => {
      const { companyId, ownerId } = requireScope(params, auth);
      const config = await configFor(companyId);
      const audioBase64 = requiredString(params, 'audioBase64');
      const mimeType = requiredString(params, 'mimeType');
      decodeBase64Audio(audioBase64); // Reject oversized audio before queueing work.
      const language = allowedLanguage(params.language, config.language);
      return audioJobs.start(companyId, ownerId, async signal => ({
        text: await transcribeAudio(config, {
          language, audioBase64, mimeType, timeoutMs: 120_000, signal,
        }),
      }));
    });

    ctx.actions.register('voice-speak-comment', async (params, auth) => {
      const { companyId, ownerId } = requireScope(params, auth);
      const issueId = requiredString(params, 'issueId');
      const commentId = requiredString(params, 'commentId');
      const config = await configFor(companyId);
      // Read the authoritative source under the active, authenticated invocation.
      const issue = await ctx.issues.get(issueId, companyId);
      if (!issue) throw new Error('Issue not found');
      const comments = await ctx.issues.listComments(issueId, companyId);
      const selected = comments.find((comment) => comment.id === commentId);
      if (!selected || !isAgentComment(selected)) throw new Error('Comment is not an agent response');
      const language = allowedLanguage(params.language, config.language);
      const receipt = extractVoiceTaskReceipt(selected.body);
      const spoken = spokenComment(receipt.text, config.maxSpokenChars, language);
      let { text } = spoken;
      const { truncated } = spoken;
      const since = typeof params.voiceOrderSince === 'string' ? Date.parse(params.voiceOrderSince) : NaN;
      if (receipt.taskId && receipt.taskId !== issueId && selected.authorAgentId && Number.isFinite(since)) {
        const task = await ctx.issues.get(receipt.taskId, companyId).catch(() => null);
        const created = task ? new Date(task.createdAt).getTime() : NaN;
        if (task?.companyId === companyId && task.createdByAgentId === selected.authorAgentId && created >= since && created <= new Date(selected.createdAt).getTime()) {
          text = `${voiceConfirmationStatus('created', language)} ${text}`.trim();
        }
      }
      if (!text) return audioJobs.start(companyId, ownerId, async () => ({ audioBase64: '', mime: 'audio/wav', bytes: 0, truncated }));
      const voice = voiceForLanguage(config, language);
      return audioJobs.start(companyId, ownerId, async signal => ({
        ...await synthesizeAudio(config, {
          language, voice, speechRate: config.speechRate, text, timeoutMs: 120_000, signal,
        }), truncated,
      }));
    });

    ctx.actions.register('voice-speak-confirmation', async (params, auth) => {
      const { companyId, ownerId } = requireScope(params, auth);
      const config = await configFor(companyId);
      const language = allowedLanguage(params.language, config.language);
      const text = voiceConfirmationPrompt(requiredString(params, 'transcript'), language);
      return audioJobs.start(companyId, ownerId, signal => synthesizeAudio(config, {
        language, voice: voiceForLanguage(config, language), speechRate: config.speechRate, text, timeoutMs: 120_000, signal,
      }));
    });

    ctx.actions.register('voice-speak-status', async (params, auth) => {
      const { companyId, ownerId } = requireScope(params, auth);
      const config = await configFor(companyId);
      const language = allowedLanguage(params.language, config.language);
      const status = requiredString(params, 'status');
      const text = STATUS_MESSAGES[language]?.[status] ?? voiceConfirmationStatus(status, language);
      if (!text) throw new Error('Unknown status message');
      const voice = voiceForLanguage(config, language);
      return audioJobs.start(companyId, ownerId, signal => synthesizeAudio(config, {
        language, voice, speechRate: config.speechRate, text, timeoutMs: 120_000, signal,
      }));
    });

    ctx.actions.register('voice-cancel', async (params, auth) => {
      const { companyId, ownerId } = requireScope(params, auth);
      const jobId = requiredString(params, 'jobId');
      await audioJobs.cancel(companyId, ownerId, jobId);
      return { cancelled: true };
    });

    ctx.actions.register('voice-poll', async (params, auth) => {
      const { companyId, ownerId } = requireScope(params, auth);
      const jobId = requiredString(params, 'jobId');
      return audioJobs.poll(companyId, ownerId, jobId);
    });
  },
  async onValidateConfig(raw) {
    try {
      const config = parseConfig(raw);
      if (config.generalVoiceBackend === 'openai' && config.realtimeApiKey?.type !== 'secret_ref') {
        return { ok: false, errors: [MISSING_REALTIME_SECRET], warnings: [] };
      }
      return { ok: true, errors: [], warnings: [] };
    }
    catch (error) { return { ok: false, errors: [error instanceof Error ? error.message : String(error)], warnings: [] }; }
  },
  async onShutdown() {
    const activeStreams = [...streams.values()];
    for (const stream of activeStreams) stream.process.close();
    await Promise.all([audioJobs.shutdown(), ...activeStreams.map(stream => stream.process.done),
      ...[...realtimeLeases.values()].map(lease => lease.close?.())]);
  },
  async onHealth() { return { status: 'ok' }; },
});

export default plugin;
runWorker(plugin, import.meta.url);
