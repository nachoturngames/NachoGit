import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CiJob, CiJobs, CiState, CiStates } from "../types";
import { CiFeed, goodFor, jobCounts, jobDuration } from "./ci";

const START = Date.UTC(2026, 11, 16);
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;

const job = (name: string, state: CiJob["state"], over: Partial<CiJob> = {}): CiJob => ({
  name,
  group: null,
  state,
  note: null,
  url: null,
  started: null,
  finished: null,
  ...over,
});

/** A feed whose forge knows `says`, in a repository of commits made just now unless `ages` (ms) has them. */
function setUp(says: Record<string, CiState>, ages: Record<string, number> = {}) {
  const states = vi.fn((ids: string[]): Promise<CiStates> =>
    Promise.resolve({
      available: true,
      states: Object.fromEntries(ids.filter((id) => id in says).map((id) => [id, says[id]])),
      retryIn: null,
    }),
  );
  const jobs = vi.fn((id: string): Promise<CiJobs | null> =>
    Promise.resolve({
      state: says[id],
      jobs: [job("test", says[id] === "pending" ? "running" : "passed")],
      more: false,
      retryIn: null,
    }),
  );
  const feed = new CiFeed({ states, jobs, commitTime: (id) => (START - (ages[id] ?? 0)) / SECOND });
  feed.run(true);
  return { feed, states, jobs, says };
}

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => void vi.useFakeTimers({ now: START }));
afterEach(() => void vi.useRealTimers());

