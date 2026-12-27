// Storage layout — everything lives in one R2 bucket created with EU
// jurisdiction; nothing is persisted anywhere else.
//   data/manifest.json          { [resource]: { hash, updatedAt, sourceUpdatedAt } }
//   data/res/<resource>.json     { name, hash, updatedAt, sourceUpdatedAt, data }
//   data/res/<resource>+pdf.json precomputed `?embed=pdf` variant
//   data/state/<job>.json        free-form job state (validators, timestamps, errors)
//   locks/<name>                 { token, acquiredAt } cron mutex (conditional writes + TTL)
//   files/<sha256>.pdf           mirrored PDFs, content-addressed → immutable URLs
//
// One writer (the cron / admin refresh, serialised by the lock) so plain
// read-modify-write on the manifest is safe. R2 is strongly consistent.
import type { AppEnv, ResourceName } from "./env";
import { contentHash } from "./lib/hash";
import { nowIso } from "./lib/time";

export interface ManifestEntry {
  hash: string;
  /** When the content last changed. */
  updatedAt: string;
  /** Upstream's own timestamp when known (Last-Modified, PDF generation time...). */
  sourceUpdatedAt: string | null;
}
export type Manifest = Partial<Record<ResourceName, ManifestEntry>>;

export interface StoredResource<T = unknown> extends ManifestEntry {
  name: ResourceName;
  data: T;
}

export const MANIFEST_KEY = "data/manifest.json";
export const resKey = (n: ResourceName) => `data/res/${n}.json`;
/** Precomputed `?embed=pdf` variant (PDFs inlined as base64), so serving it is one R2 read. */
export const embeddedKey = (n: ResourceName) => `data/res/${n}+pdf.json`;
export const stateKey = (j: string) => `data/state/${j}.json`;
export const lockKey = (name: string) => `locks/${name}`;

const JSON_PUT: R2PutOptions = { httpMetadata: { contentType: "application/json" } };

// Transient R2 errors that Cloudflare documents as safe to retry:
//   10001 — internal R2 error ("We encountered an internal error. Please try again.")
//   10043 — internal R2 backend error ("Please look at https://www.cloudflarestatus.com...")
//   10058 — per-object simultaneous-read rate limit ("Reduce your rate of simultaneous reads...")
const R2_TRANSIENT_RE = /\b(?:10001|10043|10058)\b|Reduce your rate of simultaneous reads|We encountered an internal error\. Please try again|cloudflarestatus\.com/i;

export function isR2TransientError(err: unknown): boolean {
  return err instanceof Error && R2_TRANSIENT_RE.test(err.message);
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const READ_BACKOFF_MS = [80, 220, 500] as const;
export const WRITE_BACKOFF_MS = [60, 180, 420] as const;

export async function withR2Retry<T>(
  op: () => Promise<T>,
  backoffMs: readonly number[] = READ_BACKOFF_MS,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await op();
    } catch (err) {
      if (attempt < Math.min(3, backoffMs.length) && isR2TransientError(err)) {
        await delay(backoffMs[attempt]! + Math.floor(Math.random() * 100));
        continue;
      }
      throw err;
    }
  }
}

async function readText(env: AppEnv, key: string): Promise<string | null> {
  return withR2Retry(async () => {
    const obj = await env.FILES.get(key);
    return obj ? await obj.text() : null;
  });
}
async function writeText(env: AppEnv, key: string, text: string): Promise<void> {
  await withR2Retry(() => env.FILES.put(key, text, JSON_PUT), WRITE_BACKOFF_MS);
}

// Per-isolate value memo (never stores Promises — Cloudflare Workers forbids
// resolving a Promise created by one request inside another request). Keeps
// expired values available as a fallback if R2 returns 10058 under a burst.
const memo = new Map<string, { until: number; value: unknown }>();
let memoGen = 0;
export const MEMO_MS = 5_000;
const STALE_COOLDOWN_MS = 5_000;

function memoGet<T>(key: string): T | undefined {
  const hit = memo.get(key);
  if (hit && hit.until > Date.now()) return hit.value as T;
  return undefined;
}
function memoStale<T>(key: string): T | undefined {
  return memo.get(key)?.value as T | undefined;
}
function memoSet(key: string, value: unknown, ttlMs = MEMO_MS) {
  memo.set(key, { until: Date.now() + ttlMs, value });
}
export function memoClear() {
  memoGen++;
  memo.clear();
}

async function readMemoised<T>(key: string, loader: () => Promise<T>, cacheValue: (v: T) => boolean = () => true): Promise<T> {
  const hit = memoGet<T>(key);
  if (hit !== undefined) return hit;

  const gen = memoGen;
  try {
    const value = await loader();
    if (gen === memoGen && cacheValue(value)) memoSet(key, value);
    return value;
  } catch (err) {
    if (isR2TransientError(err)) {
      const stale = memoStale<T>(key);
      if (stale !== undefined) {
        if (gen === memoGen) memoSet(key, stale, STALE_COOLDOWN_MS);
        return stale;
      }
    }
    throw err;
  }
}

export async function getManifest(env: AppEnv, opts: { fresh?: boolean } = {}): Promise<Manifest> {
  if (opts.fresh) {
    const raw = await readText(env, MANIFEST_KEY);
    const value = raw ? (JSON.parse(raw) as Manifest) : {};
    memoSet(MANIFEST_KEY, value);
    return value;
  }
  return readMemoised(MANIFEST_KEY, async () => {
    const raw = await readText(env, MANIFEST_KEY);
    return raw ? (JSON.parse(raw) as Manifest) : {};
  });
}

