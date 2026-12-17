import type { AccountPage, CiJob, CiJobs, CiState, CiStates, JobState } from "../types";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How long what's on screen has to stay put before asking about it. */
const SETTLE = 250;
/** Commits due this much later are asked about along with the ones due now. */
const TOGETHER = 10 * SECOND;
/** How long to leave it when there's no one to ask. */
const UNAVAILABLE = 5 * MINUTE;
/** How long to leave it when asking went wrong. */
const BROKEN = MINUTE;
/** Coming back to the window looks for an account again if the last time was longer ago than this. */
const LOOK_AGAIN = 10 * SECOND;

/**
 * How long an answer is good for, `age` ms after the commit was made or
 * pushed. What's running is asked about often. A finished result can still
 * change, as jobs are run again or start late, but not on an old commit.
 */
export function goodFor(state: CiState, age: number): number {
  switch (state) {
    case "pending":
      return age < HOUR ? 15 * SECOND : age < DAY ? MINUTE : 5 * MINUTE;
    case "failed":
      // Often run again soon.
      return age < DAY ? MINUTE : age < 7 * DAY ? 5 * MINUTE : Infinity;
    case "passed":
      return age < DAY ? 5 * MINUTE : Infinity;
    case "none":
      // CI takes a moment to notice a push.
      return age < 10 * MINUTE ? 20 * SECOND : age < DAY ? 5 * MINUTE : Infinity;
    case "local":
      // Until a push, which `recheck` hears about.
      return Infinity;
  }
}

/** What matters most first, when not everyone has answered. */
const WEIGHT: Record<CiState, number> = { failed: 4, pending: 3, passed: 2, none: 1, local: 0 };

interface Known {
  state: CiState;
  /** When that was the answer; -Infinity to ask again as soon as possible. */
  at: number;
  /** When it was first seen on a remote, having been local before; else 0. */
  pushed: number;
}

/** Whether a feed has anyone to ask: some, none, not known yet, or not known as asking went wrong. */
export type CiAccess = "some" | "none" | "unknown" | "broken";

/** Whom a feed asks, and what it needs to know about the repository. */
export interface CiSource {
  states: (ids: string[]) => Promise<CiStates>;
  jobs: (id: string) => Promise<CiJobs | null>;
  /** When a commit was made, in seconds; undefined if it isn't known. */
  commitTime: (id: string) => number | undefined;
}

/**
 * What's known about the CI of one repository's commits. The marks on screen
 * say which commits they want; the feed asks about those, keeps the answers,
 * and asks again when they may have changed. It only works while running.
 */
export class CiFeed {
  private known = new Map<string, Known>();
  /** How many marks on screen want each commit. */
  private wanted = new Map<string, number>();
  /** The commit whose jobs are on screen. */
  private open: string | null = null;
  private lists = new Map<string, { answer: CiJobs; at: number }>();
  private listeners = new Set<() => void>();

  private running = false;
  private asking = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Don't ask before this, and when that was decided. */
  private hold = { until: 0, since: 0 };
  /** The account that would tell more, if one is missing. */
  private signInHelps: AccountPage | null = null;
  private reached: CiAccess = "unknown";
  /** Whether the jobs on screen go before the states, if both are due. */
  private jobsNext = false;
  /** Counts the times the refs moved. */
  private refs = 0;

  constructor(private source: CiSource) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  /** How CI went on a commit; undefined until it's known. */
  state(id: string): CiState | undefined {
    return this.known.get(id)?.state;
  }

  /** Which account is missing to ask a remote with, if one is. */
  wantsSignIn(): AccountPage | null {
    return this.signInHelps;
  }

  /** Whether there's anyone to ask. */
  access(): CiAccess {
    return this.reached;
  }

  /** What ran on a commit; undefined until it's known. */
  jobs(id: string): CiJobs | undefined {
    return this.lists.get(id)?.answer;
  }

