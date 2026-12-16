import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { CommitDetails } from "../types";
import { DetailsPanel } from "./DetailsPanel";

const person = { name: "Ada", email: "ada@example.com", time: 0 };
const details: CommitDetails = {
  id: "s1",
  parents: ["base1234", "index123", "new12345"],
  author: person,
  committer: { ...person, time: 9 },
  message: "On main: notes",
  files: [{ path: "new.txt", status: "added", oldPath: null, commit: "new12345" }],
};

it("shows a stash without what git made to keep it", async () => {
  const onOpenFile = vi.fn();
  const stash = { name: "stash@{0}", id: "s1", base: "base1234", message: "On main: notes" };
  const props = { loading: false, error: null, onJump: vi.fn(), onOpenFile, openPath: null, onSignIn: vi.fn() };
  const { rerender } = render(<DetailsPanel details={details} stash={stash} {...props} />);
  expect(screen.getByText("stash@{0}")).toBeInTheDocument();
  expect(screen.getByText("Made on")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "base123" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "index12" })).not.toBeInTheDocument();
  expect(screen.queryByText("Committer")).not.toBeInTheDocument();
  await userEvent.click(screen.getByText("new.txt"));
  expect(onOpenFile).toHaveBeenCalledWith(details.files![0]);

  rerender(<DetailsPanel details={details} {...props} />);
  expect(screen.getByRole("button", { name: "index12" })).toBeInTheDocument();
});
