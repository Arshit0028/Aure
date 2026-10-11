import { useState } from "react";
import { Building2 } from "lucide-react";
import { useResource } from "../../api/hooks.js";
import { PageHeader, Skeleton, EmptyState } from "../../components/primitives.jsx";
import BusinessDocuments from "../../components/BusinessDocuments.jsx";
import "../../styles/product-master-groups.css";

/**
 * Company documents, kept per plant: GST and PAN, incorporation, Udyam, ISO and
 * BIS, type test reports, licences and consents, insurance, bank letter,
 * company profile. Each has a "valid until" and is flagged 30 days before it
 * expires. Files are stored privately (the business-document register), never
 * deleted — replaced by a new version or voided with a reason.
 *
 * Replaces "Company defaults": letterheads, GSTIN, bank and signatory now live
 * per plant under Plant documents.
 */
export default function CompanyDocuments() {
  const { data, loading } = useResource("/admin/plants", { limit: 50 });
  const plants = (Array.isArray(data) ? data : []).filter((p) => p.isActive !== false);
  const [plant, setPlant] = useState(null);
  const current = plants.find((p) => p._id === plant) || plants[0];

  return (
    <>
      <PageHeader eyebrow="Setup" title="Company documents"
        subtitle="Each plant's certificates, registrations and licences in its own register (NEMR001/DOC/0001 …) — with expiry reminders, kept privately and never deleted." />
      {loading && !data && <Skeleton height={200} />}
      {data && !plants.length && <EmptyState title="No plants yet" body="Add plants under Setup › Plant setup." />}
      {plants.length > 0 && (
        <>
          <div className="pm-groups" role="tablist" aria-label="Plants" style={{ marginBottom: 12 }}>
            {plants.map((p) => (
              <button key={p._id} role="tab" aria-selected={current?._id === p._id} className={`pm-group${current?._id === p._id ? " is-on" : ""}`} onClick={() => setPlant(p._id)}>
                <Building2 size={13} /> {p.code} — {p.name}
              </button>
            ))}
          </div>
          {current && <BusinessDocuments key={current._id} entityType="Plant" entityId={current._id} title={`${current.code} — ${current.name}`} />}
        </>
      )}
    </>
  );
}
