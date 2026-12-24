import { beforeEach, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError, api } from "./api";
import { AuthScreen, ReauthDialog } from "./Auth";
import { AddDevice, DeviceDrawer, installCommand } from "./Devices";
import { DeviceGlyph, glyphKinds } from "./Glyph";
import { ClientsView, Overview, SettingsView, SkillsView } from "./Views";
import { ActivityView } from "./Activity";
import { consoleStore } from "./store";
import { engine, snapshot } from "./test-fixture";
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  api: vi.fn(),
}));
beforeEach(() => {
  vi.mocked(api).mockReset();
  history.replaceState(null, "", "/console/activity");
  vi.spyOn(consoleStore, "refresh").mockResolvedValue();
});
const sensitive = async (operation: () => Promise<void>) => operation();

it("setup creates the administrator from token, username and password and writes no browser storage", async () => {
  const storage = vi.spyOn(Storage.prototype, "setItem");
  const authenticated = vi.fn();
  vi.mocked(api).mockResolvedValueOnce({ authenticated: true, user: { id: 1, username: "owner", role: "admin", totpEnabled: false } });
  const user = userEvent.setup();
  render(<AuthScreen setup onAuthenticated={authenticated} />);
  expect(screen.queryByRole("img")).not.toBeInTheDocument();
  await user.type(screen.getByLabelText("Setup token"), "setup-token");
  await user.type(screen.getByLabelText("Username"), "owner");
  await user.type(screen.getByLabelText("Password (at least 12 characters)"), "a long owner password");
  await user.click(screen.getByRole("button", { name: "Create administrator →" }));
  await waitFor(() => expect(authenticated).toHaveBeenCalledOnce());
  expect(api).toHaveBeenCalledWith("setup", { token: "setup-token", username: "owner", password: "a long owner password" });
  expect(storage).not.toHaveBeenCalled();
  storage.mockRestore();
});

it("sign-in asks for a code only after TOTP_REQUIRED and displays generic failures", async () => {
  const user = userEvent.setup();
  const authenticated = vi.fn();
  vi.mocked(api)
    .mockRejectedValueOnce(new ApiError("Invalid credentials", 401, "INVALID_CREDENTIALS"))
    .mockRejectedValueOnce(new ApiError("Authentication code required", 401, "TOTP_REQUIRED"))
    .mockResolvedValueOnce({ authenticated: true });
  render(<AuthScreen setup={false} onAuthenticated={authenticated} />);
  expect(screen.queryByLabelText("Authentication code")).not.toBeInTheDocument();
  await user.type(screen.getByLabelText("Username"), "owner");
  await user.type(screen.getByLabelText("Password"), "wrong password");
  await user.click(screen.getByRole("button", { name: "Sign in →" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Invalid credentials");
  expect(api).toHaveBeenLastCalledWith("login", { username: "owner", password: "wrong password" });
  await user.clear(screen.getByLabelText("Password"));
  await user.type(screen.getByLabelText("Password"), "owner password");
  await user.click(screen.getByRole("button", { name: "Sign in →" }));
  const code = await screen.findByLabelText("Authentication code");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.getByText("owner")).toBeInTheDocument();
  await user.type(code, "recovery01");
  await user.click(screen.getByRole("button", { name: "Verify →" }));
  await waitFor(() => expect(authenticated).toHaveBeenCalledOnce());
  expect(api).toHaveBeenLastCalledWith("login", { username: "owner", password: "owner password", code: "RECOVERY01" });
});

it("the sign-in brand visual is decorative, data-free and still under reduced motion", () => {
  const { container, unmount } = render(<AuthScreen setup={false} onAuthenticated={() => {}} />);
  // jsdom has no WebGL, so the 3D scene never loads and the flat diagram stays.
  expect(container.querySelector(".brand-stage")).not.toHaveAttribute("data-rendered");
  expect(container.querySelector(".brand-scene canvas")).toBeNull();
  const visual = container.querySelector("svg.brand-visual")!;
  expect(visual).toHaveAttribute("aria-hidden", "true");
  expect(visual.querySelectorAll(".bv-particle").length).toBeGreaterThan(0);
  expect(api).not.toHaveBeenCalled();
  expect(screen.getByText("Let AI assistants reach your private devices — safely.")).toBeInTheDocument();
  unmount();
  const matchMedia = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: query.includes("reduce"), media: query, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  }) as MediaQueryList);
  const still = render(<AuthScreen setup={false} onAuthenticated={() => {}} />);
  expect(still.container.querySelectorAll(".bv-particle")).toHaveLength(0);
  matchMedia.mockRestore();
});

