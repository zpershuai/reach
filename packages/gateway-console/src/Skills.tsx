import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, errorText } from "./api";
import { useSession } from "./session";
import { useT } from "./i18n";
import { Modal, formatAgo } from "./ui";
import { useNow } from "./clock";
import type { SensitiveAction } from "./Devices";
import type { AccessClient } from "./AccessClients";

type Release = {
  name: string;
  revision: string;
  description: string;
  published: number;
};
type Identity = {
  source: "local" | "managed";
  name: string;
  revision: string;
  engineId: string;
};
type FileText = { path: string; content: string };
type Catalog = {
  releases: Release[];
  reports: {
    engineId: string;
    reported: number | null;
    managed: number;
    local: number;
    errors: string[];
    generation: number;
  }[];
  targets: {
    engineId: string;
    name: string;
    revision: string | null;
    confirmed: string | null;
  }[];
  inventory: (Identity & { description: string })[];
  assignments: (Identity & { principalId: string })[];
};
const empty: Catalog = {
  releases: [],
  reports: [],
  targets: [],
  inventory: [],
  assignments: [],
};
const same = (a: Identity, b: Identity) =>
  a.source === b.source && a.name === b.name && a.engineId === b.engineId;
const short = (revision?: string | null) => revision?.slice(0, 10) ?? "—";
const id = (s: Identity) => [s.engineId, s.source, s.name].join("/");
const match = (a: Identity, b: Identity) =>
  same(a, b) && a.revision === b.revision;
function active(c: Catalog, s: Identity) {
  return (
    c.inventory.some((i) => match(i, s)) &&
    (s.source === "local" ||
      c.targets.some(
        (t) =>
          t.engineId === s.engineId &&
          t.name === s.name &&
          t.confirmed === s.revision &&
          t.revision !== null,
      ))
  );
}

function useCatalogue(sensitive: SensitiveAction, after?: () => Promise<void>) {
  const [data, set] = useState<Catalog>(empty);
  const [error, fail] = useState<unknown>();
  const order = useRef(0);
  const reload = useCallback(async () => {
    const index = ++order.current;
    try {
      const fresh = await api<Catalog>("skills");
      if (order.current === index) {
        set({ ...empty, ...fresh });
        fail(undefined);
      }
    } catch (e) {
      if (order.current === index) fail(e);
    }
  }, []);
  useEffect(() => {
    void reload();
    const timer = setInterval(() => {
      if (!document.hidden) void reload();
    }, 30000);
    return () => {
      order.current++;
      clearInterval(timer);
    };
  }, [reload]);
  const save = (
    path: string,
    body: unknown,
    done?: () => void,
    onError: (error: unknown) => void = fail,
  ) =>
    sensitive(async () => {
      try {
        await api("skills/" + path, body);
      } catch (e) {
        if (e instanceof ApiError && e.code === "REAUTH_REQUIRED") throw e;
        onError(e);
        return;
      }
      done?.();
      await Promise.all([reload(), after?.()]);
    });
  const { t } = useT();
  const refresh = (
    <>
      <button
        className="btn small"
        onClick={() => {
          void reload();
          void after?.();
        }}
      >
        {t("skills.refresh")}
      </button>
      {!!error && (
        <div role="alert" className="notice err">
          {errorText(error, t)}
        </div>
      )}
    </>
  );
  return { data, save, refresh, fail };
}

