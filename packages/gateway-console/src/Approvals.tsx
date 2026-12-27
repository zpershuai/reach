import { useEffect, useState } from "react";
import { api, ApiError, errorText } from "./api";
import { ReauthDialog } from "./Auth";
import { useT } from "./i18n";

interface Pending {
  locator: string;
  principalId: string;
  engineId: string;
  target: string;
  expiresAt: number;
}

export function Approvals({ review }: { review: (locator: string) => void }) {
  const { t, lang } = useT();
  const [items, setItems] = useState<Pending[]>();
  const [reload, setReload] = useState(0);
  const [reauth, setReauth] = useState(false);
  const [error, setError] = useState<unknown>();

  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    async function load() {
      if (!active) return;
      try {
        const data = await api<{ requests: Pending[] }>("vault/pending", {});
        if (!active) return;
        setItems(data.requests);
        setError(undefined);
        timer = window.setTimeout(() => {
          if (document.visibilityState === "visible") void load();
        }, 10000);
      } catch (cause) {
        if (!active) return;
        setItems([]);
        if (cause instanceof ApiError && cause.code === "REAUTH_REQUIRED") setReauth(true);
        else setError(cause);
      }
    }
    function visibility() {
      if (document.visibilityState === "visible") setReload(n => n + 1);
    }
    document.addEventListener("visibilitychange", visibility);
    queueMicrotask(() => void load());
    return () => {
      active = false;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [reload]);

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>{t("vault.desktop")}</h2>
        <button className="btn small" onClick={() => setReload(n => n + 1)}>{t("vault.refresh")}</button>
      </div>
      {reauth && <ReauthDialog onCancel={() => setReauth(false)} onConfirm={async password => {
        await api("reauth", { password });
        setReauth(false);
        setReload(n => n + 1);
      }} />}
      {error ? <p className="panel-body" role="alert">{errorText(error, t)}</p>
        : !items?.length ? <p className="empty" role="status">{t(items ? "vault.empty" : "nav.loading")}</p>
        : <div className="table-wrap">
          <table>
            <thead><tr>
              <th>{t("vault.device")}</th><th>{t("vault.target")}</th><th>{t("vault.principal")}</th>
              <th>{t("vault.expires")}</th><th>{t("vault.once")}</th>
            </tr></thead>
            <tbody>{items.map(item => (
              <tr key={item.locator}>
                <td>{item.engineId}</td><td>{item.target}</td><td>{item.principalId}</td>
                <td>{new Date(item.expiresAt).toLocaleString(lang)}</td>
                <td><button className="btn primary" onClick={() => review(item.locator)}>{t("vault.review")}</button></td>
              </tr>
            ))}</tbody>
          </table>
        </div>}
    </section>
  );
}
