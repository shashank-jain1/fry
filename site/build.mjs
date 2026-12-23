// Puts each page into the layout and writes the finished site to site/dist.
//   node site/build.mjs            build once
//   node site/build.mjs --serve    build, serve on http://localhost:4310 and build again at each page load
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "dist");
const ORIGIN = "https://fry.theshashankjain.com";

const REPO = "https://github.com/shashank-jain1/fry";
const plain = (html) => html.replace(/<[^>]+>/g, "");

/** What search engines read: the same facts as on the page, never more. */
function structured(page, questions, version) {
  const me = { "@type": "Person", name: "Shashank Jain", url: "https://theshashankjain.com" };
  const site = { "@type": "WebSite", "@id": `${ORIGIN}/#site`, url: `${ORIGIN}/`, name: "Fry", inLanguage: "en", publisher: me };
  const app = {
    "@type": "SoftwareApplication", "@id": `${ORIGIN}/#fry`, name: "Fry", url: `${ORIGIN}/`, alternateName: "Hey Fry",
    description: "Free, open-source AI agent that writes and checks code in the terminal, uses the apps on your computer, and answers to “Hey Fry”.",
    applicationCategory: "DeveloperApplication", operatingSystem: "macOS, Windows 10, Windows 11, Linux", softwareVersion: version,
    license: "https://opensource.org/license/mit", isAccessibleForFree: true, offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
    downloadUrl: `${ORIGIN}/start/`, installUrl: `${ORIGIN}/start/`, releaseNotes: `${REPO}/releases/tag/v${version}`, softwareHelp: `${REPO}/tree/main/docs/user`,
    sameAs: [REPO], author: me, image: `${ORIGIN}/share.png`,
    featureList: ["Terminal coding agent", "Shows which tests ran after each change", "Uses desktop apps on macOS, Windows and Linux", "Voice assistant with a wake name heard on the computer", "About 40 model providers and local models with Ollama", "Works through a task list overnight", "Offline mode with a local model"],
  };
  const here = { "@type": page.page === "questions" ? "FAQPage" : "WebPage", "@id": `${ORIGIN}${page.path}#page`, url: ORIGIN + page.path, name: page.title, description: page.desc, isPartOf: { "@id": site["@id"] }, about: { "@id": app["@id"] }, inLanguage: "en" };
  if (page.page === "questions") here.mainEntity = questions.map(([q, a]) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: plain(a) } }));
  const graph = [site, app, here];
  if (page.path !== "/") graph.push({ "@type": "BreadcrumbList", itemListElement: [["Fry", `${ORIGIN}/`], [page.short, ORIGIN + page.path]].map(([name, item], i) => ({ "@type": "ListItem", position: i + 1, name, item })) });
  return JSON.stringify({ "@context": "https://schema.org", "@graph": graph }).replaceAll("<", "\\u003c");
}

/** The same site as plain text, for AI tools that read llms.txt. */
function forModels(pages, questions, version) {
  const intro = `# Fry\n\n> Fry is a free, open-source (MIT) AI agent that runs on your own computer. It writes, runs and checks code in the terminal, uses desktop apps, and works as a voice assistant that answers to “Hey Fry”. macOS, Windows and Linux. Current version: ${version}.\n`;
  const links = `\n## Pages\n\n${pages.map((p) => `- [${p.short}](${ORIGIN}${p.path}): ${p.desc}`).join("\n")}\n\n## Documentation\n\n- [User guide](${REPO}/tree/main/docs/user): everything Fry does, page by page\n- [Getting started](${REPO}/blob/main/docs/user/getting-started.md): installing, picking a model, the screen\n- [Permissions and safety](${REPO}/blob/main/docs/user/permissions-and-safety.md): what it asks, the sandbox, offline\n- [Hey Fry](${REPO}/blob/main/docs/user/hey-fry.md): the voice assistant\n- [Our numbers](${REPO}/blob/main/docs/user/numbers.md): what was measured, with what failed\n- [Source code](${REPO})\n`;
  return `${intro}${links}\n## Questions and answers\n\n${questions.map(([q, a]) => `### ${q}\n\n${a.replace(/<\/?code>/g, "`")}`).join("\n\n")}\n`;
}

