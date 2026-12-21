// Zero-dependency OpenAI Responses API -> Aegis local daemon (Gemini native v1beta) bridge.
// Strictly binds to 127.0.0.1. Sends ONLY the localhost placeholder `aegis-work-local` to Aegis daemon.
// Never accepts, stores, or logs prompts, API keys, tokens, or raw response text.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_THOUGHT_SIGS = 512;
const DEFAULT_FALLBACK_MODELS = ['gemini-3.5-flash-lite'];

function defaultLog(obj) {
  process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...obj })}\n`);
}

function loadAllowedModels({ allowedModels, modelsFile, defaultModel }) {
  const out = new Set();
  if (Array.isArray(allowedModels)) {
    for (const m of allowedModels) {
      if (typeof m === 'string' && m.trim()) out.add(m.trim());
    }
  }
  if (modelsFile && fs.existsSync(modelsFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(modelsFile, 'utf8'));
      const list = Array.isArray(parsed?.models)
        ? parsed.models
        : Array.isArray(parsed?.data)
          ? parsed.data
          : [];
      for (const item of list) {
        const slug = typeof item === 'string' ? item : item?.slug || item?.id;
        if (typeof slug === 'string' && slug.trim()) out.add(slug.trim());
      }
    } catch {
      // Keep fallback below if models file is temporarily unreadable.
    }
  }
  if (out.size === 0) {
    if (defaultModel) out.add(defaultModel);
    else for (const m of DEFAULT_FALLBACK_MODELS) out.add(m);
  }
  return out;
}

function readJsonBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        reject(new Error('body_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
      if (buf.length === 0) return resolve({ json: {}, bytes: 0 });
      try {
        resolve({ json: JSON.parse(buf.toString('utf8')), bytes: buf.length });
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function writeJson(res, status, body) {
  const buf = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(buf.byteLength),
  });
  res.end(buf);
}

function writeSse(res, eventName, dataObj) {
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(dataObj)}\n\n`);
}

function sanitizeSchemaForGemini(schema) {
  if (!schema || typeof schema !== 'object') return { type: 'OBJECT', properties: {} };
  if (Array.isArray(schema)) return schema.map(sanitizeSchemaForGemini);

  let rawType = schema.type;
  let nullable = false;
  if (Array.isArray(rawType)) {
    nullable = rawType.includes('null');
    rawType = rawType.find((t) => t !== 'null') || 'string';
  }
  if (!rawType && Array.isArray(schema.anyOf)) {
    const nonNull = schema.anyOf.find((s) => s && s.type !== 'null');
    nullable = schema.anyOf.some((s) => s && s.type === 'null');
    if (nonNull) {
      return sanitizeSchemaForGemini({
        ...nonNull,
        description: schema.description || nonNull.description,
        ...(nullable ? { nullable: true } : {}),
      });
    }
  }
  if (!rawType && Array.isArray(schema.oneOf)) {
    const nonNull = schema.oneOf.find((s) => s && s.type !== 'null');
    nullable = schema.oneOf.some((s) => s && s.type === 'null');
    if (nonNull) {
      return sanitizeSchemaForGemini({
        ...nonNull,
        description: schema.description || nonNull.description,
        ...(nullable ? { nullable: true } : {}),
      });
    }
  }

  const out = {};
  const typeMap = {
    object: 'OBJECT',
    string: 'STRING',
    number: 'NUMBER',
    integer: 'INTEGER',
    boolean: 'BOOLEAN',
    array: 'ARRAY',
  };
  if (typeof rawType === 'string' && typeMap[rawType.toLowerCase()]) {
    out.type = typeMap[rawType.toLowerCase()];
  } else if (schema.properties) {
    out.type = 'OBJECT';
  } else if (schema.items) {
    out.type = 'ARRAY';
  } else {
    out.type = 'STRING';
  }

  if (typeof schema.description === 'string') out.description = schema.description;
  if (nullable || schema.nullable === true) out.nullable = true;
  if (Array.isArray(schema.enum) && out.type === 'STRING') {
    out.enum = schema.enum.map((v) => String(v));
  }
  if (out.type === 'OBJECT') {
    const props = {};
    if (schema.properties && typeof schema.properties === 'object') {
      for (const [k, v] of Object.entries(schema.properties)) {
        props[k] = sanitizeSchemaForGemini(v);
      }
    }
    out.properties = props;
    if (Array.isArray(schema.required)) {
      const req = schema.required.filter((k) => typeof k === 'string' && k in props);
      if (req.length > 0) out.required = req;
    }
  }
  if (out.type === 'ARRAY') {
    out.items = schema.items ? sanitizeSchemaForGemini(schema.items) : { type: 'STRING' };
  }
  return out;
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.text === 'string') parts.push(item.text);
  }
  return parts.join('\n');
}

