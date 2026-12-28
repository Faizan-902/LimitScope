import { ApiError } from './errors.js';

export function groqEnabled() {
  return Boolean(process.env.GROQ_API_KEY?.trim());
}

export async function explainInference(result) {
  const key = process.env.GROQ_API_KEY?.trim();
  if (!key) throw new ApiError(503, 'AI_DISABLED', 'AI explanations are disabled.');
  const summary = {
    observations: result.observationCount,
    candidates: result.candidateCount,
    bestModels: [...new Set(result.bestCandidates.map(candidate => candidate.model))],
    bestConfigurations: result.bestCandidates.length,
    mismatchesPerBestConfiguration: result.bestCandidates[0].mismatchCount,
  };
  try {
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'openai/gpt-oss-20b',
        reasoning_effort: 'low',
        max_completion_tokens: 800,
        messages: [
          { role: 'system', content: 'Explain this rate-limit simulation fit in under 90 words of plain English. Describe mismatches and ties, distinguishing configurations from model families. A finite trace cannot prove the actual limiter. Never invent parameters, probabilities or a winner. Suggest only a simulated follow-up.' },
          { role: 'user', content: JSON.stringify(summary) },
        ],
      }),
    });
    if (!response.ok) throw new Error();
    const choice = (await response.json()).choices?.[0];
    const text = choice?.message?.content;
    if (choice?.finish_reason !== 'stop' || typeof text !== 'string' || !text.trim()) throw new Error();
    return text.trim();
  } catch {
    throw new ApiError(503, 'AI_UNAVAILABLE', 'AI explanation unavailable. Your inference is unchanged.');
  }
}