it("reauthentication prompts for a password and submits it in memory", async () => {
  const confirm = vi.fn().mockResolvedValue(undefined);
  const user = userEvent.setup();
  render(<ReauthDialog onConfirm={confirm} onCancel={() => {}} />);
  await user.type(screen.getByLabelText("Password"), "owner password");
  await user.click(screen.getByRole("button", { name: "Confirm" }));
  expect(confirm).toHaveBeenCalledWith("owner password");
});

it("device enrollment shows a one-time token then observes the first heartbeat", async () => {
  vi.mocked(api).mockResolvedValue({ token: "one-time-test-token" });
  const storage = vi.spyOn(Storage.prototype, "setItem");
  const user = userEvent.setup();
  const data = snapshot();
  data.engines = [];
  const rendered = render(
    <AddDevice snapshot={data} sensitive={sensitive} onClose={() => {}} />,
  );
  await user.type(screen.getByLabelText("Device name"), "New device");
  expect(screen.getByLabelText("Device ID")).toHaveValue("new-device");
  await user.click(screen.getByRole("button", { name: "Choose platform →" }));
  await user.click(screen.getByRole("button", { name: "OpenWrt" }));
  await user.click(screen.getByRole("button", { name: "Register device →" }));
  expect(await screen.findByLabelText("One-time Engine token")).toHaveValue(
    "one-time-test-token",
  );
  expect(
    screen.getByText(/sh scripts\/install-engine-openwrt/),
  ).toHaveTextContent("https://gateway.example.com");
  await user.click(
    screen.getByRole("button", { name: "I’ve started the Engine →" }),
  );
  expect(
    screen.getByText("Waiting for the first heartbeat"),
  ).toBeInTheDocument();
  expect(
    screen.queryByLabelText("One-time Engine token"),
  ).not.toBeInTheDocument();
  data.engines = [{ ...engine, id: "new-device" }];
  rendered.rerender(
    <AddDevice snapshot={data} sensitive={sensitive} onClose={() => {}} />,
  );
  expect(screen.getByText("Device connected")).toBeInTheDocument();
  expect(storage).not.toHaveBeenCalled();
});

it.each([["scripts"], [], undefined])(
  "device details distinguish reported execution settings: %j",
  (processWorkspaces) => {
    render(
      <DeviceDrawer
        engine={{
          ...engine,
          session: { ...engine.session, processWorkspaces },
        }}
        activity={[]}
        heartbeatInterval={5}
        sensitive={sensitive}
        onClose={() => {}}
      />,
    );
    const row = screen.getByText("scripts").closest("li")!;
    expect(
      within(row).getByText(
        `Execution ${processWorkspaces === undefined ? "not reported" : processWorkspaces.length ? "enabled" : "disabled"}`,
      ),
    ).toBeInTheDocument();
  },
);

it("glyph tint follows heartbeat freshness and preserves open-session readiness", () => {
  const view = render(<DeviceGlyph engine={engine} />);
  const glyph = () => view.container.querySelector(".dev-icon")!;
  expect(glyph()).toHaveClass("s-ready");
  expect(glyph().querySelector(".ind")).toBeInTheDocument();
  view.rerender(
    <DeviceGlyph
      engine={{
        ...engine,
        lastSeenAt: Date.now(),
        session: { ...engine.session, status: "pending" },
      }}
    />,
  );
  expect(glyph()).toHaveClass("s-connecting");
  view.rerender(
    <DeviceGlyph
      engine={{ ...engine, online: false, session: { status: "none" } }}
    />,
  );
  expect(glyph()).toHaveClass("s-offline");
  expect(screen.getByRole("img")).toHaveAccessibleName("mac-mini, offline");
});

