/** Parses a JSON-RPC quantity, given as a hex string or a number. Null if it is neither */
export function toNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || value === "") return null;
  const parsed = value.startsWith("0x") ? parseInt(value, 16) : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Percentage capped at 99, so a bar never reads 100% while the client is still syncing */
export function syncingPercent(done: number, total: number): number | null {
  if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0) return null;
  return Math.max(0, Math.min(99, Math.floor((done / total) * 100)));
}

const CONNECTION_ERRORS: Record<string, string> = {
  ECONNREFUSED: "Connection refused",
  ECONNRESET: "Connection reset",
  ENOTFOUND: "Host not found",
  EAI_AGAIN: "Host not found",
  EHOSTUNREACH: "Host unreachable"
};

/** Description of an error from a request that never reached a listening server, null for other errors */
export function describeConnectionError(e: unknown): string | null {
  const code = (e as { cause?: { code?: string } })?.cause?.code;
  return typeof code === "string" ? (CONNECTION_ERRORS[code] ?? null) : null;
}

/** True if the request never reached a listening server, as while a client is still starting */
export function isConnectionError(e: unknown): boolean {
  return describeConnectionError(e) !== null;
}

/** An error whose message is short and meant to be shown, unlike parser or type errors */
export class ClientResponseError extends Error {}

const MAX_MESSAGE_LENGTH = 120;

/** First line of a message a client sent, cut to a length that fits a tooltip */
export function shortMessage(message: string): string {
  const line = message.split("\n")[0].trim();
  return line.length > MAX_MESSAGE_LENGTH ? `${line.slice(0, MAX_MESSAGE_LENGTH - 1)}…` : line;
}

export const formatNumber = (n: number): string => n.toLocaleString("en-US");

export const yesNo = (value: boolean): string => (value ? "Yes" : "No");

/** "45 s", "12 min", "3 h 5 min", "2 d 4 h" */
export function formatDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.round(totalSeconds));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ${minutes % 60} min`;
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

/** Fetches JSON, retrying once on a connection error: busy clients sometimes refuse a connection */
export async function fetchJson(url: string, init: RequestInit = {}): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (e) {
    if (!isConnectionError(e)) throw e;
    await new Promise((resolve) => setTimeout(resolve, 300));
    response = await fetch(url, init);
  }
  if (!response.ok) throw new ClientResponseError(`HTTP ${response.status}`);
  try {
    return await response.json();
  } catch {
    // The parser's message quotes the body, which may be an HTML page
    throw new ClientResponseError("Response is not valid JSON");
  }
}

/** Fetches an optional resource. Null on any failure, so callers can fall back to what they have */
export async function fetchOptional<T>(fn: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<T | null> {
  try {
    return await fn(AbortSignal.timeout(timeoutMs));
  } catch {
    return null;
  }
}
