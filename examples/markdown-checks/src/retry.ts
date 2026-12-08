export interface RetryOptions {
  /** How many times to try. */
  attempts?: number;
  /** Milliseconds before the first retry; doubles each time. */
  delayMs?: number;
}

export async function retry<T>(fn: () => Promise<T>, o: RetryOptions = {}): Promise<T> {
  const attempts = o.attempts ?? 5;
  let delay = o.delayMs ?? 100;
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= attempts) throw e;
      console.log(`retry ${i} failed, waiting ${delay}ms`);
      await new Promise((r) => setTimeout(r, delay));
      delay *= 2;
    }
  }
}
