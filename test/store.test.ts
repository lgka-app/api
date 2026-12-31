import { syncTargets } from "../src/env";
import { embedPdfs } from "../src/embed";
import { checkBatch, MAX_ARTICLES } from "../src/limits";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../src/env";
import { JOB_NAMES, runDueJobs } from "../src/jobs";
import { gcFiles } from "../src/jobs/gc";
import {
  acquireLock,
  getManifest,
  getResource,
  getState,
  lockKey,
  MEMO_MS,
  memoClear,
  putFile,
  putResource,
  putState,
  releaseLock,
  stateKey,
  withR2Retry,
} from "../src/store";

/** In-memory R2 bucket with the conditional-write semantics the store relies on. */
class FakeR2 {
  objects = new Map<string, { text: string; etag: string; uploaded: Date }>();
  private seq = 0;

  private passes(key: string, onlyIf: R2Conditional | Headers | undefined): boolean {
    const cur = this.objects.get(key);
    if (!onlyIf) return true;
    if (onlyIf instanceof Headers) {
      const inm = onlyIf.get("If-None-Match");
      if (inm === "*") return !cur;
      const im = onlyIf.get("If-Match");
      if (im) return !!cur && (im === "*" || im === cur.etag);
      return true;
    }
    if (onlyIf.etagMatches !== undefined && (!cur || cur.etag !== onlyIf.etagMatches)) return false;
    if (onlyIf.etagDoesNotMatch !== undefined && cur && cur.etag === onlyIf.etagDoesNotMatch) return false;
    return true;
  }

  async put(key: string, value: string | Uint8Array, opts?: R2PutOptions) {
    if (!this.passes(key, opts?.onlyIf)) return null;
    const text = typeof value === "string" ? value : new TextDecoder().decode(value);
    const obj = { text, etag: `e${++this.seq}`, uploaded: new Date() };
    this.objects.set(key, obj);
    return { key, etag: obj.etag, size: text.length, uploaded: obj.uploaded };
  }
  async get(key: string) {
    const obj = this.objects.get(key);
    return obj ? { key, etag: obj.etag, size: obj.text.length, uploaded: obj.uploaded, text: async () => obj.text } : null;
  }
  async head(key: string) {
    return this.get(key);
  }
  async delete(key: string) {
    this.objects.delete(key);
  }
  async list(opts: R2ListOptions) {
    const objects = [...this.objects.entries()]
      .filter(([k]) => k.startsWith(opts.prefix ?? ""))
      .map(([key, o]) => ({ key, etag: o.etag, size: o.text.length, uploaded: o.uploaded }));
    return { objects, truncated: false };
  }
}

