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
const { GitLabHostSettings } = await import("./GitLabHostSettings");

beforeEach(() => {
  hosts = [];
  vi.clearAllMocks();
});

describe("GitLabHostSettings", () => {
  it("takes a token, and forgets it once it's kept", async () => {
    const user = userEvent.setup();
    render(<GitLabHostSettings />);
    await user.click(screen.getByRole("button", { name: "Add a self-hosted GitLab" }));
    const address = screen.getByLabelText("Address");
    const token = screen.getByLabelText("Access token");
    expect(address).toHaveFocus();
    expect(token).toHaveAttribute("type", "password");
    await user.type(address, "code.example");
    expect(screen.getByRole("button", { name: "Add token" })).toBeDisabled();
    await user.type(token, "made-up");

    addGitLabHost.mockRejectedValueOnce("code.example didn't accept the token.");
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("didn't accept");
    // Still there to correct.
    expect(token).toHaveValue("made-up");

    addGitLabHost.mockImplementationOnce((host) => {
      hosts = [{ host, login: "octo", refused: false }];
      return Promise.resolve();
    });
    await user.click(screen.getByRole("button", { name: "Add token" }));
    expect(await screen.findByText("code.example")).toBeVisible();
    expect(screen.getByText("Connected")).toBeVisible();
    expect(addGitLabHost).toHaveBeenLastCalledWith("code.example", "made-up");
    expect(screen.queryByRole("alert")).toBeNull();
    const again = screen.getByRole("button", { name: "Add a self-hosted GitLab" });
    expect(again).toHaveFocus();
    await user.click(again);
    expect(screen.getByLabelText("Access token")).toHaveValue("");
  });

  it("says which token is no good any more, and removes it", async () => {
    const user = userEvent.setup();
    hosts = [{ host: "code.example", login: "octo", refused: true }];
    render(<GitLabHostSettings />);
    expect(await screen.findByText(/no longer accepts/)).toBeVisible();
    expect(screen.queryByText("Connected")).toBeNull();
    removeGitLabHost.mockImplementationOnce(() => {
      hosts = [];
      return Promise.resolve();
    });
    await user.click(screen.getByRole("button", { name: "Remove code.example" }));
    await waitFor(() => expect(screen.queryByText("code.example")).toBeNull());
    expect(removeGitLabHost).toHaveBeenCalledWith("code.example");
  });
});
