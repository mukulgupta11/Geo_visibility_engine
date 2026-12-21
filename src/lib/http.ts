export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface FetchRetryOptions {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  retryStatuses?: number[];
}

export async function fetchWithRetry(
  url: string,
  opts: FetchRetryOptions = {}
): Promise<{ response: Response; retries: number }> {
  const {
    method = "GET",
    headers = {},
    body,
    timeoutMs = 20000,
    maxRetries = 3,
    baseDelayMs = 1000,
    retryStatuses = [],
  } = opts;

  let retries = 0;
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        method,
        headers,
        body,
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (response.status === 429 || response.status >= 500 || retryStatuses.includes(response.status)) {
        if (attempt < maxRetries) {
          retries++;
          const retryAfter = Number(response.headers.get("retry-after"));
          const delay = Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter * 1000
            : baseDelayMs * Math.pow(2, attempt);
          await sleep(Math.min(delay, 30000));
          continue;
        }
      }

      return { response, retries };
    } catch (err) {
      clearTimeout(timer);
      lastError = err;
      if (attempt < maxRetries) {
        retries++;
        await sleep(baseDelayMs * Math.pow(2, attempt));
        continue;
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error(`Failed to fetch ${url}`);
}
