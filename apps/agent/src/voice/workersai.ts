import type { GeminiChatResult } from '@/voice/llm';

export const WORKERS_AI_LLM_MODEL = '@cf/meta/llama-3.2-1b-instruct';
export const WORKERS_AI_LLM_TIMEOUT_MILLISECONDS = 30_000;

type WorkersAiChatMessage = {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: string;
};

/**
 * `Env.AI` is intentionally narrowed to a generic record in
 * `configuration/environment.d.ts`. Text generation actually accepts chat
 * messages and returns either a stream or a `{ response }` object, so this
 * local contract mirrors the binding without widening the shared Env type.
 */
type WorkersAiTextGeneration = {
  run(
    modelName: string,
    inputs: { readonly messages: readonly WorkersAiChatMessage[]; readonly stream: true },
  ): Promise<ReadableStream<Uint8Array>>;
  run(
    modelName: string,
    inputs: { readonly messages: readonly WorkersAiChatMessage[] },
  ): Promise<{ readonly response?: unknown }>;
};

function rejectAfterTimeout(
  timeoutMilliseconds: number,
  message: string,
): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    setTimeout(() => reject(new Error(message)), timeoutMilliseconds);
  });
}

function mapMessageListForWorkersAi(
  messageList: readonly {
    readonly role: string;
    readonly content: string | null;
  }[],
): WorkersAiChatMessage[] {
  const mapped: WorkersAiChatMessage[] = [];
  for (const message of messageList) {
    if (message.role === 'system') {
      mapped.push({ role: 'system', content: message.content ?? '' });
    } else if (message.role === 'user') {
      mapped.push({ role: 'user', content: message.content ?? '' });
    } else if (message.role === 'assistant') {
      mapped.push({ role: 'assistant', content: message.content ?? '' });
    }
    // Skip tool messages: Workers AI 1B doesn't support function calling.
  }
  return mapped;
}

/**
 * Workers AI emits one JSON object per line, optionally prefixed with
 * `data:`. Returning null for anything else keeps partial frames out of the
 * transcript instead of leaking transport noise to the UI.
 */
function readStreamDelta(line: string): string | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  const payload = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed;
  if (payload.length === 0 || payload === '[DONE]') return null;
  try {
    const parsed: unknown = JSON.parse(payload);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'response' in parsed &&
      typeof parsed.response === 'string'
    ) {
      return parsed.response;
    }
  } catch {
    return null;
  }
  return null;
}

export async function chatWithWorkersAi(input: {
  readonly environment: Env;
  readonly messageList: readonly {
    readonly role: string;
    readonly content: string | null;
  }[];
  readonly onTextDelta?: (deltaText: string) => void;
  readonly fetchImplementation?: typeof fetch;
  readonly request_id?: string;
}): Promise<GeminiChatResult> {
  const requestId = input.request_id ?? 'unknown';
  const workersAi = input.environment.AI as unknown as
    | WorkersAiTextGeneration
    | undefined;
  if (workersAi === undefined) {
    throw new Error('Workers AI binding no disponible');
  }

  const messages = mapMessageListForWorkersAi(input.messageList);
  if (messages.length === 0) {
    throw new Error('Workers AI recibio messageList vacio');
  }

  const startTime = Date.now();
  console.log(
    JSON.stringify({
      level: 'debug',
      message: '[worker-debug] workersai_start',
      request_id: requestId,
      model: WORKERS_AI_LLM_MODEL,
      messageCount: messages.length,
    }),
  );

  try {
    if (input.onTextDelta !== undefined) {
      const stream = await Promise.race([
        workersAi.run(WORKERS_AI_LLM_MODEL, { messages, stream: true }),
        rejectAfterTimeout(
          WORKERS_AI_LLM_TIMEOUT_MILLISECONDS,
          'Workers AI LLM tardo demasiado',
        ),
      ]);

      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let fullText = '';
      let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const deltaText = readStreamDelta(line);
          if (deltaText === null) continue;
          fullText += deltaText;
          input.onTextDelta(deltaText);
        }
      }
      const trailingText = readStreamDelta(buffer);
      if (trailingText !== null) {
        fullText += trailingText;
        input.onTextDelta(trailingText);
      }

      console.log(
        JSON.stringify({
          level: 'debug',
          message: '[worker-debug] workersai_end',
          request_id: requestId,
          elapsedMs: Date.now() - startTime,
          model: WORKERS_AI_LLM_MODEL,
          textLength: fullText.length,
        }),
      );
      return { text: fullText.trim(), toolCallList: [] };
    }

    const output = await Promise.race([
      workersAi.run(WORKERS_AI_LLM_MODEL, { messages }),
      rejectAfterTimeout(
        WORKERS_AI_LLM_TIMEOUT_MILLISECONDS,
        'Workers AI LLM tardo demasiado',
      ),
    ]);
    const text = typeof output.response === 'string' ? output.response : '';

    console.log(
      JSON.stringify({
        level: 'debug',
        message: '[worker-debug] workersai_end',
        request_id: requestId,
        elapsedMs: Date.now() - startTime,
        model: WORKERS_AI_LLM_MODEL,
        textLength: text.length,
      }),
    );
    return { text: text.trim(), toolCallList: [] };
  } catch (error) {
    console.error(
      JSON.stringify({
        level: 'error',
        message: 'WorkersAI_LLM_error',
        request_id: requestId,
        elapsedMs: Date.now() - startTime,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    throw error;
  }
}