function parseJsonSafe(raw) {
  if (typeof raw === 'object' && raw !== null) return raw;
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : { value: parsed };
  } catch {
    return { raw };
  }
}

function pushContent(contents, role, parts) {
  if (!parts || parts.length === 0) return;
  const last = contents[contents.length - 1];
  if (last && last.role === role) {
    last.parts.push(...parts);
  } else {
    contents.push({ role, parts: [...parts] });
  }
}

function rememberThoughtSig(store, callId, sig) {
  if (!callId || !sig) return;
  if (store.has(callId)) store.delete(callId);
  store.set(callId, sig);
  while (store.size > MAX_THOUGHT_SIGS) {
    const oldest = store.keys().next().value;
    store.delete(oldest);
  }
}

export function mapResponsesToGemini(reqBody, thoughtSigByCallId = new Map()) {
  const contents = [];
  const systemTexts = [];
  const callNameById = new Map();

  if (typeof reqBody.instructions === 'string' && reqBody.instructions.trim()) {
    systemTexts.push(reqBody.instructions.trim());
  }

  const input = reqBody.input;
  if (typeof input === 'string') {
    pushContent(contents, 'user', [{ text: input }]);
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'function_call') {
        const callId = item.call_id || item.id || '';
        const name = String(item.name || 'tool');
        if (callId) callNameById.set(callId, name);
        const part = {
          functionCall: {
            name,
            args: parseJsonSafe(item.arguments),
          },
        };
        const sig = thoughtSigByCallId.get(callId);
        if (sig) part.thoughtSignature = sig;
        pushContent(contents, 'model', [part]);
        continue;
      }
      if (item.type === 'function_call_output') {
        const callId = item.call_id || '';
        const name = callNameById.get(callId) || item.name || 'tool';
        const outputStr =
          typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '');
        pushContent(contents, 'user', [
          {
            functionResponse: {
              name,
              response: { result: outputStr },
            },
          },
        ]);
        continue;
      }
      if (item.type === 'reasoning') continue;

      const role = item.role;
      const text = extractTextFromContent(item.content);
      if (!text) continue;
      if (role === 'system' || role === 'developer') {
        systemTexts.push(text);
      } else if (role === 'assistant') {
        pushContent(contents, 'model', [{ text }]);
      } else {
        pushContent(contents, 'user', [{ text }]);
      }
    }
  }

  if (contents.length === 0) {
    pushContent(contents, 'user', [{ text: 'Hello' }]);
  }

  const tools = [];
  const skippedTools = [];
  if (Array.isArray(reqBody.tools)) {
    const declarations = [];
    for (const t of reqBody.tools) {
      if (!t || typeof t !== 'object') continue;
      if (t.type === 'function' && t.name) {
        declarations.push({
          name: String(t.name).slice(0, 64),
          description: String(t.description || '').slice(0, 1024),
          parameters: sanitizeSchemaForGemini(t.parameters),
        });
      } else if (t.type === 'custom' && t.name) {
        declarations.push({
          name: String(t.name).slice(0, 64),
          description: String(t.description || 'Custom text input tool').slice(0, 1024),
          parameters: {
            type: 'OBJECT',
            properties: { input: { type: 'STRING', description: 'Raw tool input' } },
            required: ['input'],
          },
        });
      } else {
        skippedTools.push(String(t.type || 'unknown'));
      }
    }
    if (declarations.length > 0) {
      tools.push({ functionDeclarations: declarations });
    }
  }

  const generationConfig = {};
  if (typeof reqBody.max_output_tokens === 'number' && Number.isFinite(reqBody.max_output_tokens)) {
    generationConfig.maxOutputTokens = Math.max(1, Math.trunc(reqBody.max_output_tokens));
  }
  if (typeof reqBody.temperature === 'number' && Number.isFinite(reqBody.temperature)) {
    generationConfig.temperature = reqBody.temperature;
  }

  const payload = { contents };
  if (systemTexts.length > 0) {
    payload.systemInstruction = { parts: [{ text: systemTexts.join('\n\n') }] };
  }
  if (tools.length > 0) {
    payload.tools = tools;
  }
  if (Object.keys(generationConfig).length > 0) {
    payload.generationConfig = generationConfig;
  }

  return { payload, skippedTools, toolCount: tools[0]?.functionDeclarations?.length || 0 };
}

