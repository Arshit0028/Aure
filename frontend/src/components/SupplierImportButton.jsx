import { Link } from "react-router-dom";
import { FileSpreadsheet } from "lucide-react";

/** Purchase › Suppliers: the way into the Excel import (pages/purchase/SupplierImport.jsx). */
export default function SupplierImportButton() {
  return (
    <Link className="btn" to="/purchase/suppliers/import">
      <FileSpreadsheet size={15} aria-hidden="true" /> Import from Excel
    </Link>
  );
}

export const MSME_CATEGORIES = [
  "Non-MSME",
  "MSME-Manufacturing (Micro)", "MSME-Manufacturing (Small)", "MSME-Manufacturing (Medium)",
  "MSME-Trading (Micro)", "MSME-Trading (Small)", "MSME-Trading (Medium)",
  "MSME-Services (Micro)", "MSME-Services (Small)", "MSME-Services (Medium)",
];
export const TDS_SECTIONS = ["No deduction", "206AA", "194C (Company and Firms)", "194C (Individual/HUF)", "194J", "194Q", "194H", "194I"];
