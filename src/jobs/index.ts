// Scheduler. One cron tick per minute; each job decides from Berlin time and
// its own last run whether it is due. Jobs run sequentially under an R2 lock so
// there is exactly one writer to the manifest at any time.
import type { AppEnv } from "../env";
import { berlinTime, minutesSince, nowIso } from "../lib/time";
import { evaluateRun } from "../alerts";
import { acquireLock, getState, putState, releaseLock } from "../store";
import { refreshEvents } from "./events";
import { gcFiles } from "./gc";
import { refreshKollegium } from "./kollegium";
import { refreshNews } from "./news";
import { refreshSchedules } from "./schedules";
import { refreshSubstitutions } from "./substitutions";
import type { JobResult } from "./types";
import { refreshWeather } from "./weather";

export type JobName = "substitutions" | "schedules" | "news" | "events" | "weather" | "kollegium" | "gc";
export const JOB_NAMES: JobName[] = ["substitutions", "weather", "news", "events", "schedules", "kollegium", "gc"];

const RUNNERS: Record<JobName, (env: AppEnv) => Promise<JobResult>> = {
  substitutions: refreshSubstitutions,
  schedules: refreshSchedules,
  news: refreshNews,
  events: refreshEvents,
  weather: refreshWeather,
  kollegium: refreshKollegium,
  gc: gcFiles,
};

/** Minutes between runs, given the Berlin wall clock and whether the job's last run failed. */
export function intervalMinutes(job: JobName, t = berlinTime(), lastFailed = false): number {
  switch (job) {
    case "substitutions":
      if (!t.isWeekend && t.hour >= 6 && t.hour < 16) return 1; // school day: live
      if (!t.isWeekend && t.hour >= 16 && t.hour < 22) return 5; // afternoon edits
      if (t.hour >= 5 && t.hour < 22) return 10;
      return 30;
    case "weather":
      return 10;
    case "news":
      return 15;
    case "events":
      return 60;
    case "schedules":
      return 60;
    case "kollegium":
      // the staff list changes a few times a year: once a day, retry a failure after 3 h
      return lastFailed ? 3 * 60 : 24 * 60;
    case "gc":
      return 24 * 60;
  }
}

interface RunState {
  lastRunAt?: Partial<Record<JobName, string>>;
  lastResult?: Partial<Record<JobName, JobResult & { at: string; ms: number }>>;
}

export async function runDueJobs(env: AppEnv, opts: { force?: JobName[] | "all" } = {}): Promise<{ ran: JobResult[]; skipped: JobName[]; locked?: boolean }> {
  const hasForce = opts.force === "all" || (Array.isArray(opts.force) && opts.force.length > 0);
  if (!hasForce) {
    const pre = (await getState<RunState>(env, "runs")) ?? {};
    const tPre = berlinTime();
    const anyDue = JOB_NAMES.some(
      (job) => minutesSince(pre.lastRunAt?.[job]) >= intervalMinutes(job, tPre, !!pre.lastResult?.[job]?.error) - 0.25,
    );
    if (!anyDue) return { ran: [], skipped: [...JOB_NAMES] };
  }
  const token = await acquireLock(env, "cron", 120);
  if (!token) return { ran: [], skipped: JOB_NAMES, locked: true };
  try {
    const run = (await getState<RunState>(env, "runs")) ?? {};
    run.lastRunAt ??= {};
    run.lastResult ??= {};
    const t = berlinTime();
    const ran: JobResult[] = [];
    const skipped: JobName[] = [];

    for (const job of JOB_NAMES) {
      const forced = opts.force === "all" || (Array.isArray(opts.force) && opts.force.includes(job));
      const due = forced || minutesSince(run.lastRunAt[job]) >= intervalMinutes(job, t, !!run.lastResult[job]?.error) - 0.25;
      if (!due) {
        skipped.push(job);
        continue;
      }
      const started = Date.now();
      let result: JobResult;
      try {
        result = await RUNNERS[job](env);
      } catch (e) {
        result = { job, changed: false, error: e instanceof Error ? `${e.message}` : String(e), notes: [] };
      }
      run.lastRunAt[job] = nowIso();
      run.lastResult[job] = { ...result, at: run.lastRunAt[job]!, ms: Date.now() - started };
      ran.push(result);
      if (result.changed || result.error) {
        console.log(JSON.stringify({ job, changed: result.changed, ms: Date.now() - started, error: result.error, notes: result.notes.slice(0, 8) }));
      }
    }
    if (ran.length > 0) await putState(env, "runs", run);
    // e-mail the owner about failures; never let alerting break the run itself
    await evaluateRun(env, ran).catch((e) => console.log(JSON.stringify({ alerts: "evaluate failed", error: e instanceof Error ? e.message : String(e) })));
    return { ran, skipped };
  } finally {
    await releaseLock(env, "cron", token).catch((e) =>
      console.log(JSON.stringify({ lock: "release failed", error: e instanceof Error ? e.message : String(e) })),
    );
  }
}

export async function getRunState(env: AppEnv): Promise<RunState> {
  return (await getState<RunState>(env, "runs")) ?? {};
}
