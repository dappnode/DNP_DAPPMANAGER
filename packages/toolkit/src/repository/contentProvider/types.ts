/**
 * Content provider types for the HTTP mirror provider.
 *
 * The mirror serves DAppNode package files at:
 *   GET {baseUrl}/{packageCID}/{filename}
 *
 * Directory listings (no individual file CIDs):
 *   GET {baseUrl}/{packageCID}/
 */

export type MirrorFetchResult =
  | { status: "success"; bytes: Uint8Array }
  | { status: "failed"; reason: string };

export type MirrorStreamResult =
  | { status: "success" }
  | { status: "failed"; reason: string };

export interface FetchOptions {
  signal?: AbortSignal;
  onProgress?: (progress: number) => void;
  maxBytes?: number; // per-call size limit; checked against Content-Length (early abort) and while reading the body
  /**
   * Checks the body as it streams and yields only verified bytes. A failure is an integrity error:
   * the download fails and nothing is returned or left on disk.
   */
  verify?: (chunks: AsyncIterable<Uint8Array>) => AsyncIterable<Uint8Array>;
}

export interface MirrorOptions {
  baseUrl: string;
  /** Time to response headers. Defaults to the shared transport policy's headers timeout. */
  timeoutMs?: number;
  maxBytes: number;
}

export interface MirrorFileEntry {
  name: string;
  size: number;
}

export interface MirrorProvider {
  /** List files in a package directory (no individual file CIDs) */
  listFiles(cid: string, options?: Pick<FetchOptions, "signal">): Promise<MirrorFileEntry[]>;
  /** Fetch a file into memory (for small files like manifests) */
  fetchFile(cid: string, filename: string, options?: FetchOptions): Promise<MirrorFetchResult>;
  /** Stream a file directly to disk (for large files like Docker images — avoids OOM) */
  fetchFileToPath(cid: string, filename: string, destPath: string, options?: FetchOptions): Promise<MirrorStreamResult>;
  /** Build the public URL for a file without downloading it (e.g. avatar URLs served to the browser) */
  getFileUrl(cid: string, filename: string): string;
}
