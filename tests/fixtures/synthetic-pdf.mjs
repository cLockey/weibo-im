// ASCII-only PDF with a real xref table, one page and no external resources.
export function pdf(body) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 600] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Length " + body.length + " >>\nstream\n" + body + "\nendstream",
  ];
  let text = "%PDF-1.4\n";
  const offsets = objects.map((value, i) => {
    const offset = String(text.length).padStart(10, "0");
    text += (i + 1) + " 0 obj\n" + value + "\nendobj\n";
    return offset + " 00000 n \n";
  });
  return Buffer.from(text + "xref\n0 6\n0000000000 65535 f \n" + offsets.join("") +
    "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" + text.length + "\n%%EOF\n");
}