  /** Keeps a commit's state up to date until the function returned is called. */
  want(id: string): () => void {
    this.wanted.set(id, (this.wanted.get(id) ?? 0) + 1);
    // Scrolling puts this off for as long as it brings up new rows.
    this.later(SETTLE);
    let wanting = true;
    return () => {
      if (!wanting) return;
      wanting = false;
      const left = (this.wanted.get(id) ?? 1) - 1;
      if (left > 0) this.wanted.set(id, left);
      else this.wanted.delete(id);
    };
  }

  /** Keeps a commit's jobs up to date, in place of any other's, until the function returned is called. */
  openJobs(id: string): () => void {
    this.open = id;
    const unwant = this.want(id);
    return () => {
      unwant();
      if (this.open === id) this.open = null;
    };
  }

  /** Starts or stops asking, as the repository is shown or hidden. */
  run(running: boolean) {
    this.running = running;
    if (running) this.later(SETTLE);
    else clearTimeout(this.timer);
  }

  /** The refs moved, so a commit that was only local may have been pushed. */
  recheck() {
    this.refs += 1;
    for (const known of this.known.values()) if (known.state === "local") known.at = -Infinity;
    this.later(SETTLE);
  }

  /** The user is back, and may have signed in to an account meanwhile. */
  lookAgain() {
    if (Date.now() - this.hold.since < LOOK_AGAIN) return;
    this.hold = { until: 0, since: 0 };
    this.later(SETTLE);
  }

  private later(ms: number) {
    clearTimeout(this.timer);
    if (this.running && ms !== Infinity) this.timer = setTimeout(() => void this.ask(), ms);
  }

  private age(id: string, now: number): number {
    const made = (this.source.commitTime(id) ?? 0) * SECOND;
    return now - Math.max(made, this.known.get(id)?.pushed ?? 0);
  }

  private dueIn(id: string, now: number): number {
    const known = this.known.get(id);
    // -Infinity plus a result that's good forever would be NaN.
    if (!known || known.at === -Infinity) return 0;
    return known.at + goodFor(known.state, this.age(id, now)) - now;
  }

  /** In how long the jobs on screen should be asked for again. */
  private jobsDueIn(now: number): number {
    if (this.open === null) return Infinity;
    const state = this.state(this.open);
    // Nothing ran, or that isn't known yet.
    if (state === undefined || state === "none" || state === "local") return Infinity;
    const list = this.lists.get(this.open);
    // With some missing, as soon as the wait is over.
    if (!list || list.answer.retryIn !== null || list.answer.state !== state) return 0;
    // A commit that failed may have jobs still running.
    const unfinished = list.answer.jobs.some((j) => j.state === "running" || j.state === "waiting");
    return list.at + goodFor(unfinished ? "pending" : state, this.age(this.open, now)) - now;
  }

  private async ask() {
    if (!this.running || this.asking) return;
    const now = Date.now();
    if (now < this.hold.until) return this.later(this.hold.until - now);

    const due = [...this.wanted.keys()].map((id) => [id, this.dueIn(id, now)] as const);
    const first = Math.min(Infinity, ...due.map(([, ms]) => ms));
    const jobsDue = this.jobsDueIn(now);
    if (first > 0 && jobsDue > 0) return this.later(Math.min(first, jobsDue));

    this.asking = true;
    try {
      // In turns when both are due: while one remote can't answer, the states always are.
      if (this.open !== null && jobsDue <= 0 && (this.jobsNext || first > 0)) {
        this.jobsNext = false;
        await this.askJobs(this.open);
      } else {
        this.jobsNext = true;
        await this.askStates(due.filter(([, ms]) => ms <= TOGETHER).map(([id]) => id));
      }
    } catch {
      // The backend has logged why.
      this.holdFor(BROKEN);
      this.reached = "broken";
      this.tell();
    } finally {
      this.asking = false;
    }
    this.later(0);
  }

