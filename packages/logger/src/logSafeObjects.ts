import { maxLength } from "./params.js";

const secretKeyRegex = /(password|passphrase|secret|private|api[-_]?key|apikey|token|authorization|bearer)/i;
/** `https://user:password@host`, e.g. the premium license hash in BACKUP_BEACON_NODES */
const urlCredentialsRegex = /:\/\/[^/\s@]+@/g;
export const hiddenValue = "**********";

// Generic object, requires use of any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GenericObject = { [key: string]: any };

/**
 * Transform the info object
 * 1. Any key in kwargs or the result that the name implies that contains
 *    sensitive data will be replace by ********, also each string of an array
 *    under that key. Credentials in URLs are hidden under any key
 * 2. When sending user settings the kwargs can potentially contain long
 *    base64 file contents. Trim them off
 * 3. Limit the length of objects.
 *    RPC calls like copyTo may content really big dataUrls as kwargs,
 *    prevent them from cluttering the userActionLogs file
 */
export function logSafeObjects<T extends GenericObject>(obj: T | T[]): T | T[] {
  // At the top level a string is a log message, not a value
  return typeof obj === "object" ? (logSafeValue(obj, "") as T | T[]) : obj;
}

function logSafeValue(value: unknown, key: string): unknown {
  if (typeof value === "string") return logSafeString(value, key);
  // Strings in an array belong to the key that holds the array
  if (Array.isArray(value)) return value.map((item) => logSafeValue(item, key));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, child]) => [childKey, logSafeValue(child, childKey)])
    );
  }
  return value;
}

function logSafeString(value: string, key: string): string {
  // Hide sensitive values
  if (secretKeyRegex.test(key)) return hiddenValue;

  return (
    value
      // Trim base64 values
      .split(";base64,")[0]
      .replace(urlCredentialsRegex, `://${hiddenValue}@`)
      // Limit string size
      .slice(0, maxLength)
  );
}