describe("CiFeed", () => {
  it("asks once for everything on screen, after scrolling stops", async () => {
    const { feed, states } = setUp({ a: "passed", b: "failed", c: "none" });
    const leave = feed.want("gone");
    feed.want("a");
    await wait(200);
    leave();
    feed.want("b");
    feed.want("c");
    await wait(200);
    expect(states).not.toHaveBeenCalled();
    await wait(100);
    expect(states.mock.calls).toEqual([[["a", "b", "c"]]]);
    expect([feed.state("a"), feed.state("b"), feed.state("c")]).toEqual(["passed", "failed", "none"]);
  });

  it("tells those listening", async () => {
    const { feed } = setUp({ a: "passed" });
    const listener = vi.fn();
    const stop = feed.subscribe(listener);
    feed.want("a");
    await wait(SECOND);
    expect(listener).toHaveBeenCalledTimes(1);
    stop();
  });

  it("asks often while something runs, and never again about an old result", async () => {
    const { feed, states, says } = setUp({ new: "pending", old: "failed" }, { old: 30 * DAY });
    feed.want("new");
    feed.want("old");
    await wait(MINUTE);
    expect(states).toHaveBeenCalledTimes(4);
    expect(states).toHaveBeenLastCalledWith(["new"]);

    says.new = "passed";
    await wait(20 * SECOND);
    expect(feed.state("new")).toBe("passed");
    const before = states.mock.calls.length;
    await wait(4 * MINUTE);
    expect(states).toHaveBeenCalledTimes(before);
    // Two days on, it won't change any more.
    await wait(2 * DAY);
    const settled = states.mock.calls.length;
    await wait(DAY);
    expect(states).toHaveBeenCalledTimes(settled);
  });

  it("remembers what has scrolled away", async () => {
    const { feed, states } = setUp({ a: "passed" }, { a: 2 * DAY });
    feed.want("a")();
    feed.want("a");
    await wait(SECOND);
    feed.want("a")();
    await wait(SECOND);
    expect(feed.state("a")).toBe("passed");
    expect(states).toHaveBeenCalledTimes(1);
  });

  it("keeps up with a running commit that was scrolled back to", async () => {
    const { feed, states } = setUp({ a: "pending", b: "passed" }, { b: 2 * DAY });
    const leave = feed.want("a");
    await wait(SECOND);
    leave();
    feed.want("b");
    await wait(5 * SECOND);
    expect(states).toHaveBeenCalledTimes(2);
    feed.want("a");
    await wait(15 * SECOND);
    expect(states).toHaveBeenCalledTimes(3);
  });

  it("asks nothing while hidden", async () => {
    const { feed, states } = setUp({ a: "pending" });
    feed.want("a");
    await wait(SECOND);
    feed.run(false);
    await wait(10 * MINUTE);
    expect(states).toHaveBeenCalledTimes(1);
    feed.run(true);
    await wait(SECOND);
    expect(states).toHaveBeenCalledTimes(2);
  });

  it("asks about a local commit again only once refs have moved", async () => {
    const { feed, states, says } = setUp({ a: "local" }, { a: 30 * DAY });
    feed.want("a");
    await wait(DAY);
    expect(states).toHaveBeenCalledTimes(1);

    // Pushed. CI hasn't noticed yet, so keep asking, however old the commit is.
    says.a = "none";
    feed.recheck();
    await wait(SECOND);
    expect(feed.state("a")).toBe("none");
    says.a = "pending";
    await wait(21 * SECOND);
    expect(feed.state("a")).toBe("pending");
  });

  it("leaves it for a while when there's no one to ask, unless the user comes back", async () => {
    const { feed, states } = setUp({});
    states.mockResolvedValue({ available: false, states: {}, retryIn: null });
    feed.want("a");
    await wait(4 * MINUTE);
    expect(states).toHaveBeenCalledTimes(1);
    feed.lookAgain();
    await wait(SECOND);
    expect(states).toHaveBeenCalledTimes(2);
    // Flicking between windows doesn't count.
    feed.lookAgain();
    await wait(SECOND);
    expect(states).toHaveBeenCalledTimes(2);
  });

  it("waits as long as it's told to, and keeps what did come", async () => {
    const { feed, states } = setUp({ a: "passed", b: "passed" });
    states.mockResolvedValueOnce({ available: true, states: { a: "passed" }, retryIn: 30 });
    feed.want("a");
    feed.want("b");
    await wait(29 * SECOND);
    expect(states).toHaveBeenCalledTimes(1);
    expect(feed.state("a")).toBe("passed");
    expect(feed.state("b")).toBeUndefined();
    await wait(2 * SECOND);
    expect(feed.state("b")).toBe("passed");
  });

  it("doesn't hammer a backend that fails or leaves a commit out", async () => {
    const { feed, states } = setUp({});
    states.mockRejectedValueOnce(new Error("git is gone"));
    feed.want("a");
    await wait(50 * SECOND);
    expect(states).toHaveBeenCalledTimes(1);
    await wait(15 * SECOND);
    expect(states).toHaveBeenCalledTimes(2);
    expect(feed.state("a")).toBe("none");
  });

  it("reads the jobs of the open commit, and again when its state changes", async () => {
    const { feed, jobs, says } = setUp({ a: "pending", b: "none" });
    const close = feed.openJobs("a");
    await wait(SECOND);
    expect(jobs).toHaveBeenCalledTimes(1);
    expect(feed.jobs("a")?.jobs[0].state).toBe("running");

    says.a = "passed";
    await wait(20 * SECOND);
    expect(feed.state("a")).toBe("passed");
    expect(feed.jobs("a")?.state).toBe("passed");
    close();

    jobs.mockClear();
    feed.openJobs("b");
    await wait(MINUTE);
    expect(jobs).not.toHaveBeenCalled();
  });
});

describe("goodFor", () => {
  it("gives new commits without CI a moment for it to start", () => {
    expect(goodFor("none", MINUTE)).toBeLessThan(MINUTE);
    expect(goodFor("none", 2 * DAY)).toBe(Infinity);
  });
});

describe("jobs", () => {
  it("are counted by how they went", () => {
    const jobs = [job("a", "failed"), job("b", "running"), job("c", "waiting"), job("d", "passed")];
    expect(jobCounts(jobs)).toBe("1 failed, 2 running, 1 passed");
  });

  it("say how long they took", () => {
    const took = (started: string | null, finished: string | null) =>
      jobDuration(job("a", "passed", { started, finished }));
    expect(took("2026-12-16T04:02:43Z", "2026-12-16T04:03:36Z")).toBe("53s");
    expect(took("2026-12-16T04:02:43Z", "2026-12-16T04:08:43Z")).toBe("6m 0s");
    expect(took("2026-12-16T04:00:00Z", "2026-12-16T05:08:43Z")).toBe("1h 8m");
    expect(took("2026-12-16T04:02:43Z", "2026-12-16T04:02:43Z")).toBeNull();
    expect(took("2026-12-16T04:02:43Z", null)).toBeNull();
  });
});
