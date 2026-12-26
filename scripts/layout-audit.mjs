import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { URL } from "node:url";
import { chromium } from "playwright-core";
import { DIST_DIR, OUT_DIR, findChromeExecutable, startStaticServer, inspectViewGeometry } from "./layout-audit-helpers.mjs";

async function runAudit() {
  if (!existsSync(join(DIST_DIR, "index.html"))) {
    throw new Error("未找到 out/renderer/index.html，请先运行 pnpm build");
  }
  mkdirSync(OUT_DIR, { recursive: true });

  const { server, url } = await startStaticServer(DIST_DIR);
  const executablePath = findChromeExecutable();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ["--disable-gpu", "--disable-background-networking", "--disable-component-update", "--disable-sync",
      "--disable-default-apps", "--disable-breakpad", "--no-first-run",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--proxy-server=http://127.0.0.1:9", "--proxy-bypass-list=127.0.0.1"],
  });

  const viewports = [
    { width: 1280, height: 800, capture: true, checkUx: true, checkCenterRatio: true },
    { width: 1920, height: 1080, capture: true, checkUx: false, checkCenterRatio: true },
    { width: 900, height: 700, capture: true, checkUx: false, checkCenterRatio: false },
    { width: 390, height: 844, capture: true, checkUx: false, checkCenterRatio: false },
  ];

  const report = [];
  const runtimeErrors = [];
  const uxAssertions = [];
  let perfMetrics = null;

  try {
    for (const vp of viewports.flatMap(v => [{ ...v, light: false }, { ...v, light: true, checkUx: false }])) {
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, serviceWorkers: "block" });
      await context.route("**/*", async route => {
        const request = route.request();
        const target = new URL(request.url());
        if (request.method() === "GET" && (target.origin === new URL(url).origin || ["data:", "blob:"].includes(target.protocol))) {
          return route.continue();
        }
        runtimeErrors.push("Unexpected request outside the static demo");
        await route.abort("blockedbyclient");
      });
      await context.routeWebSocket("**/*", socket => { runtimeErrors.push("Unexpected socket in demo"); return socket.close(); });
      const page = await context.newPage();
      if (vp.checkUx) {
        await page.addInitScript(() => {
          window.__aivoraCls = 0;
          try {
            const obs = new window.PerformanceObserver((list) => {
              for (const entry of list.getEntries()) {
                if (!entry.hadRecentInput) window.__aivoraCls += entry.value;
              }
            });
            obs.observe({ type: "layout-shift", buffered: true });
          } catch {
            // Browser does not support layout-shift observer
          }
        });
      }
      page.on("pageerror", (err) => runtimeErrors.push(`[${vp.width}x${vp.height}] pageerror: ${err.message}`));
      page.on("console", (msg) => {
        if (msg.type() === "error") {
          runtimeErrors.push(`[${vp.width}x${vp.height}] console.error: ${msg.text()}`);
        }
      });

      await page.goto(url + "?demo=1", { waitUntil: "networkidle" });
      await page.getByTestId("home-help").waitFor();
      if (vp.light) await page.getByTestId("toggle-theme-mode").click();

      const checkAndSnap = async (name) => {
        await page.waitForTimeout(260);
        const res = await inspectViewGeometry(page, name, { checkCenterRatio: vp.checkCenterRatio });
        if (res.theme !== (vp.light || name.endsWith("-light") ? "light" : "dark")) runtimeErrors.push("Theme mismatch in " + name);
        if (name === "editor" || name === "editor-light") {
          const frame = await page.getByTestId("editor-preview-canvas").boundingBox();
          if (!frame || frame.width < 240 || frame.height < 132 || Math.abs(frame.width / frame.height - 16 / 9) > 0.04) {
            runtimeErrors.push("Demo preview does not fit at " + res.viewport + ": " + JSON.stringify(frame));
          }
        }
        report.push(res);
        if (vp.capture) await page.screenshot({ path: join(OUT_DIR, `${name}-${res.theme}-${vp.width}x${vp.height}.png`) });
        // A pointer-transparent overlay can hide labels while still passing click tests.
        res.demoNoticeFits = await page.evaluate(() => {
          const bar = document.querySelector('[data-testid="studio-statusbar"]');
          const el = bar?.querySelector('[data-testid="demo-loss-notice"]');
          if (!el?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || bar.textContent.includes("已自动保存") ||
              !el.innerText.includes("浏览器演示") || !el.innerText.includes("关闭后修改会丢失")) return false;
          const n = el.getBoundingClientRect(), b = bar.getBoundingClientRect();
          return n.width > 0 && n.height > 0 && n.left >= 0 && n.right <= window.innerWidth &&
            n.top >= b.top && n.bottom <= b.bottom && n.top >= document.querySelector("main").getBoundingClientRect().bottom &&
            el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight &&
            [...bar.querySelectorAll("button")].every(btn => {
              const r = btn.getBoundingClientRect();
              return r.left >= n.right || r.right <= n.left || r.bottom <= n.top || r.top >= n.bottom;
            });
        });
        if (!res.demoNoticeFits) res.issues.push({ kind: "demo-loss-notice", detail: "Missing, misleading, clipped or overlapping controls" });
        const actions = name === "script" ? ["open-screenwriter-outline"] :
          name.startsWith("storyboard") ? ["btn-generate-image", "btn-generate-video"] : [];
        res.demoActionHits = {};
        for (const id of actions) {
          const button = page.getByTestId(id);
          await button.scrollIntoViewIfNeeded();
          await button.click({ trial: true });
          res.demoActionHits[id] = await button.evaluate(el => {
            const r = el.getBoundingClientRect(), x = r.left + r.width / 2;
            return r.bottom <= document.querySelector('[data-testid="demo-loss-notice"]').getBoundingClientRect().top &&
              [r.top + r.height / 2, r.bottom - 4].every(y => el.contains(document.elementFromPoint(x, y)));
          });
          if (!res.demoActionHits[id]) res.issues.push({ kind: "demo-action-obstructed", detail: id });
        }
      };

      await checkAndSnap("home");
      await page.getByTestId("home-help").click();
      await page.getByTestId("home-open-demo").waitFor();
      await checkAndSnap("help-modal");
      await page.getByTestId("home-open-demo").click();
      await page.getByTestId("stage-tab-script").waitFor();

      // Hands-on UX & Motion verification on primary desktop viewport
      if (vp.checkUx) {
        // 1. Safe project delete: 1 click MUST open confirmation modal, NOT delete immediately
        await page.getByTestId("nav-home").click();
        const card = page.locator('[data-testid^="project-card-"]');
        await card.waitFor();
        const projectId = (await card.getAttribute("data-testid")).slice("project-card-".length);
        if (!projectId) throw new Error("Missing practice copy ID");
        await page.getByTestId("delete-project-" + projectId).click();
        await page.waitForSelector('[data-testid="delete-project-confirm-modal"]');
        await page.keyboard.press("Escape");
        await page.waitForTimeout(240);
        const cardStillExists = await page.getByTestId("project-card-" + projectId).count();
        if (cardStillExists !== 1) runtimeErrors.push("Project card disappeared after cancelling delete!");
        uxAssertions.push("safe-delete-project-and-esc-dismiss:ok");
        await page.getByTestId("project-card-" + projectId).click();
      }

      // The practice copy is new for each isolated demo session.
      await page.waitForSelector('[data-testid="stage-tab-script"]');
      await checkAndSnap("script");

      if (vp.checkUx) {
        // 2. Statusbar has zero developer SQLite jargon
        const statusText = await page.locator('[data-testid="studio-statusbar"]').textContent();
        if (statusText?.includes("SQLite") || statusText?.includes("browser-preview")) {
          runtimeErrors.push(`Developer jargon leaked into statusbar: ${statusText}`);
        }
        uxAssertions.push("clean-statusbar-copy:ok");

        // The demo has no account. The local option uses the same proposal UI.
        if (!await page.getByTestId("run-director-split").isDisabled()) {
          runtimeErrors.push("Online director became available without a configured assistant");
        }
        await page.getByTestId("run-offline-director-split").click();
        await page.waitForSelector('[data-testid="director-proposal-modal"]');
        await checkAndSnap("director-proposal");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(240);
      }

      await page.click('[data-testid="stage-tab-cast"]');
      await page.waitForSelector('[data-testid="cast-inspector"]');
      await checkAndSnap("cast");

      if (vp.checkUx) {
        // 3. Cast card displays plain Chinese voice label + CSS @layer components allows selected accent border
        const castText = await page.locator("main").textContent();
        if (castText?.includes("zh_female_warm")) {
          runtimeErrors.push("Raw voice ID zh_female_warm leaked in CastStage");
        }
        const selectedBorderColor = await page.evaluate(() => {
          const card = document.querySelector("article.aivora-card");
          return card ? getComputedStyle(card).borderTopColor : "";
        });
        if (selectedBorderColor !== "rgb(59, 130, 246)") {
          runtimeErrors.push(`Selected cast card border overridden by CSS cascade: ${selectedBorderColor}`);
        }
        // Check SlidingSegmentedControl pill alignment precision (< 0.5px)
        const pillDelta = await page.evaluate(() => {
          const tablist = document.querySelector('[role="tablist"]');
          const pill = tablist?.querySelector('span[aria-hidden="true"]');
          const active = tablist?.querySelector('[aria-selected="true"]');
          if (!pill || !active) return 99;
          return Math.abs(pill.getBoundingClientRect().left - active.getBoundingClientRect().left);
        });
        if (pillDelta > 0.6) {
          runtimeErrors.push(`SlidingSegmentedControl pill misaligned by ${pillDelta.toFixed(2)}px`);
        }
        uxAssertions.push("plain-chinese-voice-labels-cascade-and-pill-align:ok");
      }

      await page.click('[data-testid="stage-tab-storyboard"]');
      await page.waitForSelector('[data-testid="shot-prompt-input"]');
      await checkAndSnap("storyboard");

      if (vp.checkUx) {
        // 4a. StageContainer must NOT flip animation class or flicker when typing in shot-prompt-input
        const classBeforeEdit = await page.evaluate(
          () => document.querySelector("main .aivora-stage-forward, main .aivora-stage-backward, main .aivora-stage-neutral")?.className || "",
        );
        await page.locator('[data-testid="shot-prompt-input"]').focus();
        await page.keyboard.type(" ");
        await page.keyboard.press("Backspace");
        const classAfterEdit = await page.evaluate(
          () => document.querySelector("main .aivora-stage-forward, main .aivora-stage-backward, main .aivora-stage-neutral")?.className || "",
        );
        if (!classBeforeEdit.includes("aivora-stage-forward") || classBeforeEdit !== classAfterEdit) {
          runtimeErrors.push(`StageContainer flickered on edit: "${classBeforeEdit}" -> "${classAfterEdit}"`);
        }

        // 4b. Collapsed CollapsibleRegion inner element must be inert
        const collapsedInert = await page.evaluate(() => {
          const closed = document.querySelector('.aivora-collapsible[data-open="false"] > .aivora-collapsible-inner');
          return closed ? Boolean(closed.inert) : true;
        });
        if (!collapsedInert) {
          runtimeErrors.push("Collapsed CollapsibleRegion inner container is not inert!");
        }

        // 4c. Safe inline shot delete + switching shot resets armed state
        const shotsBefore = await page.locator('[data-testid^="shot-item-"]').count();
        await page.click('[data-testid="delete-shot-btn"]');
        await page.waitForSelector('[data-testid="delete-shot-btn-confirm"]');
        const shotsAfterFirstClick = await page.locator('[data-testid^="shot-item-"]').count();
        if (shotsAfterFirstClick !== shotsBefore) runtimeErrors.push("Shot deleted on single click without confirmation!");
        await page.locator('[data-testid^="shot-item-"]').nth(1).click();
        await page.waitForTimeout(80);
        const stillArmedAfterSwitch = await page.locator('[data-testid="delete-shot-btn-confirm"]').count();
        if (stillArmedAfterSwitch !== 0) {
          runtimeErrors.push("Armed shot delete confirmation stayed armed after switching shots!");
        }
        await page.locator('[data-testid^="shot-item-"]').nth(0).click();
        uxAssertions.push("stage-no-flicker-inert-and-shot-switch-disarm:ok");

        // 5. v2.0 layout boundary: topbar has NO competing permanent Export button (Editor owns single-episode Export)
        const topbarExportCount = await page.locator('[data-testid="studio-topbar"] [data-testid="open-export-modal"]').count();
        if (topbarExportCount !== 0) runtimeErrors.push("Topbar still has competing Export button!");
        uxAssertions.push("clean-topbar-no-competing-export:ok");

        // 5b. ConfirmJobModal must NOT collapse to tiny empty box mid-exit animation
        await page.click('[data-testid="btn-generate-video"]');
        await page.waitForSelector('[data-testid="confirm-job-modal"]');
        await checkAndSnap("confirm-job");
        await page.getByRole("button", { name: "取消" }).click();
        await page.waitForTimeout(60);
        const midExitHeight = await page.evaluate(() => {
          const dlg = document.querySelector('[data-testid="confirm-job-modal"]');
          return dlg ? dlg.getBoundingClientRect().height : 0;
        });
        if (midExitHeight < 200) {
          runtimeErrors.push(`ConfirmJobModal collapsed mid-exit to ${Math.round(midExitHeight)}px`);
        }
        await page.waitForTimeout(220);

        await page.click('[data-testid="btn-storyboard-view-grid"]');
        await page.waitForTimeout(160);
        await page.click('[data-testid="btn-storyboard-view-detail"]');
        await page.waitForTimeout(160);

        await page.click('[data-testid="take-card-1"]');
        await page.waitForTimeout(150);
      }

      await page.click('[data-testid="stage-tab-editor"]');
      await page.waitForSelector('[data-testid="export-readiness-card"]');
      if (vp.checkUx) {
        const previewHeading = await page.locator("main section").first().textContent();
        if (!previewHeading?.includes("版本 1")) {
          runtimeErrors.push(`[${vp.width}x${vp.height}] Editor did not reflect switched take 版本 1: ${previewHeading}`);
        }
        // 5c. Editor 4-tab inspector decluttering: persistent readiness strip + all 4 tabs switch cleanly
        for (const tabId of ["subtitle", "audio", "export", "video"]) {
          await page.click(`[data-testid="editor-inspector-tab-${tabId}"]`);
          await page.waitForTimeout(100);
          const readinessStillVisible = await page.locator('[data-testid="export-readiness-card"]').isVisible();
          const exportBtnStillVisible = await page.locator('[data-testid="open-export-modal"]').isVisible();
          if (!readinessStillVisible || !exportBtnStillVisible) {
            runtimeErrors.push(`Editor persistent readiness header disappeared on tab "${tabId}"`);
          }
          if (tabId === "export") {
            const deliveryPanelCount = await page.locator('[data-testid="editor-inspector-delivery-panel"]').count();
            if (deliveryPanelCount !== 1) {
              runtimeErrors.push("Editor delivery tab failed to render editor-inspector-delivery-panel");
            }
          }
        }
        if ((await page.locator('[data-testid="btn-view-readiness-issues"]').count()) > 0) {
          await page.click('[data-testid="btn-view-readiness-issues"]');
          await page.waitForTimeout(100);
          const jumpedToDelivery = await page.locator('[data-testid="editor-inspector-delivery-panel"]').count();
          if (jumpedToDelivery !== 1) {
            runtimeErrors.push("Clicking btn-view-readiness-issues did not switch Editor inspector to 交付 tab");
          }
          await page.click('[data-testid="editor-inspector-tab-video"]');
          await page.waitForTimeout(100);
        }
        uxAssertions.push("editor-4tab-inspector-and-persistent-readiness:ok");

        // 6a. Space behind open ExportModal must NOT start background playback
        const timeBeforeModalSpace = await page.locator('[data-testid="editor-timecode"]').textContent();
        await page.click('[data-testid="open-export-modal"]');
        await page.waitForSelector('[data-testid="export-modal"]');
        await page.keyboard.press("Space");
        await page.waitForTimeout(250);
        await page.keyboard.press("Escape");
        await page.waitForTimeout(240);
        const timeAfterModalSpace = await page.locator('[data-testid="editor-timecode"]').textContent();
        if (timeAfterModalSpace !== timeBeforeModalSpace) {
          runtimeErrors.push(`Space key leaked behind ExportModal (${timeBeforeModalSpace} -> ${timeAfterModalSpace})`);
        }

        // 6b. Verify GPU playhead transform + live playback timecode advancement + direct scrubbing + rAF pacing
        const beforeTime = await page.locator('[data-testid="editor-timecode"]').textContent();
        await page.click('[data-testid="editor-play-toggle"]');
        const rafResult = await page.evaluate(
          () =>
            new Promise((resolveRaf) => {
              const deltas = [];
              let prev = window.performance.now();
              const start = prev;
              function step(now) {
                deltas.push(now - prev);
                prev = now;
                if (now - start < 700) {
                  window.requestAnimationFrame(step);
                } else {
                  const avgMs = deltas.reduce((s, d) => s + d, 0) / Math.max(1, deltas.length);
                  const maxMs = Math.max(...deltas);
                  resolveRaf({
                    frames: deltas.length,
                    avgFrameMs: Number(avgMs.toFixed(2)),
                    maxFrameMs: Number(maxMs.toFixed(2)),
                    approxFps: Number((1000 / Math.max(1, avgMs)).toFixed(1)),
                  });
                }
              }
              window.requestAnimationFrame(step);
            }),
        );
        const afterTime = await page.locator('[data-testid="editor-timecode"]').textContent();
        const playheadTransform = await page.locator('[data-testid="timeline-playhead"]').evaluate((el) => getComputedStyle(el).transform);
        await page.click('[data-testid="editor-play-toggle"]');
        if (!afterTime || afterTime === beforeTime || afterTime.startsWith("00:00.0")) {
          runtimeErrors.push(`[${vp.width}x${vp.height}] Editor playback timecode did not advance (${beforeTime} -> ${afterTime})`);
        }
        if (!playheadTransform || playheadTransform === "none") {
          runtimeErrors.push("Timeline playhead is not using GPU transform!");
        }
        // Test direct timeline ruler click (glide) + keyboard ArrowRight seek (instant)
        const rulerBox = await page.locator('[data-testid="timeline-timecode-ruler"]').boundingBox();
        if (rulerBox) {
          await page.mouse.click(rulerBox.x + 180, rulerBox.y + rulerBox.height / 2);
          await page.waitForTimeout(80);
          const clickMotion = await page.locator('[data-testid="timeline-playhead"]').getAttribute("data-motion");
          const scrubbedTime = await page.locator('[data-testid="editor-timecode"]').textContent();
          if (!scrubbedTime) runtimeErrors.push("Timeline scrubbing failed to update timecode");
          if (clickMotion !== "glide") {
            runtimeErrors.push(`Expected click playhead data-motion="glide", got ${clickMotion}`);
          }
          await page.keyboard.press("ArrowRight");
          await page.waitForTimeout(60);
          const keyMotion = await page.locator('[data-testid="timeline-playhead"]').getAttribute("data-motion");
          const keyTime = await page.locator('[data-testid="editor-timecode"]').textContent();
          if (keyMotion !== "instant" || keyTime === scrubbedTime) {
            runtimeErrors.push(`Keyboard ArrowRight seek failed (motion=${keyMotion}, ${scrubbedTime} -> ${keyTime})`);
          }
        }
        const clsValue = await page.evaluate(() => Number((window.__aivoraCls || 0).toFixed(4)));
        perfMetrics = { ...rafResult, cls: clsValue };
        if (clsValue > 0.01) {
          runtimeErrors.push(`Layout shift exceeded threshold: CLS=${clsValue} > 0.01`);
        }
        if (rafResult.frames < 10) {
          runtimeErrors.push(`Playback animation frame rate stalled: only ${rafResult.frames} frames in 700ms`);
        }
        uxAssertions.push("modal-hotkey-guard-gpu-playhead-and-scrubbing:ok");
        uxAssertions.push(`perf-cls-zero-and-raf-smooth:cls=${clsValue},fps=${rafResult.approxFps}`);

        // 6b2. Project menu cleanup two-step confirmation + layered Escape + focus restoration
        await page.click('[data-testid="open-project-menu"]');
        await page.waitForSelector('[data-testid="clean-assets-trigger"]');
        await page.click('[data-testid="clean-assets-trigger"]');
        await page.waitForSelector('[data-testid="confirm-clean-assets-box"]');
        await page.keyboard.press("Escape");
        await page.waitForTimeout(80);
        const confirmStillShown = await page.locator('[data-testid="confirm-clean-assets-box"]').count();
        const triggerRestored = await page.locator('[data-testid="clean-assets-trigger"]').count();
        if (confirmStillShown !== 0 || triggerRestored !== 1) {
          runtimeErrors.push(`Escape on cleanup confirmation failed to disarm cleanly (confirm=${confirmStillShown}, trigger=${triggerRestored})`);
        }
        await page.keyboard.press("Escape");
        await page.waitForTimeout(240);
        const focusedTestId = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") || "");
        if (focusedTestId !== "open-project-menu") {
          runtimeErrors.push(`Closing project menu via Escape did not restore focus to trigger (focused=${focusedTestId})`);
        }
        uxAssertions.push("cleanup-confirm-layered-escape-and-focus-restore:ok");
      }
      await checkAndSnap("editor");

      await page.click('[data-testid="stage-tab-delivery"]');
      await page.waitForSelector('[data-testid="delivery-stage"]');
      await checkAndSnap("delivery");
      await page.click('[data-testid="stage-tab-editor"]');
      await page.waitForSelector('[data-testid="export-readiness-card"]');

      await page.click('[data-testid="open-model-center"]');
      await page.waitForSelector('[data-testid="model-center-modal"]');
      await checkAndSnap("model-center");
      if (vp.checkUx) {
        // 6c. Escape on armed ConfirmInlineAction inside ModalShell must disarm WITHOUT closing modal
        await page.getByTestId("model-advanced-toggle").click();
        await page.fill('[data-testid="provider-key-input"]', "test-key-audit-only");
        await page.click('[data-testid="provider-save-btn"]');
        await page.waitForSelector('button[title="删除该配置"]');
        await page.click('button[title="删除该配置"]');
        await page.waitForTimeout(80);
        await page.keyboard.press("Escape");
        await page.waitForTimeout(240);
        const modalStillOpen = await page.locator('[data-testid="model-center-modal"]').count();
        const delBtnBack = await page.locator('button[title="删除该配置"]').count();
        if (modalStillOpen !== 1 || delBtnBack < 1) {
          runtimeErrors.push(`Escape on armed ConfirmInlineAction closed parent ModelCenterModal (modal=${modalStillOpen}, delBtn=${delBtnBack})`);
        }
        // Pressing Escape once more closes ModalShell and returns focus to open-model-center button
        await page.keyboard.press("Escape");
        await page.waitForTimeout(260);
        const modalClosed = await page.locator('[data-testid="model-center-modal"]').count();
        const restoredFocus = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") || "");
        if (modalClosed !== 0 || restoredFocus !== "open-model-center") {
          runtimeErrors.push(`Escape on ModelCenterModal failed close/focus restore (closed=${modalClosed}, focus=${restoredFocus})`);
        }
        uxAssertions.push("modal-escape-stack-preserves-parent:ok");
      } else {
        await page.click('[data-testid="close-model-center"]');
        await page.waitForTimeout(240);
      }

      // 7. Switch to Light Mode & verify zero layout issues in light theme too!
      if (vp.checkUx) {
        await page.click('[data-testid="toggle-theme-mode"]');
        await page.waitForTimeout(240);
        const activeTheme = await page.evaluate(() => document.documentElement.dataset.theme);
        if (activeTheme !== "light") {
          runtimeErrors.push(`Expected light theme after toggle, got ${activeTheme}`);
        }
        await checkAndSnap("editor-light");
        await page.click('[data-testid="stage-tab-storyboard"]');
        await checkAndSnap("storyboard-light");
        // Verify prefers-reduced-motion media emulation works with zero errors
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.click('[data-testid="stage-tab-script"]');
        await page.waitForTimeout(100);
        const reducedAnimDur = await page.evaluate(() => {
          const btn = document.querySelector(".btn-primary");
          return btn ? getComputedStyle(btn).transitionDuration : "";
        });
        const firstDurSec = Number.parseFloat(reducedAnimDur.split(",")[0]?.trim() || "NaN");
        if (!Number.isFinite(firstDurSec) || firstDurSec > 0.001) {
          runtimeErrors.push(`Reduced motion did not collapse transitions: ${reducedAnimDur}`);
        }
        uxAssertions.push("light-mode-and-reduced-motion:ok");
      }

      await context.close();
    }
  } finally {
    await browser.close();
    server.close();
  }

  const allIssues = report.flatMap((r) =>
    r.issues.map((i) => `[${r.viewport}/${r.theme}/${r.view}] ${i.kind}: ${i.detail}`),
  );

  console.log(
    JSON.stringify(
      { ok: allIssues.length === 0 && runtimeErrors.length === 0, perfMetrics, uxAssertions, report, runtimeErrors },
      null,
      2,
    ),
  );

  if (runtimeErrors.length > 0 || allIssues.length > 0) {
    console.error("Layout audit failed:", { allIssues, runtimeErrors });
    process.exitCode = 1;
  }
}

runAudit().catch((err) => {
  console.error(err);
  process.exit(1);
});