it("Overview includes health warnings, versions and KPIs; Skills supports publishing", () => {
  vi.mocked(api).mockResolvedValue({ clients: [] });
  const data = snapshot();
  data.gateway.warnings = ["Audit storage failure: /tmp/reach-data"];
  const view = render(<Overview snapshot={data} />);
  expect(screen.getByRole("status")).toHaveTextContent("/tmp/reach-data");
  expect(screen.getByText("Clients")).toBeInTheDocument();
  expect(screen.getByText("Gateway auto-update")).toBeInTheDocument();
  view.unmount();
  vi.mocked(api).mockResolvedValue({});
  render(<SkillsView sensitive={sensitive} />);
  expect(screen.getByRole("button", { name: "Create or import" })).toBeInTheDocument();
  expect(screen.queryByText("Planned")).not.toBeInTheDocument();
});

it("Clients disconnect through the label route after an explicit action", async () => {
  vi.mocked(api).mockResolvedValue({});
  const user = userEvent.setup();
  render(<ClientsView snapshot={snapshot()} sensitive={sensitive} />);
  await user.click(screen.getByRole("button", { name: "Disconnect" }));
  await user.click(screen.getByRole("button", { name: "Disconnect client" }));
  expect(api).toHaveBeenCalledWith("clients/Test%20client%201/disconnect", {});
});

it("Settings saves theme immediately with only the theme field", async () => {
  vi.mocked(api).mockResolvedValue({});
  const user = userEvent.setup();
  render(<SettingsView snapshot={snapshot()} sensitive={sensitive} />);
  await user.selectOptions(screen.getByLabelText("Theme"), "dark");
  await user.click(screen.getByRole("button", { name: "Save settings" }));
  expect(api).toHaveBeenCalledWith("settings", { theme: "dark" }, "PATCH");
  expect(await screen.findByRole("status")).toHaveTextContent("Settings saved");
});

it("Activity applies API filters and uses the same filters for export links", async () => {
  vi.mocked(api).mockResolvedValue({ rows: [], cursor: null });
  const user = userEvent.setup();
  render(<ActivityView snapshot={snapshot()} />);
  await user.selectOptions(screen.getByLabelText("Filter device"), "engine-a");
  await waitFor(() =>
    expect(api).toHaveBeenLastCalledWith("activity?engineId=engine-a"),
  );
  expect(screen.getByRole("link", { name: "Export CSV" })).toHaveAttribute(
    "href",
    "/api/console/activity/export?engineId=engine-a&format=csv",
  );
});

it("all platform commands carry the configured origin and private Engine configuration", () => {
  for (const platform of ["Linux", "macOS", "OpenWrt", "Docker"]) {
    const command = installCommand(
      platform,
      "https://gateway.example.com",
      "engine-a",
      "token",
    );
    expect(command).toContain(
      "REACH_GATEWAY_URL='https://gateway.example.com'",
    );
    expect(command).toContain("REACH_ENGINE_ID='engine-a'");
    expect(command).toContain("umask 077");
    if (platform === "Docker") {
      expect(command).toContain("set -a\n. ./engine.env\nset +a");
      expect(command).toContain(
        "-e REACH_GATEWAY_URL -e REACH_ENGINE_ID -e REACH_ENGINE_TOKEN",
      );
      expect(command).not.toContain("--env-file");
    }
  }
});

