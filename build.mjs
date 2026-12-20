// build.mjs — zero-dependency static site builder.
// Usage: node build.mjs [--data src/data/apps] [--out dist]
// Reads src/data/site.json + <data>/*.json, writes hub, per-app pages,
// a downloads index, and 404 into <out>. Copies src/assets, src/styles,
// src/scripts, and public/ verbatim. No packages, no network. Node 24 stdlib.
// Visual language: DESIGN.md (Apple) + src/styles/design-tokens.css.

import { readFile, writeFile, readdir, mkdir, cp, rm } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const ROOT = process.cwd();
const argv = process.argv.slice(2);
function arg(name, def) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def;
}
const DATA_DIR = path.resolve(ROOT, arg("--data", "src/data/apps"));
const ASSETS_SRC = path.resolve(ROOT, arg("--assets", "src/assets"));
const OUT_DIR = path.resolve(ROOT, arg("--out", "dist"));
const SITE_PATH = path.join(ROOT, "src/data/site.json");

// GitHub Pages serves project sites below /<repository>/ and user sites at
// the domain root. Local builds stay root-based.
const repositoryName = (process.env.GITHUB_REPOSITORY || "").split("/").pop() || "";
const BASE_PATH = repositoryName && !/^.+\.github\.io$/i.test(repositoryName)
  ? `/${repositoryName}` : "";
function sitePath(pathname) {
  return `${BASE_PATH}${pathname.startsWith("/") ? pathname : `/${pathname}`}`;
}
// Cache-bust stylesheets and scripts per deploy so returning browsers pick up
// fresh CSS/JS as soon as the new HTML loads.
const ASSET_VERSION = (process.env.GITHUB_SHA || "local").slice(0, 8);
function assetHref(pathname) {
  return `${sitePath(pathname)}?v=${ASSET_VERSION}`;
}

const errors = [];
function fail(msg) { errors.push(msg); }

// ---------------- schema ----------------
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
function validateApp(a, file) {
  if (!a || typeof a !== "object") { fail(`${file}: not an object`); return false; }
  let ok = true;
  const bad = (m) => { fail(`${file}: ${m}`); ok = false; };
  if (typeof a.slug !== "string" || !SLUG_RE.test(a.slug)) bad(`bad slug ${JSON.stringify(a.slug)}`);
  if (typeof a.name !== "string" || !a.name.trim()) bad("missing name");
  if (typeof a.tagline !== "string" || !a.tagline.trim()) bad("missing tagline");
  if (!a.theme || typeof a.theme.mode !== "string") bad("theme.mode missing");
  if (a.download && a.download.kind === "file" && typeof a.download.path !== "string") bad("download.path missing for kind=file");
  return ok;
}

// ---------------- helpers ----------------
function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function humanBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return null;
  const u = ["B", "KB", "MB", "GB"];
  let v = bytes, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v < 10 && i > 0 ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
}

