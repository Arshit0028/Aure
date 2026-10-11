import { api } from "../api/client.js";

/** Downloads an Excel file from the API (auth header included) under the server's file name. */
export async function downloadXlsx(url, fallbackName = "export.xlsx") {
  const res = await api.get(url, { responseType: "blob" });
  const name = /filename="([^"]+)"/.exec(res.headers?.["content-disposition"] || "")?.[1] || fallbackName;
  const blob = res.data instanceof Blob ? res.data : new Blob([res.data]);
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: name });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 20000);
}