it("Activity receives matching live rows while preserving its active filters", async () => {
  vi.mocked(api).mockResolvedValue({ rows: [], cursor: null });
  const data = snapshot();
  const view = render(<ActivityView snapshot={data} />);
  await waitFor(() => expect(api).toHaveBeenCalledWith("activity?"));
  const user = userEvent.setup();
  await user.selectOptions(screen.getByLabelText("Filter device"), "engine-a");
  await waitFor(() =>
    expect(api).toHaveBeenLastCalledWith("activity?engineId=engine-a"),
  );
  const updated = snapshot();
  updated.activity = [
    {
      id: 1,
      ts: 2000,
      type: "rpc.finished",
      engineId: "engine-a",
      requestId: "a",
      method: "fs.read",
      outcome: "ok",
    },
    {
      id: 2,
      ts: 2000,
      type: "rpc.finished",
      engineId: "another-engine",
      requestId: "b",
      method: "fs.write",
      outcome: "ok",
    },
  ];
  view.rerender(<ActivityView snapshot={updated} />);
  expect(await screen.findByText("fs.read")).toBeVisible();
  expect(screen.queryByText("fs.write")).not.toBeInTheDocument();
});

it("draws a distinct silhouette with a status LED for every device kind", () => {
  const drawings = new Set<string>();
  for (const kind of glyphKinds) {
    const view = render(
      <DeviceGlyph
        engine={{ ...engine, hardware: { ...engine.hardware!, kind } }}
      />,
    );
    const svg = view.container.querySelector("svg")!;
    expect(svg.querySelectorAll(".ind")).toHaveLength(1);
    drawings.add(svg.innerHTML);
    view.unmount();
  }
  expect(drawings.size).toBe(glyphKinds.length);
});

it("prepends new live activity and keeps paginated rows without duplicates", async () => {
  const first = {
    id: 2,
    ts: 2000,
    type: "rpc.finished" as const,
    requestId: "page-first",
    method: "first",
  };
  const older = {
    ...first,
    id: 1,
    ts: 1000,
    requestId: "page-older",
    method: "older",
  };
  const newest = {
    ...first,
    id: 3,
    ts: 3000,
    requestId: "live",
    method: "newest",
  };
  vi.mocked(api)
    .mockResolvedValueOnce({ rows: [first], cursor: "next" })
    .mockResolvedValueOnce({ rows: [older], cursor: null });
  const data = snapshot();
  data.activity = [];
  const view = render(<ActivityView snapshot={data} />);
  await screen.findByText("first");
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Load more" }));
  const oldNode = await screen.findByText("older");
  view.rerender(
    <ActivityView snapshot={{ ...data, activity: [newest, first] }} />,
  );
  expect(
    screen
      .getAllByRole("row")
      .slice(1)
      .map((row) => row.textContent),
  ).toEqual([
    expect.stringContaining("newest"),
    expect.stringContaining("first"),
    expect.stringContaining("older"),
  ]);
  expect(screen.getByText("older")).toBe(oldNode);
});

it("uses success for idle and a neutral distinct offline status with heartbeat age", async () => {
  const { EngineStatus } = await import("./ui");
  const now = Date.now();
  const idle = {
    ...engine,
    session: { status: "none" },
    lastSeenAt: now - 4000,
  };
  const view = render(<EngineStatus engine={idle} />);
  const pill = view.container.querySelector(".pill")!;
  expect(pill).toHaveClass("ok");
  expect(pill).toHaveTextContent("4 s ago");
  view.rerender(
    <EngineStatus
      engine={{ ...idle, lastSeenAt: now - 60_000, online: false }}
    />,
  );
  expect(pill).toHaveClass("off");
  expect(pill).not.toHaveClass("err");
});

it("de-emphasizes zero metrics and highlights non-zero errors", async () => {
  const { Kpis } = await import("./Views");
  render(
    <Kpis
      kpis={{ ...snapshot().kpis, errorRate5m: 0.02, policyDenialsToday: 0 }}
      inSession={0}
    />,
  );
  expect(screen.getByText("2.0%").closest(".kpi")).toHaveClass("alert");
  expect(screen.getByText("0").closest(".kpi")).toHaveClass("zero");
  expect(screen.getByText("0 in session").parentElement).toHaveClass("kpi");
});

