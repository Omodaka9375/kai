import JSZip from "jszip";
import { XMLParser } from "fast-xml-parser";

const MAX_ENTRIES = 2_000;
const MAX_XML_BYTES = 8 * 1024 * 1024;
const MAX_ASSET_BYTES = 32 * 1024 * 1024;

export type EpubChapter = {
  path: string;
  title: string;
};

const XML_OPTIONS = {
  ignoreAttributes: false,
  attributeNamePrefix: "",
  trimValues: true,
  parseTagValue: false,
} as const;

function xmlParser() {
  return new XMLParser(XML_OPTIONS);
}

function asArray<T>(value: T | T[] | undefined): T[] {
  return value == null ? [] : Array.isArray(value) ? value : [value];
}

function normalizePath(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/");
  const result: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") result.pop();
    else result.push(part);
  }
  return result.join("/");
}

function joinPath(base: string, path: string): string {
  const clean = path.split(/[?#]/, 1)[0] ?? "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(clean)) return clean;
  return normalizePath(`${base}/${clean}`);
}

function xmlText(bytes: Uint8Array): string {
  if (bytes.length > MAX_XML_BYTES) throw new Error("EPUB metadata is too large.");
  return new TextDecoder().decode(bytes);
}

function xmlDocument(bytes: Uint8Array): Record<string, unknown> {
  return xmlParser().parse(xmlText(bytes)) as Record<string, unknown>;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function stringValue(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

function textValue(value: unknown): string {
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return stringValue(record["#text"] ?? record["_text"] ?? record["__text"]);
  }
  return stringValue(value);
}

/** Open an EPUB and read its package document without decoding chapters. */
export class EpubReader {
  readonly chapters: EpubChapter[];
  readonly title: string;
  private constructor(
    private readonly zip: JSZip,
    chapters: EpubChapter[],
    title: string,
  ) {
    this.chapters = chapters;
    this.title = title;
  }

  static async open(bytes: Uint8Array): Promise<EpubReader> {
    const zip = await JSZip.loadAsync(bytes);
    const entries = Object.keys(zip.files).filter((name) => !zip.files[name].dir);
    if (entries.length > MAX_ENTRIES) throw new Error("EPUB contains too many files.");
    const containerBytes = await zip.file("META-INF/container.xml")?.async("uint8array");
    if (!containerBytes) throw new Error("This EPUB has no container metadata.");
    const container = xmlDocument(containerBytes);
    const root = object(container["container"]);
    const rootfiles = asArray(object(root["rootfiles"])["rootfile"] as never);
    const first = object(rootfiles[0]);
    const packagePath = stringValue(first["full-path"]).replace(/^\//, "");
    const packageFile = zip.file(packagePath);
    if (!packageFile) throw new Error("This EPUB has no readable package document.");
    const pkg = xmlDocument(await packageFile.async("uint8array"));
    const rootObject = object(pkg["package"]);
    const metadata = object(rootObject["metadata"]);
    const manifest = asArray(object(rootObject["manifest"])["item"] as never).map(object);
    const byId = new Map<string, Record<string, unknown>>();
    for (const item of manifest) {
      const id = stringValue(item["id"]);
      if (id) byId.set(id, item);
    }
    const base = packagePath.includes("/") ? packagePath.slice(0, packagePath.lastIndexOf("/")) : "";
    const chapters: EpubChapter[] = [];
    for (const ref of asArray(object(rootObject["spine"])["itemref"] as never)) {
      const item = byId.get(stringValue(ref["idref"]));
      if (!item) continue;
      const href = stringValue(item["href"]);
      const path = joinPath(base, href);
      if (!zip.file(path) || !/\.(?:x?html?|xml)$/i.test(path)) continue;
      chapters.push({ path, title: stringValue(item["title"]) || path.split("/").pop() || "Chapter" });
    }
    if (chapters.length === 0) {
      const ncxId = stringValue(rootObject["spine"] && (rootObject["spine"] as Record<string, unknown>)["toc"]);
      const ncx = ncxId ? byId.get(ncxId) : undefined;
      const ncxPath = ncx ? joinPath(base, stringValue(ncx["href"])) : "toc.ncx";
      const ncxEntry = zip.file(ncxPath);
      if (ncxEntry) {
        const ncxDoc = xmlDocument(await ncxEntry.async("uint8array"));
        const ncxRoot = object(ncxDoc["ncx"]);
        const nav = object(ncxRoot["navMap"]);
        for (const point of asArray(nav["navPoint"] as never)) {
          const navPoint = object(point);
          const navLabel = object(navPoint["navLabel"]);
          const label = textValue(navLabel["text"]) || textValue(navPoint["text"]) || "Chapter";
          const content = object(navPoint["content"]);
          const href = stringValue(content["src"]);
          if (!href) continue;
          const chapterPath = joinPath(base, href.split("#", 1)[0]);
          const entry = zip.file(chapterPath);
          if (entry && /\.(?:x?html?|xml)$/i.test(chapterPath)) {
            chapters.push({ path: chapterPath, title: label });
          }
        }
      }
    }
    if (chapters.length === 0) throw new Error("This EPUB has no readable chapters.");
    const title = stringValue(metadata["title"]) || packagePath.split("/").pop() || "EPUB";
    return new EpubReader(zip, chapters.slice(0, 500), title);
  }

  /** Render one chapter with local assets inlined and active content removed. */
  async chapterHtml(index: number): Promise<string> {
    const chapter = this.chapters[index];
    if (!chapter) throw new Error("Chapter not found.");
    const entry = this.zip.file(chapter.path);
    if (!entry) throw new Error("Chapter not found in this EPUB.");
    const bytes = await entry.async("uint8array");
    const html = new TextDecoder().decode(bytes);
    const doc = new DOMParser().parseFromString(html, "application/xhtml+xml");
    if (doc.querySelector("parsererror")) {
      // Some EPUB chapters are HTML rather than strict XHTML.
      return this.renderHtmlDocument(html, chapter.path);
    }
    return this.renderDocument(doc, chapter.path);
  }

  private async renderHtmlDocument(html: string, path: string): Promise<string> {
    const parsed = new DOMParser().parseFromString(html, "text/html");
    return this.renderDocument(parsed, path);
  }

  private async renderDocument(doc: Document, path: string): Promise<string> {
    doc.querySelectorAll("script,iframe,object,embed,form,link[rel='stylesheet']").forEach((node) => node.remove());
    doc.querySelectorAll("*").forEach((node) => {
      for (const attr of Array.from(node.attributes)) {
        if (/^on/i.test(attr.name)) node.removeAttribute(attr.name);
      }
    });
    const base = path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";
    const entries = Object.keys(this.zip.files).filter((name) => !this.zip.files[name].dir);
    const assetMap = new Map(entries.map((name) => [normalizePath(name), name] as const));
    const readData = async (source: string): Promise<string | null> => {
      const clean = source.split(/[?#]/, 1)[0] ?? "";
      // Data URIs are left to DOMPurify; never trust an untrusted inline
      // payload or use it to bypass the local-asset allowlist.
      if (/^data:/i.test(clean)) return null;
      if (/^(?:https?:|blob:|file:)/i.test(clean)) return null;
      const target = normalizePath(`${base}${clean}`);
      const zipName = assetMap.get(target);
      if (!zipName) return null;
      const info = this.zip.file(zipName);
      if (!info) return null;
      const stat = await info.async("uint8array") as Uint8Array;
      if (stat.length > MAX_ASSET_BYTES) return null;
      const mime = assetMime(zipName);
      if (!mime) return null;
      let binary = "";
      for (let offset = 0; offset < stat.length; offset += 0x8000) {
        binary += String.fromCharCode(...stat.subarray(offset, offset + 0x8000));
      }
      return `data:${mime};base64,${btoa(binary)}`;
    };
    const elements = Array.from(doc.querySelectorAll("img,source,video,audio"));
    await Promise.all(elements.map(async (element) => {
      const source = element.getAttribute("src") ?? element.getAttribute("poster");
      if (!source) return;
      const data = await readData(source);
      if (data) {
        if (element.hasAttribute("src")) element.setAttribute("src", data);
        else element.setAttribute("poster", data);
      } else {
        element.remove();
      }
    }));
    // Authored CSS is never allowed to fetch remote resources. Keep only simple declarations.
    doc.querySelectorAll("style").forEach((style) => {
      const css = style.textContent ?? "";
      style.textContent = css.replace(/@import|url\s*\(|expression\s*\(|javascript:/gi, "");
    });
    const anchors = Array.from(doc.querySelectorAll("a[href]"));
    for (const anchor of anchors) {
      const href = anchor.getAttribute("href") ?? "";
      if (/^https?:/i.test(href)) {
        anchor.setAttribute("target", "_blank");
        anchor.setAttribute("rel", "noopener noreferrer");
        continue;
      }
      if (href.startsWith("#")) continue;
      const target = normalizePath(`${base}${href.split("#", 1)[0]}`);
      const targetIndex = this.chapters.findIndex((chapter) => chapter.path === target);
      if (targetIndex >= 0) anchor.setAttribute("data-epub-chapter", String(targetIndex));
      else anchor.removeAttribute("href");
    }
    const { default: DOMPurify } = await import("dompurify");
    return DOMPurify.sanitize(doc.documentElement.outerHTML, {
      USE_PROFILES: { html: true, svg: true, mathMl: true },
      FORBID_TAGS: ["script", "iframe", "object", "embed", "form", "link", "meta"],
    });
  }
}

function assetMime(path: string): string | null {
  const ext = path.split(".").pop()?.toLowerCase();
  const mime: Record<string, string> = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
    webp: "image/webp", svg: "image/svg+xml", avif: "image/avif", bmp: "image/bmp",
    mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4",
    mp4: "video/mp4", webm: "video/webm", woff: "font/woff", woff2: "font/woff2",
    ttf: "font/ttf", otf: "font/otf",
  };
  return (ext && mime[ext]) || null;
}
