import OpenAI from 'openai';
import { goClient } from './opencode';
import { systemPrompt, toSources, userMessage, type Source } from './prompt';
import { retrieve } from './retrieval';

// Caps the cost of a single answer. Thinking counts toward it, so it is set well
// above the length of a normal reply.
const MAX_OUTPUT_TOKENS = 6000;

export type ChatEvent =
  | { type: 'sources'; sources: Source[] }
  | { type: 'delta'; text: string }
  | { type: 'done'; truncated: boolean }
  | { type: 'error'; message: string };

const OUT_OF_BUDGET = /usage limit|spend limit|credit balance|quota exceeded/i;

export function describeError(err: unknown): string {
  if (err instanceof OpenAI.APIError && (err.status === 402 || OUT_OF_BUDGET.test(err.message))) {
    return 'TaxGPT has reached its AI usage limit. Please try again later.';
  }
  if (err instanceof OpenAI.AuthenticationError || err instanceof OpenAI.PermissionDeniedError) {
    return "TaxGPT isn't working right now. Try again later.";
  }
  if (err instanceof OpenAI.RateLimitError) {
    return 'TaxGPT is busy right now. Try again in a minute.';
  }
  if (err instanceof OpenAI.APIConnectionError) {
    return "TaxGPT couldn't reach its AI service. Try again.";
  }
  if (err instanceof OpenAI.APIError) {
    return err.status && err.status >= 500
      ? "TaxGPT's AI service is having trouble. Try again shortly."
      : "TaxGPT couldn't answer that. Try rewording your question.";
  }
  return 'Something went wrong. Try again.';
}

/** Retrieves excerpts and streams the answer through `emit`. Never throws. */
export async function streamAnswer(
  env: Env,
  question: string,
  emit: (event: ChatEvent) => Promise<void>,
  signal: AbortSignal,
  onUsage?: (usage: { model: string; input_tokens: number; output_tokens: number }) => void,
): Promise<void> {
  try {
    const excerpts = await retrieve(env, question);
    if (excerpts.length === 0) {
      await emit({ type: 'error', message: 'The search index is empty. The site owner needs to run the ingest step.' });
      return;
    }
    await emit({ type: 'sources', sources: toSources(excerpts) });

    const client = goClient(env.OPENCODE_GO_API_KEY);
    const stream = await client.chat.completions.create(
      {
        model: env.AI_MODEL,
        max_tokens: MAX_OUTPUT_TOKENS,
        reasoning_effort: env.AI_EFFORT,
        stream: true,
        stream_options: { include_usage: true },
        messages: [
          { role: 'system', content: systemPrompt(new Date().toISOString().slice(0, 10)) },
          { role: 'user', content: userMessage(question, excerpts) },
        ],
      },
      { signal },
    );

    let finishReason: string | undefined;
    let answered = false;
    for await (const chunk of stream) {
      if (chunk.usage) {
        onUsage?.({ model: chunk.model, input_tokens: chunk.usage.prompt_tokens, output_tokens: chunk.usage.completion_tokens });
      }
      const choice = chunk.choices[0];
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      if (choice?.delta.content) {
        answered = true;
        await emit({ type: 'delta', text: choice.delta.content });
      }
    }

    if (signal.aborted) return;
    if (!answered || (finishReason !== 'stop' && finishReason !== 'length')) {
      await emit({ type: 'error', message: "TaxGPT couldn't answer that. Try rewording your question." });
      return;
    }
    await emit({ type: 'done', truncated: finishReason === 'length' });
  } catch (err) {
    if (signal.aborted) return; // the visitor closed the page
    console.error('chat failed:', err);
    await emit({ type: 'error', message: describeError(err) }).catch(() => {});
  }
}
