// Types for the page powers a Live Artifact page gets through `await window.live.use(...)`.
// They follow the viewer's runtime and its powers guide; a wrong call fails la-build's type check.
export {};

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

interface LiveRow<T = Json> { path: string; doc: T; version: number; updatedAt: string; authorId: string }

interface LiveDoc<T = Json> {
  /** Rejects `not_found` when there is none. */
  get(): Promise<T>;
  /** Resolves to the doc; refused with `conflict` when the item moved past `version`. At most 64 KB. */
  set(doc: T, version?: number): Promise<T>;
  delete(version?: number): Promise<true>;
}

interface LiveDb {
  doc<T = Json>(path: string): LiveDoc<T>;
  list<T = Json>(prefix?: string): Promise<Array<LiveRow<T>>>;
  onChange(listener: () => void): void;
}

interface LiveUser { id: string; name: string; isOwner: boolean; canEdit: boolean }

interface LiveMcp {
  /** Resolves to the tool's text; JSON.parse it when it is JSON. Type it from a real call made in chat first. */
  call(server: string, tool: string, input: Record<string, unknown>): Promise<string>;
}

interface LiveAsset { id: string; name: string; size: number; mimeType: string; createdAt: string }

interface LiveAssets {
  list(): Promise<LiveAsset[]>;
  /** A blob URL for the file. */
  url(assetId: string): Promise<string>;
  /** Editors only; at most 20 MB. */
  upload(file: File): Promise<unknown>;
}

interface LiveDownloads { save(name: string, data: string | Blob | ArrayBuffer, mimeType?: string): Promise<unknown> }

interface LiveSample { ask(prompt: string, options?: { system?: string }): Promise<string> }

/** Each power resolves to null when the page did not declare it or the viewer declined: always check. */
interface LivePowers {
  use(power: "db"): Promise<LiveDb | null>;
  use(power: "user"): Promise<LiveUser | null>;
  use(power: "mcp"): Promise<LiveMcp | null>;
  use(power: "assets"): Promise<LiveAssets | null>;
  use(power: "downloads"): Promise<LiveDownloads | null>;
  use(power: "sample"): Promise<LiveSample | null>;
}

declare global {
  interface Window { live: LivePowers }
}