it("hides an entirely empty owned Engine sessions column", async () => {
  vi.mocked(api).mockResolvedValue({ clients: [] });
  const data = snapshot();
  data.clients[0].ownedEngines = [];
  const view = render(<ClientsView snapshot={data} sensitive={sensitive} />);
  expect(
    screen.queryByRole("columnheader", { name: "Devices in session" }),
  ).not.toBeInTheDocument();
  data.clients[0].ownedEngines = ["engine-a"];
  view.rerender(<ClientsView snapshot={{ ...data }} sensitive={sensitive} />);
  expect(
    screen.getByRole("columnheader", { name: "Devices in session" }),
  ).toBeInTheDocument();
  expect(screen.getByText("MCP sessions", { selector: "th" })).toHaveClass(
    "num",
  );
  await waitFor(() => expect(api).toHaveBeenCalled());
});

it("shows device card owner, latest method and workspace count and groups Settings", async () => {
  const { DevicesView } = await import("./Devices");
  const data = snapshot();
  data.engines[0].session.ownerLabel = "Example client";
  data.activity = [
    {
      id: 1,
      ts: 1000,
      type: "rpc.finished",
      engineId: "engine-a",
      method: "fs.read",
    },
  ];
  const view = render(
    <DevicesView snapshot={data} sensitive={sensitive} onAdd={() => {}} />,
  );
  expect(screen.getByText("fs.read")).toBeVisible();
  expect(screen.getByText(/Example client/)).toBeVisible();
  expect(screen.getByText("2 workspaces")).toBeVisible();
  view.unmount();
  render(<SettingsView snapshot={data} sensitive={sensitive} />);
  for (const name of ["Activity retention", "Appearance", "Topology"])
    expect(screen.getByRole("heading", { name })).toBeVisible();
});

