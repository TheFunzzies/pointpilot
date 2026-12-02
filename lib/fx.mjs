// Lightweight FX reference rates (USD per 1 unit of currency) for converting non-USD airline
// award taxes (e.g. Aeroplan CAD, Flying Blue EUR, Avios GBP) into approximate USD for ranking,
// surcharge dodging and fee filters. Original currency metadata is always preserved alongside the
// converted amount so readiness checks and UI labels remain transparent.

export const FX_UPDATED = '2026-12-01';

export const FX_TO_USD = Object.freeze({
  USD: 1,
  CAD: 0.72,
  EUR: 1.08,
  GBP: 1.27,
  AUD: 0.65,
  NZD: 0.59,
  CHF: 1.13,
  JPY: 0.0066,
  KRW: 0.00072,
  SGD: 0.75,
  HKD: 0.128,
  TWD: 0.031,
  CNY: 0.138,
  SEK: 0.094,
  NOK: 0.091,
  DKK: 0.145,
  PLN: 0.25,
  CZK: 0.043,
  HUF: 0.0027,
  TRY: 0.029,
  AED: 0.272,
  QAR: 0.275,
  SAR: 0.267,
  BRL: 0.175,
  MXN: 0.050,
  COP: 0.00023,
  CLP: 0.00104,
  INR: 0.0118,
  THB: 0.029,
  MYR: 0.225,
  IDR: 0.000063,
  PHP: 0.0172,
  VND: 0.000039,
  ZAR: 0.055,
  ETB: 0.0079,
  ISK: 0.0072,
  ILS: 0.27,
  KWD: 3.25,
  BHD: 2.65,
  OMR: 2.60,
  JOD: 1.41
});

const ZERO_DECIMAL = new Set(['JPY', 'KRW', 'VND', 'CLP', 'ISK']);
const THREE_DECIMAL = new Set(['KWD', 'BHD', 'OMR', 'JOD']);
const round2 = n => Math.round(n * 100) / 100;

export function currencyDecimals(currency) {
  const code = String(currency || 'USD').trim().toUpperCase();
  if (ZERO_DECIMAL.has(code)) return 0;
  if (THREE_DECIMAL.has(code)) return 3;
  return 2;
}

/**
 * Convert an integer/numeric amount in currency minor units (e.g. cents for USD/CAD/EUR, whole yen
 * for JPY) into USD. Returns null for missing/invalid amounts or unrecognized currency codes.
 */
export function convertMinorToUsd(rawMinor, currency) {
  if (rawMinor === null || rawMinor === undefined || rawMinor === '') return null;
  const n = Number(rawMinor);
  if (!Number.isFinite(n) || n < 0) return null;
  const code = String(currency || 'USD').trim().toUpperCase();
  const rate = FX_TO_USD[code];
  if (!rate) return null;
  const major = n / (10 ** currencyDecimals(code));
  if (code === 'USD') return { usd: round2(major), originalAmount: round2(major), currency: 'USD', rate: 1, converted: false };
  return { usd: round2(major * rate), originalAmount: round2(major), currency: code, rate, converted: true };
}
