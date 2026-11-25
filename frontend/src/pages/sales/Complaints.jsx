import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { AlertTriangle, Plus, Search } from "lucide-react";
import { get, post } from "../../api/client.js";
import { PageHeader, Field, Select, TextArea, TextInput } from "../../components/primitives.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { useAuth } from "../../context/AuthContext.jsx";
import ProductPicker from "../../components/ProductPicker.jsx";
import { FileUpload } from "../../components/FileUpload.jsx";
import "../../styles/complaints.css";

/**
 * What the customer told us went wrong.
 *
 * Sales hears it first, so Sales logs it. The list leads on what needs
 * somebody rather than on everything ever recorded: unassigned first, then
 * overdue, because a complaint nobody owns is the one that turns into a lost
 * customer.
 */

const CATEGORIES = [
  ["PRODUCT_DEFECT", "Product defect"],
  ["PERFORMANCE", "Not performing as specified"],
  ["DELIVERY", "Delivery"],
  ["QUANTITY_SHORTAGE", "Short quantity"],
  ["DAMAGE_IN_TRANSIT", "Damaged in transit"],
  ["DOCUMENTATION", "Documents or certificates"],
  ["PACKAGING", "Packaging"],
  ["SERVICE", "Service or response"],
  ["BILLING", "Invoice or billing"],
  ["OTHER", "Something else"],
];

const SEVERITIES = [
  ["LOW", "Low"],
  ["MEDIUM", "Medium"],
  ["HIGH", "High"],
  ["CRITICAL", "Critical — line is down"],
];

const CHANNELS = [
  ["PHONE", "Phone"],
  ["EMAIL", "Email"],
  ["SITE_VISIT", "Site visit"],
  ["WHATSAPP", "WhatsApp"],
  ["LETTER", "Letter"],
  ["OTHER", "Other"],
];

const VIEWS = [
  ["open", "Needs someone"],
  ["unassigned", "Unassigned"],
  ["overdue", "Overdue"],
  ["", "Everything"],
];

const titleCase = (s) => String(s || "").replace(/_/g, " ").toLowerCase();