function Confirm({ label, run }: { label: string; run: () => void }) {
  const { t } = useT();
  const [open, set] = useState(false);
  return (
    <>
      <button className="btn small danger-outline" onClick={() => set(true)}>
        {label}
      </button>
      {open && (
        <Modal title={label} onClose={() => set(false)}>
          <div className="panel-body">
            <p>{t("skills.confirm")}</p>
            <button className="btn" onClick={() => set(false)}>
              {t("clients.cancel")}
            </button>{" "}
            <button
              className="btn danger"
              onClick={() => {
                set(false);
                run();
              }}
            >
              {label}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

function Editor({
  initial,
  close,
  publish,
}: {
  initial: FileText[];
  close: () => void;
  publish: (files: FileText[], onError: (error: unknown) => void) => void;
}) {
  const { t } = useT();
  const [files, setFiles] = useState(initial);
  const [invalid, setInvalid] = useState(false);
  const [publishError, setPublishError] = useState<unknown>();
  const [preview, show] = useState(false);
  const bytes = new TextEncoder();
  const size = files.reduce((n, f) => n + bytes.encode(f.content).length, 0);
  const tooLarge =
    size > 32768 ||
    files.length > 16 ||
    bytes.encode(JSON.stringify({ files })).length > 65536;
  function updateDraft(next: FileText[]) {
    setFiles(next);
    setInvalid(false);
    setPublishError(undefined);
  }
  const change = (i: number, value: Partial<FileText>) =>
    updateDraft(files.map((f, j) => (i === j ? { ...f, ...value } : f)));
  async function read(input: FileList | null) {
    if (!input?.length) return;
    try {
      const entries = Array.from(input);
      if (
        entries.length > 16 ||
        entries.reduce((n, f) => n + f.size, 0) > 32768
      )
        throw Error();
      const next = await Promise.all(
        entries.map(async (f) => ({
          path: f.name === "SKILL.md" ? f.name : "references/" + f.name,
          content: new TextDecoder("utf-8", {
            fatal: true,
            ignoreBOM: true,
          }).decode(await f.arrayBuffer()),
        })),
      );
      const manifest = next.find((f) => f.path === "SKILL.md");
      if (
        !manifest ||
        new Set(next.map((f) => f.path.toLowerCase())).size !== next.length
      )
        throw Error();
      updateDraft([manifest, ...next.filter((f) => f !== manifest)]);
    } catch {
      setPublishError(undefined);
      setInvalid(true);
    }
  }
  return (
    <Modal title={t("skills.editor")} onClose={close}>
      <div className="panel-body skill-stack">
        <label>
          {t("skills.import")}
          <input
            type="file"
            multiple
            onChange={(e) => void read(e.target.files)}
          />
        </label>
        <small>{t("skills.limit", { size })}</small>
        {!!publishError && (
          <div className="notice err" role="alert">
            {errorText(publishError, t)}
          </div>
        )}
        {(tooLarge || invalid) && (
          <div className="notice err" role="alert">
            {t("errors.INVALID_SKILL_PACKAGE")}
          </div>
        )}
        {files.map((file, i) => (
          <div className="skill-stack" key={i}>
            {i > 0 && (
              <input
                aria-label={t("skills.path")}
                value={file.path}
                onChange={(e) => change(i, { path: e.target.value })}
              />
            )}
            {preview ? (
              <>
                <code>{file.path}</code>
                <pre>{file.content}</pre>
              </>
            ) : (
              <label>
                {file.path}
                <textarea
                  rows={i ? 4 : 9}
                  value={file.content}
                  onChange={(e) => change(i, { content: e.target.value })}
                />
              </label>
            )}
            {i > 0 && (
              <button
                className="btn small"
                onClick={() => updateDraft(files.filter((_, j) => i !== j))}
              >
                {t("skills.drop")}
              </button>
            )}
          </div>
        ))}
        <div className="skill-row">
          <button
            className="btn"
            disabled={files.length >= 16}
            onClick={() =>
              updateDraft([
                ...files,
                { path: "references/guide.md", content: "" },
              ])
            }
          >
            {t("skills.add")}
          </button>
          <button className="btn" onClick={() => show(!preview)}>
            {t(preview ? "skills.edit" : "skills.preview")}
          </button>
          <button
            className="btn primary"
            disabled={tooLarge || invalid}
            onClick={() => {
              setPublishError(undefined);
              publish(files, setPublishError);
            }}
          >
            {t("skills.publish")}
          </button>
        </div>
      </div>
    </Modal>
  );
}

export function SkillsView({ sensitive }: { sensitive: SensitiveAction }) {
  const { isAdmin } = useSession();
  const { t, lang } = useT();
  const { data: c, refresh, save, fail } = useCatalogue(sensitive);
  const [editing, edit] = useState<FileText[]>();
  const open = async (r: Release) => {
    try {
      const body = await api<{ files: FileText[] }>(
        "skills/body?" +
          new URLSearchParams({ name: r.name, revision: r.revision }),
      );
      edit(body.files);
    } catch (e) {
      fail(e);
    }
  };
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>{t("skills.title")}</h2>
        <div className="skill-row">
          {refresh}
          {isAdmin && (
            <button
              className="btn primary"
              onClick={() =>
                edit([
                  {
                    path: "SKILL.md",
                    content:
                      "---\nname: report\ndescription: " +
                      t("skills.example") +
                      "\n---\n",
                  },
                ])
              }
            >
              {t("skills.create")}
            </button>
          )}
        </div>
      </div>
      <div className="panel-body skill-stack">
        <p className="note">{t("skills.intro")}</p>
        <h3>{t("skills.releases")}</h3>
        {!c.releases.length && <div className="empty">{t("skills.empty")}</div>}
        {c.releases.map((r) => (
          <div className="skill-item" key={r.name + r.revision}>
            <div className="skill-row">
              <strong>{r.name}</strong>
              <code title={r.revision}>{short(r.revision)}</code>
              <small>{new Date(r.published).toLocaleString(lang)}</small>
            </div>
            <div>{r.description}</div>
            {isAdmin && (
              <div className="skill-row">
                <button className="btn small" onClick={() => void open(r)}>
                  {t("skills.inspect")}
                </button>
                <Confirm
                  label={t("skills.remove")}
                  run={() =>
                    void save("remove", { name: r.name, revision: r.revision })
                  }
                />
              </div>
            )}
          </div>
        ))}
        <h3>{t("skills.copies")}</h3>
        {!c.inventory.length && (
          <div className="empty">{t("skills.setup")}</div>
        )}
        {c.inventory.map((s) => (
          <div className="skill-item" key={id(s)}>
            <div className="skill-row">
              <strong>{s.name}</strong>
              <span className="pill">{t(`skills.${s.source}`)}</span>
              {s.engineId}
              <code title={s.revision}>{short(s.revision)}</code>
            </div>
            {s.description}
            <small>
              {t("skills.assigned")}{" "}
              {c.assignments
                .filter((a) => same(a, s))
                .map(
                  (a) =>
                    a.principalId +
                    " · " +
                    short(a.revision) +
                    (active(c, a) ? "" : " (" + t("skills.mismatch") + ")"),
                )
                .join(", ") || "—"}
            </small>
          </div>
        ))}
      </div>
      {isAdmin && editing && (
        <Editor
          initial={editing}
          close={() => edit(undefined)}
          publish={(files, onError) =>
            void save("publish", { files }, () => edit(undefined), onError)
          }
        />
      )}
    </section>
  );
}

export function DeviceSkills({
  engineId,
  sensitive,
}: {
  engineId: string;
  sensitive: SensitiveAction;
}) {
  const { t, lang } = useT(),
    { isAdmin } = useSession();
  const { data: c, save, refresh } = useCatalogue(sensitive);
  const now = useNow();
  const report = c.reports.find((r) => r.engineId === engineId);
  const [selected, select] = useState("");
  const releases = c.releases;
  const chosen = releases.find((r) => r.revision === selected);
  const target = (name: string, revision: string | null) =>
    void save("target", {
      engineId,
      name,
      revision,
      generation: report?.generation ?? 0,
    });
  const copies = c.inventory.filter((s) => s.engineId === engineId);
  return (
    <div className="skill-stack">
      <div className="skill-row">
        {refresh}
        <small>
          {t("skills.report")} {formatAgo(report?.reported ?? null, now, lang)}
        </small>
      </div>
      {!report?.reported ? (
        <small>{t("skills.setup")}</small>
      ) : (
        <>
          {now - report.reported > 180000 && (
            <span className="pill warn">{t("skills.stale")}</span>
          )}
          <small>
            {t("skills.sources")}{" "}
            {[
              report.local ? t("skills.local") : "",
              report.managed ? t("skills.managed") : "",
            ]
              .filter(Boolean)
              .join(", ") || "—"}
          </small>
          {report.errors.map((e) => (
            <span key={e} className="notice err">
              {t("skills.failed")} · {e}
            </span>
          ))}
        </>
      )}
      {copies.map((s) => (
        <div className="skill-row" key={id(s)}>
          {t(`skills.${s.source}`)} · {s.name}{" "}
          <code title={s.revision}>{short(s.revision)}</code>
        </div>
      ))}
      {c.targets
        .filter((r) => r.engineId === engineId)
        .map((r) => {
          const current = copies.find(
            (s) => s.source === "managed" && s.name === r.name,
          );
          const confirmed =
            r.revision &&
            r.confirmed === r.revision &&
            current?.revision === r.revision;
          return (
            <div className="skill-item" key={r.name}>
              <strong>
                {r.name} ·{" "}
                {t(
                  confirmed
                    ? "skills.confirmed"
                    : r.revision
                      ? "skills.pending"
                      : "skills.removing",
                )}
              </strong>
              <small>
                {t("skills.desired")} {short(r.revision)} ·{" "}
                {t("skills.previous")} {short(current?.revision)}
              </small>
              {isAdmin && r.revision && (
                <Confirm
                  label={t("skills.uninstall")}
                  run={() => target(r.name, null)}
                />
              )}
            </div>
          );
        })}
      {isAdmin && (
        <div className="skill-row">
          <select
            aria-label={t("skills.choose")}
            value={selected}
            onChange={(e) => select(e.target.value)}
          >
            <option value="">{t("skills.choose")}</option>
            {releases.map((r) => (
              <option key={r.revision} value={r.revision}>
                {r.name} · {short(r.revision)}
              </option>
            ))}
          </select>
          <button
            className="btn small"
            disabled={!chosen}
            onClick={() => chosen && target(chosen.name, chosen.revision)}
          >
            {t("skills.install")}
          </button>
        </div>
      )}
    </div>
  );
}

export function ClientSkills({
  client,
  sensitive,
  reload,
}: {
  client: AccessClient;
  sensitive: SensitiveAction;
  reload: () => Promise<void>;
}) {
  const { t } = useT(),
    { isAdmin } = useSession();
  const { data: c, save, refresh } = useCatalogue(sensitive, reload);
  const permitted = (engineId: string) =>
    client.legacyGlobal ||
    client.allEnginesDefault ||
    client.permissions.some(
      (p) => p.engineId === engineId && (p.read || p.write || p.execute),
    );
  const copies = c.inventory.filter(
    (s) => permitted(s.engineId) && active(c, s),
  );
  const assigned = c.assignments.filter((a) => a.principalId === client.id);
  const toggle = (s: Identity, enabled: boolean) => {
    const { name, source, engineId, revision } = s;
    void save("assign", {
      principalId: client.id,
      policyRevision: client.policyRevision,
      skill: { name, source, engineId, revision },
      enabled,
    });
  };
  const rows = [
    ...copies,
    ...assigned.filter((a) => !copies.some((s) => same(a, s))),
  ];
  return (
    <div className="panel-body skill-stack">
      <div className="skill-row">
        {refresh}
        <small>{t("skills.policy")}</small>
      </div>
      {!rows.length && <div className="empty">{t("skills.noCopies")}</div>}
      {rows.map((s) => {
        const a = assigned.find((a) => same(a, s));
        const available = active(c, s);
        const enabled =
          client.legacyGlobal || (!!a && match(a, s) && available);
        return (
          <div key={id(s)} className="skill-item">
            <div className="skill-row">
              <strong>{s.name}</strong>
              {s.engineId} · {t(`skills.${s.source}`)}{" "}
              <code title={s.revision}>{short(s.revision)}</code>
            </div>
            <small>
              {enabled
                ? t("skills.enabled")
                : a
                  ? t("skills.mismatch") + " · " + short(a.revision)
                  : t("skills.hidden")}
            </small>
            {isAdmin && !client.legacyGlobal && (
              <div className="skill-row">
                {!enabled && available && (
                  <button className="btn small" onClick={() => toggle(s, true)}>
                    {t("skills.assign")}
                  </button>
                )}
                {a && (
                  <Confirm
                    label={t("skills.unassign")}
                    run={() => toggle(a, false)}
                  />
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