let bucket: FakeR2;
let env: AppEnv;
beforeEach(() => {
  memoClear();
  bucket = new FakeR2();
  env = { FILES: bucket as unknown as R2Bucket } as AppEnv;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("R2 store", () => {
  it("writes resource + manifest under data/ and reads them back", async () => {
    const first = await putResource(env, "events", { events: [1] }, { sourceUpdatedAt: "x" });
    expect(first.changed).toBe(true);
    expect([...bucket.objects.keys()].sort()).toEqual(["data/manifest.json", "data/res/events.json"]);
    const stored = await getResource<{ events: number[] }>(env, "events");
    expect(stored).toMatchObject({ name: "events", hash: first.hash, sourceUpdatedAt: "x", data: { events: [1] } });
    expect((await getManifest(env, { fresh: true })).events?.hash).toBe(first.hash);

    const etag = bucket.objects.get("data/res/events.json")!.etag;
    expect(await putResource(env, "events", { events: [1] })).toEqual({ changed: false, hash: first.hash });
    expect(bucket.objects.get("data/res/events.json")!.etag).toBe(etag);
  });

  it("stores job state as JSON", async () => {
    expect(await getState(env, "news")).toBeNull();
    await putState(env, "news", { etag: "abc" });
    expect(bucket.objects.has("data/state/news.json")).toBe(true);
    expect(await getState(env, "news")).toEqual({ etag: "abc" });
  });

  it("retries up to twice on R2 10058 simultaneous-read rate limit", async () => {
    await putResource(env, "weather", { temp: 12 });
    memoClear();

    let calls = 0;
    const realGet = bucket.get.bind(bucket);
    bucket.get = async (key: string) => {
      calls++;
      if (calls <= 2) throw new Error("get: Reduce your rate of simultaneous reads on the same object. (10058)");
      return realGet(key);
    };

    const manifest = await getManifest(env);
    expect(calls).toBe(3);
    expect(manifest.weather).toBeDefined();
  });

  it("propagates non-10058 errors instead of masking real failures", async () => {
    await putResource(env, "weather", { temp: 12 });
    const first = await getManifest(env);
    expect(first.weather).toBeDefined();
    memoClear();

    bucket.get = async () => {
      throw new Error("boom: unexpected R2 error");
    };
    await expect(getManifest(env)).rejects.toThrow("boom: unexpected R2 error");
  });

  it("falls back to stale memo when R2 10058 persists after TTL expiry", async () => {
    const t0 = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    await putResource(env, "weather", { temp: 15 });
    const first = await getManifest(env);
    expect(first.weather).toBeDefined();

    // Expire memo TTL, then simulate persistent R2 10058 rate limiting
    nowSpy.mockReturnValue(t0 + MEMO_MS + 1_000);
    bucket.get = async () => {
      throw new Error("get: Reduce your rate of simultaneous reads on the same object. (10058)");
    };

    const fallback = await getManifest(env);
    expect(fallback).toEqual(first);
  });

  it("retries transient R2 10001 internal errors on putState, putResource, putFile and reads", async () => {
    let putFailures = 0;
    const realPut = bucket.put.bind(bucket);
    bucket.put = async (key, value, opts) => {
      if (putFailures < 2) {
        putFailures++;
        throw new Error("put: We encountered an internal error. Please try again. (10001)");
      }
      return realPut(key, value, opts);
    };

    await putState(env, "runs", { lastRunAt: { weather: "2026-12-17T07:14:00.000Z" } });
    expect(putFailures).toBe(2);
    expect(await getState(env, "runs")).toEqual({ lastRunAt: { weather: "2026-12-17T07:14:00.000Z" } });

    putFailures = 0;
    const res = await putResource(env, "weather", { temp: 4 });
    expect(res.changed).toBe(true);
    expect(putFailures).toBe(2);

    putFailures = 0;
    const sha = "b".repeat(64);
    await putFile(env, sha, new Uint8Array([1, 2, 3]), { source: "v_schueler_heute.pdf" });
    expect(putFailures).toBe(2);
    expect(bucket.objects.has(`files/${sha}.pdf`)).toBe(true);
  });

  it("falls back to stale memo when R2 10001 persists on reads after TTL expiry", async () => {
    const t0 = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    await putResource(env, "weather", { temp: 6 });
    const first = await getManifest(env);
    memoClear();
    // populate memo cleanly
    expect(await getManifest(env)).toEqual(first);

    nowSpy.mockReturnValue(t0 + MEMO_MS + 1_000);
    bucket.get = async () => {
      throw new Error("get: We encountered an internal error. Please try again. (10001)");
    };

    expect(await getManifest(env)).toEqual(first);
  });
});

describe("R2 cron lock", () => {
  const t0 = Date.parse("2026-09-12T10:00:00Z");

  it("is exclusive until released", async () => {
    const a = await acquireLock(env, "cron", 120, t0);
    expect(a).toBeTruthy();
    expect(await acquireLock(env, "cron", 120, t0 + 1000)).toBeNull();
    await releaseLock(env, "cron", "not-the-owner");
    expect(bucket.objects.has(lockKey("cron"))).toBe(true);
    await releaseLock(env, "cron", a!);
    expect(bucket.objects.has(lockKey("cron"))).toBe(false);
    expect(await acquireLock(env, "cron", 120, t0 + 2000)).toBeTruthy();
  });

  it("lets a new run take over a lock older than the TTL, exactly once", async () => {
    const crashed = await acquireLock(env, "cron", 120, t0);
    expect(crashed).toBeTruthy();
    expect(await acquireLock(env, "cron", 120, t0 + 119_000)).toBeNull();
    const next = await acquireLock(env, "cron", 120, t0 + 121_000);
    expect(next).toBeTruthy();
    expect(next).not.toBe(crashed);
    // the takeover rewrote acquiredAt, so a second contender at the same moment loses
    expect(await acquireLock(env, "cron", 120, t0 + 121_000)).toBeNull();
    // the crashed run waking up must not release the new owner's lock
    await releaseLock(env, "cron", crashed!);
    expect(bucket.objects.has(lockKey("cron"))).toBe(true);
  });

  it("loses the takeover when someone else replaced the stale lock first", async () => {
    await acquireLock(env, "cron", 120, t0);
    const realGet = bucket.get.bind(bucket);
    bucket.get = async (key: string) => {
      const seen = await realGet(key);
      // a competitor takes over between our read and our conditional write
      bucket.objects.set(key, { text: JSON.stringify({ token: "other", acquiredAt: new Date(t0 + 121_000).toISOString() }), etag: "competitor", uploaded: new Date() });
      return seen;
    };
    expect(await acquireLock(env, "cron", 120, t0 + 121_000)).toBeNull();
  });

  it("recovers when conditional put throws transient R2 10001 before or after persisting", async () => {
    let calls = 0;
    const realPut = bucket.put.bind(bucket);
    bucket.put = async (key, value, opts) => {
      calls++;
      if (calls === 1) {
        // Persist first, then throw ambiguous 10001 response
        await realPut(key, value, opts);
        throw new Error("put: We encountered an internal error. Please try again. (10001)");
      }
      return realPut(key, value, opts);
    };

    const token = await acquireLock(env, "cron", 120, t0);
    expect(token).toBeTruthy();
    bucket.put = realPut;
    await releaseLock(env, "cron", token!);
    expect(bucket.objects.has(lockKey("cron"))).toBe(false);
  });

  it("skips rewriting runs.json on idle cron ticks and swallows releaseLock errors", async () => {
    const nowIsoStr = new Date().toISOString();
    const lastRunAt = Object.fromEntries(JOB_NAMES.map((j) => [j, nowIsoStr]));
    await putState(env, "runs", { lastRunAt });

    let runsPuts = 0;
    const realPut = bucket.put.bind(bucket);
    bucket.put = async (key, value, opts) => {
      if (key === stateKey("runs")) runsPuts++;
      return realPut(key, value, opts);
    };
    bucket.delete = async () => {
      throw new Error("delete: permanent lock delete error");
    };

    const out = await runDueJobs(env);
    expect(out.ran).toEqual([]);
    expect(out.skipped).toEqual(JOB_NAMES);
    expect(runsPuts).toBe(0);
  });
});

describe("gc", () => {
  it("never deletes data/ or locks/ objects", async () => {
    const old = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    await putResource(env, "weather", { t: 1 });
    await putState(env, "runs", {});
    await acquireLock(env, "cron", 120);
    const orphan = `files/${"a".repeat(64)}.pdf`;
    await bucket.put(orphan, "pdf");
    for (const o of bucket.objects.values()) o.uploaded = old;

    const result = await gcFiles(env);
    expect(result.notes[0]).toBe("deleted 1, kept 0, referenced 0");
    expect([...bucket.objects.keys()].sort()).toEqual(["data/manifest.json", "data/res/weather.json", "data/state/runs.json", "locks/cron"]);
  });
});

describe("sync work limits", () => {
  it("preserves order and reads each resource once", () => {
    expect(syncTargets({ only: "news, schedules,news,unknown,schedules" })).toEqual(["news", "schedules"]);
  });
  it("stops a repeated continuation cursor before processing the page again", async () => {
    const list = vi.spyOn(bucket, "list").mockImplementation(async () => ({ objects: [], truncated: true, cursor: "same" }));
    await expect(gcFiles(env)).rejects.toThrow("cursor");
    expect(list).toHaveBeenCalledTimes(2);
  });
  it("bounds even distinct pages", async () => {
    let n = 0;
    vi.spyOn(bucket, "list").mockImplementation(async () => ({ objects: [], truncated: true, cursor: String(++n) }));
    await expect(gcFiles(env)).rejects.toThrow("page limit");
    expect(n).toBe(10);
  });
  it("leaves surplus expired objects for later", async () => {
    for (let i=0; i<101; ++i) bucket.objects.set("files/"+String(i).padStart(64,"0")+".pdf", { text:"", etag:"", uploaded:new Date(0) });
    await expect(gcFiles(env)).rejects.toThrow("deletion limit");
    expect(bucket.objects.size).toBe(1);
  });
  it("rejects oversized embeds before reading files", async () => {
    const get = vi.spyOn(bucket, "get");
    const items = Array(25).fill({ pdf: { sha256:"a".repeat(64), bytes:1 } });
    await expect(embedPdfs(env,"schedules",{items})).rejects.toThrow("sync limit");
    expect(get).not.toHaveBeenCalled();
    expect(() => checkBatch(80,MAX_ARTICLES,"news")).not.toThrow();
    expect(() => checkBatch(81,MAX_ARTICLES,"news")).toThrow("sync limit");
  });
  it("allows at most four attempts even with longer backoff", async () => {
    const op = vi.fn(async () => { throw new Error("10043"); });
    await expect(withR2Retry(op,[0,0,0,0])).rejects.toThrow("10043");
    expect(op).toHaveBeenCalledTimes(4);
  });
});
