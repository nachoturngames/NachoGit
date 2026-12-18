import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_DRAFT, type CommitDraft } from "../lib/draft";
import type { CommitTemplate, WorkingStatus } from "../types";

const commitTemplate = vi.fn<(path: string) => Promise<CommitTemplate | null>>(() => Promise.resolve(null));
const commit = vi.fn(() => Promise.resolve(null));
const commitDetails = vi.fn(() => Promise.resolve({ message: "Old summary\n\nOld body" }));
vi.mock("../api", () => ({ commitTemplate, commit, commitDetails }));
const { StagingPanel } = await import("./StagingPanel");

const status: WorkingStatus = {
  staged: [{ path: "a.txt", oldPath: null, status: "modified" }],
  unstaged: [],
  conflicted: [],
  headId: "abc",
  headBranch: "main",
  upstream: null,
  ahead: 0,
  behind: 0,
  operation: null,
};

const issue = {
  kind: "github" as const,
  project: "github.com/team/repo",
  number: 12,
  title: "Crash on load",
  url: "https://github.com/team/repo/issues/12",
  author: null,
  mine: true,
  labels: [],
  updated: "2026-12-01T00:00:00Z",
};

function Panel({ conventional = false, withIssue = false }: { conventional?: boolean; withIssue?: boolean }) {
  const [draft, setDraft] = useState<CommitDraft>(EMPTY_DRAFT);
  return (
    <StagingPanel
      repoPath="/repo"
      headId="abc"
      headBranch="main"
      status={status}
      openFile={null}
      onOpenFile={vi.fn()}
      onChanged={() => Promise.resolve()}
      onCommitted={() => Promise.resolve()}
      gitBusy={false}
      withLock={(_label, change) => change()}
      onConfirm={vi.fn()}
      onDiscarded={vi.fn()}
      draft={draft}
      onDraftChange={setDraft}
      conventional={conventional}
      issue={withIssue ? issue : null}
    />
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  commitTemplate.mockResolvedValue(null);
});

describe("the commit message template", () => {
  it("starts the message, with its comments as hints, and isn't committed untouched", async () => {
    const user = userEvent.setup();
    commitTemplate.mockResolvedValue({ text: "Ticket: \n\nDetails", hints: "Say why" });
    render(<Panel />);
    const summary = screen.getByLabelText("Commit message");
    await waitFor(() => expect(summary).toHaveValue("Ticket: "));
    const description = screen.getByLabelText("Description");
    expect(description).toHaveValue("Details");
    expect(description).toHaveAttribute("placeholder", "Say why");
    const commitButton = screen.getByRole("button", { name: /^Commit/ });
    expect(commitButton).toBeDisabled();

    await user.type(summary, "NG-12");
    expect(commitButton).toBeEnabled();
  });

  it("stays cleared once the user clears it", async () => {
    const user = userEvent.setup();
    commitTemplate.mockResolvedValue({ text: "Ticket: ", hints: "" });
    render(<Panel />);
    const summary = screen.getByLabelText("Commit message");
    await waitFor(() => expect(summary).toHaveValue("Ticket: "));
    await user.clear(summary);
    expect(summary).toHaveValue("");
  });
});

describe("the commit message template, with other things going on", () => {
  it("stays cleared when the user typed and cleared it before it came", async () => {
    const user = userEvent.setup();
    let give: (t: CommitTemplate | null) => void = () => {};
    commitTemplate.mockReturnValue(new Promise((resolve) => (give = resolve)));
    render(<Panel />);
    const summary = screen.getByLabelText("Commit message");
    await user.type(summary, "x");
    await user.clear(summary);
    await act(async () => give({ text: "Ticket: ", hints: "" }));
    expect(summary).toHaveValue("");
  });

  it("gives way to the previous message when amending", async () => {
    const user = userEvent.setup();
    commitTemplate.mockResolvedValue({ text: "Ticket: ", hints: "" });
    render(<Panel />);
    const summary = screen.getByLabelText("Commit message");
    await waitFor(() => expect(summary).toHaveValue("Ticket: "));
    await user.click(screen.getByLabelText("Amend previous commit"));
    await waitFor(() => expect(summary).toHaveValue("Old summary"));
    expect(screen.getByLabelText("Description")).toHaveValue("Old body");
    expect(screen.getByRole("button", { name: /^Amend|^Commit/ })).toBeEnabled();
  });
});

describe("the commit type picker", () => {
  it("is offered only where commits follow Conventional Commits", () => {
    const { unmount } = render(<Panel />);
    expect(screen.queryByLabelText("Commit type")).toBeNull();
    unmount();
    render(<Panel conventional />);
    expect(screen.getByLabelText("Commit type")).toBeInTheDocument();
  });

  it("puts the type in front of the summary, and changes it", async () => {
    const user = userEvent.setup();
    render(<Panel conventional />);
    const summary = screen.getByLabelText("Commit message");
    await user.type(summary, "handle nulls");
    await user.selectOptions(screen.getByLabelText("Commit type"), "fix");
    expect(summary).toHaveValue("fix: handle nulls");
    await user.selectOptions(screen.getByLabelText("Commit type"), "feat");
    expect(summary).toHaveValue("feat: handle nulls");
    expect(screen.getByLabelText("Commit type")).toHaveValue("feat");
  });
});

describe("the issue the branch is for", () => {
  it("is closed by the commit when asked, once", async () => {
    const user = userEvent.setup();
    render(<Panel withIssue />);
    await user.type(screen.getByLabelText("Description"), "Because.");
    await user.click(screen.getByRole("button", { name: "Add “Closes #12”" }));
    expect(screen.getByLabelText("Description")).toHaveValue("Because.\n\nCloses #12");
    expect(screen.queryByRole("button", { name: /Closes #12/ })).toBeNull();
  });
});
