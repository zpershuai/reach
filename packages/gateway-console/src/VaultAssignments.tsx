import { useEffect, useState } from "react";
import { api, ApiError, errorText } from "./api";
import { useT } from "./i18n";
import type { SensitiveAction } from "./Devices";
import type { Engine } from "./types";
import type { AccessClient } from "./AccessClients";

const fields = ["consumerId", "operation", "target", "revision", "keyId"] as const;
type Field = (typeof fields)[number];

interface Directory {
  assignments: {
    id: number;
    principalId: string;
    engineId: string;
    consumerId: string;
    operation: string;
    target: string;
    approverId: number;
    keyId: string;
    revision: string;
  }[];
  approvers: { id: number; username: string }[];
}

export function VaultAssignments({
  clients,
  engines,
  sensitive,
}: {
  clients: AccessClient[];
  engines: Engine[];
  sensitive: SensitiveAction;
}) {
  const { t } = useT();
  const [directory, setDirectory] = useState<Directory>();
  const [error, setError] = useState<unknown>();
  const [invalid, setInvalid] = useState<Partial<Record<Field, string>>>({});
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const path = "vault/assignments";
  const reload = async () => setDirectory(await api<Directory>(path));
  useEffect(() => {
    void reload().catch(setError);
  }, []);
  const update = (body: unknown, method = "POST") => {
    setError(undefined);
    setSaved(false);
    void sensitive(async () => {
      setBusy(true);
      try {
        await api(path, body, method);
        setSaved(method === "POST");
        await reload();
      } catch (cause) {
        if (cause instanceof ApiError && cause.code === "REAUTH_REQUIRED") throw cause;
        setError(cause);
      } finally {
        setBusy(false);
      }
    });
  };
  function submit(form: HTMLFormElement) {
    setSaved(false);
    setError(undefined);
    const data = new FormData(form);
    const errors: Partial<Record<Field, string>> = {};
    const values: Partial<Record<Field, string>> = {};
    for (const key of fields) {
      const value = String(data.get(key) ?? "");
      values[key] = value;
      if (key === "revision" || key === "keyId") {
        if (!/^[a-f0-9]{64}$/.test(value))
          errors[key] = t("vault.invalidHash", { length: value.length });
      } else {
        const max = key === "target" ? 512 : 128;
        const index = value.search(/[^!-~]/);
        if (index >= 0) errors[key] = t("vault.invalidCharacter", { position: index + 1 });
        else if (!value || value.length > max) errors[key] = t("vault.invalidLength", { max });
      }
    }
    setInvalid(errors);
    const first = fields.find(key => errors[key]);
    if (first) {
      form.querySelector<HTMLInputElement>(`input[name="${first}"]`)?.focus();
      return;
    }
    update({
      principalId: data.get("principalId"),
      engineId: data.get("engineId"),
      approverId: Number(data.get("approverId")),
      ...values,
    });
  }
  return (
    <details className="vault-panel">
      <summary>{t("vault.title")}</summary>
      <p className="note">{t("vault.help")}</p>
      {!directory && Boolean(error) && <p role="alert">{errorText(error, t)}</p>}
      {directory && (
        <>
          {directory.assignments.map((a) => (
            <div className="vault-row" key={a.id}>
              <div>
                <strong>
                  {a.principalId} → {a.engineId} / {a.consumerId}
                </strong>
                <p>
                  {a.operation} · {a.target} · {directory.approvers.find((u) => u.id === a.approverId)?.username}
                </p>
                <code>
                  {t("vault.revision")} {a.revision}
                </code>
                <br />
                <code>
                  {t("vault.keyId")} {a.keyId}
                </code>
              </div>
              <button className="btn danger" disabled={busy} onClick={() => update({ id: a.id }, "DELETE")}>
                {t("vault.remove")}
              </button>
            </div>
          ))}
          <form
            className="vault-form"
            onChange={() => setSaved(false)}
            onSubmit={(e) => {
              e.preventDefault();
              submit(e.currentTarget);
            }}
          >
            <label>
              {t("vault.principal")}
              <select name="principalId" required>
                <option value="controller">{t("vault.owner")}</option>
                {clients
                  .filter((c) => !c.revokedAt)
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.id})
                    </option>
                  ))}
              </select>
            </label>
            <label>
              {t("vault.device")}
              <select name="engineId" required>
                {engines.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.id}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t("vault.approver")}
              <select name="approverId" required>
                {directory.approvers.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.username}
                  </option>
                ))}
              </select>
            </label>
            {fields.map((k) => (
              <label key={k}>
                {t(`vault.${k}`)}
                <input
                  name={k}
                  required
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-invalid={Boolean(invalid[k])}
                  aria-describedby={invalid[k] ? `vault-error-${k}` : undefined}
                  onChange={() => setInvalid(previous => ({ ...previous, [k]: undefined }))}
                />
                {invalid[k] && <span className="error" role="alert" id={`vault-error-${k}`}>{invalid[k]}</span>}
              </label>
            ))}
            <button type="submit" className="btn" disabled={busy}>
              {t("vault.assign")}
            </button>
          </form>
          {saved && <p role="status">{t("vault.assigned")}</p>}
          {Boolean(error) && <p className="error" role="alert">{errorText(error, t)}</p>}
        </>
      )}
    </details>
  );
}
