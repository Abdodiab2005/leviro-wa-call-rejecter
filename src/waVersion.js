import { fetchLatestWaWebVersion } from "baileys";

/**
 * The WhatsApp Web version a new socket announces in its handshake.
 *
 * Baileys ships with a fixed version number. WhatsApp retires old versions,
 * and a socket that announces a retired one is closed with status 405 before
 * any QR code or login. This asks web.whatsapp.com for the version it serves
 * today, so the number in the handshake never goes stale.
 *
 * A fetched version is reused for one hour, so a reconnect loop does not
 * download sw.js on every attempt. A failed fetch is not cached: the next
 * connect tries again. Until then the last fetched version is used, and
 * Baileys' bundled version only when nothing was ever fetched.
 */

const FETCH_TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 60 * 60 * 1000;

let lastFetched = null; // { version, fetchedAt }

export async function resolveWaVersion({
  logger = console,
  fetchVersion = fetchLatestWaWebVersion,
} = {}) {
  if (lastFetched && Date.now() - lastFetched.fetchedAt < CACHE_TTL_MS) {
    return lastFetched.version;
  }

  const { version, isLatest, error } = await fetchVersion({
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (isLatest) {
    lastFetched = { version, fetchedAt: Date.now() };
    logger.info(`[WA] Using WhatsApp Web version ${version.join(".")}`);
    return version;
  }

  const reason = error?.message || "unknown error";
  if (lastFetched) {
    logger.warn(
      `[WA] Could not fetch the WhatsApp Web version (${reason}). Reusing ${lastFetched.version.join(".")}.`,
    );
    return lastFetched.version;
  }

  logger.warn(
    `[WA] Could not fetch the WhatsApp Web version (${reason}). Using the Baileys default ${version.join(".")}, which WhatsApp may refuse with 405.`,
  );
  return version;
}