function downloadInfo(app) {
  const d = app.download || { kind: "none" };
  if (d.kind === "file") {
    const rel = String(d.path || "").replace(/^\//, "");
    const abs = path.join(ROOT, "public", rel);
    let size = null;
    try { size = statSync(abs).size; } catch { /* missing build */ }
    if (size == null) {
      return { kind: "missing", label: d.label || "Download for Mac", note: d.note || "No build uploaded yet — check back soon.", size: null, path: d.path };
    }
    return { kind: "file", label: d.label || "Download for Mac", note: d.note || "", size: humanBytes(size), path: d.path };
  }
  if (d.kind === "github" || d.kind === "link") {
    return { kind: "link", label: d.label || "Get it", note: d.note || "", url: d.url };
  }
  return { kind: "none", label: d.label || "Not available yet", note: d.note || "There is no downloadable build yet.", size: null };
}

function normAsset(rel) {
  if (typeof rel !== "string" || !rel) return rel;
  return rel.replace(/^\/+/, "").replace(/^assets\//, "");
}
function normApp(a) {
  a.icon = normAsset(a.icon);
  a.hero = normAsset(a.hero);
  if (Array.isArray(a.screenshots)) for (const s of a.screenshots) s.src = normAsset(s.src);
  return a;
}
function assetURL(rel) {
  if (!rel) return null;
  if (/^https?:\/\//.test(rel)) return rel;
  return sitePath(`/assets/${rel}`);
}
function checkAsset(rel) {
  return existsSync(path.join(ASSETS_SRC, rel));
}
function appHref(app) {
  if (app.slug === "notesy") return "https://danny2110.github.io/Notesy/";
  return sitePath(`/${esc(app.slug)}/`);
}

// ---------------- shared chrome ----------------
function headHTML({ title, description, css }) {
  const links = ["/styles/design-tokens.css", ...css]
    .map((h) => `  <link rel="stylesheet" href="${assetHref(h)}">`).join("\n");
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)}</title>
  <meta name="description" content="${esc(description)}">
  <link rel="icon" href="${sitePath("/assets/site/favicon.svg")}" type="image/svg+xml">
  <link rel="alternate icon" href="${sitePath("/assets/site/favicon.png")}" type="image/png">
${links}
  <script src="${assetHref("/scripts/motion.js")}" defer></script>
</head>`;
}

function globalNavHTML(site) {
  return `<header class="global-nav">
  <div class="global-nav__inner">
    <a class="global-nav__brand" href="${sitePath("/")}">${esc(site.name || site.title)}</a>
    <nav class="global-nav__links" aria-label="Site">
      <a href="${sitePath("/")}">Apps</a>
      <a href="${sitePath("/downloads/")}">Downloads</a>
      <a href="https://github.com/Danny2110">GitHub</a>
    </nav>
  </div>
</header>`;
}

function subNavHTML(app) {
  const d = downloadInfo(app);
  const cta = d.kind === "file" || d.kind === "link"
    ? `<a class="sub-nav__cta" href="${d.kind === "file" ? esc(sitePath(d.path)) : esc(d.url)}"${d.kind === "file" ? " download" : ""}>Download</a>`
    : "";
  return `<header class="sub-nav">
  <div class="sub-nav__inner">
    <a class="sub-nav__title" href="${sitePath(`/${esc(app.slug)}/`)}">${esc(app.name)}</a>
    <nav class="sub-nav__links" aria-label="${esc(app.name)}">
      <a href="#features">Features</a>
      ${app.screenshots?.length ? `<a href="#screens">Screens</a>` : ""}
      <a href="#details">Details</a>
      ${cta}
    </nav>
  </div>
</header>`;
}

function footerHTML(site, apps) {
  const appLinks = (apps || []).map((a) => `<li><a href="${appHref(a)}">${esc(a.name)}</a></li>`).join("");
  return `<footer class="footer">
  <div class="footer__inner">
    <div class="footer__brand">
      <a class="footer__brand-name" href="${sitePath("/")}">${esc(site.name || site.title)}</a>
      <p>${esc(site.tagline || "")}</p>
    </div>
    ${appLinks ? `<div class="footer__col"><h3>Apps</h3><ul>${appLinks}</ul></div>` : ""}
    <div class="footer__col"><h3>Site</h3><ul>
      <li><a href="${sitePath("/")}">All apps</a></li>
      <li><a href="${sitePath("/downloads/")}">Downloads</a></li>
      <li><a href="https://github.com/Danny2110">GitHub</a></li>
    </ul></div>
  </div>
  <div class="footer__legal">${esc(site.footer?.note || "")}</div>
</footer>`;
}

function pillHTML(app) {
  const bits = [];
  if (app.version) bits.push(`<span class="pill">v${esc(app.version)}</span>`);
  if (app.status === "beta") bits.push(`<span class="pill">Beta</span>`);
  if (app.category) bits.push(`<span class="pill">${esc(app.category)}</span>`);
  return bits.join("");
}

function downloadButtonHTML(app) {
  const d = downloadInfo(app);
  if (d.kind === "file") {
    return `<a class="btn btn-primary" href="${esc(sitePath(d.path))}" download>${esc(d.label)}${d.size ? ` · ${esc(d.size)}` : ""}</a>
      ${d.note ? `<p class="btn-note">${esc(d.note)}</p>` : `<p class="btn-note">Unsigned build: right-click → Open on first launch.</p>`}`;
  }
  if (d.kind === "link") {
    return `<a class="btn btn-primary" href="${esc(d.url)}">${esc(d.label)}</a>${d.note ? `<p class="btn-note">${esc(d.note)}</p>` : ""}`;
  }
  return `<span class="btn btn-disabled" aria-disabled="true">${esc(d.label)}</span>${d.note ? `<p class="btn-note">${esc(d.note)}</p>` : ""}`;
}

// ---------------- hub ----------------
function appCardHTML(app, i) {
  const icon = assetURL(app.icon);
  const iconHTML = icon
    ? `<img class="app-card__icon" src="${esc(icon)}" alt="" width="64" height="64" loading="lazy">`
    : `<span class="app-card__icon app-card__icon--tile" aria-hidden="true">${esc(app.name.slice(0, 1))}</span>`;
  return `<a class="app-card" style="--i:${i}" data-name="${esc(app.name.toLowerCase())}" data-category="${esc(app.category || "")}" href="${appHref(app)}">
    ${iconHTML}
    <span class="app-card__name">${esc(app.name)}</span>
    <span class="app-card__tag">${esc(app.tagline)}</span>
    <span class="app-card__link">Learn more <span aria-hidden="true">›</span></span>
  </a>`;
}

function featuredTileHTML(app) {
  if (!app) return "";
  const icon = assetURL(app.icon);
  const d = downloadInfo(app);
  const cta = d.kind === "file"
    ? `<a class="btn btn-primary" href="${appHref(app)}">Learn more</a><a class="btn btn-secondary btn-secondary--dark" href="${esc(sitePath(d.path))}" download>Download${d.size ? ` · ${esc(d.size)}` : ""}</a>`
    : d.kind === "link"
      ? `<a class="btn btn-primary" href="${appHref(app)}">Learn more</a><a class="btn btn-secondary btn-secondary--dark" href="${esc(d.url)}">Download</a>`
      : `<a class="btn btn-primary" href="${appHref(app)}">Learn more</a>`;
  return `<section class="hub-featured" aria-label="Featured app">
  <div class="hub-featured__inner">
    ${icon ? `<img class="hub-featured__icon" src="${esc(icon)}" alt="" width="128" height="128">` : ""}
    <p class="hub-featured__eyebrow">Featured</p>
    <h2 class="hub-featured__title">${esc(app.name)}</h2>
    <p class="hub-featured__lead">${esc(app.tagline)}</p>
    <div class="hub-featured__actions">${cta}</div>
  </div>
</section>`;
}

function hubHTML(site, apps) {
  const featured = apps.find((a) => a.featured);
  const rest = apps.filter((a) => !a.featured);
  return `${headHTML({ title: `${site.name || site.title} — Apps`, description: site.description || site.tagline || "", css: ["/styles/base.css", "/styles/hub.css"] })}
<body class="hub-page">
${globalNavHTML(site)}
<main class="hub-main">
  <section class="hub-hero">
    <h1 class="hub-hero__title">${esc(site.hub?.heading || "Mac apps, made one at a time.")}</h1>
    <p class="hub-hero__lead">${esc(site.hub?.intro || site.tagline || "")}</p>
  </section>
  ${featuredTileHTML(featured)}
  <section class="hub-grid" id="grid" aria-label="All apps">
    ${rest.map((a, i) => appCardHTML(a, i)).join("\n    ")}
  </section>
</main>
${footerHTML(site, apps)}
</body>
</html>
`;
}

// ---------------- app page ----------------
function appPageHTML(site, app, apps) {
  const dl = downloadInfo(app);
  const icon = assetURL(app.icon);
  const hero = assetURL(app.hero);
  const shots = Array.isArray(app.screenshots) ? app.screenshots : [];
  const features = Array.isArray(app.features) ? app.features : [];
  const desc = Array.isArray(app.description) ? app.description : [];
  const reqs = Array.isArray(app.requirements) ? app.requirements : [];
  const links = Array.isArray(app.links) ? app.links : [];

  const about = desc.length
    ? `<section class="tile tile--parchment app-about" id="about">
      <div class="tile__inner tile__inner--narrow">
        <h2 class="tile__title tile__title--center">Overview</h2>
        <div class="prose">${desc.map((p) => `<p>${esc(p)}</p>`).join("")}</div>
      </div>
    </section>`
    : "";
  const featureHTML = features.length
    ? `<section class="tile tile--light" id="features">
      <div class="tile__inner">
        <h2 class="tile__title">What it does</h2>
        <div class="feature-grid">${features.map((f) => `<div class="feature"><h3>${esc(f.title)}</h3><p>${esc(f.body)}</p></div>`).join("")}</div>
      </div>
    </section>`
    : "";
  const gallery = shots.length
    ? `<section class="tile tile--dark" id="screens">
      <div class="tile__inner tile__inner--wide">
        <h2 class="tile__title tile__title--center">Screens</h2>
        <div class="shot-grid">${shots.map((s) => `<figure class="shot"><img src="${esc(assetURL(s.src))}" alt="${esc(s.alt || app.name)}" loading="lazy"></figure>`).join("")}</div>
      </div>
    </section>`
    : "";
  const details = `<section class="tile tile--parchment" id="details">
      <div class="tile__inner tile__inner--narrow">
        <h2 class="tile__title">Details</h2>
        <dl class="detail-list">
          <div><dt>Version</dt><dd>${esc(app.version || "—")}${app.status === "beta" ? " (Beta)" : ""}</dd></div>
          ${reqs.length ? `<div><dt>Runs on</dt><dd>${reqs.map(esc).join("<br>")}</dd></div>` : ""}
          ${dl.kind === "file" ? `<div><dt>Download</dt><dd><a href="${esc(sitePath(dl.path))}">${esc(dl.path.split("/").pop())}</a>${dl.size ? ` · ${esc(dl.size)}` : ""}</dd></div>` : dl.kind === "link" && dl.url ? `<div><dt>Download</dt><dd><a href="${esc(dl.url)}">${esc(dl.label)}</a></dd></div>` : ""}
          ${app.category ? `<div><dt>Category</dt><dd>${esc(app.category)}</dd></div>` : ""}
          ${links.length ? `<div><dt>Links</dt><dd>${links.map((l) => `<a href="${esc(l.url)}">${esc(l.label)}</a>`).join(" · ")}</dd></div>` : ""}
        </dl>
      </div>
    </section>`;

  return `${headHTML({ title: `${app.name} — ${app.tagline}`, description: desc[0] || app.tagline, css: ["/styles/base.css", "/styles/app.css"] })}
<body class="app-page" data-app="${esc(app.slug)}">
${globalNavHTML(site)}
${subNavHTML(app)}
<main class="app-main">
  <section class="tile tile--light app-hero">
    <div class="app-hero__inner">
      <div class="app-hero__icon">${icon ? `<img src="${esc(icon)}" alt="${esc(app.name)} app icon" width="128" height="128">` : `<span class="app-hero__letter">${esc(app.name.slice(0, 1))}</span>`}</div>
      <h1 class="app-hero__title">${esc(app.name)}</h1>
      <p class="app-hero__lead">${esc(app.tagline)}</p>
      <div class="app-hero__meta">${pillHTML(app)}</div>
      <div class="app-hero__actions">${downloadButtonHTML(app)}</div>
      ${hero && !shots.length ? `<div class="app-hero__shot"><img src="${esc(hero)}" alt="${esc(app.name)} screenshot" loading="eager"></div>` : ""}
    </div>
  </section>
  ${about}
  ${featureHTML}
  ${gallery}
  ${details}
</main>
${footerHTML(site, apps)}
</body>
</html>
`;
}

// ---------------- downloads index ----------------
function downloadsHTML(site, apps) {
  const withFiles = apps.filter((a) => a.download?.kind === "file" && a.download?.path);
  const rows = withFiles.map((a) => {
    let size = null;
    try { size = humanBytes(statSync(path.join(ROOT, "public", a.download.path.replace(/^\//, ""))).size); } catch {}
    const exists = existsSync(path.join(ROOT, "public", a.download.path.replace(/^\//, "")));
    const file = exists
      ? `<a href="${esc(sitePath(a.download.path))}" download>${esc(a.download.path.split("/").pop())}</a>`
      : `<span class="muted">${esc(a.download.path.split("/").pop())} (soon)</span>`;
    return `<tr><td><a href="${sitePath(`/${esc(a.slug)}/`)}">${esc(a.name)}</a></td><td>v${esc(a.version || "—")}</td><td>${file}</td><td>${esc(size || "—")}</td></tr>`;
  }).join("\n      ");
  return `${headHTML({ title: `Downloads — ${site.title}`, description: `Every downloadable build for ${site.name}.`, css: ["/styles/base.css", "/styles/hub.css"] })}
<body class="hub-page dl-page">
${globalNavHTML(site)}
<main class="dl-main">
  <section class="hub-hero hub-hero--compact">
    <h1 class="hub-hero__title hub-hero__title--lg">Downloads</h1>
    <p class="hub-hero__lead">Every build in one place. Unsigned developer builds: right-click → Open on first launch.</p>
  </section>
  <div class="dl-wrap">
    <table class="dl-table">
      <thead><tr><th>App</th><th>Version</th><th>File</th><th>Size</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>
</main>
${footerHTML(site, apps)}
</body>
</html>
`;
}

// ---------------- build ----------------
async function readJSON(p) { return JSON.parse(await readFile(p, "utf8")); }

async function main() {
  if (!existsSync(SITE_PATH)) { console.error(`site.json not found: ${SITE_PATH}`); process.exit(1); }
  const site = await readJSON(SITE_PATH);

  let files = [];
  try { files = (await readdir(DATA_DIR)).filter((f) => f.endsWith(".json")).sort(); }
  catch { fail(`data dir missing: ${DATA_DIR}`); }
  if (!files.length) console.warn(`warning: no app JSON files in ${DATA_DIR}`);

  const apps = [];
  for (const f of files) {
    try {
      const a = await readJSON(path.join(DATA_DIR, f));
      if (validateApp(a, f)) apps.push(normApp(a));
    } catch (e) { fail(`${f}: ${e.message}`); }
  }
  apps.sort((a, b) => (a.order ?? 999) - (b.order ?? 999) || a.name.localeCompare(b.name));

  const seen = new Set();
  for (const a of apps) {
    if (seen.has(a.slug)) fail(`duplicate slug: ${a.slug}`);
    seen.add(a.slug);
  }

  await rm(OUT_DIR, { recursive: true, force: true });
  await mkdir(OUT_DIR, { recursive: true });

  const copies = [
    [ASSETS_SRC, path.join(OUT_DIR, "assets")],
    [path.join(ROOT, "src/styles"), path.join(OUT_DIR, "styles")],
    [path.join(ROOT, "src/scripts"), path.join(OUT_DIR, "scripts")],
    [path.join(ROOT, "public"), OUT_DIR],
  ];
  for (const [from, to] of copies) {
    if (existsSync(from)) await cp(from, to, { recursive: true });
  }

  await writeFile(path.join(OUT_DIR, "index.html"), hubHTML(site, apps));
  for (const a of apps) {
    const dir = path.join(OUT_DIR, a.slug);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "index.html"), appPageHTML(site, a, apps));
  }
  await mkdir(path.join(OUT_DIR, "downloads"), { recursive: true });
  await writeFile(path.join(OUT_DIR, "downloads", "index.html"), downloadsHTML(site, apps));
  await writeFile(path.join(OUT_DIR, "404.html"),
    `${headHTML({ title: `Not found — ${site.title}`, description: "This page does not exist.", css: ["/styles/base.css", "/styles/hub.css"] })}
<body class="hub-page">
${globalNavHTML(site)}
<main class="notfound"><h1>Lost?</h1><p>That page is not here. <a href="${sitePath("/")}">Back to the apps ›</a></p></main>
</body>
</html>`);

  for (const a of apps) {
    const imgs = [a.icon, a.hero, ...(a.screenshots || []).map((s) => s.src)]
      .filter(Boolean).filter((r) => !/^https?:\/\//.test(r));
    for (const rel of imgs) {
      if (!checkAsset(rel)) fail(`${a.slug}: missing asset ${path.relative(ROOT, ASSETS_SRC)}/${rel}`);
    }
    if (a.download?.kind === "file" && a.download?.path) {
      const abs = path.join(ROOT, "public", a.download.path.replace(/^\//, ""));
      if (!existsSync(abs)) console.warn(`warning: ${a.slug}: download missing ${a.download.path} (page will show "not uploaded yet")`);
    }
  }

  if (errors.length) {
    console.error(`build failed with ${errors.length} error(s):`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log(`built ${apps.length} app page(s) + hub + downloads -> ${path.relative(ROOT, OUT_DIR) || OUT_DIR}`);
}

await main();
