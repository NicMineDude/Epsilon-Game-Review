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
    // For a subscriber, "month" is their billing period, not the calendar month.
    paid: { day: 30, month: 70 },
  },
  // The paid plan. Each paid invoice funds this much Claude spending for the paid pool,
  // in millionths of a US dollar. The paid pool can never spend more than invoices have funded.
  plan: { priceLabel: '2.99 CAD a month', fundedMicroPerPayment: 1_000_000, country: 'CA' },
  // Monthly spending ceiling for the special pool, in millionths of a US dollar.
  // The paid pool has no fixed ceiling here: it is limited by paid invoices (see plan above).
  budgetMicro: { special: 50_000_000, paid: 0 },
  // Send the owner a warning when a pool passes these shares of its ceiling.
  warnAtPercent: [50, 80],

  // Requests per minute, counted whether or not the answer came from the cache.
  rate: { explainPerAccount: 30, explainPerIp: 60, signInPerIp: 10, otherPerIp: 120, billingPerIp: 10 },

  maxBodyBytes: 8 * 1024,
  sessionDays: 30,
};

// US dollars per million tokens. A model missing here is charged at the dearest price below.
export const PRICES = {
  'claude-opus-5-6': { input: 4, output: 20 },
  'claude-opus-5-5': { input: 4, output: 20 },
  // Not chosen here, but a declined request can be re-run on an older model by the API's fallback.
  'claude-opus-5': { input: 5, output: 25 },
  'claude-opus-4-8': { input: 5, output: 25 },
  'claude-sonnet-5-6': { input: 2, output: 10 },
  'claude-sonnet-5-5': { input: 2, output: 10 },
  'claude-sonnet-5': { input: 2, output: 10 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
};

/** The dearest prices in the table: used to reserve, and to price a model that is not listed. */
export const DEAREST = {
  input: Math.max(...Object.values(PRICES).map(p => p.input)),
  output: Math.max(...Object.values(PRICES).map(p => p.output)),
};

/** Cost of one response in millionths of a dollar, rounded up. */
export function costMicro(model, inputTokens, outputTokens) {
  const p = Object.hasOwn(PRICES, model) ? PRICES[model] : DEAREST;
  return Math.ceil(inputTokens * p.input + outputTokens * p.output);
}