it("skill editor previews inert text and publishes through sensitive actions", async () => {
  const user = userEvent.setup();
  vi.mocked(api).mockResolvedValue({});
  const protect = vi.fn(sensitive);
  render(<SkillsView sensitive={protect} />);
  await user.click(screen.getByRole("button", { name: "Create or import" }));
  const input = screen.getByRole("textbox");
  await user.type(input, "<img src=x>");
  await user.click(screen.getByRole("button", { name: "Preview text" }));
  expect(screen.getByText(/<img src=x>/)).toBeVisible();
  expect(screen.queryByRole("img")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Publish revision" }));
  expect(protect).toHaveBeenCalledOnce();
  expect(api).toHaveBeenCalledWith("skills/publish", {
    files: [{ path: "SKILL.md", content: expect.stringContaining("<img src=x>") }],
  });
});

it("shows managed pending state without an uninstall action on a local skill", async () => {
  vi.mocked(api).mockResolvedValue({
    inventory: [{ engineId: "engine-a", source: "local", name: "report", revision: "a" }],
    targets: [{ engineId: "engine-a", name: "managed-report", revision: "b", confirmed: null }],
  });
  const { DeviceSkills } = await import("./Skills");
  render(<DeviceSkills engineId="engine-a" sensitive={sensitive} />);
  expect(await screen.findByText(/Pending installation/)).toBeVisible();
  expect(screen.getAllByRole("button", { name: "Uninstall" })).toHaveLength(1);
  await userEvent.click(screen.getByRole("button", { name: "Uninstall" }));
  expect(screen.getByRole("dialog")).toBeVisible();
  expect(api).not.toHaveBeenCalledWith("skills/target", expect.anything());
});

it("requires an explicit grant for the new revision and keeps viewers read only", async () => {
  const { ClientSkills } = await import("./Skills");
  const { SessionProvider } = await import("./session");
  const client = {
    id: "client",
    name: "reader",
    kind: "delegated" as const,
    approvedAt: 1,
    lastUsedAt: null,
    revokedAt: null,
    expiresAt: null,
    policyRevision: 4,
    legacyGlobal: false,
    reviewRequired: false,
    permissions: [{ engineId: "a", workspace: "docs", read: true, write: false, execute: false }],
  };
  const item = { engineId: "a", source: "local", name: "report", revision: "b" };
  vi.mocked(api).mockResolvedValue({ inventory: [item], assignments: [{ ...item, principalId: client.id, revision: "a" }] });
  const props = { client, sensitive, reload: vi.fn(async () => {}) };
  const view = render(<ClientSkills {...props} />);
  expect(await screen.findByText(/^Revision unavailable/)).toBeVisible();
  vi.mocked(api).mockRejectedValueOnce(new ApiError("Unavailable", 409, "SKILL_UNAVAILABLE"));
  await userEvent.click(screen.getByRole("button", { name: "Grant this revision" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Check the client permissions");
  expect(api).toHaveBeenCalledWith("skills/assign", { principalId: "client", policyRevision: 4, skill: item, enabled: true });
  view.unmount();
  render(
    <SessionProvider value={{ id: 2, username: "viewer", role: "user", totpEnabled: false }}>
      <ClientSkills {...props} />
      <SkillsView sensitive={sensitive} />
    </SessionProvider>,
  );
  expect(await screen.findByText(/^Revision unavailable/)).toBeVisible();
  expect(screen.queryByRole("button", { name: "Grant this revision" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Create or import" })).toBeNull();
});

it("keeps a rejected draft editable and shows the validation error inside the dialog", async () => {
  vi.mocked(api).mockResolvedValueOnce({}).mockRejectedValueOnce(new ApiError("Rejected", 400, "INVALID_SKILL_PACKAGE"));
  render(<SkillsView sensitive={sensitive} />);
  await userEvent.click(screen.getByRole("button", { name: "Create or import" }));
  const dialog = within(screen.getByRole("dialog"));
  await userEvent.type(dialog.getByRole("textbox"), "draft");
  await userEvent.click(dialog.getByRole("button", { name: "Publish revision" }));
  expect(await dialog.findByRole("alert")).toHaveTextContent("Check SKILL.md metadata");
  expect((dialog.getByRole("textbox") as HTMLTextAreaElement).value).toContain("draft");
});

it("unlocks publication after editing the draft following a rejected import", async () => {
  vi.mocked(api).mockResolvedValue({});
  const user = userEvent.setup();
  render(<SkillsView sensitive={sensitive} />);
  await user.click(screen.getByRole("button", { name: "Create or import" }));
  const dialog = within(screen.getByRole("dialog"));
  const button = dialog.getByRole("button", { name: "Publish revision" });
  const rejectImport = async () => {
    await user.upload(dialog.getByLabelText(/Select SKILL.md/), new File(["x".repeat(32769)], "SKILL.md"));
    expect(await dialog.findByRole("alert")).toBeVisible();
    expect(button).toBeDisabled();
  };
  await rejectImport();
  await user.type(dialog.getByRole("textbox"), "updated");
  expect(button).toBeEnabled();
  await rejectImport();
  await user.click(dialog.getByRole("button", { name: "Add reference" }));
  expect(button).toBeEnabled();
  await rejectImport();
  await user.type(dialog.getByLabelText("Reference path"), "x");
  expect(button).toBeEnabled();
  await rejectImport();
  await user.click(dialog.getByRole("button", { name: "Remove from draft" }));
  expect(button).toBeEnabled();
});

it("displays target conflicts inside device skills and preserves reauthentication", async () => {
  const { DeviceSkills } = await import("./Skills");
  const caught = vi.fn();
  const release = { name: "report", revision: "a".repeat(64) };
  vi.mocked(api)
    .mockResolvedValueOnce({ releases: [release] })
    .mockRejectedValueOnce(new ApiError("Conflict", 409, "SKILL_CONFLICT"))
    .mockRejectedValueOnce(new ApiError("Reauthenticate", 403, "REAUTH_REQUIRED"));
  render(
    <DeviceSkills
      engineId="engine-a"
      sensitive={async (op) => {
        try {
          await op();
        } catch (e) {
          caught(e);
        }
      }}
    />,
  );
  await userEvent.selectOptions(await screen.findByRole("combobox"), release.revision);
  const install = screen.getByRole("button", { name: "Install selected revision" });
  await userEvent.click(install);
  expect(caught).not.toHaveBeenCalled();
  expect(await screen.findByRole("alert")).toHaveTextContent("Refresh before retrying");
  await userEvent.click(install);
  expect(caught).toHaveBeenCalledWith(expect.objectContaining({ code: "REAUTH_REQUIRED" }));
});
