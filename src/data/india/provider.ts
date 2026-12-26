// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * India as a provider: NSE- and BSE-listed securities, which Tauric does not serve.
 *
 * Stage 0. Every method here resolves the key and then refuses, so the shape, the routing and the
 * error kinds can be proved before any data source is chosen (scripts/india-routing-check.ts runs
 * that proof). Filling one in means replacing its body; nothing else about the wiring changes.
 *
 * Two rules hold for every method added later:
 *   - A key that is not an Indian listing is refused by `resolve` as `unsupported`, before any
 *     request, so the router asks the next provider and a US symbol costs nothing.
 *   - Methods return the data alone. The router adds `source`, `notes` and `after`
 *     (data/capabilities.ts, `Implementation<C>`), so never wrap an answer in `Sourced`.
 *
 * `syncs` is deliberately absent: this provider's data is not Tauric's and is not copied into a
 * synced session.
 */

import type {
  CorporateActionList,
  DailyBars,
  DataProvider,
  Profile,
  Quote,
  QuoteBatch,
  Statement,
} from "../capabilities.js";
import { DataError } from "../errors.js";
import { IndiaClient } from "./client.js";
import { statementOf } from "./fundamentals.js";
import { profileOf } from "./profiles.js";
import { type IndiaListing, NAME, resolve, unavailable } from "./symbols.js";

export type IndiaProviderOptions = {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  now?: () => Date;
};

/**
 * What a method that is not built yet says: the listing is ours, the data is not here. `unavailable`
 * sends the router to the next provider, so Indian quotes and bars keep coming from Yahoo while the
 * rest of this provider is written. It never claims the market has no such data.
 */
function pending(capability: string, listing: IndiaListing): DataError {
  return unavailable(`${NAME} does not serve ${capability} yet (${listing.key})`);
}

export function indiaProvider(options: IndiaProviderOptions): DataProvider {
  const client = new IndiaClient({
    apiKey: options.apiKey,
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });

  return {
    name: NAME,
    capabilities: {
      quotes: {
        quote: async (instrument: string): Promise<Quote> => {
          throw pending("quotes", resolve(instrument));
        },
        /**
         * A batch answers per instrument: one it cannot serve goes in `errors` with its kind, and
         * the router asks the providers after it for just those (data/router.ts, `BATCHES`).
         * Refusing the whole batch would deny the rest an answer, so stage 0 refuses each row.
         */
        many: async (instruments: readonly string[]): Promise<QuoteBatch> => ({
          quotes: [],
          errors: instruments.map((instrument) => {
            try {
              const listing = resolve(instrument);
              return {
                instrument,
                message: pending("quotes", listing).message,
                kind: "unavailable" as const,
              };
            } catch (error) {
              const refusal = error instanceof DataError ? error : undefined;
              return {
                instrument,
                message: refusal?.message ?? `${NAME} could not read ${instrument}`,
                kind: refusal?.kind ?? ("unavailable" as const),
              };
            }
          }),
        }),
      },
      priceHistory: {
        daily: async (instrument: string): Promise<DailyBars> => {
          throw pending("daily bars", resolve(instrument));
        },
      },
      corporateActions: {
        /**
         * Not served here on purpose. Yahoo answers this for an Indian listing from its own split
         * and dividend events, so the router passes India by and reports Yahoo as the source, which
         * is the truth. An Indian source earns this back when it brings something Yahoo has not
         * got: a rights issue, or an action the exchange announced and Yahoo has not reflected.
         */
        list: async (symbol: string): Promise<CorporateActionList> => {
          throw pending("corporate actions", resolve(symbol));
        },
      },
      statements: {
        /**
         * The capability this provider exists for: Tauric serves US listings only, and Yahoo has no
         * knowledge time for statements, so without this an Indian company has no financials at all.
         */
        statement: async (symbol, query): Promise<Statement> =>
          statementOf(client, resolve(symbol), {
            statement: query.statement,
            periodType: query.periodType,
            limit: query.limit,
          }),
      },
      profiles: {
        /**
         * What the company is, what it is worth and how it earns: the other half of what the Equity
         * Research agent reads, beside the statements.
         */
        profile: async (symbol): Promise<Profile> => profileOf(client, resolve(symbol)),
        /**
         * Refused, not fetched. FMP's analyst coverage and earnings calendar are built on US
         * estimate and filing feeds, and nothing confirms either carries Indian listings. The next
         * board-meeting and results dates come from the exchanges, which this provider does not read
         * yet, so the honest answer is that they are not here.
         */
        analyst: async (symbol) => {
          throw pending("analyst consensus", resolve(symbol));
        },
        calendar: async (symbol) => {
          throw pending("the earnings calendar", resolve(symbol));
        },
      },
    },
  };
}
