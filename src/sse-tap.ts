import type { NormalizedUsage } from './cost';
import type { Provider } from './safe-logger';

const nonNegInt = (v: unknown): number => {
  const n = typeof v === 'number' ? v : 0;
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
};

export interface SseUsageTapResult {
  stream: ReadableStream<Uint8Array>;
  getUsage(): NormalizedUsage;
  getModel(): string | undefined;
  getTtftMs(): number | undefined;
}

/**
 * Zero-copy SSE usage tap backed by ReadableStream reader wrapper.
 * Swallows downstream cancel / upstream abort errors cleanly so workerd
 * never logs raw incoming URLs (such as Gemini ?key=) on aborted sockets.
 */
export function createSseUsageTap(
  provider: Provider,
  startedAtMs: number,
  upstreamBody: ReadableStream<Uint8Array>,
  onFinalize: (snapshot: {
    usage: NormalizedUsage;
    model?: string;
    ttftMs?: number;
    aborted: boolean;
  }) => void,
): SseUsageTapResult {
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let lineBuffer = '';
  let detectedModel: string | undefined;
  let ttftMs: number | undefined;
  let finalized = false;

  const usage: NormalizedUsage = {
    inputUncachedTokens: 0,
    cacheReadTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  };

  const finalize = (aborted: boolean) => {
    if (finalized) return;
    finalized = true;
    onFinalize({ usage: { ...usage }, model: detectedModel, ttftMs, aborted });
  };

  const handleAnthropicUsage = (u: Record<string, unknown>, isStart: boolean) => {
    if (isStart) {
      usage.inputUncachedTokens = Math.max(usage.inputUncachedTokens, nonNegInt(u.input_tokens));
      usage.cacheReadTokens = Math.max(
        usage.cacheReadTokens,
        nonNegInt(u.cache_read_input_tokens),
      );

      const creationTotal = nonNegInt(u.cache_creation_input_tokens);
      const creationDetail =
        u.cache_creation && typeof u.cache_creation === 'object'
          ? (u.cache_creation as Record<string, unknown>)
          : undefined;
      if (creationDetail) {
        const w5 = nonNegInt(creationDetail.ephemeral_5m_input_tokens);
        const w1h = nonNegInt(creationDetail.ephemeral_1h_input_tokens);
        if (w5 + w1h > 0) {
          usage.cacheWrite5mTokens = Math.max(usage.cacheWrite5mTokens, w5);
          usage.cacheWrite1hTokens = Math.max(usage.cacheWrite1hTokens, w1h);
        } else if (creationTotal > 0) {
          usage.cacheWrite5mTokens = Math.max(usage.cacheWrite5mTokens, creationTotal);
        }
      } else if (creationTotal > 0) {
        usage.cacheWrite5mTokens = Math.max(usage.cacheWrite5mTokens, creationTotal);
      }
    }

    if (u.output_tokens !== undefined) {
      usage.outputTokens = Math.max(usage.outputTokens, nonNegInt(u.output_tokens));
    }
  };

  const handleOpenAiUsage = (u: Record<string, unknown>) => {
    const promptTotal = nonNegInt(u.input_tokens ?? u.prompt_tokens);
    const inDetails =
      (u.input_tokens_details ?? u.prompt_tokens_details) as Record<string, unknown> | undefined;
    const cached = inDetails ? nonNegInt(inDetails.cached_tokens) : 0;
    const completionTotal = nonNegInt(u.output_tokens ?? u.completion_tokens);
    const outDetails =
      (u.output_tokens_details ?? u.completion_tokens_details) as
        | Record<string, unknown>
        | undefined;
    const reasoning = outDetails ? nonNegInt(outDetails.reasoning_tokens) : 0;

    if (promptTotal > 0 || cached > 0) {
      usage.cacheReadTokens = Math.max(usage.cacheReadTokens, cached);
      usage.inputUncachedTokens = Math.max(usage.inputUncachedTokens, Math.max(0, promptTotal - cached));
    }
    if (completionTotal > 0 || reasoning > 0) {
      usage.reasoningTokens = Math.max(usage.reasoningTokens, reasoning);
      usage.outputTokens = Math.max(usage.outputTokens, Math.max(0, completionTotal - reasoning));
    }
  };

  const handleGeminiUsage = (u: Record<string, unknown>) => {
    const promptTotal = nonNegInt(u.promptTokenCount);
    const cached = nonNegInt(u.cachedContentTokenCount);
    const candidates = nonNegInt(u.candidatesTokenCount);
    const thoughts = nonNegInt(u.thoughtsTokenCount);
    if (promptTotal > 0 || cached > 0) {
      usage.cacheReadTokens = Math.max(usage.cacheReadTokens, cached);
      usage.inputUncachedTokens = Math.max(usage.inputUncachedTokens, Math.max(0, promptTotal - cached));
    }
    // In Gemini usageMetadata, candidatesTokenCount excludes thoughtsTokenCount.
    if (candidates > 0) usage.outputTokens = Math.max(usage.outputTokens, candidates);
    if (thoughts > 0) usage.reasoningTokens = Math.max(usage.reasoningTokens, thoughts);
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      return;
    }

    if (provider === 'anthropic') {
      const type = parsed.type;
      if (type === 'message_start' && parsed.message && typeof parsed.message === 'object') {
        const msg = parsed.message as Record<string, unknown>;
        if (typeof msg.model === 'string') detectedModel = msg.model;
        if (msg.usage && typeof msg.usage === 'object') {
          handleAnthropicUsage(msg.usage as Record<string, unknown>, true);
        }
      } else if (type === 'message_delta' && parsed.usage && typeof parsed.usage === 'object') {
        handleAnthropicUsage(parsed.usage as Record<string, unknown>, false);
      }
      return;
    }

    if (provider === 'openai') {
      if (typeof parsed.model === 'string') detectedModel = parsed.model;
      if (parsed.type === 'response.completed' && parsed.response && typeof parsed.response === 'object') {
        const resp = parsed.response as Record<string, unknown>;
        if (typeof resp.model === 'string') detectedModel = resp.model;
        if (resp.usage && typeof resp.usage === 'object') {
          handleOpenAiUsage(resp.usage as Record<string, unknown>);
        }
        return;
      }
      if (parsed.usage && typeof parsed.usage === 'object') {
        handleOpenAiUsage(parsed.usage as Record<string, unknown>);
      }
      return;
    }

    if (provider === 'gemini') {
      if (typeof parsed.modelVersion === 'string') detectedModel = parsed.modelVersion;
      if (parsed.usageMetadata && typeof parsed.usageMetadata === 'object') {
        handleGeminiUsage(parsed.usageMetadata as Record<string, unknown>);
      }
    }
  };

  const reader = upstreamBody.getReader();

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await reader.read();
      } catch {
        finalize(true);
        try {
          await reader.cancel();
        } catch {
          // Ignore upstream abort cleanup error.
        }
        try {
          controller.close();
        } catch {
          // Controller may already be closed/errored on client abort.
        }
        return;
      }

      if (result.done) {
        lineBuffer += decoder.decode();
        if (lineBuffer) {
          processLine(lineBuffer);
          lineBuffer = '';
        }
        finalize(false);
        try {
          controller.close();
        } catch {
          // Ignore close error if client disconnected at EOF.
        }
        return;
      }

      const chunk = result.value;
      if (ttftMs === undefined && chunk.byteLength > 0) {
        ttftMs = Date.now() - startedAtMs;
      }
      // Forward raw chunk untouched for exact byte fidelity.
      try {
        controller.enqueue(chunk);
      } catch {
        finalize(true);
        try {
          await reader.cancel();
        } catch {
          // Ignore upstream cancel error.
        }
        return;
      }

      const text = decoder.decode(chunk, { stream: true });
      if (!text) return;
      lineBuffer += text;

      let nl = lineBuffer.indexOf('\n');
      while (nl !== -1) {
        const line = lineBuffer.slice(0, nl);
        lineBuffer = lineBuffer.slice(nl + 1);
        processLine(line);
        nl = lineBuffer.indexOf('\n');
      }
      // Prevent unbounded memory growth if an upstream sends an enormous non-newline line.
      if (lineBuffer.length > 65_536) {
        lineBuffer = '';
      }
    },
    async cancel() {
      finalize(true);
      try {
        await reader.cancel();
      } catch {
        // Swallow upstream cancel error so workerd does not emit raw request URLs.
      }
    },
  });

  return {
    stream,
    getUsage: () => ({ ...usage }),
    getModel: () => detectedModel,
    getTtftMs: () => ttftMs,
  };
}
