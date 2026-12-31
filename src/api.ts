import {
  BASE_RETRY_DELAY_MS,
  BASE_URL,
  MAX_RETRY_DELAY_MS,
  REQUEST_TIMEOUT_MS,
  STREAM_IDLE_TIMEOUT_MAX_MS,
  STREAM_IDLE_TIMEOUT_MIN_MS,
  STREAM_IDLE_TIMEOUT_MS,
} from "./constants";
import { abortReasonOf, isAbortError, isTimeoutError, TIMEOUT_ERROR_NAME, toError } from "./errors";
import { debugLog } from "./output-channel";
import {
  NvidiaModelListResponse,
  NvidiaModelSummary,
  NvidiaNimChatRequest,
  NvidiaNimStreamResponse,
} from "./types";

/**
 * Determine whether an HTTP status code is safe to retry.
 * Retries on 429 (rate limit), 502, 503, 504 (server errors).
 * Never retries on 400, 401, 403, 404, 422 (client errors).
 */
function isRetryableHttpError(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

/**
 * Read Retry-After header value (seconds or HTTP-date) if present.
 */
function getRetryAfterMs(response: Response): number | undefined {
  const raw = response.headers.get("retry-after");
  if (!raw) return undefined;

  const seconds = Number.parseInt(raw, 10);
  if (Number.isFinite(seconds) && seconds > 0) {
    return seconds * 1000;
  }

  const dateValue = Date.parse(raw);
  if (Number.isFinite(dateValue)) {
    const deltaMs = dateValue - Date.now();
    return deltaMs > 0 ? deltaMs : undefined;
  }

  return undefined;
}

/**
 * Calculate delay with exponential backoff and full jitter.
 * This prevents thundering herd when multiple clients retry simultaneously.
 */
function calculateRetryDelay(attempt: number, retryAfter?: number): number {
  if (retryAfter !== undefined && retryAfter > 0) {
    // Add jitter to server-provided retry-after (±25%)
    const jitter = retryAfter * 0.25 * (Math.random() * 2 - 1);
    return Math.min(Math.max(Math.round(retryAfter + jitter), 0), MAX_RETRY_DELAY_MS);
  }

  const exponentialDelay = BASE_RETRY_DELAY_MS * Math.pow(2, attempt);
  const cappedDelay = Math.min(exponentialDelay, MAX_RETRY_DELAY_MS);
  // Full jitter: random delay between 0 and cappedDelay
  return Math.round(Math.random() * cappedDelay);
}

function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    // Already cancelled: reject without scheduling a timer that would only be cleared again.
    // `signal.reason` may be undefined (abort() with no argument), so the rejection is built to
    // keep a named AbortError either way — callers branch on the name to tell cancellation from
    // failure.
    if (signal?.aborted) {
      reject(abortReasonOf(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(id);
      reject(abortReasonOf(signal));
    };
    const id = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Release a retryable response that will not be returned to the caller.
 *
 * A `Response` whose body is never read or cancelled keeps its underlying
 * connection occupied until the body is garbage-collected or times out.
 * Retrying without releasing the previous response can therefore stall the
 * retry behind the very 429/503 response it is trying to recover from, and
 * repeated retries can exhaust the connection pool. Cancelling is
 * best-effort: a body that is already consumed, locked, or absent (as in
 * some test doubles) must never turn a retryable failure into a new error.
 */
async function discardResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Best effort only — see the comment above.
  }
}

export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  retries = 3,
): Promise<Response> {
  let lastError: Error | undefined;
  for (let i = 0; i < retries; i++) {
    try {
      const response = await fetch(url, init);
      if (response.ok || !isRetryableHttpError(response.status)) {
        return response;
      }
      if (i < retries - 1) {
        const retryAfter = getRetryAfterMs(response);
        const delay = calculateRetryDelay(i, retryAfter);
        debugLog(
          "fetchWithRetry",
          `Attempt ${i + 1} failed with ${response.status}, retrying after ${delay}ms`,
        );
        await discardResponseBody(response);
        await sleep(delay, init.signal);
      } else {
        // Retries exhausted: return the last response instead of throwing a
        // generic "HTTP <status>" error. Callers read the body and headers
        // to build a detailed message (e.g. [RATE_LIMITED] with the API's
        // own explanation, or [SERVER_ERROR]); discarding the body here
        // would lose that detail, unlike non-retryable errors which are
        // already returned above for the same reason. The body must NOT
        // be cancelled here — ownership passes to the caller.
        return response;
      }
    } catch (error) {
      lastError = toError(error);
      // Stop on cancellation. It arrives either as the rejection itself or, when an abort races
      // the fetch, as a plain network error — both mean the caller cancelled, and the error must
      // stay recognizable as a cancellation downstream (it decides between "stopped" and "failed").
      if (isAbortError(lastError)) {
        throw lastError;
      }
      if (init.signal?.aborted) {
        throw abortReasonOf(init.signal);
      }
      if (i < retries - 1) {
        const delay = calculateRetryDelay(i);
        debugLog(
          "fetchWithRetry",
          `Attempt ${i + 1} failed with network error, retrying after ${delay}ms`,
        );
        await sleep(delay, init.signal);
      }
    }
  }
  throw lastError ?? new Error("Network request failed after retries");
}

