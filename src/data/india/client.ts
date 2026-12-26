// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Transport for the India provider: one place that holds the base URL and the key, keeps to a
 * request budget, and turns every failure into a DataError of the right kind.
 *
 * Stage 0 makes no requests. `get` is written and typed so the capability modules can be filled in
 * one at a time without touching error handling or rate limiting again; nothing calls it yet.
 *
 * Whichever source you settle on (see the spec, section 6), keep two rules here:
 *   - A transport failure is never reported as a fact about the market: it is `unavailable`, not
 *     `no_data` (data/errors.ts says so, and the router's chain depends on it).
 *   - 429 is `rate_limited` with `retryAfterMs`, a spent allowance is `quota` with `resetsAt`, and
 *     a refused key is `rejected`. Each sends the router to the next provider; `no_data` does not.
 */

import { REQUEST_MS } from "../../contracts/limits.js";
import { DataError } from "../errors.js";
import { NAME } from "./symbols.js";

export type IndiaClientOptions = {
  apiKey: string;
  /** Where the source lives; set per vendor. */
  baseUrl?: string;
  /**
   * The header the key is sent in. FMP's stable API takes `apikey`, and its docs offer that or a
   * `?apikey=` query parameter; the header is used here so the key never enters a URL, a log or a
   * shell history. A vendor that needs a bearer token takes `authorization` and a prefixed key.
   */
  keyHeader?: string;
  fetch?: typeof globalThis.fetch;
  /** Most requests a second, to stay inside the source's limit. */
  perSecond?: number;
};

export type Query = Record<string, string | number | boolean | undefined>;

export class IndiaClient {
  readonly #key: string;
  readonly #keyHeader: string;
  readonly #base: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #gap: number;
  #last = 0;

  constructor(options: IndiaClientOptions) {
    this.#key = options.apiKey;
    this.#keyHeader = options.keyHeader ?? "apikey";
    this.#base = (options.baseUrl ?? "https://financialmodelingprep.com/stable").replace(/\/$/, "");
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#gap = 1000 / Math.max(1, options.perSecond ?? 4);
  }

  /** One GET, as JSON, with the source's failures mapped to the kinds the router reads. */
  async get<T>(path: string, query: Query = {}, call: { signal?: AbortSignal } = {}): Promise<T> {
    await this.#wait(call.signal);
    const url = new URL(`${this.#base}/${path.replace(/^\//, "")}`);
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    const timeout = AbortSignal.timeout(REQUEST_MS.india);
    const signal = call.signal ? AbortSignal.any([call.signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await this.#fetch(url, {
        signal,
        headers: { [this.#keyHeader]: this.#key, accept: "application/json" },
      });
    } catch (cause) {
      // A caller's cancellation is theirs; anything else is the source being unreachable.
      if (call.signal?.aborted) throw cause;
      throw new DataError("unavailable", `${NAME} could not be reached`, { source: NAME, retry: "later" });
    }
    if (!response.ok) throw this.#failure(response);
    try {
      return (await response.json()) as T;
    } catch {
      throw new DataError("unavailable", `${NAME} answered in a form this provider does not read`, {
        source: NAME,
        status: response.status,
      });
    }
  }

  /** The kind a status means, so the router knows whether to ask the next provider. */
  #failure(response: Response): DataError {
    const status = response.status;
    if (status === 401 || status === 403) {
      return new DataError("rejected", `${NAME} refused the key`, { source: NAME, status, retry: "never" });
    }
    if (status === 429) {
      const after = Number(response.headers.get("retry-after"));
      return new DataError("rate_limited", `${NAME} is rate limiting this key`, {
        source: NAME,
        status,
        retryAfterMs: Number.isFinite(after) ? after * 1000 : 1000,
        retry: "later",
      });
    }
    if (status === 402) {
      return new DataError("quota", `${NAME}'s allowance is spent`, { source: NAME, status, retry: "later" });
    }
    // 404 is the source saying it does not cover this listing, which another source may.
    if (status === 404) {
      return new DataError("unsupported", `${NAME} does not cover this listing`, { source: NAME, status });
    }
    return new DataError("unavailable", `${NAME} failed with status ${status}`, {
      source: NAME,
      status,
      retry: "later",
    });
  }

  /** Keeps requests at most one `#gap` apart. */
  async #wait(signal?: AbortSignal): Promise<void> {
    const due = this.#last + this.#gap;
    const now = Date.now();
    this.#last = Math.max(now, due);
    if (due <= now) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, due - now);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(signal.reason);
        },
        { once: true },
      );
    });
  }
}
