// Every limit that protects the Claude budget lives here.
export const LIMITS = {
  // Model used for written explanations, and the most it may write per attempt (thinking included).
  // Chosen from the comparison in comparison/: no factual errors in 40 positions, about $0.011 each.
  // Its longest answer there used 550 tokens, so 1200 leaves room without a large worst case.
  model: 'claude-opus-5-6',
  effort: 'low',
  maxOutputTokens: 1200,
  // One attempt, plus at most one more when the checker rejects the first answer.
  maxAttempts: 2,
  timeoutMs: 25_000,

  // Explanations a person may have written per day and per calendar month (UTC).
  // Answers served from the cache do not count.
  quota: {
    special: { day: 100, month: 1000 },
    paid: { day: 0, month: 0 },
  },
  // Monthly spending ceiling per pool, in millionths of a US dollar.
  // The paid pool stays at zero until subscriptions fund it.
  budgetMicro: { special: 50_000_000, paid: 0 },
  // Send the owner a warning when a pool passes these shares of its ceiling.
  warnAtPercent: [50, 80],

  // Requests per minute, counted whether or not the answer came from the cache.
  rate: { explainPerAccount: 30, explainPerIp: 60, signInPerIp: 10, otherPerIp: 120 },

  maxBodyBytes: 8 * 1024,
  sessionDays: 30,
};

// US dollars per million tokens. A model missing here cannot be used.
export const PRICES = {
  'claude-opus-5-6': { input: 4, output: 20 },
  'claude-opus-5-5': { input: 4, output: 20 },
  'claude-sonnet-5-6': { input: 2, output: 10 },
  'claude-sonnet-5-5': { input: 2, output: 10 },
  'claude-sonnet-5': { input: 2, output: 10 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
};

/** Cost of one response in millionths of a dollar, rounded up. */
export function costMicro(model, inputTokens, outputTokens) {
  const p = PRICES[model];
  if (!p) throw new Error('no price for model');
  return Math.ceil(inputTokens * p.input + outputTokens * p.output);
}