export async function fetchModels(
  apiKey: string,
  signal?: AbortSignal,
  userAgent?: string,
): Promise<NvidiaModelSummary[] | null> {
  try {
    const response = await fetchWithRetry(`${BASE_URL}/models`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...(userAgent ? { "User-Agent": userAgent } : {}),
      },
      signal,
    });
    if (!response.ok) {
      // The caller only learns that discovery failed, so nothing will ever
      // read this body. Release it before dropping the response — the same
      // connection-pool concern discardResponseBody documents for the retry
      // loop applies to this final response (a non-retryable error, or the
      // last response after retries are exhausted and fetchWithRetry has
      // deliberately handed ownership to the caller).
      await discardResponseBody(response);
      return null;
    }
    const data = (await response.json()) as NvidiaModelListResponse;
    return Array.isArray(data.data) ? data.data : null;
  } catch (error) {
    if (isAbortError(error)) {
      throw error;
    }
    debugLog("fetchModels", error);
    return null;
  }
}

/** 1 MB safety cap on the line assembly buffer. */
const MAX_SSE_BUFFER_SIZE = 1024 * 1024;

function parseSseLine(line: string): NvidiaNimStreamResponse | undefined {
  const trimmed = line.trim();
  // The SSE spec makes the space after the field colon optional: the value is
  // "the field value with at most one leading space removed". OpenAI-compatible
  // servers and proxies therefore legitimately emit both `data: {...}` and
  // `data:{...}` (and `data:[DONE]`). Requiring the space silently dropped
  // every chunk from the second form, which surfaced as an empty response.
  if (!trimmed.startsWith("data:")) return undefined;
  let data = trimmed.slice("data:".length);
  if (data.startsWith(" ")) data = data.slice(1);
  if (data.trim() === "[DONE]") return undefined;
  try {
    return JSON.parse(data) as NvidiaNimStreamResponse;
  } catch {
    // Ignore malformed lines
    return undefined;
  }
}

