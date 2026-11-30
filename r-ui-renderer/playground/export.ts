import { animationFrames, type FrameScheduler } from "./replay";
import { ERROR_ATTRIBUTE, READY_ATTRIBUTE } from "./settle";

/** Reads a resource the export embeds; rejects when it cannot. */
export type Loader = (url: string) => Promise<Blob>;

export interface ExportOptions {
  /** The file's `<title>`. */
  readonly title: string;
  readonly load?: Loader;
  readonly schedule?: FrameScheduler;
  /** How long to wait for a picture that has not loaded yet before taking it as it is. */
  readonly imageTimeoutMs?: number;
}

export interface StandaloneExport {
  readonly html: string;
  /** Absolute URLs the file could not embed; it still points at them, so it needs them online. */
  readonly unembedded: readonly string[];
}

const fetchBlob: Loader = async (url) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status} ${response.statusText}`);
  return response.blob();
};

const IMAGE_TIMEOUT_MS = 10_000;
/** `<html>` attributes that describe the playground's page, not the view. */
const PAGE_MARKERS = new Set([READY_ATTRIBUTE, ERROR_ATTRIBUTE]);
const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s"']*))\s*\)/g;

function dataUrlOf(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => (typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("no data URL")));
    reader.onerror = () => reject(reader.error ?? new Error("unreadable"));
    reader.readAsDataURL(blob);
  });
}

/** `embed(url)` is `url` as a data URL, read once per URL; a URL it cannot read stays as it is, listed in `unembedded`. */
function createEmbedder(load: Loader) {
  const cache = new Map<string, Promise<string>>();
  const unembedded = new Set<string>();
  const embed = (url: string): Promise<string> => {
    if (url.startsWith("data:")) return Promise.resolve(url);
    let pending = cache.get(url);
    if (pending === undefined) {
      pending = load(url)
        .then(dataUrlOf)
        .catch(() => {
          unembedded.add(url);
          return url;
        });
      cache.set(url, pending);
    }
    return pending;
  };
  return { embed, unembedded };
}

function frame(schedule: FrameScheduler): Promise<void> {
  return new Promise((done) => {
    schedule(done);
  });
}

/**
 * Loads every picture in `view` now, lazy ones included, then lets the view
 * render what their load handlers decided (the library's Image shows its
 * picture only once it has loaded). The file has no script to do it later.
 */
async function loadImages(view: Element, schedule: FrameScheduler, timeoutMs: number): Promise<void> {
  const pending = [...view.querySelectorAll("img")].filter((img) => !img.complete);
  if (pending.length === 0) return;
  await Promise.all(
    pending.map(
      (img) =>
        new Promise<void>((done) => {
          img.addEventListener("load", () => done(), { once: true });
          img.addEventListener("error", () => done(), { once: true });
          setTimeout(done, timeoutMs);
          img.loading = "eager";
        }),
    ),
  );
  await frame(schedule);
  await frame(schedule);
}

/**
 * Writes what the user has entered into `copy`'s markup, where serialising
 * reads it (a control's live value is a property, not an attribute). A
 * password is dropped, not exported.
 */
function writeFormState(live: Element, copy: Element): void {
  const targets = copy.querySelectorAll("input, textarea, option");
  live.querySelectorAll("input, textarea, option").forEach((source, index) => {
    const target = targets[index];
    if (source instanceof HTMLInputElement && target instanceof HTMLInputElement) {
      if (source.type === "checkbox" || source.type === "radio") target.toggleAttribute("checked", source.checked);
      else if (source.type === "password" || source.type === "file") target.removeAttribute("value");
      else target.setAttribute("value", source.value);
    } else if (source instanceof HTMLTextAreaElement && target instanceof HTMLTextAreaElement) {
      target.textContent = source.value;
    } else if (source instanceof HTMLOptionElement && target instanceof HTMLOptionElement) {
      target.toggleAttribute("selected", source.selected);
    }
  });
}

async function embedImages(live: Element, copy: Element, embed: (url: string) => Promise<string>): Promise<void> {
  const sources = live.querySelectorAll("img");
  await Promise.all(
    [...copy.querySelectorAll("img")].map(async (img, index) => {
      const source = sources[index];
      const url = source?.currentSrc || source?.src || "";
      if (url === "") return;
      img.setAttribute("src", await embed(url));
      img.removeAttribute("srcset");
      img.removeAttribute("sizes");
      img.removeAttribute("loading");
    }),
  );
}

/** `css` with each `url()` it references embedded, resolved against `base`; `url(#id)` points into the page and stays. */
async function embedCssUrls(css: string, base: string, embed: (url: string) => Promise<string>): Promise<string> {
  const resolve = (raw: string) => (raw === "" || raw.startsWith("#") || raw.startsWith("data:") ? null : new URL(raw, base).href);
  const embedded = new Map<string, string>();
  for (const match of css.matchAll(CSS_URL)) {
    const url = resolve(match[1] ?? match[2] ?? match[3] ?? "");
    if (url !== null && !embedded.has(url)) embedded.set(url, await embed(url));
  }
  return css.replace(CSS_URL, (whole, double?: string, single?: string, bare?: string) => {
    const url = resolve(double ?? single ?? bare ?? "");
    return url === null ? whole : `url("${embedded.get(url) ?? url}")`;
  });
}

interface PageCss {
  /** Each readable stylesheet's rules, as the browser parsed them. */
  readonly inline: readonly string[];
  /** Stylesheets the page may not read (another origin): linked, not embedded. */
  readonly linked: readonly string[];
}

async function pageCss(doc: Document, embed: (url: string) => Promise<string>): Promise<PageCss> {
  const inline: string[] = [];
  const linked: string[] = [];
  for (const sheet of doc.styleSheets) {
    if (sheet.disabled) continue;
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      if (sheet.href !== null) linked.push(sheet.href);
      continue;
    }
    const text = await embedCssUrls([...rules].map((rule) => rule.cssText).join("\n"), sheet.href ?? doc.baseURI, embed);
    const media = sheet.media.mediaText;
    inline.push(media === "" || media === "all" ? text : `@media ${media} {\n${text}\n}`);
  }
  return { inline, linked };
}

