import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RENDERER_CLASSES, ViewRenderer, type ViewSpec } from "../src";
import { FIXTURE_IMAGE_PATH, PLAYGROUND_POLICY } from "./adapters";
import { exportStandalone, type Loader } from "./export";

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>';
const SVG_DATA_URL = `data:image/svg+xml;base64,${btoa(SVG)}`;
const IMAGE_URL = `${location.origin}${FIXTURE_IMAGE_PATH}export.svg`;
const VIEW_SELECTOR = `.${RENDERER_CLASSES.view}`;

const svgLoader = () => vi.fn<Loader>(async () => new Blob([SVG], { type: "image/svg+xml" }));
const parse = (html: string) => new DOMParser().parseFromString(html, "text/html");

function viewRoot(): Element {
  const view = document.querySelector(VIEW_SELECTOR);
  if (view === null) throw new Error("harness: no view root rendered");
  return view;
}

const added: Element[] = [];
afterEach(() => {
  for (const element of added.splice(0)) element.remove();
  for (const name of [...document.documentElement.attributes].map((attr) => attr.name)) {
    if (name !== "lang") document.documentElement.removeAttribute(name);
  }
});

function addStyle(css: string): void {
  const style = document.createElement("style");
  style.textContent = css;
  document.head.append(style);
  added.push(style);
}

describe("exportStandalone", () => {
  it("snapshots the view as the user left it: entered values, a loaded picture, no password", async () => {
    const spec: ViewSpec = {
      version: 2,
      title: "Export",
      root: {
        component: "Stack",
        children: [
          { component: "Input", props: { "aria-label": "Reference" } },
          { component: "Input", props: { "aria-label": "Secret", type: "password" } },
          { component: "Image", props: { src: IMAGE_URL, alt: "A route map", width: 4, height: 4 } },
        ],
      },
    };
    // A host that allows secrets: the export still never writes one down.
    render(<ViewRenderer spec={spec} policy={{ ...PLAYGROUND_POLICY, allowSensitive: true }} />);
    const user = userEvent.setup();
    await user.type(screen.getByRole("textbox", { name: "Reference" }), "PO-1182");
    await user.type(screen.getByLabelText("Secret"), "hunter2");
    const picture = screen.getByRole("img", { name: "A route map" });
    // jsdom loads no images: the picture is still loading when the export starts.
    expect(picture.closest("[data-state]")).toHaveAttribute("data-state", "loading");

    const load = svgLoader();
    const exporting = exportStandalone(viewRoot(), { title: "Export", load });
    fireEvent.load(picture);
    const { html, unembedded } = await exporting;

    const out = parse(html);
    const views = out.querySelectorAll(`main > ${VIEW_SELECTOR}`);
    expect(views).toHaveLength(1);
    expect(out.querySelector('input[aria-label="Reference"]')?.getAttribute("value")).toBe("PO-1182");
    expect(out.querySelector('input[aria-label="Secret"]')?.hasAttribute("value")).toBe(false);
    expect(html).not.toContain("hunter2");
    const image = out.querySelector('img[alt="A route map"]');
    expect(image?.getAttribute("src")).toBe(SVG_DATA_URL);
    expect(image?.closest("[data-state]")?.getAttribute("data-state")).toBe("loaded");
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith(IMAGE_URL);
    expect(unembedded).toEqual([]);
    expect(out.scripts).toHaveLength(0);
  });

  it("carries the page's CSS, its url()s embedded, and <html>'s attributes but not the playground's markers", async () => {
    addStyle(
      [
        `.probe-a { background-image: url("${FIXTURE_IMAGE_PATH}export.svg"); clip-path: url("#probe-clip"); }`,
        '.probe-b::after { content: "</style><script>alert(1)</script>"; }',
        ".probe-c { color: red; }",
      ].join("\n"),
    );
    const root = document.documentElement;
    root.setAttribute("data-theme", "aurora");
    root.setAttribute("data-density", "compact");
    root.setAttribute("data-renderer-ready", "");
    render(<ViewRenderer spec={{ version: 2, title: "Hello", root: { component: "Text", children: ["Hello"] } }} />);

    const load = svgLoader();
    const { html, unembedded } = await exportStandalone(viewRoot(), { title: "A <b>title</b>", load });

    const out = parse(html);
    expect(out.title).toBe("A <b>title</b>");
    expect(out.documentElement?.getAttribute("data-theme")).toBe("aurora");
    expect(out.documentElement?.getAttribute("data-density")).toBe("compact");
    expect(out.documentElement?.hasAttribute("data-renderer-ready")).toBe(false);
    // A `</style` inside the CSS does not end the element: every rule after it survives, and nothing runs.
    expect(out.scripts).toHaveLength(0);
    const css = [...out.querySelectorAll("style")].map((style) => style.textContent).join("\n");
    expect(css).toContain(".probe-c");
    expect(css).toContain(`url("${SVG_DATA_URL}")`);
    expect(css).toContain('url("#probe-clip")');
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith(IMAGE_URL);
    expect(unembedded).toEqual([]);
    expect(out.querySelector(`main > ${VIEW_SELECTOR}`)?.textContent).toBe("Hello");
  });

  it("links a picture it cannot read where it was, and reports it", async () => {
    const spec: ViewSpec = {
      version: 2,
      title: "Map",
      root: { component: "Image", props: { src: IMAGE_URL, alt: "A route map", width: 4, height: 4 } },
    };
    render(<ViewRenderer spec={spec} policy={PLAYGROUND_POLICY} />);
    const load = vi.fn<Loader>(async () => {
      throw new Error("offline");
    });
    const exporting = exportStandalone(viewRoot(), { title: "Export", load });
    fireEvent.load(screen.getByRole("img", { name: "A route map" }));
    const { html, unembedded } = await exporting;

    expect(parse(html).querySelector('img[alt="A route map"]')?.getAttribute("src")).toBe(IMAGE_URL);
    expect(load).toHaveBeenCalledTimes(1);
    expect(unembedded).toEqual([IMAGE_URL]);
  });
});
