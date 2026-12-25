import { StrictMode } from "react";
import { expect, it, vi } from "vitest";
import { fireEvent, renderHook, render, screen, waitFor } from "@testing-library/react";
import { webcrypto } from "node:crypto";
import { takeLocator, useVaultLocator, VaultApproval } from "./VaultApproval";
import { consoleStore } from "./store";

it("clears the fragment and password, sending only encrypted input", async () => {
  const locator = "ab".repeat(32);
  const marker = "private-test-value";
  history.replaceState(null, "", "/console/#vault/" + locator);
  expect(takeLocator()).toBe(locator);
  expect(location.hash).toBe("");
  const scope = { target: "https://login.example.test/", useUntil: Date.now() + 55000 };
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ scope, context: "test", revision: locator, recipient: "11".repeat(32) }),
    )
    .mockResolvedValueOnce(Response.json({ state: "granted" }));
  vi.stubGlobal("fetch", fetcher);
  vi.stubGlobal("crypto", webcrypto);
  try {
    render(
      <StrictMode>
        <VaultApproval locator={locator} />
      </StrictMode>,
    );
    const field = (await screen.findByLabelText("Application password")) as HTMLInputElement;
    expect(field.autocomplete).toBe("new-password");
    for (const value of ["", "密".repeat(1366)]) {
      fireEvent.input(field, { target: { value } });
      fireEvent.click(screen.getByText("Approve one use"));
      expect(screen.getByRole("alert")).toBeVisible();
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
    fireEvent.input(field, { target: { value: marker } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(JSON.stringify([localStorage, sessionStorage, consoleStore, location.href])).not.toContain(marker);
    fireEvent.click(screen.getByText("Approve one use"));
    expect(field.value).toBe("");
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(JSON.stringify(fetcher.mock.calls)).not.toContain(marker);
    expect(JSON.parse(fetcher.mock.calls[1][1].body).payload).toMatch(/^[a-f0-9]{98,}$/);
    expect(await screen.findByText("Approved for one use.")).toBeVisible();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("clears transient input before the page leaves", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ scope: { useUntil: Date.now() + 50000 } })));
  try {
    render(<VaultApproval locator={"ab".repeat(32)} />);
    const field = (await screen.findByLabelText("Application password")) as HTMLInputElement;
    field.value = "synthetic";
    fireEvent(window, new Event("pagehide"));
    expect(field.value).toBe("");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("defaults to once and clears input before switching to a matching saved item", async () => {
  const scope = { mode: "once", useUntil: Date.now() + 50000 };
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ scope, canSave: true, canReuse: true }))
    .mockResolvedValueOnce(
      Response.json({
        scope: { ...scope, mode: "reuse" },
        canSave: true,
        canReuse: true,
        revision: "cd".repeat(32),
      }),
    )
    .mockResolvedValueOnce(Response.json({ state: "granted" }));
  vi.stubGlobal("fetch", fetcher);
  try {
    render(<VaultApproval locator={"ab".repeat(32)} />);
    const field = (await screen.findByLabelText("Application password")) as HTMLInputElement;
    field.value = "synthetic";
    const choice = screen.getByRole("combobox");
    expect(choice).toHaveValue("once");
    fireEvent.change(choice, { target: { value: "reuse" } });
    expect(field.value).toBe("");
    expect(await screen.findByRole("combobox")).toHaveValue("reuse");
    expect(screen.queryByLabelText("Application password")).toBeNull();
    fireEvent.click(screen.getByText("Approve one use"));
    await screen.findByText("Approved for one use.");
    expect(JSON.parse(fetcher.mock.calls[2][1].body)).not.toHaveProperty("payload");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("consumes a new approval fragment in the same tab under StrictMode", () => {
  history.replaceState(null, "", "/console/#vault/" + "ab".repeat(32));
  const { result } = renderHook(useVaultLocator, { wrapper: StrictMode });
  expect(result.current).toBe("ab".repeat(32));
  expect(location.hash).toBe("");
  history.replaceState(null, "", "/console/#vault/" + "cd".repeat(32));
  fireEvent(window, new Event("hashchange"));
  expect(result.current).toBe("cd".repeat(32));
  expect(location.hash).toBe("");
});

it("clears the previous password when another approval replaces the page", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(() => Promise.resolve(Response.json({ scope: { useUntil: Date.now() + 50000 } }))),
  );
  try {
    const page = (id: string) => <VaultApproval key={id} locator={id} />;
    const { rerender } = render(page("aa".repeat(32)));
    const previous = (await screen.findByLabelText("Application password")) as HTMLInputElement;
    previous.value = "synthetic";
    rerender(page("bb".repeat(32)));
    expect(previous.value).toBe("");
    expect(await screen.findByLabelText("Application password")).toHaveValue("");
  } finally {
    vi.unstubAllGlobals();
  }
});
