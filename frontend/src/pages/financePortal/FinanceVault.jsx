import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  Folder, FolderOpen, FileText, Upload, Search, Eye, Download,
  History, Sparkles, RefreshCw, ShieldCheck, X, Archive, ChevronRight, ChevronDown,
} from "lucide-react";
import { useAuth } from "../../context/AuthContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import {
  financeApi, fetchFinanceDocumentBlob, downloadFinanceDocument,
  fmtBytes, fmtDate, fmtDateTime, errMsg,
} from "./financeApi.js";

export default function FinanceVault() {
  const { can } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();

  const [lookups, setLookups] = useState(null);
  const [treeData, setTreeData] = useState(null);
  const [docs, setDocs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selectedFolder, setSelectedFolder] = useState(null);
  const [expandedCustomers, setExpandedCustomers] = useState({});
  const [expandedEntities, setExpandedEntities] = useState({});
  const [filters, setFilters] = useState({ q: "", entityType: "", category: "", sourceKind: "", includeArchived: false });

  const [uploadOpen, setUploadOpen] = useState(false);
  const [supersedeDoc, setSupersedeDoc] = useState(null);
  const [uploadForm, setUploadForm] = useState({ entityType: "SalesOrder", entityId: "", category: "BANK_GUARANTEES", subType: "PBG", title: "", referenceNumber: "", documentDate: "", notes: "", file: null });
  const [uploading, setUploading] = useState(false);

  const [preview, setPreview] = useState(null);
  const [versionsDoc, setVersionsDoc] = useState(null);
  const [versions, setVersions] = useState([]);
  const [aiBusyId, setAiBusyId] = useState("");
  const [syncing, setSyncing] = useState(false);

  const loadFolders = async () => {
    const [lk, fl] = await Promise.all([
      lookups ? Promise.resolve(lookups) : financeApi.lookups(),
      financeApi.folders({ entityType: filters.entityType || undefined, category: filters.category || undefined }),
    ]);
    if (!lookups) setLookups(lk);
    setTreeData(fl);
    // Auto-expand first customer for instant discoverability
    if (fl?.tree?.length && !Object.keys(expandedCustomers).length) {
      const first = fl.tree[0];
      setExpandedCustomers({ [first.customerKey]: true });
      if (first.entities?.[0]) setExpandedEntities({ [first.entities[0].entityKey]: true });
    }
  };

  const loadDocs = async (folderObj = selectedFolder) => {
    setLoading(true);
    try {
      const params = {
        q: filters.q || undefined,
        entityType: filters.entityType || undefined,
        category: filters.category || undefined,
        sourceKind: filters.sourceKind || undefined,
        includeArchived: filters.includeArchived ? "true" : undefined,
        folder: folderObj?._id || undefined,
      };
      setDocs(await financeApi.documents(params));
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadFolders().catch((e) => toast.error(errMsg(e)));
    loadDocs();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const t = setTimeout(() => { loadDocs(selectedFolder); }, 200);
    return () => clearTimeout(t);
  }, [filters, selectedFolder]); // eslint-disable-line react-hooks/exhaustive-deps

  const entityChoices = useMemo(() => {
    if (!lookups) return [];
    return uploadForm.entityType === "NationalProject" ? (lookups.projects || []) : (lookups.salesOrders || []);
  }, [lookups, uploadForm.entityType]);

  const openPreview = async (doc) => {
    try {
      const res = await fetchFinanceDocumentBlob(doc._id, { inline: true });
      setPreview({ doc, ...res });
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  const closePreview = () => {
    if (preview?.url) URL.revokeObjectURL(preview.url);
    setPreview(null);
  };

  const openVersions = async (doc) => {
    setVersionsDoc(doc);
    try {
      setVersions(await financeApi.documentVersions(doc._id));
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  const handleUpload = async (e) => {
    e.preventDefault();
    if (!uploadForm.file) return toast.error("Choose a file to upload.");
    if (!uploadForm.entityId) return toast.error("Select the linked Sales Order or National Project.");
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append("file", uploadForm.file);
      fd.append("entityType", uploadForm.entityType);
      fd.append("entityId", uploadForm.entityId);
      fd.append("category", uploadForm.category);
      fd.append("subType", uploadForm.subType);
      if (uploadForm.title) fd.append("title", uploadForm.title);
      if (uploadForm.referenceNumber) fd.append("referenceNumber", uploadForm.referenceNumber);
      if (uploadForm.documentDate) fd.append("documentDate", uploadForm.documentDate);
      if (uploadForm.notes) fd.append("notes", uploadForm.notes);
      if (supersedeDoc?._id) fd.append("supersedes", supersedeDoc._id);

      await financeApi.uploadDocument(fd);
      toast.success(supersedeDoc ? "New immutable document version uploaded" : "Document stored in Finance Vault");
      setUploadOpen(false);
      setSupersedeDoc(null);
      setUploadForm((f) => ({ ...f, title: "", referenceNumber: "", notes: "", file: null }));
      await Promise.all([loadFolders(), loadDocs(selectedFolder)]);
    } catch (err) {
      toast.error(errMsg(err));
    } finally {
      setUploading(false);
    }
  };

  const handleAiExtract = async (doc) => {
    setAiBusyId(doc._id);
    try {
      const res = await financeApi.extractAi(doc._id, true);
      const missing = res?.extraction?.missingFields || [];
      toast.success(
        missing.length
          ? `AI draft created (${missing.length} missing field(s) flagged for human verification)`
          : "AI draft created — review and verify to make authoritative",
      );
      if (res?.draftObligation?._id) {
        navigate(`/finance-portal/obligations?id=${res.draftObligation._id}`);
      }
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setAiBusyId("");
    }
  };

  const handleArchive = async (doc) => {
    const reason = window.prompt(`Archive "${doc.title}"?\nFinancial files are never permanently deleted.\n\nAudit reason (min 5 chars):`);
    if (!reason || reason.trim().length < 5) return;
    try {
      await financeApi.archiveDocument(doc._id, reason.trim());
      toast.success("Document archived with immutable audit record");
      await Promise.all([loadFolders(), loadDocs(selectedFolder)]);
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  const handleSync = async () => {
    setSyncing(true);
    try {
      const res = await financeApi.sync(false);
      toast.success(`Synchronised ${res.totalSynced} document(s) from Sales Orders & National Projects`);
      await Promise.all([loadFolders(), loadDocs(selectedFolder)]);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setSyncing(false);
    }
  };

  const startNewVersion = (doc) => {
    setSupersedeDoc(doc);
    setUploadForm({
      entityType: doc.entityType,
      entityId: String(doc.entityId),
      category: doc.category,
      subType: doc.subType || "OTHER",
      title: doc.title,
      referenceNumber: doc.referenceNumber || "",
      documentDate: "",
      notes: "",
      file: null,
    });
    setUploadOpen(true);
  };

  return (
    <div className="mx-auto max-w-[1480px] space-y-5 pb-10">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-line pb-4">
        <div>
          <div className="text-xs font-semibold uppercase tracking-wide text-indigo-600">Finance Portal · Vault</div>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-ink">Document Vault &amp; Folder Explorer</h1>
          <p className="mt-0.5 text-sm text-muted">
            Plant → Customer → Sales Order / Project → 7 standardised folders · SHA-256 checksum verified · Immutable version history.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {can("finance.update") && (
            <button type="button" className="btn btn--sm" disabled={syncing} onClick={handleSync}>
              <RefreshCw size={14} className={syncing ? "animate-spin" : ""} /> Sync Historical &amp; New Docs
            </button>
          )}
          {can("finance.create") && (
            <button
              type="button"
              className="btn btn--primary btn--sm"
              onClick={() => { setSupersedeDoc(null); setUploadOpen(true); }}
            >
              <Upload size={14} /> Upload to Vault
            </button>
          )}
        </div>
      </div>

      {/* Main Split: Left Hierarchy Tree + Right Document Grid */}
      <div className="grid gap-5 lg:grid-cols-12">
        {/* Folder Explorer */}
        <aside className="rounded-2xl border border-line surface p-4 shadow-xs lg:col-span-4 xl:col-span-3">
          <div className="flex items-center justify-between border-b border-line pb-3">
            <span className="text-xs font-semibold uppercase tracking-wide text-muted">
              {lookups?.plant?.code || "Plant"} Folder Hierarchy
            </span>
            {selectedFolder && (
              <button type="button" className="text-xs font-medium text-indigo-600 hover:underline" onClick={() => setSelectedFolder(null)}>
                Show all
              </button>
            )}
          </div>

          <div className="mt-3 max-h-[68vh] space-y-1.5 overflow-y-auto pr-1 text-xs">
            {!(treeData?.tree || []).length ? (
              <div className="py-8 text-center text-muted">
                No finance folders yet. Click <strong>Sync Historical &amp; New Docs</strong> or upload your first document.
              </div>
            ) : (
              treeData.tree.map((cust) => {
                const cOpen = Boolean(expandedCustomers[cust.customerKey]);
                return (
                  <div key={cust.customerKey} className="rounded-xl border border-transparent">
                    <button
                      type="button"
                      className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left font-medium text-ink hover:bg-slate-100/70 dark:hover:bg-slate-800/60"
                      onClick={() => setExpandedCustomers((s) => ({ ...s, [cust.customerKey]: !s[cust.customerKey] }))}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        {cOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        <Folder size={14} className="shrink-0 text-indigo-500" />
                        <span className="truncate">{cust.customerName}</span>
                      </span>
                      <span className="ml-2 rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-muted dark:bg-slate-800">{cust.documentCount}</span>
                    </button>

                    {cOpen && (
                      <div className="ml-4 mt-1 space-y-1 border-l border-line pl-2">
                        {cust.entities.map((ent) => {
                          const eOpen = Boolean(expandedEntities[ent.entityKey]);
                          return (
                            <div key={ent.entityKey}>
                              <button
                                type="button"
                                className="flex w-full items-center justify-between rounded-lg px-2 py-1 text-left text-ink hover:bg-slate-100/70 dark:hover:bg-slate-800/60"
                                onClick={() => setExpandedEntities((s) => ({ ...s, [ent.entityKey]: !s[ent.entityKey] }))}
                              >
                                <span className="flex min-w-0 items-center gap-1.5">
                                  {eOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                                  <span className="truncate font-mono text-[11px] font-semibold">{ent.entityNumber}</span>
                                </span>
                                <span className="text-[10px] text-muted">{ent.entityType === "NationalProject" ? "PRJ" : "SO"} · {ent.documentCount}</span>
                              </button>

                              {eOpen && (
                                <div className="ml-4 mt-0.5 space-y-0.5">
                                  {ent.folders.map((f) => {
                                    const active = selectedFolder?._id === f._id;
                                    return (
                                      <button
                                        key={f._id}
                                        type="button"
                                        className={`flex w-full items-center justify-between rounded-lg px-2 py-1 text-left transition ${
                                          active
                                            ? "bg-indigo-50 font-semibold text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300"
                                            : "text-muted hover:bg-slate-100/70 hover:text-ink dark:hover:bg-slate-800/60"
                                        }`}
                                        onClick={() => setSelectedFolder(active ? null : f)}
                                      >
                                        <span className="flex min-w-0 items-center gap-1.5">
                                          <FolderOpen size={12} className="shrink-0" />
                                          <span className="truncate">{f.categoryLabel}</span>
                                        </span>
                                        <span className="ml-1 text-[10px] tabular-nums">{f.documentCount}</span>
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </aside>

        {/* Document List & Search */}
        <section className="space-y-4 lg:col-span-8 xl:col-span-9">
          <div className="rounded-2xl border border-line surface p-4 shadow-xs">
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="relative min-w-[220px] flex-1">
                <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
                <input
                  className="input w-full pl-8"
                  placeholder="Global search: customer, SO/project no, BG ref, filename, SHA-256…"
                  value={filters.q}
                  onChange={(e) => setFilters((f) => ({ ...f, q: e.target.value }))}
                />
              </div>
              <select className="input" style={{ width: 150 }} value={filters.entityType} onChange={(e) => setFilters((f) => ({ ...f, entityType: e.target.value }))}>
                <option value="">All Records</option>
                <option value="SalesOrder">Sales Orders</option>
                <option value="NationalProject">National Projects</option>
              </select>
              <select className="input" style={{ width: 210 }} value={filters.category} onChange={(e) => setFilters((f) => ({ ...f, category: e.target.value }))}>
                <option value="">All 7 Finance Folders</option>
                {(lookups?.categories || []).map((c) => <option key={c.code} value={c.code}>{c.label}</option>)}
              </select>
              <label className="flex items-center gap-1.5 text-xs text-muted">
                <input type="checkbox" checked={filters.includeArchived} onChange={(e) => setFilters((f) => ({ ...f, includeArchived: e.target.checked }))} />
                Include archived
              </label>
            </div>

            {selectedFolder && (
              <div className="mt-3 flex items-center justify-between rounded-xl border border-indigo-200 bg-indigo-50/70 px-3 py-2 text-xs text-indigo-800">
                <span className="truncate font-medium">Folder: {selectedFolder.path}</span>
                <button type="button" className="ml-2 font-semibold hover:underline" onClick={() => setSelectedFolder(null)}>Clear filter</button>
              </div>
            )}
          </div>

          <div className="rounded-2xl border border-line surface shadow-xs overflow-hidden">
            {loading ? (
              <div className="p-8 text-center text-sm text-muted">Loading Finance vault documents…</div>
            ) : !docs.length ? (
              <div className="p-10 text-center text-sm text-muted">
                No documents matched your current filter. Upload a document or click <strong>Sync Historical &amp; New Docs</strong>.
              </div>
            ) : (
              <div className="divide-y divide-line">
                {docs.map((d) => (
                  <div key={d._id} className="flex flex-wrap items-center justify-between gap-3 p-4 transition hover:bg-slate-50/70 dark:hover:bg-slate-900/30">
                    <div className="flex min-w-0 flex-1 items-start gap-3">
                      <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-line bg-slate-50 text-indigo-600 dark:bg-slate-800">
                        <FileText size={16} />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-sm font-semibold text-ink">{d.title}</span>
                          <span className="rounded-full border border-line px-2 py-0.5 text-[10px] font-semibold text-muted">v{d.version || 1}</span>
                          <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-700">
                            {(lookups?.categories || []).find((c) => c.code === d.category)?.label || d.category}
                          </span>
                          {d.status !== "ACTIVE" && (
                            <span className="rounded-full bg-slate-200 px-2 py-0.5 text-[10px] font-semibold text-slate-700">{d.status}</span>
                          )}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted">
                          <span className="font-medium text-ink">{d.customerName}</span>
                          <span className="font-mono">{d.entityNumber}</span>
                          {d.referenceNumber && <span>Ref: <strong>{d.referenceNumber}</strong></span>}
                          <span>{fmtBytes(d.file?.bytes)}</span>
                          <span>{fmtDate(d.documentDate || d.createdAt)}</span>
                          <span className="inline-flex items-center gap-1 font-mono text-[10px]" title={`SHA-256: ${d.file?.sha256}`}>
                            <ShieldCheck size={11} className="text-emerald-600" /> {(d.file?.sha256 || "").slice(0, 10)}…
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <button type="button" className="btn btn--ghost btn--sm" onClick={() => openPreview(d)} title="Secure inline preview">
                        <Eye size={14} /> Preview
                      </button>
                      <button type="button" className="btn btn--ghost btn--sm" onClick={() => downloadFinanceDocument(d._id, d.file?.name || d.title)} title="Checksum-verified download">
                        <Download size={14} />
                      </button>
                      <button type="button" className="btn btn--ghost btn--sm" onClick={() => openVersions(d)} title="Immutable version history">
                        <History size={14} />
                      </button>
                      {can("finance.create") && (
                        <button
                          type="button"
                          className="btn btn--sm"
                          disabled={aiBusyId === d._id}
                          onClick={() => handleAiExtract(d)}
                          title="Extract Bank Guarantee / obligation fields with AI (requires human verification)"
                        >
                          <Sparkles size={13} /> {aiBusyId === d._id ? "Extracting…" : "AI Extract BG"}
                        </button>
                      )}
                      {can("finance.create") && d.status === "ACTIVE" && (
                        <button type="button" className="btn btn--ghost btn--sm" onClick={() => startNewVersion(d)} title="Upload new immutable version">
                          + v{(d.version || 1) + 1}
                        </button>
                      )}
                      {can("finance.approve") && d.status === "ACTIVE" && (
                        <button type="button" className="btn btn--ghost btn--sm text-rose-600" onClick={() => handleArchive(d)} title="Archive document (never hard-deleted)">
                          <Archive size={13} />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      </div>

      {/* Direct Vault Upload / New Version Modal */}
      {uploadOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-xs">
          <form onSubmit={handleUpload} className="w-full max-w-xl rounded-2xl border border-line surface p-6 shadow-xl space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold text-ink">
                  {supersedeDoc ? `Upload New Version (v${(supersedeDoc.version || 1) + 1})` : "Upload Financial Document to Vault"}
                </h3>
                <p className="text-xs text-muted">Magic-byte inspected, SHA-256 checksummed, and auto-filed into the standard folder hierarchy.</p>
              </div>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => { setUploadOpen(false); setSupersedeDoc(null); }}><X size={16} /></button>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block text-xs font-medium text-muted">
                Linked Record Type
                <select
                  className="input mt-1 w-full"
                  disabled={Boolean(supersedeDoc)}
                  value={uploadForm.entityType}
                  onChange={(e) => setUploadForm((f) => ({ ...f, entityType: e.target.value, entityId: "" }))}
                >
                  <option value="SalesOrder">Sales Order</option>
                  <option value="NationalProject">National Project</option>
                </select>
              </label>

              <label className="block text-xs font-medium text-muted">
                {uploadForm.entityType === "NationalProject" ? "National Project" : "Sales Order"} *
                <select
                  className="input mt-1 w-full"
                  required
                  disabled={Boolean(supersedeDoc)}
                  value={uploadForm.entityId}
                  onChange={(e) => setUploadForm((f) => ({ ...f, entityId: e.target.value }))}
                >
                  <option value="">Select…</option>
                  {entityChoices.map((x) => (
                    <option key={x._id} value={x._id}>{x.number} — {x.customerName}</option>
                  ))}
                </select>
              </label>

              <label className="block text-xs font-medium text-muted sm:col-span-2">
                Finance Folder Category *
                <select
                  className="input mt-1 w-full"
                  disabled={Boolean(supersedeDoc)}
                  value={uploadForm.category}
                  onChange={(e) => setUploadForm((f) => ({ ...f, category: e.target.value }))}
                >
                  {(lookups?.categories || []).map((c) => <option key={c.code} value={c.code}>{c.label}</option>)}
                </select>
              </label>

              <label className="block text-xs font-medium text-muted">
                Document Title
                <input className="input mt-1 w-full" placeholder="e.g. SBI PBG #09124" value={uploadForm.title} onChange={(e) => setUploadForm((f) => ({ ...f, title: e.target.value }))} />
              </label>

              <label className="block text-xs font-medium text-muted">
                Reference / BG / Invoice No.
                <input className="input mt-1 w-full" placeholder="Optional reference number" value={uploadForm.referenceNumber} onChange={(e) => setUploadForm((f) => ({ ...f, referenceNumber: e.target.value }))} />
              </label>

              <label className="block text-xs font-medium text-muted sm:col-span-2">
                File (PDF, PNG, JPEG, WebP, XLSX, DOCX — max 32 MB) *
                <input
                  type="file"
                  required
                  className="input mt-1 w-full"
                  accept=".pdf,.png,.jpg,.jpeg,.webp,.xlsx,.docx,.csv"
                  onChange={(e) => setUploadForm((f) => ({ ...f, file: e.target.files?.[0] || null }))}
                />
              </label>

              <label className="block text-xs font-medium text-muted sm:col-span-2">
                Notes / Audit Context
                <textarea className="input mt-1 w-full" rows={2} value={uploadForm.notes} onChange={(e) => setUploadForm((f) => ({ ...f, notes: e.target.value }))} />
              </label>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button type="button" className="btn btn--sm" onClick={() => { setUploadOpen(false); setSupersedeDoc(null); }}>Cancel</button>
              <button type="submit" className="btn btn--primary btn--sm" disabled={uploading}>
                {uploading ? "Verifying & Uploading…" : "Store Immutable Document"}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Secure Inline Preview Modal */}
      {preview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs">
          <div className="flex h-[86vh] w-full max-w-5xl flex-col rounded-2xl border border-line surface shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between border-b border-line px-5 py-3">
              <div className="min-w-0">
                <div className="truncate text-sm font-semibold text-ink">{preview.doc.title}</div>
                <div className="flex items-center gap-2 text-[11px] text-muted">
                  <ShieldCheck size={12} className="text-emerald-600" />
                  <span>Checksum verified · SHA-256: <span className="font-mono">{(preview.sha256 || preview.doc.file?.sha256 || "").slice(0, 18)}…</span></span>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button type="button" className="btn btn--sm" onClick={() => downloadFinanceDocument(preview.doc._id, preview.doc.file?.name || preview.doc.title)}>
                  <Download size={14} /> Download
                </button>
                <button type="button" className="btn btn--ghost btn--sm" onClick={closePreview}><X size={16} /></button>
              </div>
            </div>
            <div className="flex-1 bg-slate-100 dark:bg-slate-900">
              {preview.mimeType.startsWith("image/") ? (
                <div className="flex h-full items-center justify-center p-4">
                  <img src={preview.url} alt={preview.doc.title} className="max-h-full max-w-full rounded-lg object-contain shadow" />
                </div>
              ) : preview.mimeType === "application/pdf" ? (
                <iframe title={preview.doc.title} src={preview.url} className="h-full w-full border-0" />
              ) : (
                <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
                  <FileText size={36} className="text-muted" />
                  <p className="text-sm text-muted">Inline preview is not available for <strong>{preview.mimeType}</strong>. Use Download above to open safely.</p>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Immutable Version History Modal */}
      {versionsDoc && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-xl rounded-2xl border border-line surface p-5 shadow-xl">
            <div className="flex items-center justify-between border-b border-line pb-3">
              <div>
                <h3 className="text-sm font-semibold text-ink">Immutable Version History</h3>
                <p className="text-xs text-muted">{versionsDoc.title}</p>
              </div>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => setVersionsDoc(null)}><X size={15} /></button>
            </div>
            <div className="mt-3 max-h-80 space-y-2 overflow-y-auto">
              {versions.map((v) => (
                <div key={v._id} className="flex items-center justify-between rounded-xl border border-line p-3 text-xs">
                  <div>
                    <div className="flex items-center gap-2">
                      <strong>Version {v.version}</strong>
                      <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold">{v.status}</span>
                    </div>
                    <div className="mt-1 text-muted">{v.file?.name} · {fmtBytes(v.file?.bytes)} · {fmtDateTime(v.createdAt)}</div>
                    <div className="mt-0.5 font-mono text-[10px] text-muted">SHA-256: {v.file?.sha256}</div>
                  </div>
                  <button type="button" className="btn btn--ghost btn--sm" onClick={() => downloadFinanceDocument(v._id, v.file?.name || v.title)}>
                    <Download size={13} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