export async function* streamChatCompletion(
  apiKey: string,
  requestBody: NvidiaNimChatRequest,
  signal?: AbortSignal,
  userAgent?: string,
  options?: { maxOutputTokens?: number },
): AsyncGenerator<NvidiaNimStreamResponse, void, unknown> {
  const timeoutController = new AbortController();
  const timeoutId = setTimeout(() => timeoutController.abort(), REQUEST_TIMEOUT_MS);
  const combinedSignal = signal
    ? AbortSignal.any([signal, timeoutController.signal])
    : timeoutController.signal;

  let response: Response;
  try {
    response = await fetchWithRetry(`${BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...(userAgent ? { "User-Agent": userAgent } : {}),
      },
      body: JSON.stringify(requestBody),
      signal: combinedSignal,
    }).finally(() => clearTimeout(timeoutId));
  } catch (error) {
    if (timeoutController.signal.aborted && !signal?.aborted) {
      const timeoutError = new Error(
        `NVIDIA NIM request timeout: no response headers after ${REQUEST_TIMEOUT_MS / 1000}s. The service may be overloaded.`,
      );
      timeoutError.name = TIMEOUT_ERROR_NAME;
      throw timeoutError;
    }
    throw error;
  }

  if (!response.ok) {
    const text = await response.text();
    let message: string;
    if (response.status === 401 || response.status === 403) {
      message = `[AUTH_FAILED] Authentication failed. Your API key may be invalid or expired.\n${text}`;
    } else if (response.status === 429) {
      const retryAfter = response.headers.get("retry-after");
      message = `[RATE_LIMITED] Rate limited.${retryAfter ? ` Retry after ${retryAfter}.` : ""}\n${text}`;
    } else if (response.status >= 500 && response.status < 600) {
      message = `[SERVER_ERROR] Server error. The NVIDIA NIM service may be experiencing issues.\n${text}`;
    } else {
      message = `NVIDIA NIM API error: ${response.status} ${response.statusText}\n${text}`;
    }
    throw new Error(message);
  }

  if (!response.body) {
    throw new Error("No response body from NVIDIA NIM API");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  const idleTimeoutMs = options?.maxOutputTokens
    ? Math.min(
        STREAM_IDLE_TIMEOUT_MAX_MS,
        Math.max(STREAM_IDLE_TIMEOUT_MIN_MS, Math.round(options.maxOutputTokens / 10) * 1000),
      )
    : STREAM_IDLE_TIMEOUT_MS;

  let buffer = "";
  let lastChunkTime = Date.now();

  function readWithTimeout() {
    return new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
      let settled = false;
      const resolveOnce = (result: Awaited<ReturnType<typeof reader.read>>) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(idleTimeoutId);
        resolve(result);
      };
      const rejectOnce = (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(idleTimeoutId);
        reject(error);
      };
      const idleTimeoutId = setTimeout(() => {
        const idleSec = Math.round((Date.now() - lastChunkTime) / 1000);
        const err = new Error(`Stream idle timeout: no data for ${idleSec}s`);
        err.name = TIMEOUT_ERROR_NAME;
        void reader.cancel(err).catch(() => undefined);
        rejectOnce(err);
      }, idleTimeoutMs);

      reader.read().then(
        (result) => {
          resolveOnce(result);
        },
        (error) => {
          rejectOnce(error);
        },
      );
    });
  }

  // `streamDone` is set only when the server closes the stream itself, and
  // `streamFailed` when this generator is already unwinding with an error
  // (the paths that can leave a live reader — idle timeout, oversized line —
  // cancel it themselves before throwing). The remaining exit is the
  // consumer leaving early: breaking out of its `for await` loop, or
  // throwing inside it (the caller turns a VS Code cancellation into a
  // throw there). That leaves the stream open on the server side, so the
  // `finally` below cancels the reader to release the connection and stop
  // the model generating output nobody will read.
  let streamDone = false;
  let streamFailed = false;

  try {
    while (true) {
      const { done, value } = await readWithTimeout();
      if (done) {
        streamDone = true;
        break;
      }

      lastChunkTime = Date.now();

      const text = decoder.decode(value, { stream: true });
      buffer += text;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        const parsed = parseSseLine(line);
        if (parsed !== undefined) {
          yield parsed;
        }
      }

      if (buffer.length > MAX_SSE_BUFFER_SIZE) {
        const err = new Error(
          "NVIDIA NIM streaming error: SSE line exceeded the 1 MB buffer limit",
        );
        void reader.cancel(err).catch(() => undefined);
        throw err;
      }
    }

    // Flush decoder internal state and process any remaining lines
    const remaining = decoder.decode();
    buffer += remaining;
    const finalLines = buffer.split("\n");
    for (const line of finalLines) {
      const parsed = parseSseLine(line);
      if (parsed !== undefined) {
        yield parsed;
      }
    }
  } catch (error) {
    streamFailed = true;
    if (isTimeoutError(error)) {
      const idleSec = Math.round((Date.now() - lastChunkTime) / 1000);
      throw new Error(
        `NVIDIA NIM streaming timeout: no data received for ${idleSec}s. The model may be stalled.`,
      );
    }
    throw error;
  } finally {
    if (!streamDone && !streamFailed) {
      try {
        await reader.cancel();
      } catch {
        // Best effort only: a reader that is already errored or cancelled
        // must not mask the early exit that got us here.
      }
    }
    reader.releaseLock();
  }
}
