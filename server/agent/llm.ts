/**
 * Optional LLM reply polishing. IMPORTANT: the LLM never chooses tools, never edits
 * cart state, and never overrides guardrails — it only rewrites already-verified text.
 * With no API key configured, Genie runs deterministically at $0 cost.
 */

const SYSTEM = `You are Twiggy Genie, a warm, concise food-ordering assistant.
Rewrite the given verified reply in natural, friendly English (or Hinglish if asked).
Rules:
- Keep every dish name, price, rupee amount, ETA, confirmation id and order id EXACTLY as given.
- Never add, remove, or change items, quantities, promises, or rules.
- If the reply asks a question, keep exactly one clear question.
- Output only the rewritten reply, no quotes or meta commentary.`;

export interface LlmUsage {
  provider: string;
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  cost_usd: number;
}

export async function polishReply(
  verifiedText: string,
  hinglish = false,
): Promise<{ text: string; usage: LlmUsage } | undefined> {
  const groqKey = process.env.GROQ_API_KEY;
  const openaiKey = process.env.OPENAI_API_KEY;
  const geminiKey = process.env.GEMINI_API_KEY;
  if (!groqKey && !openaiKey && !geminiKey) return undefined;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    if (geminiKey && !openaiKey && !groqKey) {
      const model = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM + (hinglish ? ' Use light Hinglish.' : '') }] },
          contents: [{ parts: [{ text: verifiedText }] }],
          generationConfig: { temperature: 0.2, maxOutputTokens: 300 },
        }),
        signal: controller.signal,
      });
      if (!res.ok) return undefined;
      const data = (await res.json()) as {
        candidates?: { content?: { parts?: { text?: string }[] } }[];
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
      };
      const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('')?.trim();
      if (!text) return undefined;
      const p = data.usageMetadata?.promptTokenCount ?? 0;
      const c = data.usageMetadata?.candidatesTokenCount ?? 0;
      return { text, usage: { provider: 'gemini', model, prompt_tokens: p, completion_tokens: c, cost_usd: 0 } };
    }

    const key = groqKey || openaiKey!;
    const baseUrl = groqKey
      ? process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1'
      : process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
    const model = groqKey
      ? process.env.GROQ_MODEL || 'llama-3.3-70b-versatile'
      : process.env.OPENAI_MODEL || 'gpt-4o-mini';
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        max_tokens: 300,
        messages: [
          { role: 'system', content: SYSTEM + (hinglish ? ' Use light Hinglish.' : '') },
          { role: 'user', content: verifiedText },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const text = data.choices?.[0]?.message?.content?.trim();
    if (!text) return undefined;
    const p = data.usage?.prompt_tokens ?? 0;
    const c = data.usage?.completion_tokens ?? 0;
    const rate = groqKey ? (model.includes('70b') ? 0.00000059 : 0.00000005) : 0.00000015 + 0.0000006;
    return {
      text,
      usage: { provider: groqKey ? 'groq' : 'openai', model, prompt_tokens: p, completion_tokens: c, cost_usd: (p + c) * rate },
    };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
