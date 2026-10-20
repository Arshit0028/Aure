import { useState } from "react";
import { useParams, Link } from "react-router-dom";
import {
  GitBranch,
  ShieldCheck,
  Plus,
  Minus,
  ArrowRight,
  Lock,
  Download,
  CircleDot,
} from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { get, post } from "../../api/client.js";
import ItemCell from "../../components/ItemCell.jsx";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import {
  PageHeader,
  Panel,
  Skeleton,
  EmptyState,
  StatusPill,
  Modal,
  Field,
  TextArea,
  fmtDate,
} from "../../components/primitives.jsx";

/**
 * BOM revisions.
 *
 * An approved BOM is never edited; it is superseded. That is not pedantry —
 * work orders raised last month carry a snapshot of v3, and if v3 can be edited
 * today then the record of what was actually built becomes fiction. The cost
 * sheet that priced a quotation has the same problem: change the components and
 * the price the customer agreed to no longer has a basis anyone can reconstruct.
 *
 * So this screen shows the chain rather than a form: which revision replaced
 * which, what changed between them, why, who approved it and when.
 *
 * ── What the diff is for ──────────────────────────────────────────────────
 *
 * A management approver is not going to read two hundred component rows twice
 * and spot the difference. The whole value of asking them to approve is that
 * they see *the change* — four components added, one quantity raised from 100kg
 * to 105kg — and can ask why. A revision screen that shows only the new state
 * makes approval a formality, which is the same as not having one.
 */