export async function startResponsesBridge({
  port = 4399,
  daemonPort = 4318,
  defaultModel = 'gemini-3.5-flash-lite',
  modelsFile = null,
  allowedModels = null,
  clientLabel = 'codex-desktop',
  onLog = defaultLog,
} = {}) {
  const aegisBase = `http://127.0.0.1:${daemonPort}`;
  const thoughtSigByCallId = new Map();

  const getAllowedModels = () => loadAllowedModels({ allowedModels, modelsFile, defaultModel });

  const server = http.createServer(async (req, res) => {
    const reqId = crypto.randomUUID().slice(0, 8);
    const method = (req.method || 'GET').toUpperCase();
    const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    const pathname = parsedUrl.pathname;

    if (pathname === '/health' && method === 'GET') {
      const models = Array.from(getAllowedModels());
      const resolvedDefault = models.includes(defaultModel) ? defaultModel : models[0];
      return writeJson(res, 200, {
        ok: true,
        bridge: 'aegis-responses-bridge',
        bind: '127.0.0.1',
        port,
        aegisBase,
        defaultModel: resolvedDefault,
        models,
      });
    }

    if ((pathname === '/v1/models' || pathname === '/models') && method === 'GET') {
      const created = Math.floor(Date.now() / 1000);
      const data = Array.from(getAllowedModels()).map((id) => ({
        id,
        object: 'model',
        created,
        owned_by: 'aegis-gemini',
      }));
      onLog({ reqId, method, pathname, status: 200, modelCount: data.length });
      return writeJson(res, 200, { object: 'list', data });
    }

    if ((pathname === '/v1/responses' || pathname === '/responses') && method === 'POST') {
      let bodyObj;
      let bytes;
      try {
        const r = await readJsonBody(req);
        bodyObj = r.json;
        bytes = r.bytes;
      } catch (err) {
        const msg = err?.message === 'body_too_large' ? 'Request body too large' : 'Invalid JSON body';
        const code = err?.message === 'body_too_large' ? 413 : 400;
        onLog({ reqId, method, pathname, status: code, error: msg });
        return writeJson(res, code, { error: { message: msg, type: 'invalid_request_error' } });
      }

      const allowed = getAllowedModels();
      const requestedModel =
        typeof bodyObj.model === 'string' && bodyObj.model.trim()
          ? bodyObj.model.trim()
          : defaultModel;
      // Strict model honesty: reject unsupported models instead of silently substituting another model.
      if (!allowed.has(requestedModel)) {
        const supported = Array.from(allowed);
        onLog({ reqId, method, pathname, status: 400, error: 'unsupported_model', requestedModel });
        return writeJson(res, 400, {
          error: {
            message: `Model "${requestedModel}" is not in the Aegis-verified catalog. Supported: ${supported.join(', ')}`,
            type: 'invalid_request_error',
            code: 'unsupported_model',
          },
        });
      }

      const model = requestedModel;
      const wantStream = bodyObj.stream !== false;
      const { payload, skippedTools, toolCount } = mapResponsesToGemini(bodyObj, thoughtSigByCallId);
      const geminiBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');

      onLog({
        reqId,
        method,
        pathname,
        model,
        stream: wantStream,
        inBytes: bytes,
        geminiBytes,
        toolCount,
        skippedToolCount: skippedTools.length,
      });

      const upstreamUrl = `${aegisBase}/zone/work/gemini/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
      let upstreamRes;
      try {
        upstreamRes = await fetch(upstreamUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': 'aegis-work-local',
            'x-aegis-client': clientLabel,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(60_000),
        });
      } catch {
        onLog({ reqId, stage: 'upstream_fetch_err', status: 502 });
        return writeJson(res, 502, {
          error: { message: 'Aegis daemon unreachable', type: 'server_error', code: 'daemon_unreachable' },
        });
      }

      const aegisRequestId = upstreamRes.headers.get('x-request-id') || '';
      if (!upstreamRes.ok) {
        // Discard upstream error body to guarantee zero accidental secret/prompt echo.
        try {
          await upstreamRes.text();
        } catch {
          // Ignore body drain errors.
        }
        onLog({ reqId, stage: 'upstream_err', status: upstreamRes.status, aegisRequestId });
        return writeJson(res, upstreamRes.status, {
          error: {
            message: `Aegis returned HTTP ${upstreamRes.status} (request_id: ${aegisRequestId || 'unknown'})`,
            type: upstreamRes.status === 429 ? 'rate_limit_error' : 'api_error',
            code: `aegis_${upstreamRes.status}`,
          },
        });
      }

      const responseId = `resp_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
      const createdAt = Math.floor(Date.now() / 1000);
      let seq = 0;
      const nextSeq = () => seq++;

      if (wantStream) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          'x-aegis-request-id': aegisRequestId,
        });
        writeSse(res, 'response.created', {
          type: 'response.created',
          sequence_number: nextSeq(),
          response: { id: responseId, object: 'response', created_at: createdAt, status: 'in_progress', model, output: [] },
        });
        writeSse(res, 'response.in_progress', {
          type: 'response.in_progress',
          sequence_number: nextSeq(),
          response: { id: responseId, object: 'response', created_at: createdAt, status: 'in_progress', model, output: [] },
        });
      }

      let messageItemId = null;
      let messageOutputIndex = -1;
      let fullText = '';
      const outputItems = [];
      const pendingFunctionCalls = [];
      let usage = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
      let lastThoughtSig = null;

      const ensureMessageStarted = () => {
        if (messageItemId) return;
        messageItemId = `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
        messageOutputIndex = outputItems.length;
        const itemStub = {
          id: messageItemId,
          type: 'message',
          status: 'in_progress',
          role: 'assistant',
          content: [],
        };
        outputItems.push(itemStub);
        if (wantStream) {
          writeSse(res, 'response.output_item.added', {
            type: 'response.output_item.added',
            sequence_number: nextSeq(),
            output_index: messageOutputIndex,
            item: itemStub,
          });
          writeSse(res, 'response.content_part.added', {
            type: 'response.content_part.added',
            sequence_number: nextSeq(),
            item_id: messageItemId,
            output_index: messageOutputIndex,
            content_index: 0,
            part: { type: 'output_text', text: '', annotations: [] },
          });
        }
      };

      const reader = upstreamRes.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let nlIdx;
          while ((nlIdx = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nlIdx).trim();
            buf = buf.slice(nlIdx + 1);
            if (!line.startsWith('data:')) continue;
            const jsonStr = line.slice(5).trim();
            if (!jsonStr || jsonStr === '[DONE]') continue;
            let chunk;
            try {
              chunk = JSON.parse(jsonStr);
            } catch {
              continue;
            }
            if (chunk.usageMetadata) {
              const u = chunk.usageMetadata;
              usage = {
                input_tokens: u.promptTokenCount || 0,
                output_tokens: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0),
                total_tokens: u.totalTokenCount || 0,
              };
            }
            const parts = chunk.candidates?.[0]?.content?.parts || [];
            for (const part of parts) {
              if (part.thoughtSignature) {
                lastThoughtSig = part.thoughtSignature;
              }
              if (part.thought === true) continue;
              if (typeof part.text === 'string' && part.text.length > 0) {
                ensureMessageStarted();
                fullText += part.text;
                if (wantStream) {
                  writeSse(res, 'response.output_text.delta', {
                    type: 'response.output_text.delta',
                    sequence_number: nextSeq(),
                    item_id: messageItemId,
                    output_index: messageOutputIndex,
                    content_index: 0,
                    delta: part.text,
                  });
                }
              }
              if (part.functionCall && part.functionCall.name) {
                const callId = `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
                const fcItemId = `fc_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
                const sig = part.thoughtSignature || lastThoughtSig;
                rememberThoughtSig(thoughtSigByCallId, callId, sig);
                pendingFunctionCalls.push({
                  id: fcItemId,
                  call_id: callId,
                  name: part.functionCall.name,
                  arguments: JSON.stringify(part.functionCall.args ?? {}),
                });
              }
            }
          }
        }
      } catch {
        onLog({ reqId, stage: 'stream_read_err' });
      }

      if (messageItemId) {
        const doneItem = {
          id: messageItemId,
          type: 'message',
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: fullText, annotations: [] }],
        };
        outputItems[messageOutputIndex] = doneItem;
        if (wantStream) {
          writeSse(res, 'response.output_text.done', {
            type: 'response.output_text.done',
            sequence_number: nextSeq(),
            item_id: messageItemId,
            output_index: messageOutputIndex,
            content_index: 0,
            text: fullText,
          });
          writeSse(res, 'response.content_part.done', {
            type: 'response.content_part.done',
            sequence_number: nextSeq(),
            item_id: messageItemId,
            output_index: messageOutputIndex,
            content_index: 0,
            part: { type: 'output_text', text: fullText, annotations: [] },
          });
          writeSse(res, 'response.output_item.done', {
            type: 'response.output_item.done',
            sequence_number: nextSeq(),
            output_index: messageOutputIndex,
            item: doneItem,
          });
        }
      }

      for (const fc of pendingFunctionCalls) {
        const idx = outputItems.length;
        const added = {
          id: fc.id,
          type: 'function_call',
          status: 'in_progress',
          call_id: fc.call_id,
          name: fc.name,
          arguments: '',
        };
        const done = {
          id: fc.id,
          type: 'function_call',
          status: 'completed',
          call_id: fc.call_id,
          name: fc.name,
          arguments: fc.arguments,
        };
        outputItems.push(done);
        if (wantStream) {
          writeSse(res, 'response.output_item.added', {
            type: 'response.output_item.added',
            sequence_number: nextSeq(),
            output_index: idx,
            item: added,
          });
          writeSse(res, 'response.function_call_arguments.delta', {
            type: 'response.function_call_arguments.delta',
            sequence_number: nextSeq(),
            item_id: fc.id,
            output_index: idx,
            delta: fc.arguments,
          });
          writeSse(res, 'response.function_call_arguments.done', {
            type: 'response.function_call_arguments.done',
            sequence_number: nextSeq(),
            item_id: fc.id,
            output_index: idx,
            arguments: fc.arguments,
          });
          writeSse(res, 'response.output_item.done', {
            type: 'response.output_item.done',
            sequence_number: nextSeq(),
            output_index: idx,
            item: done,
          });
        }
      }

      const finalResponse = {
        id: responseId,
        object: 'response',
        created_at: createdAt,
        status: 'completed',
        model,
        output: outputItems,
        usage,
      };

      onLog({
        reqId,
        stage: 'completed',
        status: 200,
        aegisRequestId,
        model,
        textChars: fullText.length,
        functionCallCount: pendingFunctionCalls.length,
        usage,
      });

      if (wantStream) {
        writeSse(res, 'response.completed', {
          type: 'response.completed',
          sequence_number: nextSeq(),
          response: finalResponse,
        });
        res.end();
      } else {
        writeJson(res, 200, finalResponse);
      }
      return;
    }

    onLog({ reqId, method, pathname, status: 404 });
    writeJson(res, 404, { error: { message: `Unhandled endpoint: ${method} ${pathname}`, type: 'not_found' } });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  onLog({
    event: 'bridge.started',
    listen: `http://127.0.0.1:${actualPort}`,
    aegisBase,
    defaultModel,
    modelsCount: getAllowedModels().size,
  });

  return {
    port: actualPort,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}
