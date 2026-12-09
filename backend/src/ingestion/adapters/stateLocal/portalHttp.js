// HTTP for state/local procurement portals.
//
// FAILURE MODES and what happens:
//   - timeout / network error / 5xx / 429 -> retried up to `retries` times with
//     exponential backoff + full jitter, then thrown as PortalHttpError.
//   - other 4xx -> thrown immediately (retrying a malformed request is noise).
// Every call is bounded: per-attempt timeout x (retries + 1) attempts.
//
// These are public government sites with no API contract. Callers pace their
// own requests with politeDelay() so one ingestion run never hammers a portal.

const logger = require('../../../logging/logger');

const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_RETRIES = 2;
const BASE_BACKOFF_MS = 1000;
const USER_AGENT = 'Mozilla/5.0 (compatible; OpportunityPulse/1.0; public procurement notices)';

class PortalHttpError extends Error {
  constructor(message, { status = null, errorClass = 'network', url = null } = {}) {
    super(message);
    this.name = 'PortalHttpError';
    this.status = status;
    this.errorClass = errorClass; // network | timeout | rate_limit | server | client
    this.url = url;
  }
}

function classify(status) {
  if (status === 429) return 'rate_limit';
  if (status >= 500) return 'server';
  return 'client';
}

function storeCookies(jar, headers) {
  const raw = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : [headers.get('set-cookie')].filter(Boolean);
  if (!raw.length) return;
  const map = new Map((jar.cookie || '').split('; ').filter(Boolean).map((c) => [c.split('=')[0], c]));
  for (const line of raw) {
    const pair = String(line).split(';')[0].trim();
    if (pair.includes('=')) map.set(pair.split('=')[0], pair);
  }
  jar.cookie = [...map.values()].join('; ');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function backoffMs(attempt) {
  return Math.floor(Math.random() * BASE_BACKOFF_MS * (2 ** attempt));
}

/**
 * Fetch a URL and return the body as text.
 *
 * @param {string} url
 * @param {{method?: string, headers?: object, body?: string, timeoutMs?: number,
 *          retries?: number, label?: string, sleepFn?: Function,
 *          cookieJar?: {cookie: string}}} [opts]
 *   cookieJar: pass the same object across calls for portals whose paging is
 *   tied to a server session (SCEIS). Set-Cookie values are kept, name=value only.
 * @returns {Promise<string>}
 */
async function fetchText(url, opts = {}) {
  const {
    method = 'GET', headers = {}, body, timeoutMs = DEFAULT_TIMEOUT_MS,
    retries = DEFAULT_RETRIES, label = 'portal', sleepFn = sleep, cookieJar = null,
  } = opts;

  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method,
        headers: {
          'User-Agent': USER_AGENT,
          ...(cookieJar && cookieJar.cookie ? { Cookie: cookieJar.cookie } : {}),
          ...headers,
        },
        body,
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (cookieJar) storeCookies(cookieJar, res.headers);
      if (res.ok) {
        return await res.text();
      }
      const errorClass = classify(res.status);
      lastError = new PortalHttpError(`${label}: HTTP ${res.status}`, { status: res.status, errorClass, url });
      if (errorClass === 'client') throw lastError;
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof PortalHttpError && err.errorClass === 'client') throw err;
      lastError = err instanceof PortalHttpError
        ? err
        : new PortalHttpError(
          `${label}: ${err.name === 'AbortError' ? `timed out after ${timeoutMs}ms` : err.message}`,
          { errorClass: err.name === 'AbortError' ? 'timeout' : 'network', url },
        );
    }
    if (attempt < retries) {
      logger.warn(`${label}: request failed, retrying`, {
        operation: `${label}.fetch`, attempt: attempt + 1, error_class: lastError.errorClass, url,
      });
      await sleepFn(backoffMs(attempt));
    }
  }
  throw lastError;
}

async function fetchJson(url, opts = {}) {
  const text = await fetchText(url, opts);
  try {
    return JSON.parse(text);
  } catch {
    throw new PortalHttpError(`${opts.label || 'portal'}: response was not JSON`, { errorClass: 'malformed', url });
  }
}

/** Pause between requests to the same portal. */
function politeDelay(ms = 1000, sleepFn = sleep) {
  return sleepFn(ms);
}

module.exports = { fetchText, fetchJson, politeDelay, PortalHttpError, USER_AGENT };
