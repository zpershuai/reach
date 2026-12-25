import { useEffect, useState } from "react";
import { api, errorText } from "./api";
import { useT } from "./i18n";
import type { SensitiveAction } from "./Devices";
import type { Engine } from "./types";
import type { AccessClient } from "./AccessClients";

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
  const path = "vault/assignments";
  const reload = async () => setDirectory(await api<Directory>(path));
  useEffect(() => {
    void reload().catch(setError);
  }, []);
  const update = (body: unknown, method = "POST") =>
    void sensitive(async () => {
      await api(path, body, method);
      await reload();
    });
  return (
    <details className="vault-panel">
      <summary>{t("vault.title")}</summary>
      <p className="note">{t("vault.help")}</p>
      {Boolean(error) && <p role="alert">{errorText(error, t)}</p>}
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
              <button className="btn danger" onClick={() => update({ id: a.id }, "DELETE")}>
                {t("vault.remove")}
              </button>
            </div>
          ))}
          <form
            className="vault-form"
            onSubmit={(e) => {
              e.preventDefault();
              const input = Object.fromEntries(new FormData(e.currentTarget));
              update({ ...input, approverId: Number(input.approverId) });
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
            {(["consumerId", "operation", "target", "revision", "keyId"] as const).map((k) => (
              <label key={k}>
                {t(`vault.${k}`)}
                <input
                  name={k}
                  required
                  autoComplete="off"
                  pattern={k === "revision" || k === "keyId" ? "[a-f0-9]{64}" : undefined}
                />
              </label>
            ))}
            <button type="submit" className="btn">
              {t("vault.assign")}
            </button>
          </form>
        </>
      )}
    </details>
  );
}
