import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { VaultAssignments } from "./VaultAssignments";
import { engine } from "./test-fixture";
import { ApiError } from "./api";

const client = {
  id: "oauth:example", name: "Example", kind: "oauth" as const, approvedAt: 1,
  lastUsedAt: null, revokedAt: null, expiresAt: null, policyRevision: 1,
  legacyGlobal: true, reviewRequired: true, permissions: [],
};
const input = {
  principalId: client.id, engineId: engine.id, approverId: 1,
  consumerId: "desktop", operation: "unlock",
  target: "gnome-x11/Example/user/1000/seat0/100/" + "ef".repeat(32),
  revision: "ab".repeat(32), keyId: "cd".repeat(32),
};
const directory = { approvers: [{ id: 1, username: "owner" }], assignments: [] };
afterEach(() => { vi.unstubAllGlobals(); });

async function openForm(sensitive = async (operation: () => Promise<void>) => operation()) {
  const request = vi.fn().mockResolvedValueOnce(Response.json(directory));
  vi.stubGlobal("fetch", request);
  render(<VaultAssignments clients={[client]} engines={[engine]} sensitive={sensitive} />);
  fireEvent.click(screen.getByText("Credential requests"));
  const save = await screen.findByText("Save assignment");
  const form = save.closest("form")!;
  for (const [key, value] of Object.entries(input)) {
    fireEvent.change(form.querySelector(`[name="${key}"]`)!, { target: { value: String(value) } });
  }
  return { request, save, form };
}

it("submits a desktop assignment for the selected OAuth client and reloads it", async () => {
  const { request, save, form } = await openForm();
  const other = document.createElement("input");
  other.name = "unrelated";
  form.append(other);
  request.mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ ...directory, assignments: [{ ...input, id: 2 }] }));
  fireEvent.click(save);
  await waitFor(() => expect(request).toHaveBeenCalledTimes(3));
  const [url, init] = request.mock.calls[1];
  expect(url).toBe("/api/console/vault/assignments");
  expect(init.method).toBe("POST");
  expect(JSON.parse(init.body)).toEqual(input);
  expect(await screen.findByText(/engine-a \/ desktop/)).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent("Assignment saved");
});

it("pinpoints invalid pasted characters and lengths without sending a request", async () => {
  const { request, form, save } = await openForm();
  const target = form.elements.namedItem("target") as HTMLInputElement;
  for (const bad of ["–", " ", "\u200b"]) {
    fireEvent.change(target, { target: { value: input.target.replace("-", bad) } });
    fireEvent.click(save);
    expect(target).toHaveFocus();
    expect(target).toHaveAccessibleDescription(/character 6/);
  }
  fireEvent.change(target, { target: { value: input.target } });
  const hash = form.elements.namedItem("keyId") as HTMLInputElement;
  fireEvent.change(hash, { target: { value: input.keyId.slice(1) } });
  fireEvent.click(save);
  expect(hash).toHaveAccessibleDescription(/length is 63/);
  expect(target).toHaveAttribute("aria-invalid", "false");
  expect(request).toHaveBeenCalledTimes(1);
});

it("reports request errors beside the form", async () => {
  const { request, save } = await openForm();
  request.mockResolvedValueOnce(Response.json({ code: "INVALID_REQUEST" }, { status: 400 }));
  fireEvent.click(save);
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(screen.queryByRole("status")).toBeNull();
});

it("hands recent authentication checks to the shared dialog", async () => {
  const onError = vi.fn();
  const { request, save } = await openForm(async operation => {
    try { await operation(); } catch (error) { onError(error); }
  });
  request.mockResolvedValueOnce(Response.json({ code: "REAUTH_REQUIRED" }, { status: 403 }));
  fireEvent.click(save);
  await waitFor(() => expect(onError).toHaveBeenCalledWith(expect.any(ApiError)));
  expect(onError.mock.calls[0][0].code).toBe("REAUTH_REQUIRED");
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(save).toBeEnabled();
});
