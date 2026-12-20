import OpenAI from 'openai';

export function goClient(apiKey: string, maxRetries = 2) {
  return new OpenAI({
    apiKey,
    baseURL: 'https://opencode.ai/inference/go/openai/v1',
    defaultHeaders: { 'User-Agent': 'TaxGPT/2.0', 'x-opencode-session': crypto.randomUUID() },
    maxRetries,
  });
}
