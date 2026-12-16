import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CiFeed } from "../lib/ci";
import type { CiJob, CiJobs as Jobs, CiState } from "../types";
import { CiJobs } from "./CiJobs";
import { CiMark } from "./CiMark";

const openUrl = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));

const job = (name: string, over: Partial<CiJob> = {}): CiJob => ({
  name,
  project: "github.com/me/repo",
  group: "CI",
  state: "passed",
  note: null,
  url: `https://ci.example/${name}`,
  started: "2026-12-16T04:00:00Z",
  finished: "2026-12-16T04:01:20Z",
  ...over,
});

function feed(state: CiState, jobs: CiJob[] = [], over: Partial<Jobs> = {}) {
  const answer: Jobs = { state, jobs, more: false, retryIn: null, ...over };
  const ci = new CiFeed({
    states: (ids) =>
      Promise.resolve({
        available: true,
        signIn: null,
        states: Object.fromEntries(ids.map((id) => [id, state])),
        incomplete: [],
        retryIn: null,
      }),
    jobs: () => Promise.resolve(answer),
    commitTime: () => 0,
  });
  ci.run(true);
  return ci;
}

const onSignIn = vi.fn();
beforeEach(() => openUrl.mockClear());

describe("CiJobs", () => {
  it("offers to sign in when the remotes that could be asked have nothing", async () => {
    const ci = new CiFeed({
      states: () =>
        Promise.resolve({ available: true, signIn: "github", states: { c1: "none" }, incomplete: [], retryIn: null }),
      jobs: () => Promise.resolve(null),
      commitTime: () => 0,
    });
    ci.run(true);
    ci.want("c1");
    render(<CiJobs ci={ci} id="c1" onSignIn={onSignIn} />);
    await waitFor(() => expect(ci.state("c1")).toBe("none"));
    expect(await screen.findByRole("button", { name: "Sign in to GitHub" })).toBeVisible();
  });

  it("offers to sign in when that's what it takes, until that's hidden", async () => {
    const user = userEvent.setup();
    const ci = new CiFeed({
      states: () => Promise.resolve({ available: false, signIn: "github", states: {}, incomplete: [], retryIn: null }),
      jobs: () => Promise.resolve(null),
      commitTime: () => 0,
    });
    ci.run(true);
    const { container } = render(<CiJobs ci={ci} id="c1" onSignIn={onSignIn} />);
    expect(container).toBeEmptyDOMElement();
    await user.click(await screen.findByRole("button", { name: "Sign in to GitHub" }));
    expect(onSignIn).toHaveBeenCalledWith("github");
    await user.click(screen.getByRole("button", { name: "Hide" }));
    expect(container).toBeEmptyDOMElement();
  });

  it("lists what ran and opens a job's log", async () => {
    const user = userEvent.setup();
    const jobs = [job("test", { state: "failed" }), job("build"), job("review", { url: null, state: "running" })];
    render(<CiJobs ci={feed("failed", jobs)} id="c1" onSignIn={onSignIn} />);
    const test = await screen.findByRole("button", { name: /test/ });
    expect(screen.getByRole("heading")).toHaveTextContent("CI · 1 failed, 1 running, 1 passed");
    expect(test).toHaveTextContent("1m 20s");
    await user.click(test);
    expect(openUrl).toHaveBeenCalledWith("https://ci.example/test");
    expect(screen.getByRole("button", { name: /review/ })).toBeDisabled();
  });

  it("tells an empty list from one that hasn't come", async () => {
    const { unmount } = render(<CiJobs ci={feed("passed")} id="c1" onSignIn={onSignIn} />);
    expect(await screen.findByText("No jobs are listed for this commit.")).toBeVisible();
    unmount();
    render(<CiJobs ci={feed("passed", [], { retryIn: 30 })} id="c1" onSignIn={onSignIn} />);
    expect(await screen.findByText("Can't get the jobs right now.")).toBeVisible();
  });

  it("keeps jobs with alike names apart, and says where each ran", async () => {
    const errors = vi.spyOn(console, "error");
    const jobs = [
      job("test", { group: "CI/Linux" }),
      job("Linux/test", { group: "CI" }),
      job("test", { group: "CI/Linux", project: "github.com/team/repo" }),
    ];
    render(<CiJobs ci={feed("passed", jobs, { retryIn: 30 })} id="c1" onSignIn={onSignIn} />);
    expect(await screen.findAllByRole("listitem")).toHaveLength(3);
    expect(screen.getAllByTitle(/github.com\/team\/repo/)).toHaveLength(1);
    expect(screen.getByText("Some jobs may be missing.")).toBeVisible();
    // React complains here about rows with the same key.
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("keeps a long list short until asked", async () => {
    const user = userEvent.setup();
    const jobs = Array.from({ length: 10 }, (_, i) => job(`job-${i}`));
    render(<CiJobs ci={feed("passed", jobs)} id="c1" onSignIn={onSignIn} />);
    await user.click(await screen.findByRole("button", { name: "Show 4 more" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(10);
  });
});

describe("CiMark", () => {
  it("shows how CI went, and nothing without it", async () => {
    const none = feed("none");
    render(
      <>
        <CiMark ci={feed("passed")} id="c1" />
        <CiMark ci={none} id="c2" />
      </>,
    );
    expect(await screen.findByRole("img", { name: "CI passed" })).toBeVisible();
    await waitFor(() => expect(none.state("c2")).toBe("none"));
    expect(screen.getAllByRole("img")).toHaveLength(1);
  });

  it("only asks for what can be seen in a list that scrolls", async () => {
    let see: (seen: boolean) => void = () => {};
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(private report: (entries: { target: Element; isIntersecting: boolean }[]) => void) {}
        observe(target: Element) {
          see = (isIntersecting) => this.report([{ target, isIntersecting }]);
        }
        unobserve() {}
      },
    );
    const ci = feed("failed");
    const want = vi.spyOn(ci, "want");
    render(<CiMark ci={ci} id="c1" scrolls />);
    expect(want).not.toHaveBeenCalled();
    see(false);
    expect(want).not.toHaveBeenCalled();
    see(true);
    expect(want).toHaveBeenCalledWith("c1");
    expect(await screen.findByRole("img", { name: "CI failed" })).toBeVisible();
    vi.unstubAllGlobals();
  });
});
