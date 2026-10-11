import { useState } from "react";
import { Link } from "react-router-dom";
import { StatusChip, LockBadge, money, day } from "./primitives.jsx";

/**
 * The revision chain for one negotiation, oldest first, with what changed at each step.
 *
 * Reading top to bottom tells the story: what we first quoted, what moved each round and
 * why, which version the customer actually answered. Superseded rows stay visible and
 * clickable — preserving them is the point, and hiding them would waste it.
 */
export default function RevisionTrail({
  revisions = [],
  currentId,
  onRevise,
  canRevise,
}) {
  const [openDiff, setOpenDiff] = useState(null);

  /*
   * An empty list is a real state, not a reason to render nothing.
   *
   * Returning null here hid a fault for a long time: the chain query was coming back empty
   * for every quotation, the panel rendered as blank space that looked like an empty card,
   * and the same empty chain was simultaneously causing the server to refuse acceptance as
   * "superseded". Saying what an empty chain means would have pointed straight at it.
   */
  if (!revisions.length) {
    return (
      <div className="s-revisions">
        <p className="s-muted">
          This is the only version of this quotation. Creating a revision keeps
          it exactly as it is and carries the lines forward.
        </p>
        {canRevise && (
          <button
            className="btn btn--ghost btn--sm s-revisions__add"
            onClick={onRevise}
          >
            Create the next revision
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="s-revisions">
      {revisions.map((rev, index) => {
        const previous = revisions[index - 1];
        const delta = previous
          ? Number(rev.grandTotal || 0) - Number(previous.grandTotal || 0)
          : 0;
        const isCurrent = String(rev._id) === String(currentId);
        const diff = rev.revisionDiff;

        /*
         * Superseded is derived from position in the chain, not from each row's stored flag.
         * The flag drifts; the ordering cannot. A cancelled revision is marked as such rather
         * than as superseded, because it supersedes nothing.
         */
        const cancelled = rev.status === "CANCELLED";
        const superseded = !cancelled && index < revisions.length - 1;

        return (
          <div
            key={rev._id}
            className={[
              "s-rev",
              isCurrent ? "s-rev--current" : "",
              superseded ? "s-rev--superseded" : "",
            ]
              .filter(Boolean)
              .join(" ")}
          >
            <div className="s-rev__rail">
              <span className="s-rev__no">Rev-{rev.revisionNo ?? 0}</span>
              {index < revisions.length - 1 && <span className="s-rev__line" />}
            </div>

            <div className="s-rev__body">
              <div className="s-rev__head">
                {isCurrent ? (
                  <span className="mono s-rev__number">{rev.number}</span>
                ) : (
                  <Link
                    className="mono s-rev__number"
                    to={`/sales/quotations/${rev._id}`}
                  >
                    {rev.number}
                  </Link>
                )}
                <StatusChip status={rev.status} size="sm" />
                {rev.customerDecision && rev.customerDecision !== "PENDING" && (
                  <StatusChip status={rev.customerDecision} size="sm" />
                )}
                <LockBadge quotation={rev} />
              </div>

              <div className="s-rev__meta">
                <span className="num">
                  {money(rev.grandTotal, rev.currency)}
                </span>
                {delta !== 0 && (
                  <span
                    className={
                      delta > 0
                        ? "s-delta s-delta--up"
                        : "s-delta s-delta--down"
                    }
                  >
                    {delta > 0 ? "▲" : "▼"}{" "}
                    {money(Math.abs(delta), rev.currency)}
                  </span>
                )}
                <span>· {day(rev.createdAt)}</span>
                {rev.createdBy?.name && <span>· {rev.createdBy.name}</span>}
                {rev.sentAt && <span>· sent {day(rev.sentAt)}</span>}
              </div>

              {rev.revisionReason && (
                <p className="s-rev__reason">{rev.revisionReason}</p>
              )}

              {rev.revisionSummary && (
                <button
                  className="s-rev__diff-toggle"
                  onClick={() =>
                    setOpenDiff(openDiff === rev._id ? null : rev._id)
                  }
                >
                  {rev.revisionSummary}
                  <span className="s-rev__caret">
                    {openDiff === rev._id ? "▴" : "▾"}
                  </span>
                </button>
              )}

              {openDiff === rev._id && diff && (
                <RevisionDiff diff={diff} currency={rev.currency} />
              )}
            </div>
          </div>
        );
      })}

      {canRevise && (
        <button
          className="btn btn--ghost btn--sm s-revisions__add"
          onClick={onRevise}
        >
          Create the next revision
        </button>
      )}
    </div>
  );
}

/** The field-by-field account, shown when someone opens a revision's summary. */
function RevisionDiff({ diff, currency }) {
  const fmt = (v, kind) => {
    if (v === null || v === undefined || v === "") return "—";
    if (kind === "money") return money(v, currency);
    if (kind === "date") return day(v);
    return String(v);
  };

  const lineKind = (label) =>
    label === "Quantity" || label.endsWith("%") ? "num" : "money";

  return (
    <div className="s-diff">
      {diff.header?.length > 0 && (
        <div className="s-diff__group">
          <h4>Header</h4>
          <ul>
            {diff.header.map((c) => (
              <li key={c.field}>
                <span className="s-diff__label">{c.label}</span>
                <span className="s-diff__from">{fmt(c.from, c.kind)}</span>
                <span className="s-diff__arrow">→</span>
                <span className="s-diff__to">{fmt(c.to, c.kind)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {diff.lines?.changed?.length > 0 && (
        <div className="s-diff__group">
          <h4>Lines amended</h4>
          {diff.lines.changed.map((line, i) => (
            <div key={i} className="s-diff__line">
              <strong>{line.label}</strong>
              <ul>
                {line.fields.map((f) => (
                  <li key={f.field}>
                    <span className="s-diff__label">{f.label}</span>
                    <span className="s-diff__from">
                      {fmt(f.from, lineKind(f.label))}
                    </span>
                    <span className="s-diff__arrow">→</span>
                    <span className="s-diff__to">
                      {fmt(f.to, lineKind(f.label))}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}

      {diff.lines?.added?.length > 0 && (
        <div className="s-diff__group">
          <h4>Lines added</h4>
          <ul>
            {diff.lines.added.map((l, i) => (
              <li key={i}>
                <span className="s-diff__label">{l.label}</span>
                <span className="s-diff__to">
                  {l.quantity} × {money(l.rate, currency)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {diff.lines?.removed?.length > 0 && (
        <div className="s-diff__group">
          <h4>Lines removed</h4>
          <ul>
            {diff.lines.removed.map((l, i) => (
              <li key={i}>
                <span className="s-diff__label">{l.label}</span>
                <span className="s-diff__from">
                  {l.quantity} × {money(l.rate, currency)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {(diff.attachments?.added?.length > 0 ||
        diff.attachments?.removed?.length > 0) && (
        <div className="s-diff__group">
          <h4>Annexures</h4>
          <ul>
            {(diff.attachments.added || []).map((n) => (
              <li key={`a${n}`}>
                <span className="s-diff__to">added {n}</span>
              </li>
            ))}
            {(diff.attachments.removed || []).map((n) => (
              <li key={`r${n}`}>
                <span className="s-diff__from">removed {n}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {diff.termsChanged && (
        <p className="s-muted">Terms and conditions were rewritten.</p>
      )}
      {diff.changeCount === 0 && (
        <p className="s-muted">Nothing changed commercially.</p>
      )}
    </div>
  );
}