export default function BomRevisions() {
  const { id } = useParams();
  const { can } = useAuth();
  const toast = useToast();

  const [creating, setCreating] = useState(false);
  const [changeReason, setChangeReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [compare, setCompare] = useState(null);

  const mayRevise = can("production.create", "design.update");
  const mayApprove = can("production.approve", "design.approve");

  const { data, loading, reload: refresh } = useResource(`/production/boms/${id}/revision-summary`);

  const revisions = data?.revisions || [];
  const active = revisions.find((r) => r.isDefault && r.status === "APPROVED");

  const createRevision = async () => {
    setBusy(true);
    try {
      const { data: next } = await post(`/production/boms/${id}/revise`, {
        changeReason: changeReason.trim(),
      });
      toast.success(`Revision v${next.version} created as a draft`);
      setCreating(false);
      setChangeReason("");
      refresh();
    } catch (err) {
      toast.error(err.message || "Could not create the revision");
    } finally {
      setBusy(false);
    }
  };

  const activate = async (rev) => {
    setBusy(true);
    try {
      await post(`/production/boms/${rev._id}/activate`, {});
      toast.success(`v${rev.version} is now the standard BOM`);
      refresh();
    } catch (err) {
      toast.error(err.message || "Could not activate that revision");
    } finally {
      setBusy(false);
    }
  };

  /*
   * Exporting a BOM is a request, not a link. It is the complete recipe for a
   * product and it leaves on a USB stick as easily as anything else — so the
   * ask is recorded with a reason and management releases it.
   */
  const requestDownload = async (rev) => {
    const reason = window.prompt(
      "Why do you need this BOM exported? Management sees this when they decide.",
    );
    if (!reason?.trim()) return;
    setBusy(true);
    try {
      await post(`/production/boms/${rev._id}/download-request`, { reason });
      toast.success("Export requested — you will be told when it is released");
    } catch (err) {
      toast.error(err.message || "Could not raise the request");
    } finally {
      setBusy(false);
    }
  };

  const openDiff = async (rev) => {
    try {
      const { data: d } = await get(`/production/boms/${rev._id}/revision-summary`);
      setCompare({ rev, diff: d.diff || d });
    } catch (err) {
      toast.error(err.message || "Could not build the comparison");
    }
  };

  return (
    <>
      <PageHeader
        eyebrow="Engineering"
        title={data?.item ? `${data.item.name || data.item.sku} — BOM revisions` : "BOM revisions"}
        subtitle="An approved BOM is superseded, never edited. Work orders raised under an older revision keep it."
        actions={
          mayRevise && (
            <button className="btn btn--primary" onClick={() => setCreating(true)}>
              <GitBranch size={14} /> New revision
            </button>
          )
        }
      />

      {loading && !data && (
        <div className="stack">{Array.from({ length: 3 }, (_, i) => <Skeleton key={i} height={64} />)}</div>
      )}

      {data && revisions.length === 0 && (
        <EmptyState
          title="No revisions yet"
          body="The first approved BOM becomes v1. Create a revision when a component or quantity has to change."
        />
      )}

      {revisions.length > 0 && (
        <Panel padded={false}>
          <ol className="revision-chain">
            {revisions.map((rev) => {
              const isActive = active && rev._id === active._id;
              return (
                <li key={rev._id} className={`revision${isActive ? " is-active" : ""}`}>
                  <span className="revision__marker" aria-hidden="true">
                    {isActive ? <CircleDot size={14} /> : <GitBranch size={13} />}
                  </span>

                  <div className="revision__body">
                    <div className="revision__head">
                      <strong>v{rev.version}</strong>
                      <StatusPill value={rev.status} />
                      {isActive && <span className="pill pill--ok">Active standard</span>}
                      {rev.supersededBy && (
                        <span className="pill pill--neutral">
                          <Lock size={10} aria-hidden="true" /> Superseded
                        </span>
                      )}
                    </div>

                    {rev.changeReason && <p className="revision__reason">{rev.changeReason}</p>}

                    <div className="revision__meta muted">
                      {rev.createdBy?.name && <>Raised by {rev.createdBy.name} · </>}
                      {fmtDate(rev.createdAt)}
                      {rev.activatedAt && (
                        <> · approved by {rev.activatedBy?.name || "management"} on {fmtDate(rev.activatedAt)}</>
                      )}
                      {" · "}{rev.componentCount ?? rev.components?.length ?? 0} components
                    </div>
                  </div>

                  <div className="revision__actions">
                    {rev.supersedes && (
                      <button className="btn btn--ghost btn--sm" onClick={() => openDiff(rev)}>
                        What changed
                      </button>
                    )}
                    <Link className="btn btn--ghost btn--sm" to={`/production/boms/${rev._id}/cost`}>
                      Cost sheet
                    </Link>
                    {/*
                      Downloading a BOM is gated. It is the complete recipe for a
                      product, and it walks out of the building on a USB stick as
                      easily as anything else — so the request is recorded and
                      needs approval rather than being a link anyone can click.
                    */}
                    <button
                      className="btn btn--ghost btn--sm"
                      onClick={() => requestDownload(rev)}
                      disabled={busy}
                    >
                      <Download size={13} /> Request export
                    </button>
                    {rev.status === "APPROVED" && !rev.isDefault && mayApprove && (
                      <button
                        className="btn btn--primary btn--sm"
                        onClick={() => activate(rev)}
                        disabled={busy}
                      >
                        <ShieldCheck size={13} /> Make standard
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        </Panel>
      )}

      <Modal
        open={creating}
        onClose={() => setCreating(false)}
        title="New BOM revision"
        footer={
          <>
            <button className="btn btn--ghost" onClick={() => setCreating(false)} disabled={busy}>
              Cancel
            </button>
            <button
              className="btn btn--primary"
              onClick={createRevision}
              disabled={busy || changeReason.trim().length < 5}
            >
              {busy ? "Creating…" : "Create draft revision"}
            </button>
          </>
        }
      >
        <div className="stack">
          <p className="muted" style={{ fontSize: 13 }}>
            This copies the current BOM into a new draft. The approved one is untouched, and
            work orders already running against it keep it.
          </p>
          <Field
            label="Why is this changing?"
            hint="Recorded on the revision. Six months from now it is the only thing explaining the difference."
          >
            <TextArea
              rows={3}
              value={changeReason}
              onChange={(e) => setChangeReason(e.target.value)}
              placeholder="Copper strip supplier changed — winding spec moves from 8mm to 8.5mm"
            />
          </Field>
        </div>
      </Modal>

      <Modal
        open={Boolean(compare)}
        onClose={() => setCompare(null)}
        title={compare ? `What changed in v${compare.rev.version}` : ""}
      >
        {compare && (
          <div className="stack">
            <p className="muted" style={{ fontSize: 12.5 }}>
              Against v{compare.rev.supersedesVersion}. This is what an approver should be
              looking at — not two hundred rows twice.
            </p>
            <ul className="diff-list">
              {(compare.diff.added || []).map((c, i) => (
                <li key={`a${i}`} className="is-add">
                  <Plus size={12} aria-hidden="true" />
                  <ItemCell name={c.name} sku={c.sku} />
                  <em>{c.quantity} {c.uom}</em>
                </li>
              ))}
              {(compare.diff.removed || []).map((c, i) => (
                <li key={`r${i}`} className="is-remove">
                  <Minus size={12} aria-hidden="true" />
                  <ItemCell name={c.name} sku={c.sku} />
                  <em>{c.quantity} {c.uom}</em>
                </li>
              ))}
              {(compare.diff.changed || []).map((c, i) => (
                <li key={`c${i}`} className="is-change">
                  <ArrowRight size={12} aria-hidden="true" />
                  <ItemCell name={c.name} sku={c.sku} />
                  <em>{c.from} → {c.to} {c.uom}</em>
                </li>
              ))}
            </ul>
            {!compare.diff.added?.length &&
              !compare.diff.removed?.length &&
              !compare.diff.changed?.length && (
                <EmptyState
                  title="Nothing changed in the components"
                  body="The revision may differ in operations, costing or notes rather than the bill itself."
                />
              )}
          </div>
        )}
      </Modal>
    </>
  );
}
