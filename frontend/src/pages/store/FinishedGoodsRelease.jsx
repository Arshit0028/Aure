import { useState } from "react";
import { PackageCheck, ShieldCheck, TriangleAlert, RefreshCw } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { post } from "../../api/client.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { useStoreAccess } from "./storeAccess.js";
import {
  PageHeader,
  Panel,
  Skeleton,
  EmptyState,
  Modal,
  Field,
  TextInput,
  TextArea,
  fmtDate,
} from "../../components/primitives.jsx";

/**
 * Releasing work order output into the finished goods store.
 *
 * Finished goods is a place, not a kind of item. Output from a work order lands
 * in quarantine — built, not yet trusted — and a final inspection is what lets
 * it cross into the store that dispatch and invoicing can draw on.
 *
 * ── Why the release is a click and not automatic ──────────────────────────
 *
 * It would be easy to move stock the moment an inspection is recorded as
 * passed. Two reasons not to. Stock that can be sold should cross that line
 * because a person put their name to it. And an inspection can be amended or
 * superseded afterwards — auto-releasing on the first FINAL record leaves a
 * later correction with no way to pull the goods back, because they are already
 * on a vehicle.
 *
 * So this screen shows the three numbers that matter and asks someone to decide:
 * what is physically in quarantine, what inspection has accepted, and what of
 * that has not yet been released. A partial release is normal — forty accepted,
 * thirty released, ten still being argued about — and the arithmetic has to
 * allow for it rather than treating release as a switch.
 */

export default function FinishedGoodsRelease() {
  const { can } = useAuth();
  const toast = useToast();
  const [releasing, setReleasing] = useState(null);
  const [form, setForm] = useState({ quantity: "", batchNo: "", remarks: "" });
  const [busy, setBusy] = useState(false);

  const access = useStoreAccess();
  const mayRelease = access.mayReleaseToFg;
  const { data: rows, loading, reload: refresh } = useResource("/store/finished-goods/pending");

  const open = (row) => {
    setForm({ quantity: String(row.fg.releasableQty || ""), batchNo: "", remarks: "" });
    setReleasing(row);
  };

  const submit = async () => {
    setBusy(true);
    try {
      const { data } = await post(`/store/finished-goods/${releasing._id}/release`, {
        quantity: Number(form.quantity) || undefined,
        batchNo: form.batchNo || undefined,
        remarks: form.remarks || undefined,
      });
      toast.success(`${data.quantity} moved from ${data.from} to ${data.to}`);
      setReleasing(null);
      refresh();
    } catch (err) {
      toast.error(err.message || "The release did not go through");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        eyebrow="Store"
        title="Finished goods"
        subtitle="Work order output waiting to clear inspection and enter the finished goods store."
        actions={
          <button className="btn btn--ghost" onClick={refresh} disabled={loading}>
            <RefreshCw size={14} /> Refresh
          </button>
        }
      />

      {!mayRelease && (
        <div className="banner banner--info" role="note">
          You can see what is held, but releasing stock into the finished goods store needs{" "}
          <code className="mono-xs">inventory.post</code> — it writes to the ledger, which cannot
          be edited afterwards.
        </div>
      )}

      <Panel padded={false}>
        {loading && !rows && (
          <div className="stack" style={{ padding: 16 }}>
            {Array.from({ length: 4 }, (_, i) => <Skeleton key={i} height={52} />)}
          </div>
        )}

        {rows && rows.length === 0 && (
          <EmptyState
            title="Nothing is waiting in quarantine"
            body="Output appears here once a work order books its final operation. It stays until a final inspection accepts it and somebody releases it into the finished goods store."
          />
        )}

        {rows?.length > 0 && (
          <div className="table-wrap">
            <table className="grid-table">
              <thead>
                <tr>
                  <th>Work order</th>
                  <th>Product</th>
                  <th className="right">In quarantine</th>
                  <th className="right">Inspection accepted</th>
                  <th className="right">Already released</th>
                  <th className="right">Can release</th>
                  <th className="right">Action</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const fg = row.fg || {};
                  const blocked = !fg.configured;
                  const nothingAccepted = fg.acceptedQty === 0;
                  return (
                    <tr key={row._id}>
                      <td>
                        <div className="mono">{row.number}</div>
                        {row.salesOrderNumber && (
                          <div className="muted" style={{ fontSize: 12 }}>for {row.salesOrderNumber}</div>
                        )}
                      </td>
                      <td>
                        <div>{row.itemName || row.item?.name}</div>
                        {row.item?.sku && <div className="muted mono-xs">{row.item.sku}</div>}
                      </td>
                      <td className="right cell-num">{fg.inQuarantine ?? 0}</td>
                      <td className="right cell-num">
                        {fg.acceptedQty ?? 0}
                        {fg.inspections?.[0] && (
                          <div className="muted" style={{ fontSize: 11.5 }}>
                            {fmtDate(fg.inspections[0].date)}
                          </div>
                        )}
                      </td>
                      <td className="right cell-num muted">{fg.releasedQty ?? 0}</td>
                      <td className="right cell-num">
                        <strong>{fg.releasableQty ?? 0}</strong>
                      </td>
                      <td className="right">
                        {blocked ? (
                          <span className="muted" style={{ fontSize: 12 }}>No FG store set up</span>
                        ) : nothingAccepted ? (
                          <span className="pill pill--warn">
                            <TriangleAlert size={11} aria-hidden="true" /> Awaiting inspection
                          </span>
                        ) : (
                          <button
                            className="btn btn--primary btn--sm"
                            onClick={() => open(row)}
                            disabled={!mayRelease || !(fg.releasableQty > 0)}
                          >
                            <PackageCheck size={13} /> Release
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Modal
        open={Boolean(releasing)}
        onClose={() => setReleasing(null)}
        title={releasing ? `Release ${releasing.number} to finished goods` : ""}
        footer={
          <>
            <button className="btn btn--ghost" onClick={() => setReleasing(null)} disabled={busy}>
              Cancel
            </button>
            <button className="btn btn--primary" onClick={submit} disabled={busy || !form.quantity}>
              <ShieldCheck size={14} /> {busy ? "Releasing…" : "Release to FG store"}
            </button>
          </>
        }
      >
        {releasing && (
          <div className="stack">
            <p className="muted" style={{ fontSize: 13 }}>
              This moves stock out of {releasing.fg.quarantine?.code} and into{" "}
              {releasing.fg.fg?.code} as a matched pair of ledger entries. Once it is in the
              finished goods store, dispatch can ship it.
            </p>

            <Field
              label="Quantity"
              hint={`Inspection accepted ${releasing.fg.acceptedQty}; ${releasing.fg.releasableQty} not yet released.`}
            >
              <TextInput
                numeric
                value={form.quantity}
                onChange={(e) => setForm({ ...form, quantity: e.target.value })}
              />
            </Field>

            <Field label="Batch" hint="Leave blank if this product is not batch tracked.">
              <TextInput
                value={form.batchNo}
                onChange={(e) => setForm({ ...form, batchNo: e.target.value })}
              />
            </Field>

            <Field label="Note" hint="Recorded against the movement in the ledger.">
              <TextArea
                rows={2}
                value={form.remarks}
                onChange={(e) => setForm({ ...form, remarks: e.target.value })}
              />
            </Field>
          </div>
        )}
      </Modal>
    </>
  );
}