function build() {
  const questions = JSON.parse(readFileSync(join(here, "questions.json"), "utf8"));
  const { version } = JSON.parse(readFileSync(join(here, "../packages/cli/package.json"), "utf8"));
  const faq = questions.map(([q, a]) => `<div><h2>${q}</h2><p>${a}</p></div>`).join("\n");
  const listed = [];
  const layout = readFileSync(join(here, "layout.html"), "utf8");
  if (existsSync(out)) rmSync(join(here, "dist"), { recursive: true });
  mkdirSync(out);
  cpSync(join(here, "assets"), join(out, "assets"), { recursive: true });
  cpSync(join(here, "public"), out, { recursive: true });
  // Each version of the scripts and styles has its own address, so a browser never mixes old and new.
  const scripts = readdirSync(join(out, "assets/js")).map((f) => join(out, "assets/js", f)), sum = createHash("sha256");
  for (const f of [...scripts, join(out, "assets/site.css")]) sum.update(readFileSync(f));
  const v = sum.digest("hex").slice(0, 8);
  for (const f of scripts) writeFileSync(f, readFileSync(f, "utf8").replace(/(from "\.\/\w+\.js)"/g, `$1?v=${v}"`));
  const paths = [];
  for (const file of readdirSync(join(here, "pages"))) {
    const text = readFileSync(join(here, "pages", file), "utf8");
    const head = /^<!--(\{[\s\S]*?\})-->/.exec(text);
    if (!head) throw new Error(`${file}: the first line must be <!--{"title": …}-->`);
    const page = JSON.parse(head[1]), body = text.slice(head[0].length).trim();
    const values = { ...page, v, theme: { sky: "#cbdcff", butter: "#ffe9ad", dusk: "#38409f" }[page.ground] ?? "#f1f4fc", body: body.replace("{{faq}}", faq), url: ORIGIN + page.path, data: structured(page, questions, version), robots: page.path.endsWith("/") ? "index, follow, max-image-preview:large, max-snippet:-1" : "noindex" };
    let html = layout.replace(/\{\{(\w+)\}\}/g, (_, key) => {
      if (!(key in values)) throw new Error(`${file}: no "${key}"`);
      return values[key];
    });
    html = html.replaceAll(`<a href="${page.path}" data-nav`, `<a href="${page.path}" aria-current="page" data-nav`);
    const to = page.path.endsWith("/") ? join(out, page.path, "index.html") : join(out, page.path);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, html);
    if (page.path.endsWith("/")) { paths.push(page.path); listed.push(page); }
  }
  writeFileSync(join(out, "sitemap.xml"), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${paths.map((p) => `  <url><loc>${ORIGIN}${p}</loc><lastmod>${new Date().toISOString().slice(0, 10)}</lastmod></url>`).join("\n")}\n</urlset>\n`);
  const order = ["/", "/hey/", "/code/", "/night/", "/start/", "/questions/"];
  writeFileSync(join(out, "llms.txt"), forModels(listed.sort((a, b) => order.indexOf(a.path) - order.indexOf(b.path)), questions, version));
  return paths.length;
}

console.log(`${build()} pages in site/dist`);

if (process.argv.includes("--serve")) {
  const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".xml": "application/xml", ".txt": "text/plain" };
  createServer((req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname));
    if (!extname(path)) try { build(); } catch (e) { res.writeHead(500).end(e.message); return; }
    let file = join(out, path);
    if (!file.startsWith(out)) { res.writeHead(403).end(); return; }
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
    const found = existsSync(file);
    if (!found) file = join(out, "404.html");
    res.writeHead(found ? 200 : 404, { "content-type": types[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
    res.end(readFileSync(file));
  }).listen(4310, "127.0.0.1", () => console.log("http://localhost:4310"));
}
