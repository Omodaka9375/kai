import { Window } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import { EpubReader } from "./epub";

function zipBytes(files: Record<string, string>): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  return zip.generateAsync({ type: "uint8array" });
}

const container = `<?xml version="1.0"?><container><rootfiles><rootfile full-path="OEBPS/content.opf" /></rootfiles></container>`;
const packageXml = `<?xml version="1.0"?><package><metadata><title>Test book</title></metadata><manifest><item id="chapter" href="chapter1.xhtml" title="One" /></manifest><spine><itemref idref="chapter" /></spine></package>`;

describe("EpubReader", () => {
  beforeEach(() => {
    const window = new Window();
    vi.stubGlobal("window", window);
    vi.stubGlobal("document", window.document);
    vi.stubGlobal("DOMParser", window.DOMParser);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads packages and chapter content", async () => {
    const bytes = await zipBytes({
      "META-INF/container.xml": container,
      "OEBPS/content.opf": packageXml,
      "OEBPS/chapter1.xhtml": '<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>One</h1></body></html>',
    });
    const reader = await EpubReader.open(bytes);
    expect(reader.title).toBe("Test book");
    expect(reader.chapters).toEqual([{ path: "OEBPS/chapter1.xhtml", title: "One" }]);
    expect(await reader.chapterHtml(0)).toContain("One");
  });

  it("reads NCX navigation when the spine has no items", async () => {
    const ncxPackage = `<?xml version="1.0"?><package><metadata><title>NCX book</title></metadata><manifest><item id="toc" href="toc.ncx" /></manifest><spine toc="toc" /></package>`;
    const ncx = `<?xml version="1.0"?><ncx><navMap><navPoint><navLabel><text>First</text></navLabel><content src="first.xhtml" /></navPoint></navMap></ncx>`;
    const bytes = await zipBytes({
      "META-INF/container.xml": container,
      "OEBPS/content.opf": ncxPackage,
      "OEBPS/toc.ncx": ncx,
      "OEBPS/first.xhtml": '<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>First</h1></body></html>',
    });
    const reader = await EpubReader.open(bytes);
    expect(reader.chapters).toEqual([{ path: "OEBPS/first.xhtml", title: "First" }]);
  });

  it("loads local images as data URLs and rejects remote assets", async () => {
    const bytes = await zipBytes({
      "META-INF/container.xml": container,
      "OEBPS/content.opf": packageXml,
      "OEBPS/chapter1.xhtml": '<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="missing.png" /><img src="https://example.com/remote.png" /></body></html>',
      "OEBPS/missing.png": "not really a png",
    });
    const reader = await EpubReader.open(bytes);
    const html = await reader.chapterHtml(0);
    expect(html).toContain("data:image/png;base64");
    expect(html).not.toContain("https://example.com/remote.png");
  });
});
