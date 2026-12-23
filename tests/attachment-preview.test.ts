import { pdf } from "./fixtures/synthetic-pdf.mjs";
import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { afterEach, expect, it, vi } from "vitest";
import { previewAttachment } from "@/server/attachments/preview";

afterEach(() => vi.unstubAllGlobals());

const preview = (filename: string, bytes: string | Uint8Array, contentType = "application/octet-stream") =>
  previewAttachment({ filename, bytes: typeof bytes === "string" ? Buffer.from(bytes) : bytes, contentType });

async function archive(entries: Record<string, string>) {
  const zip = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false, useCompressionStream: true });
  for (const [filename, text] of Object.entries(entries)) await zip.add(filename, new TextReader(text));
  return zip.close();
}

it("extracts PDF text without fetching resources or taking ownership of the user's bytes", async () => {
  const fetch = vi.fn(() => { throw new Error("network forbidden"); });
  vi.stubGlobal("fetch", fetch);
  const data = pdf("BT /F1 12 Tf 72 500 Td (Research report) Tj ET");
  const copy = Uint8Array.from(data);
  await expect(preview("report.PDF", copy)).resolves.toEqual({ text: "Research report", truncated: false });
  expect(Buffer.from(copy)).toEqual(data);
  expect(fetch).not.toHaveBeenCalled();
});

it("gives a readable explanation for a PDF without a text layer", async () => {
  await expect(preview("scan", pdf("10 10 50 30 re f"), "application/pdf")).rejects.toMatchObject({
    errorCode: "PREVIEW_NO_TEXT", message: expect.stringContaining("扫描件"),
  });
});

it("reads Word text, breaks and character references without loading embedded parts", async () => {
  const bytes = await archive({
    "word/document.xml": "<w:document><w:p><w:r><w:t>研究&amp;分析</w:t></w:r><w:br/>" +
      "<!-- <w:t>hidden</w:t> --><w:t>&#x4e2d;&#25991;</w:t></w:p></w:document>",
    "word/embeddings/file.txt": "hidden",
    "word/_rels/document.xml.rels": "hidden",
  });
  await expect(preview("document.docx", bytes)).resolves.toEqual({ text: "研究&分析\n中文", truncated: false });
  await expect(preview("document", bytes, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"))
    .resolves.toEqual({ text: "研究&分析\n中文", truncated: false });
});

it("reads shared and inline strings, numbers and cached Excel values without formulas", async () => {
  const bytes = await archive({
    "xl/worksheets/sheet1.xml": '<worksheet><row><c t="s"><v>0</v></c><c t="inlineStr"><is><t>净利</t></is></c>' +
      '<c><f>UNTRUSTED()</f><v>54.3</v></c></row></worksheet>',
    "xl/sharedStrings.xml": "<sst><si><r><t>本</t></r><r><t>年</t></r></si></sst>",
  });
  await expect(preview("table.xlsx", bytes)).resolves.toEqual({ text: "本年\t净利\t54.3", truncated: false });
});

it("caps repeated references to the same long shared string during extraction", async () => {
  const bytes = await archive({
    "xl/sharedStrings.xml": "<sst><si><t>" + "投研".repeat(500) + "</t></si></sst>",
    "xl/worksheets/sheet1.xml": "<worksheet><row>" + '<c t="s"><v>0</v></c>'.repeat(1_000) + "</row></worksheet>",
  });
  const result = await preview("table.xlsx", bytes);
  expect(result.text.length).toBe(16_000);
  expect(result.truncated).toBe(true);
});

it("reads slides in numeric order with a page limit", async () => {
  const parts: Record<string, string> = {};
  for (let i = 41; i > 0; --i) parts["ppt/slides/slide" + i + ".xml"] = "<a:p><a:t>Page " + i + "</a:t></a:p>";
  const result = await preview("talk.pptx", await archive(parts));
  expect(result.text.split(/\s*Page /).filter(Boolean)).toEqual(Array.from({ length: 40 }, (_, i) => String(i + 1)));
  expect(result.truncated).toBe(true);
});

it("lists ZIP names without parsing members, even when their contents aren't valid Office documents", async () => {
  const bytes = await archive({ "资料/a.docx": "private", "b.zip": "private", "word/document.xml": "private" });
  await expect(preview("文件.zip", bytes)).resolves.toEqual({
    text: "资料/a.docx\nb.zip\nword/document.xml", truncated: false,
  });
});

it("caps decompression and rejects XML declarations for external entities", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const xml = '<!DOCTYPE doc [<!ENTITY ext SYSTEM "https://example.invalid/">]><w:t>&ext;</w:t>';
  await expect(preview("test.docx", await archive({ "word/document.xml": xml })))
    .rejects.toMatchObject({ errorCode: "PREVIEW_FAILED" });
  expect(fetch).not.toHaveBeenCalled();
  const huge = await archive({ "word/document.xml": "A".repeat(8 * 1024 * 1024 + 1) });
  await expect(preview("test.docx", huge)).rejects.toMatchObject({ errorCode: "PREVIEW_TOO_LARGE" });
  await expect(preview("list.zip", huge)).resolves.toEqual({ text: "word/document.xml", truncated: false });
});

it("keeps UTF-8, GB18030 and UTF-16 text as plain text and never splits a surrogate pair", async () => {
  await expect(preview("a.md", "# 测试\n[链接](https://example.invalid)")).resolves.toEqual({
    text: "# 测试\n[链接](https://example.invalid)", truncated: false,
  });
  await expect(preview("a.csv", Buffer.from([0xd6, 0xd0, 0xce, 0xc4]))).resolves.toMatchObject({ text: "中文" });
  await expect(preview("a.txt", Buffer.from("\uFEFF中文", "utf16le"))).resolves.toMatchObject({ text: "中文" });
  await expect(preview("notes.txt", "A".repeat(15_999) + "📚书")).resolves.toEqual({
    text: "A".repeat(15_999), truncated: true,
  });
});

it("rejects oversized, binary, unsupported and invalid files with controlled errors", async () => {
  await expect(preview("large.zip", new Uint8Array(32 * 1024 * 1024 + 1)))
    .rejects.toMatchObject({ errorCode: "PREVIEW_TOO_LARGE" });
  await expect(preview("masked.txt", "a\0b")).rejects.toMatchObject({ errorCode: "PREVIEW_FAILED" });
  await expect(preview("script.exe", "wrong", "text/plain")).rejects.toMatchObject({ errorCode: "PREVIEW_UNSUPPORTED" });
  await expect(preview("old.xls", "wrong")).rejects.toMatchObject({ errorCode: "PREVIEW_UNSUPPORTED" });
  await expect(preview("broken.zip", "wrong")).rejects.toMatchObject({ errorCode: "PREVIEW_FAILED" });
});
