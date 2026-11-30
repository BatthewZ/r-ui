// @covers playground, media
// @cost   10
//
// Browser check: "Export HTML" downloads the preview as one file that renders
// the same view with nothing else.
//
// On `/` with marketing-page chosen (pictures below the fold, so some are
// still lazy when the export starts), the download is opened with every
// network request refused and compared with the view in the playground:
//   1. the download is named after the document, and its <title> is the document's;
//   2. the file has no script, and opening it makes no request;
//   3. the same text, elements and SVGs as the live view, every picture
//      decoded and every Image marked loaded (none left at "loading");
//   4. the CSS applied: the canvas colour on <html> and a button's paint match.
async (page) => {
  const problems = [];
  const measure = () =>
    page.evaluate((view) => {
      const root = document.querySelector(view);
      if (root === null) return null;
      const button = getComputedStyle(root.querySelector("a, button"));
      return {
        text: root.textContent,
        elements: root.querySelectorAll("*").length,
        svgs: root.querySelectorAll("svg").length,
        pictures: root.querySelectorAll("img").length,
        undecoded: [...root.querySelectorAll("img")].filter((img) => img.naturalWidth === 0).map((img) => img.alt),
        states: [...root.querySelectorAll("[data-state]")].map((element) => element.getAttribute("data-state")).join(","),
        canvas: getComputedStyle(document.documentElement).backgroundColor,
        button: [button.backgroundColor, button.color, button.borderRadius].join(" "),
      };
    }, VIEW_SELECTOR);

  await page.goto("about:blank");
  await page.goto(BROWSER_CHECK_HOME);
  await waitForReady(page);
  await page.getByLabel("Document", { exact: true }).selectOption("marketing-page");
  await page.getByRole("region", { name: "Preview" }).getByRole("heading", { level: 1 }).waitFor({ timeout: 10_000 });
  await waitForReady(page);
  const lazy = await page.evaluate((view) => [...document.querySelector(view).querySelectorAll("img")].filter((img) => !img.complete).length, VIEW_SELECTOR);
  if (lazy === 0) problems.push("harness: every picture had loaded before the export, so the check proves nothing about lazy ones");

  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export HTML" }).click()]);
  let html = "";
  for await (const chunk of await download.createReadStream()) html += chunk.toString("utf8");
  const live = await measure();

  // 1.
  if (download.suggestedFilename() !== "marketing-page.html") problems.push(`the download is named ${JSON.stringify(download.suggestedFilename())}`);

  // 2. the file, alone: every request refused and counted
  const requests = [];
  await page.goto("about:blank");
  await page.route("**/*", (route) => {
    requests.push(route.request().url());
    return route.abort();
  });
  try {
    await page.setContent(html, { waitUntil: "load" });
    const scripts = await page.evaluate(() => document.scripts.length);
    if (scripts !== 0) problems.push(`the file holds ${scripts} script(s)`);
    if (requests.length > 0) problems.push(`opening the file requested ${requests.length} URL(s): ${requests.slice(0, 3).join(", ")}`);
    const docTitle = await page.title();
    if (!docTitle.startsWith("Northwind Pulse")) problems.push(`the file's title is ${JSON.stringify(docTitle)}, not the document's`);

    // 3, 4.
    const file = await measure();
    if (live === null || file === null) {
      problems.push(`no view root in the ${live === null ? "playground" : "file"}`);
    } else {
      if (live.elements < 100 || live.pictures === 0) problems.push(`harness: the live view is trivial (${live.elements} elements, ${live.pictures} pictures)`);
      if (file.text !== live.text) problems.push("the file's text differs from the live view's");
      for (const key of ["elements", "svgs", "pictures", "states", "canvas", "button"]) {
        if (file[key] !== live[key]) problems.push(`${key}: the file has ${JSON.stringify(file[key])}, the live view ${JSON.stringify(live[key])}`);
      }
      if (file.undecoded.length > 0) problems.push(`pictures not decoded in the file: ${file.undecoded.join(", ")}`);
      if (file.states.includes("loading")) problems.push(`an Image is still loading in the file: ${file.states}`);
    }
  } finally {
    await page.unrouteAll();
  }

  return report(problems, `the export of ${lazy} still-lazy picture(s) and the rest opens alone and matches the live view`);
};
