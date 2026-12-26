// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Which listings the India provider serves, decided here and without a request.
 *
 * This module is the reason the provider can sit first in the routing table: a key that is not an
 * Indian listing is refused as `unsupported` before any network call, so the router asks the next
 * provider and a US symbol costs nothing. Getting this wrong is the one way to break US coverage
 * while adding Indian coverage, because `no_data` and `invalid` end the router's chain (see
 * data/router.ts `NEXT`), while `unsupported` sends it on.
 *
 * Venue spelling follows the Yahoo provider's table, so one ticker means the same listing to both:
 * XNSE is `.NS`, XBOM is `.BO`.
 */

import { DataError } from "../errors.js";
import { parseInstrument } from "../instrument-key.js";

/** The provider's name as people read it, and as the router reports it in `source` and `after`. */
export const NAME = "India";

/** The exchange session these dates and times belong to. */
export const SESSION_ZONE = "Asia/Kolkata";

/** The venues this provider serves: MIC -> how other sources spell a symbol there. */
export const VENUES = {
  XNSE: { exchange: "NSE", suffix: ".NS" },
  XBOM: { exchange: "BSE", suffix: ".BO" },
} as const;

export type VenueCode = keyof typeof VENUES;

/** One resolved Indian listing: what to ask each source for, and what to report it as. */
export type IndiaListing = {
  venue: VenueCode;
  /** The exchange as people name it ("NSE"). */
  exchange: string;
  /** The symbol within the venue, uppercased; a BSE scrip code stays its digits. */
  symbol: string;
  /** Whether `symbol` is a BSE scrip code (all digits) rather than a ticker. */
  scripCode: boolean;
  /**
   * The symbol as Yahoo spells it, or null when it cannot be known from the key alone.
   *
   * Yahoo serves a BSE listing by its ticker (`RELIANCE.BO`) and NOT by its scrip code: a quote for
   * `500325.BO` comes back empty (checked 2026-12-26). A scrip code is still a valid BSE identifier,
   * and BSE's own feeds use it, so it is kept in `symbol`; translating it to a ticker needs the
   * symbol table (see the spec, section 3.2), so until that lands this is null for a scrip code.
   */
  yahoo: string | null;
  /** The key written whole, as answers name it. */
  key: string;
};

/**
 * Bare tickers known to be Indian listings and nothing else.
 *
 * Stage 0 holds none on purpose: with no symbol table loaded, a bare ticker cannot be told from a
 * US one, and claiming it would steal US symbols from the sources that do serve them. Stage 1
 * replaces this with the NSE and BSE equity lists keyed by ISIN (see the spec, section 3.2); until
 * then a bare ticker is always somebody else's.
 */
const KNOWN_INDIAN: ReadonlySet<string> = new Set<string>();

/** This source cannot serve the request, and another may: the router asks the next provider. */
export function unsupported(message: string): DataError {
  return new DataError("unsupported", message, { source: NAME });
}

/**
 * The source failed, or has not been built yet: the router asks the next provider. Never use this
 * to say the market has no such data; that is `no_data`, and it ends the chain.
 */
export function unavailable(message: string): DataError {
  return new DataError("unavailable", message, { source: NAME, retry: "later" });
}

/** The request itself must change: the model is told, and the chain ends. */
export function ambiguous(symbol: string): DataError {
  return new DataError("invalid", `${symbol} is listed on more than one Indian venue; name the venue`, {
    source: NAME,
    retry: "change_request",
    candidates: (Object.keys(VENUES) as VenueCode[]).map((venue) => ({
      symbol: `${venue}:${symbol}`,
      name: `${symbol} on ${VENUES[venue].exchange}`,
    })),
  });
}

/** Whether `mic` names a venue this provider serves. */
export function serves(mic: string): mic is VenueCode {
  return Object.hasOwn(VENUES, mic.toUpperCase());
}

/**
 * The Indian listing a key names, or a refusal saying whose it is instead.
 *
 * Throws `unsupported` for every key this provider does not serve (another instrument kind, a
 * venue it has no symbols for, a bare ticker it cannot claim), so the router moves on without a
 * request. Throws `invalid` only for a bare ticker that is Indian and ambiguous between NSE and
 * BSE, which is a question for the caller rather than for another source.
 */
export function resolve(key: string): IndiaListing {
  const { kind, id } = parseInstrument(key);
  if (kind !== "security") {
    throw unsupported(`${NAME} serves listed securities only, not ${key}`);
  }
  const colon = id.indexOf(":");
  if (colon === -1) {
    // A bare ticker names no venue. Only a ticker known to be Indian is ours to ask about.
    if (!KNOWN_INDIAN.has(id)) {
      throw unsupported(
        `${id} names no venue, so it is not read as an Indian listing; use XNSE:${id} or XBOM:${id}`,
      );
    }
    throw ambiguous(id);
  }
  const mic = id.slice(0, colon).toUpperCase();
  const symbol = id.slice(colon + 1).toUpperCase();
  if (!serves(mic)) {
    throw unsupported(`${NAME} serves ${Object.keys(VENUES).join(" and ")}, not ${mic}`);
  }
  if (!symbol) {
    throw new DataError("invalid", `${key} names a venue but no symbol`, {
      source: NAME,
      retry: "change_request",
    });
  }
  const venue = VENUES[mic];
  const scripCode = /^\d+$/.test(symbol);
  return {
    venue: mic,
    exchange: venue.exchange,
    symbol,
    scripCode,
    yahoo: scripCode ? null : `${symbol}${venue.suffix}`,
    key: `${mic}:${symbol}`,
  };
}

/** The date of `instant` at the exchange, as a session is dated (`YYYY-MM-DD`). */
export function sessionDate(instant: Date): string {
  return formatter().format(instant);
}

/** Kept because making one costs far more than using it (the Yahoo provider does the same). */
let dates: Intl.DateTimeFormat | undefined;
function formatter(): Intl.DateTimeFormat {
  dates ??= new Intl.DateTimeFormat("en-CA", { timeZone: SESSION_ZONE });
  return dates;
}
