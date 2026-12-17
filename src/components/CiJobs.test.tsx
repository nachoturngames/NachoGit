import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CiFeed, type CiSource } from "../lib/ci";
import type { CiJob, CiJobs as Jobs, CiState } from "../types";
import { useCiTab } from "../useCiTab";
import { CiJobs, CiTabMark, JobList } from "./CiJobs";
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

/** The tab as the details have it: its mark, and the jobs under it. */
function Tab({ ci }: { ci: CiFeed }) {
  const tab = useCiTab(ci, "c1");
  return (
    tab && (
      <>
        <div data-testid="mark">
          <CiTabMark {...tab} />
        </div>
        <CiJobs ci={ci} id="c1" onSignIn={onSignIn} />
      </>
    )
  );
}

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
    render(<Tab ci={ci} />);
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
    const { container } = render(<Tab ci={ci} />);
    await user.click(await screen.findByRole("button", { name: "Sign in to GitHub" }));
    expect(onSignIn).toHaveBeenCalledWith("github");
    await user.click(screen.getByRole("button", { name: "Hide" }));
    expect(container).toBeEmptyDOMElement();
  });

  it("lists what ran and opens a job's log", async () => {
    const user = userEvent.setup();
    const jobs = [job("test", { state: "failed" }), job("build"), job("review", { url: null, state: "running" })];
    render(<Tab ci={feed("failed", jobs)} />);
    const test = await screen.findByRole("button", { name: /test/ });
    expect(screen.getByRole("img", { name: "CI failed" })).toBeVisible();
    expect(screen.getByTestId("mark")).toHaveTextContent(/^1$/);
    // Which workflow it's from only matters to tell two apart.
    expect(test).not.toHaveTextContent("CI");
    expect(test).toHaveAttribute("title", expect.stringContaining("Failed · CI"));
    expect(test).toHaveTextContent("1m 20s");
    await user.click(test);
    expect(openUrl).toHaveBeenCalledWith("https://ci.example/test");
    expect(screen.getByRole("button", { name: /review/ })).toBeDisabled();
  });

  it("tells an empty list from one that hasn't come", async () => {
    const { unmount } = render(<Tab ci={feed("passed")} />);
    expect(await screen.findByText("No jobs are listed for this commit.")).toBeVisible();
    unmount();
    render(<Tab ci={feed("passed", [], { retryIn: 30 })} />);
    expect(await screen.findByText("Can't get the jobs right now.")).toBeVisible();
  });

  it("keeps jobs with alike names apart, and says where each ran", async () => {
    const errors = vi.spyOn(console, "error");
    const jobs = [
      job("test", { group: "CI/Linux" }),
      job("Linux/test", { group: "CI" }),
      job("test", { group: "CI/Linux", project: "github.com/team/repo" }),
    ];
    render(<Tab ci={feed("passed", jobs, { retryIn: 30 })} />);
    expect(await screen.findAllByRole("listitem")).toHaveLength(3);
    expect(screen.getAllByTitle(/github.com\/team\/repo/)).toHaveLength(1);
    expect(screen.getAllByText("CI/Linux")).toHaveLength(2);
    expect(screen.getByText("Some jobs may be missing.")).toBeVisible();
    // React complains here about rows with the same key.
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("lists every job in a tab of its own, and elsewhere only some until asked", async () => {
    const user = userEvent.setup();
    const jobs = Array.from({ length: 10 }, (_, i) => job(`job-${i}`));
    const { unmount } = render(<Tab ci={feed("passed", jobs)} />);
    expect(await screen.findAllByRole("listitem")).toHaveLength(10);
    unmount();
    render(<JobList list={{ state: "passed", jobs, more: false, retryIn: null }} />);
    expect(screen.getByRole("heading")).toHaveTextContent("CI · 10 passed");
    await user.click(await screen.findByRole("button", { name: "Show 4 more" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(10);
  });
});

describe("a commit without CI", () => {
  const asks = (states: CiSource["states"]) => {
    const ci = new CiFeed({ states, jobs: () => Promise.resolve(null), commitTime: () => 0 });
    ci.run(true);
    return ci;
  };

  it("says why there's nothing to list", async () => {
    const { unmount } = render(<Tab ci={feed("none")} />);
    expect(await screen.findByText("Nothing ran on this commit.")).toBeVisible();
    unmount();
    const local = render(<Tab ci={feed("local")} />);
    expect(await screen.findByText("This commit hasn't been pushed yet.")).toBeVisible();
    local.unmount();
    render(<Tab ci={asks(() => Promise.reject(new Error("offline")))} />);
    expect(await screen.findByText("Can't find out right now.")).toBeVisible();
  });

  it("has no tab where CI can't be asked about", async () => {
    const nowhere = { available: false, signIn: null, states: {}, incomplete: [], retryIn: null };
    const { container } = render(<Tab ci={asks(() => Promise.resolve(nowhere))} />);
    expect(screen.getByText("Loading…")).toBeVisible();
    await waitFor(() => expect(container).toBeEmptyDOMElement());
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
