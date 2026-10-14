import { Printer } from "lucide-react";
import { deliver } from "../lib/secureDownloads.js";

/**
 * Opens a document's PDF (/api/print/…) in a new tab, with the person's own
 * credentials — the same layout as the quotation: plant letterhead, navy
 * table band, signature lines, page "x / y".
 */
export default function PrintButton({ path, label = "Print", className = "btn btn--ghost" }) {
  const open = () => {
    const win = window.open("", "_blank");
    deliver(new URL(`/api/print/${path}`, window.location.origin), { win });
  };
  return (
    <button type="button" className={className} onClick={open} title="Open the PDF">
      <Printer size={14} aria-hidden="true" /> {label}
    </button>
  );
}