  private async askStates(ids: string[]) {
    const refs = this.refs;
    const { available, signIn, states, incomplete, retryIn } = await this.source.states(ids);
    this.signInHelps = signIn;
    this.reached = available ? "some" : "none";
    if (!available) {
      this.holdFor(UNAVAILABLE);
      return this.tell();
    }
    const unsure = new Set(incomplete);
    for (const id of ids) {
      if (unsure.has(id)) this.learnSome(id, states[id]);
      // One that's left out for no reason won't be known next time either.
      else this.learn(id, states[id] ?? "none");
      // It may have been pushed since this was asked.
      if (states[id] === "local" && refs !== this.refs) this.expire(id);
    }
    if (retryIn !== null) this.holdFor(retryIn * SECOND);
    this.tell();
  }

  private async askJobs(id: string) {
    let answer: CiJobs | null = null;
    let wait = UNAVAILABLE;
    try {
      answer = await this.source.jobs(id);
    } catch {
      // The backend has logged why.
      wait = BROKEN;
    }
    if (answer) wait = (answer.retryIn ?? 0) * SECOND;
    else answer = { state: this.state(id) ?? "none", jobs: [], more: false, retryIn: wait / SECOND };

    if (answer.retryIn === null) {
      // The newest there is to know about the commit, too.
      this.learn(id, answer.state);
    } else {
      this.holdFor(wait);
      // Better the whole list from before than a part of the new one.
      const before = this.lists.get(id)?.answer;
      if (before && before.jobs.length > answer.jobs.length) answer = { ...before, retryIn: answer.retryIn };
    }
    this.lists.set(id, { answer, at: Date.now() });
    this.tell();
  }

  private learn(id: string, state: CiState) {
    const before = this.known.get(id);
    const now = Date.now();
    const pushed = before?.state === "local" && state !== "local" ? now : (before?.pushed ?? 0);
    this.known.set(id, { state, at: now, pushed });
  }

  /** Takes in what some remotes say about a commit, if anything, while others have yet to answer. */
  private learnSome(id: string, state: CiState | undefined) {
    const before = this.state(id);
    // What they said last time may be what's missing now.
    if (state !== undefined && (before === undefined || WEIGHT[state] > WEIGHT[before])) this.learn(id, state);
    this.expire(id);
  }

  /** Has a commit asked about again as soon as possible, showing what's known until then. */
  private expire(id: string) {
    const known = this.known.get(id);
    if (known) known.at = -Infinity;
  }

  private holdFor(ms: number) {
    const now = Date.now();
    this.hold = { until: now + ms, since: now };
  }

  private tell() {
    this.listeners.forEach((listener) => listener());
  }
}

/** How CI went, where it ran. */
export type CiRan = "passed" | "pending" | "failed";

export function ran(state: CiState | undefined): state is CiRan {
  return state === "passed" || state === "pending" || state === "failed";
}

export const CI_LABEL: Record<CiRan, string> = {
  passed: "CI passed",
  pending: "CI is running",
  failed: "CI failed",
};

export const JOB_LABEL: Record<JobState, string> = {
  failed: "Failed",
  warned: "Failed, but allowed to",
  running: "Running",
  waiting: "Waiting",
  cancelled: "Cancelled",
  passed: "Passed",
  skipped: "Skipped",
};

/** "2 failed, 1 running, 7 passed". */
export function jobCounts(jobs: CiJob[]): string {
  const count = (...states: JobState[]) => jobs.filter((j) => states.includes(j.state)).length;
  return (
    [
      [count("failed"), "failed"],
      [count("warned"), "failed but allowed to"],
      [count("running", "waiting"), "running"],
      [count("cancelled"), "cancelled"],
      [count("passed"), "passed"],
      [count("skipped"), "skipped"],
    ] as const
  )
    .filter(([n]) => n > 0)
    .map(([n, what]) => `${n} ${what}`)
    .join(", ");
}

/** How long a finished job took, such as "1m 20s". */
export function jobDuration(job: CiJob): string | null {
  if (!job.started || !job.finished) return null;
  const seconds = Math.round((Date.parse(job.finished) - Date.parse(job.started)) / SECOND);
  // A skipped job can finish before it starts.
  if (!(seconds > 0)) return null;
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  if (h > 0) return `${h}h ${m}m`;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}
