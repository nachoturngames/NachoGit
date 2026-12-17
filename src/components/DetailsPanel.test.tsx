import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { CiFeed } from "../lib/ci";
import { setDetailsTab } from "../lib/detailsTab";
import type { CommitDetails, Signature } from "../types";

const commitSignature = vi.fn<(path: string, id: string) => Promise<Signature>>();
vi.mock("../api", () => ({ commitSignature }));
const { DetailsPanel } = await import("./DetailsPanel");

beforeEach(() => setDetailsTab("files"));

const person = { name: "Ada", email: "ada@example.com", time: 0 };
const details: CommitDetails = {
  id: "s1",
  parents: ["base1234", "index123", "new12345"],
  author: person,
  committer: { ...person, time: 9 },
  message: "On main: notes",
  signed: false,
  files: [{ path: "new.txt", status: "added", oldPath: null, commit: "new12345" }],
};

it("shows a stash without what git made to keep it", async () => {
  const onOpenFile = vi.fn();
  const stash = { name: "stash@{0}", id: "s1", base: "base1234", message: "On main: notes" };
  const props = {
    repoPath: "/repo",
    loading: false,
    error: null,
    onJump: vi.fn(),
    onOpenFile,
    openPath: null,
    onSignIn: vi.fn(),
  };
  const { rerender } = render(<DetailsPanel details={details} stash={stash} {...props} />);
  expect(screen.getByText("stash@{0}")).toBeInTheDocument();
  await userEvent.click(screen.getByText("new.txt"));
  expect(onOpenFile).toHaveBeenCalledWith(details.files![0]);
  await userEvent.click(screen.getByRole("tab", { name: "Info" }));
  expect(screen.getByText("Made on")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "base123" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "index12" })).not.toBeInTheDocument();
  expect(screen.queryByText("Committer")).not.toBeInTheDocument();

  rerender(<DetailsPanel details={details} {...props} />);
  expect(screen.getByRole("button", { name: "index12" })).toBeInTheDocument();
});

it("says whether a signature checks out", async () => {
  setDetailsTab("info");
  const props = { repoPath: "/repo", loading: false, error: null, onJump: vi.fn(), onOpenFile: vi.fn() };
  const show = (id: string, signed = true) => (
    <DetailsPanel details={{ ...details, id, signed }} {...props} openPath={null} onSignIn={vi.fn()} />
  );
  commitSignature.mockResolvedValueOnce({ state: "good", signer: "ada@example.com", key: "SHA256:abc" });
  const { rerender } = render(show("c1"));
  expect(await screen.findByText("Verified")).toBeInTheDocument();
  expect(screen.getByText("· ada@example.com")).toBeInTheDocument();

  commitSignature.mockResolvedValueOnce({ state: "bad", signer: null, key: null });
  rerender(show("c2"));
  expect(await screen.findByText("Doesn't match the commit")).toBeInTheDocument();

  rerender(show("c3", false));
  expect(screen.queryByText("Signature")).not.toBeInTheDocument();
  expect(commitSignature).toHaveBeenCalledTimes(2);
});

const plain = { repoPath: "/repo", loading: false, error: null, onJump: vi.fn(), onOpenFile: vi.fn(), openPath: null };

function ciFeed() {
  const ci = new CiFeed({
    states: (ids) =>
      Promise.resolve({
        available: true,
        signIn: null,
        states: Object.fromEntries(ids.map((id) => [id, "none" as const])),
        incomplete: [],
        retryIn: null,
      }),
    jobs: () => Promise.resolve(null),
    commitTime: () => 0,
  });
  ci.run(true);
  return ci;
}

it("stays on the tab picked from one commit to the next", async () => {
  const ci = ciFeed();
  const stash = { name: "stash@{0}", id: "s1", base: "base1234", message: "On main: notes" };
  const show = (id: string, over = {}) => (
    <DetailsPanel details={{ ...details, id }} ci={ci} {...plain} onSignIn={vi.fn()} {...over} />
  );
  const open = () => screen.getByRole("tab", { selected: true }).textContent;
  const { rerender, unmount } = render(show("c1"));
  expect(open()).toBe("Files 1");
  await userEvent.click(screen.getByRole("tab", { name: "CI" }));
  expect(screen.queryByText("new.txt")).not.toBeInTheDocument();

  rerender(show("c2"));
  expect(open()).toBe("CI ");
  // A stash has no CI to show, which doesn't change what the next commit shows.
  rerender(show("s1", { stash }));
  expect(open()).toBe("Files 1");
  expect(screen.queryByRole("tab", { name: "CI" })).not.toBeInTheDocument();
  rerender(show("c3"));
  expect(open()).toBe("CI ");

  // Nor does closing the panel for a while, or the app.
  unmount();
  render(show("c4"));
  expect(open()).toBe("CI ");
  expect(localStorage.getItem("nachogit.detailsTab")).toBe("ci");
});

it("leaves the keyboard where it was when a tab is clicked, and goes through the tabs with the arrow keys", async () => {
  render(
    <>
      <input aria-label="Graph" />
      <DetailsPanel details={details} {...plain} onSignIn={vi.fn()} />
    </>,
  );
  const graph = screen.getByRole("textbox", { name: "Graph" });
  graph.focus();
  await userEvent.click(screen.getByRole("tab", { name: "Info" }));
  expect(graph).toHaveFocus();
  await userEvent.tab();
  await userEvent.tab();
  const info = screen.getByRole("tab", { name: "Info" });
  expect(info).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  expect(screen.getByRole("tab", { name: /Files/ })).toHaveFocus();
  expect(screen.getByText("new.txt")).toBeInTheDocument();
});

it("keeps a long message out of the way, under Info", async () => {
  const message = "Fix login\n\nIt asked twice.";
  render(<DetailsPanel details={{ ...details, message }} {...plain} onSignIn={vi.fn()} />);
  expect(screen.getByRole("heading")).toHaveTextContent("Fix login");
  expect(screen.queryByText("It asked twice.")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("tab", { name: "Info" }));
  expect(screen.getByText("It asked twice.")).toBeInTheDocument();
});

it("copies the whole id", async () => {
  const user = userEvent.setup();
  const id = "0123456789abcdef";
  render(<DetailsPanel details={{ ...details, id }} {...plain} onSignIn={vi.fn()} />);
  await user.click(screen.getByRole("button", { name: "Copy 0123456 in full" }));
  expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
  expect(await navigator.clipboard.readText()).toBe(id);
});
