import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, readFile, cp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { _electron as electron } from "playwright-core";

const root = await mkdtemp(join(tmpdir(), "aivora-v4-smoke-"));
const evidence = resolve("artifacts/v4-smoke");
await mkdir(evidence, { recursive: true });
const ffmpeg = process.env.AIVORA_V4_FFMPEG || "ffmpeg";
const ffprobe = process.env.AIVORA_V4_FFPROBE || "ffprobe";
const sources = [];
const colors = ["red", "blue", "green", "yellow"];
const duration = 1.2;

function run(executable, args) {
  const result = spawnSync(executable, args, { encoding: "utf8", windowsHide: true, timeout: 120000 });
  if (result.status !== 0) throw new Error(`${executable}: ${result.error ?? result.stderr ?? result.status}`);
  return result.stdout;
}

try {
  for (const [index, color] of colors.entries()) {
    const path = join(root, `clip-${index + 1}.mp4`);
    // Original, synthetic picture and short non-musical test tone; no provider calls.
    run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
      `color=c=${color}:s=320x180:r=30:d=${duration}`, "-f", "lavfi", "-i",
      `sine=frequency=${400 + index * 100}:sample_rate=48000:duration=${duration}`,
      "-c:v", "libx264", "-threads", "2", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path]);
    sources.push(path);
  }
  const packaged = process.env.AIVORA_V4_PACKAGED_EXECUTABLE;
  const app = await electron.launch({
    ...(packaged ? { executablePath: packaged, args: [] } : { args: [resolve("out-v4/main/index.js")] }),
    env: { ...process.env, AIVORA_V4_USER_DATA: join(root, "isolated-v4"),
      AIVORA_V4_FFMPEG: ffmpeg, AIVORA_V4_FFPROBE: ffprobe },
    timeout: 60000,
  });
  try {
    // Native chooser calls are the only simulated user interaction. The renderer,
    // IPC channel, utility process, DB, decoder, renderer and files are real.
    const output = join(evidence, `phase0-${Date.now()}.mp4`);
    await app.evaluate(({ dialog }, paths) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: paths });
    }, sources);
    await app.evaluate(({ dialog }, path) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
    }, output);
    const page = await app.firstWindow();
    page.setDefaultTimeout(60000);
    await page.getByRole("heading", { name: "从剧本到成片" }).waitFor();
    // Test the actual settings/IPC path before project creation, with no persistent tool changes.
    await page.getByRole("button", { name: "模型设置" }).click();
    await page.getByText("本地媒体工具（外部 FFmpeg）", { exact: true }).click();
    const suffix = process.platform === "win32" ? ".exe" : "";
    await app.evaluate(({ dialog }, paths) => {
      let index = 0;
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths[index++]] });
    }, [join(root, "missing", "ffmpeg" + suffix), join(root, "missing", "ffprobe" + suffix)]);
    await page.getByRole("button", { name: "选择 FFmpeg / FFprobe" }).click();
    const doctor = page.getByTestId("media-doctor");
    await doctor.getByText("未找到本地媒体工具，请安装或选择 FFmpeg 和 FFprobe。", { exact: true }).waitFor();
    await assert.rejects(readFile(join(root, "isolated-v4", "media-tools.v1.json")), { code: "ENOENT" });
    await page.getByRole("button", { name: "检查本地媒体工具" }).click();
    await doctor.getByText("本地媒体工具实测可用（基础编码、探测和所需滤镜）", { exact: true }).waitFor();
    assert.match(await doctor.innerText(), /✓ 自动调整音量（实际响度测量）/);
    await page.getByRole("button", { name: "关闭设置" }).click();
    await app.evaluate(({ dialog }, paths) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: paths });
    }, sources);
    console.log(JSON.stringify({ mediaDoctor: true, missingExecutableRejected: true, invalidPathNotSaved: true, actualLoudnessMeasurement: true }));
    await page.getByRole("textbox", { name: "新工程剧名" }).fill("v4 两场四镜真实验收");
    await page.getByRole("button", { name: "创建两场四镜示范" }).click();
    await page.getByRole("textbox", { name: "剧本原文" }).waitFor();
    await page.getByRole("textbox", { name: "剧本原文" }).fill("场次一：两镜。场次二：两镜。");
    await page.getByRole("button", { name: "保存剧本", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "保存剧本完成" }).waitFor();
    await page.getByRole("navigation", { name: "制作阶段" }).getByRole("button", { name: /角色场景/ }).click();
    await page.getByRole("button", { name: "导入视频", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "导入视频完成" }).waitFor();
    await page.getByRole("navigation", { name: "制作阶段" }).getByRole("button", { name: /分镜/ }).click();
    const selects = page.getByRole("combobox").filter({ has: page.locator('option[value=""]') });
    assert.equal(await selects.count(), 4, "实际界面必须显示四个镜头");
    for (let i = 0; i < 4; i++) {
      await selects.nth(i).selectOption({ label: `clip-${i + 1}.mp4` });
      await page.getByRole("status").filter({ hasText: "采用镜头完成" }).waitFor();
    }
    await page.getByRole("navigation", { name: "制作阶段" }).getByRole("button", { name: /剪辑/ }).click();
    assert.equal(await page.getByTestId("timeline-clips").getByRole("button").count(), 4);
    await page.getByRole("button", { name: "定位预览帧" }).click();
    const decoded = page.getByRole("img", { name: "实际解码预览帧" });
    await decoded.waitFor();
    await page.waitForFunction(() => {
      const image = document.querySelector('img[alt="实际解码预览帧"]');
      return image?.complete && image.naturalWidth > 0;
    });
    const end = page.getByRole("spinbutton", { name: "源终点帧" });
    const original = Number(await end.inputValue());
    assert.equal(original, 36);
    await end.fill(String(original - 6));
    await page.getByRole("button", { name: "应用裁切" }).click();
    await page.getByRole("status").filter({ hasText: "应用裁切完成" }).waitFor();
    await page.getByRole("button", { name: "撤销", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "撤销完成" }).waitFor();
    assert.equal(Number(await end.inputValue()), original);
    await page.getByRole("button", { name: "关闭工程" }).click();
    await page.getByRole("heading", { name: "从剧本到成片" }).waitFor();
    await page.getByRole("button", { name: "重新打开" }).click();
    await page.getByRole("status").filter({ hasText: "恢复工程完成" }).waitFor();
    // Reopening the same project restores the last editing stage. Verify that
    // separately from the persisted script and its four clips.
    const stages = page.getByRole("navigation", { name: "制作阶段" });
    assert.equal(await stages.getByRole("button", { name: /剪辑/ }).getAttribute("aria-current"), "step");
    await stages.getByRole("button", { name: /剧本/ }).click();
    await page.getByRole("textbox", { name: "剧本原文" }).waitFor();
    assert.equal(await page.getByRole("textbox", { name: "剧本原文" }).inputValue(), "场次一：两镜。场次二：两镜。");
    await page.getByRole("navigation", { name: "制作阶段" }).getByRole("button", { name: /剪辑/ }).click();
    assert.equal(await page.getByTestId("timeline-clips").getByRole("button").count(), 4);
    // Render the real proxy and confirm Chromium actually decodes it.
    await page.getByRole("button", { name: "预览整集" }).click();
    await page.getByRole("status").filter({ hasText: "整集预览完成" }).waitFor({ timeout: 120000 });
    await page.waitForFunction(() => {
      const video = document.querySelector('video[aria-label="整集真实视频预览"]');
      return video && video.readyState >= 2 && video.videoWidth > 0 && video.duration > 0;
    });
    await page.screenshot({ path: join(evidence, "v4-editor.png") });
    await page.getByRole("button", { name: "导出 MP4" }).click();
    await page.getByRole("status").filter({ hasText: "MP4 已导出" }).waitFor({ timeout: 120000 });
    const exported = JSON.parse(run(ffprobe, ["-v", "error", "-count_frames", "-show_streams", "-show_format", "-of", "json", output]));
    const video = exported.streams.find(stream => stream.codec_type === "video");
    const audio = exported.streams.find(stream => stream.codec_type === "audio");
    assert.equal(video.width, 1920);
    assert.equal(video.height, 1080);
    assert.equal(Number(video.nb_read_frames), 144, "实际解码帧数必须是四个 36 帧镜头");
    assert.ok(Math.abs(Number(exported.format.duration) - 4 * duration) < 0.08,
      `成片时长错误: ${exported.format.duration}`);
    assert.ok(audio, "原生音轨须保留");
    assert.ok((await readFile(output)).length > 1000);
    console.log(JSON.stringify({ ok: true, output, frames: video.nb_read_frames,
      duration: exported.format.duration, audioCodec: audio.codec_name, screenshot: join(evidence, "v4-editor.png") }));
  } finally {
    await app.close();
  }
  const capture = process.env.AIVORA_V4_SMOKE_PROJECT_CAPTURE;
  if (capture) {
    if (process.env.CI !== "true" || process.env.GITHUB_ACTIONS !== "true") throw new Error("Hosted CI fixture capture only");
    const projects = join(root,"isolated-v4","projects");
    const names = await readdir(projects);
    if (names.length !== 1) throw new Error("Expected one newly created synthetic project");
    await cp(join(projects,names[0]),capture,{recursive:true,force:false,errorOnExist:true});
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
