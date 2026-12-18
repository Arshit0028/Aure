import { useState } from "react";
import { useResource } from "../api/hooks.js";
import { api } from "../api/client.js";

export default function WhatsAppAlerts() {
  const { data, reload, error } = useResource("/auth/whatsapp-alerts");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(false);
  async function change(enabled) {
    setBusy(true);
    setFailure(false);
    try {
      await api.put("/auth/whatsapp-alerts", {enabled, ending:data.ending}, {silent:true});
      await reload({fresh:true});
    } catch { setFailure(true); }
    finally { setBusy(false); }
  }
  if (!data && !error) return null;
  return <section className="pf-card">
    <div className="pf-card__head"><h2>WhatsApp · Critical alerts</h2></div>
    <div style={{padding:16}}>
      {error ? <button className="btn" onClick={() => reload()}>Retry WhatsApp settings</button>
        : data.available ? <>
          <p>Send critical ERP alerts to the number ending in {data.ending}. Open the ERP for details.
            You can turn alerts off here at any time.</p>
          <button className="btn" disabled={busy} onClick={() => change(!data.enabled)}>
            {busy ? "Saving…" : data.enabled ? "Turn off WhatsApp alerts" : "I agree to receive critical WhatsApp alerts"}
          </button>
        </> : "Off. Ask your administrator to configure WhatsApp and verify your mobile number for this login."}
      {failure && <p role="alert">Could not update your preference. Please try again.</p>}
    </div>
  </section>;
}