function getMemoText(env: AppEnv, key: string): Promise<string | null> {
  return readMemoised(key, () => readText(env, key), (v) => v !== null);
}

export function getResourceRaw(env: AppEnv, name: ResourceName): Promise<string | null> {
  return getMemoText(env, resKey(name));
}

export function getEmbeddedRaw(env: AppEnv, name: ResourceName): Promise<string | null> {
  return getMemoText(env, embeddedKey(name));
}

export async function putEmbedded(env: AppEnv, name: ResourceName, stored: StoredResource): Promise<void> {
  await writeText(env, embeddedKey(name), JSON.stringify(stored));
}

export async function getResource<T>(env: AppEnv, name: ResourceName): Promise<StoredResource<T> | null> {
  const raw = await getResourceRaw(env, name);
  return raw ? (JSON.parse(raw) as StoredResource<T>) : null;
}

export interface PutResult {
  changed: boolean;
  hash: string;
}

/**
 * Stores a resource if its content hash changed. `hashInput` lets a job hash
 * a projection of the data (e.g. news without volatile view counts).
 */
export async function putResource<T>(
  env: AppEnv,
  name: ResourceName,
  data: T,
  opts: { sourceUpdatedAt?: string | null; hashInput?: unknown } = {},
): Promise<PutResult> {
  const hash = await contentHash(opts.hashInput ?? data);
  const manifest = await getManifest(env, { fresh: true });
  const previous = manifest[name];
  if (previous?.hash === hash) return { changed: false, hash };

  const entry: ManifestEntry = { hash, updatedAt: nowIso(), sourceUpdatedAt: opts.sourceUpdatedAt ?? null };
  const stored: StoredResource<T> = { name, ...entry, data };
  await writeText(env, resKey(name), JSON.stringify(stored));
  await writeText(env, MANIFEST_KEY, JSON.stringify({ ...manifest, [name]: entry }));
  memoClear();
  return { changed: true, hash };
}

export async function getState<T>(env: AppEnv, job: string): Promise<T | null> {
  const raw = await readText(env, stateKey(job));
  return raw ? (JSON.parse(raw) as T) : null;
}
export async function putState<T>(env: AppEnv, job: string, state: T): Promise<void> {
  await writeText(env, stateKey(job), JSON.stringify(state));
}

// ---- files (R2) ------------------------------------------------------------

export const fileKey = (sha256: string) => `files/${sha256}.pdf`;
export const filePath = (sha256: string) => `/v1/files/${sha256}.pdf`;

export async function putFile(env: AppEnv, sha256: string, bytes: Uint8Array, meta: Record<string, string>): Promise<void> {
  const key = fileKey(sha256);
  const existing = await withR2Retry(() => env.FILES.head(key), WRITE_BACKOFF_MS); // content-addressed: already there
  if (existing && existing.size === bytes.byteLength) return;
  await withR2Retry(
    () =>
      env.FILES.put(key, bytes, {
        httpMetadata: { contentType: "application/pdf", cacheControl: "public, max-age=31536000, immutable" },
        customMetadata: { ...meta, sha256 },
      }),
    WRITE_BACKOFF_MS,
  );
}

// ---- cron lock -------------------------------------------------------------
// Create-if-absent (`If-None-Match: *`). A held lock is only taken over once
// its stored `acquiredAt` is older than the TTL, and only with `etagMatches`
// on the object we inspected, so two contenders can never both win. A crashed
// run therefore blocks the cron for at most one TTL.

interface LockBody {
  token: string;
  acquiredAt: string;
}

export async function acquireLock(env: AppEnv, name: string, ttlSeconds = 60, now = Date.now()): Promise<string | null> {
  const key = lockKey(name);
  const token = crypto.randomUUID();
  const body = JSON.stringify({ token, acquiredAt: new Date(now).toISOString() } satisfies LockBody);
  const options = (onlyIf: R2Conditional | Headers): R2PutOptions => ({ ...JSON_PUT, onlyIf });

  for (let attempt = 0; attempt < 2; attempt++) {
    if (await withR2Retry(() => env.FILES.put(key, body, options(new Headers({ "If-None-Match": "*" }))), WRITE_BACKOFF_MS)) return token;
    const current = await withR2Retry(async () => {
      const obj = await env.FILES.get(key);
      return obj ? { etag: obj.etag, text: await obj.text() } : null;
    });
    if (!current) continue; // released between our two calls: try to create again
    let held: Partial<LockBody> | null = null;
    try {
      held = JSON.parse(current.text) as Partial<LockBody>;
    } catch {
      // unreadable lock body counts as expired
    }
    if (held?.token === token) return token; // conditional put landed right before a transient R2 10001 response
    const acquiredAt = Date.parse(held?.acquiredAt ?? "");
    if (Number.isFinite(acquiredAt) && now - acquiredAt < ttlSeconds * 1000) return null;
    return (await withR2Retry(() => env.FILES.put(key, body, options({ etagMatches: current.etag })), WRITE_BACKOFF_MS)) ? token : null;
  }
  return null;
}

export async function releaseLock(env: AppEnv, name: string, token: string): Promise<void> {
  const key = lockKey(name);
  const current = await withR2Retry(async () => {
    const obj = await env.FILES.get(key);
    return obj ? await obj.text() : null;
  });
  if (!current) return;
  let held: Partial<LockBody> | null = null;
  try {
    held = JSON.parse(current) as Partial<LockBody>;
  } catch {
    return;
  }
  if (held.token === token) await withR2Retry(() => env.FILES.delete(key), WRITE_BACKOFF_MS);
}