/**
 * `view` (a rendered view root) as one HTML file that opens on its own: the
 * page's CSS, its `<html>` attributes (theme, density, input) and the view's
 * DOM as it stands, form values and pictures included. It is a snapshot with
 * no script: what the view does on interaction (menus, sorting, requests)
 * stays behind.
 */
export async function exportStandalone(view: Element, options: ExportOptions): Promise<StandaloneExport> {
  const { title, load = fetchBlob, schedule = animationFrames, imageTimeoutMs = IMAGE_TIMEOUT_MS } = options;
  const doc = view.ownerDocument;
  const { embed, unembedded } = createEmbedder(load);

  await loadImages(view, schedule, imageTimeoutMs);
  const copy = view.cloneNode(true);
  if (!(copy instanceof Element)) throw new Error("export: the view did not clone as an element");
  writeFormState(view, copy);
  await embedImages(view, copy, embed);
  const css = await pageCss(doc, embed);

  const out = doc.implementation.createHTMLDocument(title);
  for (const { name, value } of doc.documentElement.attributes) {
    if (!PAGE_MARKERS.has(name)) out.documentElement.setAttribute(name, value);
  }
  const charset = out.createElement("meta");
  charset.setAttribute("charset", "utf-8");
  const viewport = out.createElement("meta");
  viewport.setAttribute("name", "viewport");
  viewport.setAttribute("content", "width=device-width, initial-scale=1");
  out.head.prepend(charset, viewport);
  for (const href of css.linked) {
    const link = out.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    out.head.append(link);
  }
  for (const text of css.inline) {
    const style = out.createElement("style");
    // A style element's text ends at the first `</style`, whatever CSS context it is in.
    style.textContent = text.replace(/<\/style/gi, "<\\/style");
    out.head.append(style);
  }
  const main = out.createElement("main");
  main.append(out.importNode(copy, true));
  out.body.append(main);

  return { html: `<!doctype html>\n${out.documentElement.outerHTML}\n`, unembedded: [...unembedded, ...css.linked] };
}

/** How long a download's object URL outlives the click that starts it. */
const OBJECT_URL_LIFETIME_MS = 60_000;

/** Hands `html` to the browser as a download named `fileName`. */
export function downloadHtml(html: string, fileName: string): void {
  const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), OBJECT_URL_LIFETIME_MS);
}
