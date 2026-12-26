// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * The one place that says which providers serve each capability, in order: India first where it
 * serves one, then Tauric, then Yahoo where Yahoo serves it (quotes and daily price history);
 * prediction-market odds come from Polymarket. A provider that is not configured, or does not
 * implement the method asked, is skipped.
 *
 * India sits first on the capabilities it serves because Tauric serves US listings only, and an
 * Indian listing would otherwise be refused before the source that has it is asked. That order is
 * safe only because the India provider refuses a key that is not an Indian listing as `unsupported`
 * without a request (data/india/symbols.ts), which sends the router on to Tauric.
 */
import type { Capability } from "./capabilities.js";

export type ProviderName = "tauric" | "yahoo" | "polymarket" | "india";

export const ROUTES: { readonly [Name in Capability]: readonly ProviderName[] } = {
  quotes: ["india", "tauric", "yahoo"],
  priceHistory: ["india", "tauric", "yahoo"],
  statements: ["india", "tauric"],
  filings: ["tauric"],
  news: ["tauric"],
  profiles: ["india", "tauric"],
  ownership: ["tauric"],
  corporateActions: ["india", "tauric", "yahoo"],
  technicals: ["tauric"],
  macroSeries: ["tauric"],
  instruments: ["tauric"],
  syntheses: ["tauric"],
  crossSections: ["tauric"],
  markets: ["tauric"],
  predictionMarkets: ["polymarket"],
};
