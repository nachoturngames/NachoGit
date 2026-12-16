import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GitLabHost } from "../types";

let hosts: GitLabHost[];
const addGitLabHost = vi.fn<(address: string, token: string) => Promise<void>>();
const removeGitLabHost = vi.fn<(host: string) => Promise<void>>();
vi.mock("../api", () => ({
  gitlabHosts: () => Promise.resolve(hosts),
  addGitLabHost: (address: string, token: string) => addGitLabHost(address, token),
  removeGitLabHost: (host: string) => removeGitLabHost(host),
}));
const { GitLabTokensDialog } = await import("./GitLabTokensDialog");

beforeEach(() => {
  hosts = [];
  vi.clearAllMocks();
});

describe("GitLabTokensDialog", () => {
  it("takes a token, and forgets it once it's kept", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<GitLabTokensDialog onClose={onClose} />);
    const address = screen.getByLabelText("Address");
    const token = screen.getByLabelText("Access token");
    expect(address).toHaveFocus();
    expect(token).toHaveAttribute("type", "password");
    await user.type(address, "code.example");
    expect(screen.getByRole("button", { name: "Add token" })).toBeDisabled();
    await user.type(token, "made-up");
    await user.click(document.querySelector(".dialog-backdrop") as Element);
    expect(onClose).not.toHaveBeenCalled();

    addGitLabHost.mockRejectedValueOnce("code.example didn't accept the token.");
    await user.keyboard("{Enter}");
    await user.click(screen.getByRole("button", { name: "Add token" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("didn't accept");
    // Still there to correct.
    expect(token).toHaveValue("made-up");

    addGitLabHost.mockImplementationOnce((host) => {
      hosts = [{ host, login: "octo", refused: false }];
      return Promise.resolve();
    });
    await user.click(screen.getByRole("button", { name: "Add token" }));
    expect(await screen.findByText("code.example")).toBeVisible();
    expect(addGitLabHost).toHaveBeenLastCalledWith("code.example", "made-up");
    expect(token).toHaveValue("");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says which token is no good any more, and removes it", async () => {
    const user = userEvent.setup();
    hosts = [{ host: "code.example", login: "octo", refused: true }];
    render(<GitLabTokensDialog onClose={vi.fn()} />);
    expect(await screen.findByText(/no longer accepts/)).toBeVisible();
    removeGitLabHost.mockImplementationOnce(() => {
      hosts = [];
      return Promise.resolve();
    });
    await user.click(screen.getByRole("button", { name: "Remove code.example" }));
    await waitFor(() => expect(screen.queryByText("code.example")).toBeNull());
    expect(removeGitLabHost).toHaveBeenCalledWith("code.example");
  });
});