export default function Complaints() {
  const navigate = useNavigate();
  const toast = useToast();
  const { can } = useAuth();
  const mayRaise = can("sales.create", "sales.update");

  const [view, setView] = useState("open");
  const [q, setQ] = useState("");
  const [rows, setRows] = useState([]);
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(true);
  const [raising, setRaising] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [list, sum] = await Promise.all([
        get("/complaints", { view: view || undefined, q: q || undefined, limit: 100 }),
        get("/complaints/summary"),
      ]);
      setRows(list?.data || []);
      setSummary(sum?.data || null);
    } catch (err) {
      toast.error(err);
    } finally {
      setLoading(false);
    }
  }, [view, q, toast]);

  useEffect(() => { load(); }, [load]);

  return (
    <div className="cmp-page">
      <PageHeader
        eyebrow="Sales"
        title="Customer complaints"
        subtitle="What customers told us went wrong, who is answering it, and what we did."
        actions={mayRaise && (
          <button className="btn btn-signal" onClick={() => setRaising(true)}>
            <Plus size={15} /> Log a complaint
          </button>
        )}
      />

      {summary && (
        <div className="cmp-counts">
          <button className={`cmp-count${view === "open" ? " is-on" : ""}`} onClick={() => setView("open")}>
            <b>{summary.open}</b><span>need someone</span>
          </button>
          <button className={`cmp-count${view === "unassigned" ? " is-on" : ""}`} onClick={() => setView("unassigned")}>
            <b>{summary.unassigned}</b><span>unassigned</span>
          </button>
          <button className={`cmp-count${view === "overdue" ? " is-on" : ""}${summary.overdue ? " is-bad" : ""}`} onClick={() => setView("overdue")}>
            <b>{summary.overdue}</b><span>overdue</span>
          </button>
        </div>
      )}

      <div className="cmp-bar">
        <div className="cmp-views">
          {VIEWS.map(([key, label]) => (
            <button key={key || "all"} className={`chip${view === key ? " is-on" : ""}`} onClick={() => setView(key)}>
              {label}
            </button>
          ))}
        </div>
        <form className="cmp-search" onSubmit={(e) => { e.preventDefault(); load(); }}>
          <Search size={14} className="muted" aria-hidden="true" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Complaint number, customer contact or order"
            aria-label="Search complaints"
          />
        </form>
      </div>

      {loading && <p className="muted" style={{ padding: "12px 2px" }}>Loading…</p>}

      {!loading && !rows.length && (
        <div className="cmp-empty">
          <AlertTriangle size={20} aria-hidden="true" />
          <p>
            {view === "open" ? "Nothing open. " : "Nothing here. "}
            {mayRaise && "Log one the moment a customer rings — a complaint remembered is a complaint answered."}
          </p>
        </div>
      )}

      {!loading && rows.length > 0 && (
        <div className="card__body--flush">
          <table className="grid-table grid-table--stack cmp-table">
            <thead>
              <tr>
                <th>Complaint</th>
                <th>Customer</th>
                <th>About</th>
                <th>Product</th>
                <th>Severity</th>
                <th>Owner</th>
                <th>State</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((c) => (
                <tr key={c._id} className="is-clickable" onClick={() => navigate(`/sales/complaints/${c._id}`)}>
                  <td data-label="Complaint">
                    <Link className="mono" to={`/sales/complaints/${c._id}`} onClick={(e) => e.stopPropagation()}>
                      {c.number}
                    </Link>
                    <div className="muted cmp-small">{new Date(c.complainedOn).toLocaleDateString()}</div>
                  </td>
                  <td data-label="Customer">{c.customer?.name || "—"}</td>
                  <td data-label="About">
                    {c.title}
                    <div className="muted cmp-small">{titleCase(c.category)}</div>
                  </td>
                  <td data-label="Product">
                    {c.product ? <span className="mono-xs">{c.product.sku}</span> : <span className="muted">—</span>}
                  </td>
                  <td data-label="Severity">
                    <span className={`pill pill--sev-${String(c.severity || "").toLowerCase()}`}>{titleCase(c.severity)}</span>
                  </td>
                  <td data-label="Owner">
                    {c.assignedTo?.name || <span className="cmp-unowned">nobody yet</span>}
                  </td>
                  <td data-label="State">
                    <span className={`pill pill--st-${String(c.status || "").toLowerCase()}`}>{titleCase(c.status)}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {raising && (
        <RaiseComplaint
          onClose={() => setRaising(false)}
          onDone={(created) => { setRaising(false); toast.success(`${created.number} logged`); navigate(`/sales/complaints/${created._id}`); }}
        />
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- *
 * Logging one
 * -------------------------------------------------------------------------- */

function RaiseComplaint({ onClose, onDone }) {
  const toast = useToast();
  const [customers, setCustomers] = useState([]);
  const [form, setForm] = useState({
    customer: "", category: "PRODUCT_DEFECT", severity: "MEDIUM", channel: "PHONE",
    title: "", description: "", contactName: "", contactPhone: "",
    productSerial: "", invoiceNumber: "", quantityAffected: "",
  });
  const [product, setProduct] = useState(null);
  const [files, setFiles] = useState([]);
  const [saving, setSaving] = useState(false);

  const [customerError, setCustomerError] = useState("");

  /*
   * Customers live under /masters, not /sales — the Customers screen in the
   * Sales menu is a front for the master. Asking /sales/customers 404s, and
   * because the failure was swallowed the only symptom was an empty dropdown
   * with no way to tell "no customers yet" from "the call failed".
   */
  useEffect(() => {
    get("/masters/customers", { limit: 500 })
      .then((r) => { setCustomers(r?.data || []); setCustomerError(""); })
      .catch((err) => {
        setCustomers([]);
        setCustomerError(err?.message || "The customer list could not be loaded.");
      });
  }, []);

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e?.target ? e.target.value : e }));

  const submit = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const { data } = await post("/complaints", {
        ...form,
        quantityAffected: form.quantityAffected ? Number(form.quantityAffected) : undefined,
        product: product?._id || undefined,
        attachments: files.map((f) => f._id || f.id).filter(Boolean),
      });
      onDone(data);
    } catch (err) {
      toast.error(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="cmp-modal" role="dialog" aria-modal="true" aria-label="Log a complaint">
      <form className="cmp-modal__box" onSubmit={submit}>
        <header className="cmp-modal__head">
          <h2>Log a complaint</h2>
          <p className="muted">
            Write what the customer actually said. The detail is what makes it possible
            to tell one bad batch from one unhappy site six months later.
          </p>
        </header>

        <div className="cmp-grid">
          <Field
            label="Customer"
            required
            error={customerError || undefined}
            hint={!customerError && !customers.length ? "No customers on file yet — add one under Sales → Customers." : undefined}
          >
            <Select
              value={form.customer}
              onChange={set("customer")}
              required
              placeholder="Choose…"
              options={customers.map((c) => ({ value: c._id, label: c.name }))}
            />
          </Field>

          <Field label="What is it about" required>
            <Select
              value={form.category}
              onChange={set("category")}
              required
              placeholder="Choose…"
              options={CATEGORIES.map(([value, label]) => ({ value, label }))}
            />
          </Field>

          <Field label="Severity">
            <Select
              value={form.severity}
              onChange={set("severity")}
              placeholder="Choose…"
              options={SEVERITIES.map(([value, label]) => ({ value, label }))}
            />
          </Field>

          <Field label="How did it reach us">
            <Select
              value={form.channel}
              onChange={set("channel")}
              placeholder="Choose…"
              options={CHANNELS.map(([value, label]) => ({ value, label }))}
            />
          </Field>

          <Field label="Product" hint="From the Product Master — leave empty if it is not about a product">
            {/* master: the Product Master list, which is what Sales quotes
                from — never a raw material out of the item master. */}
            {/* Two things this component is particular about.
                `value` is rendered straight into the trigger as a child, so it
                is the text to show, not the product — passing the object killed
                the screen with React error #31 the moment one was picked.
                And `master` only takes effect with scope="bom"; the default
                scope is "quote", which lists saleable products that have a
                price, so most of the Product Master never appeared. A complaint
                can be about anything we ever sold, priced today or not. */}
            <ProductPicker
              scope="bom"
              master
              value={product ? `${product.sku} · ${product.name}` : ""}
              onPick={setProduct}
              label="Choose a product…"
              heading="Which product is the complaint about?"
            />
          </Field>

          <Field label="Serial or tag number">
            <TextInput value={form.productSerial} onChange={set("productSerial")} placeholder="If the customer gave one" />
          </Field>

          <Field label="How many affected">
            <TextInput type="number" min="0" value={form.quantityAffected} onChange={set("quantityAffected")} />
          </Field>

          <Field label="Invoice number">
            <TextInput value={form.invoiceNumber} onChange={set("invoiceNumber")} />
          </Field>

          <Field label="Who complained">
            <TextInput value={form.contactName} onChange={set("contactName")} placeholder="The person, not the company" />
          </Field>

          <Field label="Their phone">
            <TextInput value={form.contactPhone} onChange={set("contactPhone")} />
          </Field>
        </div>

        <Field label="One line" required>
          <TextInput
            value={form.title}
            onChange={set("title")}
            required
            maxLength={160}
            placeholder="e.g. Busbar chamber door fouling on the HT panel at Solan"
          />
        </Field>

        <Field label="What they told you" required>
          <TextArea
            rows={5}
            value={form.description}
            onChange={set("description")}
            required
            placeholder="In their words where you can. When it started, what they have tried, what they want done."
          />
        </Field>

        <Field label="Photographs and reports" hint="Whatever the customer sent — site photos, a test report, an email">
          {/* Uploaded before the complaint exists, so entityType and entityId
              are left off; the ids go up with the complaint and are linked to
              it server-side. */}
          <FileUpload
            category="complaint"
            existing={files}
            onUploaded={(up) => setFiles(up || [])}
          />
        </Field>

        <footer className="cmp-modal__actions">
          <button type="button" className="btn" onClick={onClose} disabled={saving}>Cancel</button>
          <button type="submit" className="btn btn-signal" disabled={saving}>
            {saving ? "Logging…" : "Log the complaint"}
          </button>
        </footer>
      </form>
    </div>
  );
}
