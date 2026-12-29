import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";


const DIST_DIR = resolve("out/renderer");
const OUT_DIR = resolve(process.env.LAYOUT_AUDIT_OUT_DIR || "artifacts/layout-audit");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
  ".json": "application/json",
};

function findChromeExecutable() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function startStaticServer(rootDir) {
  return new Promise((resolveServer, rejectServer) => {
    const server = createServer((req, res) => {
      const cleanUrl = (req.url || "/").split("?")[0] || "/";
      const rel = normalize(cleanUrl === "/" ? "index.html" : cleanUrl.replace(/^\/+/, ""));
      let filePath = join(rootDir, rel);
      if (!filePath.startsWith(rootDir) || !existsSync(filePath) || statSync(filePath).isDirectory()) {
        filePath = join(rootDir, "index.html");
      }
      const ext = extname(filePath).toLowerCase();
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      res.end(readFileSync(filePath));
    });
    server.on("error", rejectServer);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        rejectServer(new Error("无法绑定本地静态服务器端口"));
        return;
      }
      resolveServer({ server, url: `http://127.0.0.1:${addr.port}/` });
    });
  });
}

async function inspectViewGeometry(page, viewName, options = {}) {
  return page.evaluate(({ name, checkCenterRatio }) => {
    const issues = [];
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    if (document.documentElement.scrollWidth > vw + 1) {
      issues.push({
        kind: "document-horizontal-overflow",
        detail: `scrollWidth=${document.documentElement.scrollWidth} > viewport=${vw}`,
      });
    }

    const topbar = document.querySelector('[data-testid="studio-topbar"]');
    const statusbar = document.querySelector('[data-testid="studio-statusbar"]');
    const topRect = topbar?.getBoundingClientRect();
    const statusRect = statusbar?.getBoundingClientRect();
    if (!topRect || Math.abs(topRect.height - 48) > 1) {
      issues.push({ kind: "topbar-height", detail: `expected 48px, got ${topRect?.height}` });
    }
    if (!statusRect || Math.abs(statusRect.height - 28) > 1) {
      issues.push({ kind: "statusbar-height", detail: `expected 28px, got ${statusRect?.height}` });
    }

    const buttons = [...document.querySelectorAll("button")];
    for (const btn of buttons) {
      const style = getComputedStyle(btn);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") continue;
      const rect = btn.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.right > vw + 2 || rect.left < -2) {
        issues.push({
          kind: "button-offscreen-x",
          detail: `${btn.textContent?.trim() || btn.getAttribute("data-testid") || "button"} (${Math.round(rect.left)}..${Math.round(rect.right)} vs ${vw})`,
        });
      }
      if (btn.scrollWidth > btn.clientWidth + 4 && style.overflowX !== "auto" && style.overflowX !== "scroll") {
        issues.push({
          kind: "button-content-overflow",
          detail: `${btn.textContent?.trim() || "button"} (scrollW=${btn.scrollWidth} > clientW=${btn.clientWidth})`,
        });
      }
    }

    const allEls = [...document.querySelectorAll("*")];
    const scrollables = allEls.filter((el) => {
      if (el.tagName === "TEXTAREA" || el.tagName === "HTML" || el.tagName === "BODY") return false;
      const st = getComputedStyle(el);
      const canScrollY = st.overflowY === "auto" || st.overflowY === "scroll";
      return canScrollY && el.scrollHeight > el.clientHeight + 4;
    });
    for (const inner of scrollables) {
      let p = inner.parentElement;
      while (p) {
        if (scrollables.includes(p)) {
          issues.push({
            kind: "nested-double-scrollbar",
            detail: `${inner.tagName}.${inner.className} inside ${p.tagName}.${p.className}`,
          });
          break;
        }
        p = p.parentElement;
      }
    }

    let centerRatio = null;
    const sections = [...document.querySelectorAll("main section")];
    if (sections.length > 0 && name !== "home" && !name.includes("modal") && !name.includes("proposal") && !name.includes("confirm")) {
      const maxHeight = sections.reduce((acc, el) => Math.max(acc, el.getBoundingClientRect().height), 0);
      if (maxHeight < 180) {
        issues.push({
          kind: "primary-section-crushed",
          detail: `max section height=${Math.round(maxHeight)}px < 180px`,
        });
      }
    }
    if (name === "storyboard" && checkCenterRatio) {
      const maxWidth = sections.reduce((acc, el) => Math.max(acc, el.getBoundingClientRect().width), 0);
      centerRatio = Number((maxWidth / vw).toFixed(3));
      if (centerRatio < 0.55) {
        issues.push({
          kind: "storyboard-center-too-narrow",
          detail: `centerRatio=${centerRatio} < 0.55`,
        });
      }
    }

    return {
      viewport: `${vw}x${vh}`,
      theme: document.documentElement.dataset.theme || "dark",
      view: name,
      topbarHeight: topRect ? Math.round(topRect.height) : null,
      statusbarHeight: statusRect ? Math.round(statusRect.height) : null,
      centerRatio,
      issues,
    };
  }, { name: viewName, checkCenterRatio: options.checkCenterRatio ?? true });
}

export { DIST_DIR, OUT_DIR, findChromeExecutable, startStaticServer, inspectViewGeometry };
