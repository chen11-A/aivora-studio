// @vitest-environment happy-dom
import * as React from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID, createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createProject, openProject, type ProjectCommand } from "../core";
import { importMedia } from "../media";
import { compileTimeline, type TimelineDocument } from "../timeline";
import { SubtitlePanel } from "./SubtitlePanel";
import type { DesktopRequest, Snapshot, WorkerEvent, WorkerEnvelope, WorkerRequest, WorkerResponse } from "../app/contracts";
const tools = { ffmpegPath: process.env.AIVORA_V4_FFMPEG || "ffmpeg", ffprobePath: process.env.AIVORA_V4_FFPROBE || "ffprobe" };
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const ff = (args: string[]) => { const r = spawnSync(tools.ffmpegPath, ["-nostdin", "-v", "error", "-threads", "1", "-filter_threads", "1", ...args], { maxBuffer: 4 * 1024 * 1024, timeout: 20000 }); if (r.status !== 0)
    throw r.error ?? Error(r.stderr.toString()); return r.stdout; };
async function transport() {
    let receive!: (event: {
        data: WorkerEnvelope;
    }) => void;
    const wait = new Map<string, (r: WorkerEvent) => void>(), save = Object.getOwnPropertyDescriptor(process, "parentPort");
    Object.defineProperty(process, "parentPort", { configurable: true, value: { on: (_e: string, f: typeof receive) => { receive = f; }, postMessage: (r: WorkerEvent) => { if (!("ready" in r)) {
                wait.get(r.id)?.(r);
                wait.delete(r.id);
            } } } });
    try {
        await import("../app/worker");
    }
    finally {
        if (save)
            Object.defineProperty(process, "parentPort", save);
        else
            Reflect.deleteProperty(process, "parentPort");
    }
    return (q: WorkerRequest) => new Promise<WorkerResponse>((ok, no) => { const id = randomUUID(); wait.set(id, r => { if ("ready" in r || !r.ok)
        no(Error("error" in r ? String(r.error) : "bad reply"));
    else
        ok(r.response); }); receive({ data: { id, request: q } }); });
}
it("selected subtitle language, audio window and actual cue control generation preparation and energy-only preview", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "aivora-independent-subtitle-")), project = join(scratch, "project");
    const empty: TimelineDocument = { version: 1, width: 96, height: 54, frameRate: { num: 30, den: 1 }, audioMode: "tracks", tracks: [] };
    const scriptText = "甲：准备出发。";
    const repo = createProject(project, { title: "F10独立选区复验", scriptText, episodes: [{ id: "e", title: "E" }], timeline: empty }, compileTimeline);
    const run = (command: ProjectCommand<TimelineDocument>) => repo.execute({ command, expectedRevision: repo.snapshot().revision, operationId: randomUUID() });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let send: Awaited<ReturnType<typeof transport>> | undefined;
    try {
        ff(["-f", "lavfi", "-i", "color=blue:s=96x54:r=30:d=2", "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", join(scratch, "picture.mp4")]);
        // Actual 0.50 s of DIGITAL ZERO before two deterministic DC markers, separated by silence.
        ff(["-f", "lavfi", "-i", "aevalsrc=0.25*between(n\\,12000\\,15599)+0.35*between(n\\,17400\\,21599):s=24000:d=1", "-c:a", "pcm_s16le", join(scratch, "markers.wav")]);
        const bytes = ff(["-i", join(scratch, "markers.wav"), "-map", "0:a:0", "-f", "s16le", "-"]);
        expect(bytes.length).toBe(24000 * 2);
        expect(bytes.subarray(0, 12000 * 2)).toEqual(Buffer.alloc(24000));
        expect(bytes.readInt16LE(12000 * 2)).toBeGreaterThan(6000);
        const video = await importMedia(join(scratch, "picture.mp4"), project, tools), voice = await importMedia(join(scratch, "markers.wav"), project, tools);
        ff(["-f", "lavfi", "-i", "aevalsrc=0.25*between(n\\,4410\\,10363)+0.35*between(n\\,13230\\,19999):s=44100:d=1", "-c:a", "pcm_s16le", join(scratch, "markers44.wav")]);
        const cdVoice = await importMedia(join(scratch, "markers44.wav"), project, tools);
        run({ type: "addAsset", asset: video });
        run({ type: "addAsset", asset: voice });
        run({ type: "addAsset", asset: cdVoice });
        const sr = repo.snapshot().film.scriptRevision;
        run({ type: "setFilmOutline", outline: { id: "o", scriptRevision: sr, scenes: [{ id: "s", episodeId: "e", title: "S" }], entities: [{ id: "a", kind: "character", name: "甲" }], beats: [{ id: "b", sceneId: "s", kind: "dialogue", text: "准备出发。", speakerId: "a", sourceStart: 0, sourceEnd: scriptText.length }] } });
        run({ type: "addDirectorProposal", proposal: { id: "p", scriptRevision: sr, outlineId: "o", shots: [{ id: "shot", sceneId: "s", title: "发车", beatIds: ["b"], lines: [{ beatId: "b", speakerId: "a", text: "准备出发。" }], durationTick: 480000, referenceEntityIds: ["a"] }] } });
        run({ type: "adoptDirectorProposal", proposalId: "p" });
        const take = { id: "t", shotId: "shot", assetId: video.id, scriptRevision: sr, outlineId: "o", proposalId: "p", referenceCandidateIds: [], sourceInTick: 0, sourceOutTick: 480000 };
        run({ type: "addShotTake", take });
        run({ type: "adoptShotTake", takeId: "t", timeline: { ...empty, tracks: [{ kind: "video", id: "v", clips: [{ id: "pic", shotId: "shot", takeId: "t", assetId: video.id, sourceInTick: 0, sourceOutTick: 480000, timelineStartTick: 0 }] }] } });
        run({ type: "setEpisodeSubtitles", episodeId: "e", document: { version: 1, language: "zh-CN", lines: [{ id: "line", beatId: "b", shotId: "shot", takeId: "t", originClipId: "pic", videoAssetId: video.id, sourceInTick: 120000, sourceOutTick: 480000, sourceText: "准备出发。", variants: [{ language: "zh-CN", text: "准备出发。", revision: 0, manual: true }, { language: "en-US", text: "All aboard now.", revision: 0, manual: true, voice: { assetId: voice.id, sourceInTick: 120000, sourceOutTick: 216000 } }] }] } });
        const orig = repo.snapshot();
        repo.close();
        send = await transport();
        const opened = await send({ kind: "open", directory: project });
        if (opened.kind !== "project")
            throw Error("open");
        const snapshot = opened.snapshot;
        expect(snapshot).toEqual(orig);
        let flight: Promise<WorkerResponse> | undefined;
        let captured: WorkerResponse | undefined;
        const requests: WorkerRequest[] = [];
        let delayNext = false;
        let release: ((value: WorkerResponse) => void) | undefined;
        let underlying: Promise<WorkerResponse> | undefined;
        Object.defineProperty(window, "aivoraV4", { configurable: true, value: { request: (q: WorkerRequest) => { requests.push(q); underlying = send!(q); if (delayNext) {
                    delayNext = false;
                    return flight = new Promise<WorkerResponse>(ok => { release = ok; });
                } return flight = underlying.then(res => { captured = res; return res; }); } } });
        const cloud: DesktopRequest[] = [];
        const edit = vi.fn();
        const render = (s: Snapshot) => React.act(async () => root.render(React.createElement(SubtitlePanel, { snapshot: s, plan: compileTimeline(s.timeline), clip: s.timeline.tracks[0]!.clips[0], frameTick: 8000, busy: false, edit, exportSrt: () => { }, act: async (q) => { cloud.push(q); } })));
        const select = async (label: string, val: string) => { const el = host.querySelector<HTMLSelectElement>('select[aria-label="' + label + '"]')!; expect(el).toBeTruthy(); await React.act(async () => { el.value = val; el.dispatchEvent(new Event("change", { bubbles: true })); }); };
        const input = async (label: string, val: string) => { const el = host.querySelector<HTMLInputElement>('input[aria-label="' + label + '"]')!; expect(el).toBeTruthy(); await React.act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, val); el.dispatchEvent(new Event("input", { bubbles: true })); }); };
        const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent?.includes(label));
        const click = async (label: string) => { flight = undefined; captured = undefined; await React.act(async () => { const b = button(label)!; expect(b).toBeTruthy(); expect(b.disabled).toBe(false); b.click(); }); if (flight)
            await React.act(async () => { await flight; }); return captured as WorkerResponse | undefined; };
        await render(snapshot);
        await select("选择字幕条目", "line");
        await input("字幕语言代码", "en-US");
        await select("字幕配音素材", voice.id);
        await input("配音源结束秒数", "0.5");
        await click("AI 角色配音");
        const c = cloud[0];
        expect.soft(c?.kind === "cloudVoice" ? c.subtitle?.language : undefined, "cloud preparation must target explicitly edited language, not burned zh").toBe("en-US");
        const first = await click("本地能量");
        if (first?.kind !== "localSpeechAligned")
            throw Error("no energy reply");
        console.log("QA-window RED/GREEN", JSON.stringify({ cloud: c, req: requests.at(-1), start: first.alignment.placement.timelineStartTick, end: first.alignment.placement.clipDurationTick, expected: first.alignment.expectedText, tokens: first.alignment.tokens, degraded: first.alignment.degradedToLineLevel, note: host.textContent?.match(/能量对齐置信度[^。]+|本地能量对齐完成[^。]+/)?.[0] }));
        expect.soft(first.alignment.expectedText, "saved EN, not original ZH").toBe("All aboard now.");
        expect.soft(first.alignment.degradedToLineLevel, "selected first half has zero PCM").toBe(true);
        expect.soft(first.alignment.tokens).toEqual([]);
        expect.soft(first.alignment.placement.clipDurationTick).toBe(120000);
        expect.soft(first.alignment.placement.timelineStartTick).toBe(120000);
        expect.soft(host.textContent).not.toContain("已自动降级");
        await input("配音源结束秒数", "0.9");
        const second = await click("本地能量");
        if (second?.kind !== "localSpeechAligned")
            throw Error("no green positive energy reply");
        expect.soft(second.alignment.degradedToLineLevel).toBe(false);
        expect.soft(second.alignment.tokens.map(t => t.text)).toEqual(["All", "aboard", "now"]);
        expect.soft(second.alignment.tokens.every(t => t.timelineStartTick >= 240000 && t.timelineEndTick <= 336000 && t.timelineEndTick > t.timelineStartTick)).toBe(true);
        // No candidate selected: the currently bound EN interval is [0.5,0.9), not source-start zero.
        await select("字幕配音素材", "");
        const boundButton = button("本地能量");
        expect(boundButton?.disabled, "saved bound EN audio is available without a candidate selection").toBe(false);
        {
            const bound = await click("本地能量");
            if (bound?.kind !== "localSpeechAligned")
                throw Error("no bound reply");
            expect.soft(bound.alignment.placement.sourceInTick).toBe(120000);
            expect.soft(bound.alignment.placement.clipDurationTick).toBe(96000);
            expect.soft(bound.alignment.tokens.map(t => t.text)).toEqual(["All", "aboard", "now"]);
            expect.soft(bound.alignment.tokens.every(t => t.timelineStartTick >= 120000 && t.timelineEndTick <= 216000)).toBe(true);
        }
        if(process.platform==="linux"&&spawnSync("python3",["--version"]).status===0){
            const envKeys=["AIVORA_F10_EXPERIMENTAL","AIVORA_F10_PYTHON","AIVORA_F10_ASR","AIVORA_F10_ALIGN","AIVORA_F10_BUNDLED_RUNNER"];
            const previous=Object.fromEntries(envKeys.map(k=>[k,process.env[k]]));
            try{
                const python=spawnSync("python3",["-c","import sys;print(sys.executable)"],{encoding:"utf8"}).stdout.trim();
                const fixture=join(scratch,"controlled-model-response.py");
                writeFileSync(fixture,[
                    "import hashlib,json,sys,wave",
                    "with wave.open(sys.argv[1],'rb') as w:",
                    "    assert (w.getframerate(),w.getnchannels(),w.getnframes())==(16000,1,6400)",
                    "    pcm=w.readframes(6400)",
                    "assert any(pcm)",
                    "print(json.dumps(dict(language='English',transcript='All aboard now.',sampleCount=6400,pcmSha256=hashlib.sha256(pcm).hexdigest(),words=[dict(text='All',start_time=0.0,end_time=.08),dict(text='aboard',start_time=.12,end_time=.22),dict(text='now',start_time=.27,end_time=.38)])))"
                ].join("\n"));
                const request={kind:"localSpeechAlign" as const,experimentalQwen:true,experimentalSpeechRequestId:randomUUID(),projectId:snapshot.project.id,revision:snapshot.revision,selection:{mode:"bound" as const,episodeId:"e",lineId:"line",language:"en-US"}};
                delete process.env.AIVORA_F10_EXPERIMENTAL;
                await expect(send(request)).rejects.toThrow("未启用");
                Object.assign(process.env,{AIVORA_F10_EXPERIMENTAL:"1",AIVORA_F10_PYTHON:python,AIVORA_F10_ASR:scratch,AIVORA_F10_ALIGN:scratch,AIVORA_F10_BUNDLED_RUNNER:fixture});
                const result=await click("核对真实识别及字词时间候选");
                expect(result?.kind).toBe("experimentalSpeechAligned");
                if(result?.kind!=="experimentalSpeechAligned")throw Error("controlled experimental reply absent");
                expect(result.alignment.sourceInTick).toBe(120000);
                expect(result.alignment.clipDurationTick).toBe(96000);
                expect(result.alignment.sourceSha256).toBe(voice.sha256);
                expect(result.alignment.tokens[0]).toMatchObject({text:"All",sourceStartTick:120000,timelineStartTick:120000});
                expect(host.textContent).toContain("实验性未验收模型");
                expect(host.textContent).toContain("All · 0.500–0.580 s");
                const zero={...request,selection:{mode:"candidate" as const,episodeId:"e",lineId:"line",language:"en-US",assetId:voice.id,sourceOutTick:120000}};
                await expect(send(zero)).rejects.toThrow("静音");
            }finally{for(const key of envKeys){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];}}
        }
        await select("字幕配音素材", cdVoice.id);
        await input("配音源结束秒数", "0.5");
        const cd = await click("本地能量");
        if (cd?.kind !== "localSpeechAligned")
            throw Error("44.1k candidate did not return");
        expect(cd.alignment.audioSha256).toBe(cdVoice.sha256);
        expect(cd.alignment.tokens.map(t => t.text)).toEqual(["All", "aboard", "now"]);
        expect(cd.alignment.tokens.every(t => t.timelineStartTick >= 120000 && t.timelineEndTick <= 240000)).toBe(true);
        await select("字幕配音素材", voice.id);
        await input("配音源结束秒数", "0.5");
        // Hold a genuine, known-success Worker reply after it finishes, only delaying message delivery.
        delayNext = true;
        flight = undefined;
        underlying = undefined;
        await React.act(async () => button("本地能量")!.click());
        if (!underlying || !release || !flight)
            throw Error("delayed request was not started");
        const historical = await (underlying as Promise<WorkerResponse>);
        const delayed = flight as Promise<WorkerResponse>;
        await input("字幕语言代码", "zh-CN");
        await input("字幕语言代码", "en-US");
        const beforeLate = host.textContent;
        await React.act(async () => { release!(historical); await delayed; });
        expect.soft(host.textContent, "real delayed response must leave the newer view unchanged").toBe(beforeLate);
        if (historical.kind === "localSpeechAligned")
            expect.soft(host.textContent).not.toContain(historical.alignment.reason);
        expect.soft(host.textContent, "superseded success must not appear after A→B→A").not.toMatch(/置信度\s*\d+|能量估计完成|能量对齐完成/);
        // An unregistered language must not silently borrow the burn-in / source language.
        await input("字幕语言代码", "fr-FR");
        let n = cloud.length, m = requests.length;
        const tryPress = async (sub: string) => { const b = button(sub); if (b && !b.disabled) {
            flight = undefined;
            await React.act(async () => b.click());
            if (flight)
                await React.act(async () => { await flight; });
        } };
        await tryPress("AI 角色配音");
        await tryPress("本地能量");
        expect.soft(cloud.length).toBe(n);
        expect.soft(requests.length).toBe(m);
        await input("字幕语言代码", "en-US");
        await input("字幕人工译文", "Unsaved English text.");
        // A revision-only re-render must not erase a locally edited translation.
        await render({ ...snapshot, revision: snapshot.revision + 1 });
        expect(host.querySelector<HTMLInputElement>('input[aria-label="字幕人工译文"]')?.value).toBe("Unsaved English text.");
        await render(snapshot);
        n = cloud.length;
        m = requests.length;
        await tryPress("AI 角色配音");
        await tryPress("本地能量");
        expect.soft(cloud.length).toBe(n);
        expect.soft(requests.length).toBe(m);
        await input("字幕人工译文", "All aboard now.");
        await input("配音源结束秒数", "2.5");
        m = requests.length;
        await tryPress("本地能量");
        expect.soft(requests.length, "invalid time beyond source must never silently analyze whole clip").toBe(m);
        const selectedRequest = requests.find((r): r is Extract<WorkerRequest, {
            kind: "localSpeechAlign";
        }> => r.kind === "localSpeechAlign");
        if (!selectedRequest || selectedRequest.selection.mode !== "candidate")
            throw Error("Missing captured selection");
        await expect(send({ ...selectedRequest, projectId: "not-the-project" })).rejects.toThrow();
        await expect(send({ ...selectedRequest, revision: selectedRequest.revision - 1 })).rejects.toThrow();
        await expect(send({ ...selectedRequest, selection: { ...selectedRequest.selection, episodeId: "not-the-episode" } })).rejects.toThrow();
        await expect(send({ ...selectedRequest, selection: { ...selectedRequest.selection, assetId: video.id } })).rejects.toThrow();
        { // Registered canonical audio must still match its actual bytes before any local analysis.
            const path = join(project, voice.relativePath), saved = readFileSync(path), tampered = Buffer.from(saved);
            tampered.writeUInt8(tampered.readUInt8(tampered.length - 3) ^ 0x40, tampered.length - 3);
            try {
                writeFileSync(path, tampered);
                await expect.soft(send!(selectedRequest)).rejects.toThrow();
            }
            finally {
                writeFileSync(path, saved);
            }
        }
        expect.soft(edit).not.toHaveBeenCalled();
        expect(sha(readFileSync(join(project, voice.relativePath)))).toBe(voice.sha256);
        await send({ kind: "close" });
        const reopened = openProject<TimelineDocument>(project, compileTimeline);
        expect(reopened.snapshot()).toEqual(orig);
        reopened.close();
    }
    finally {
        await React.act(async () => root.unmount());
        if (send)
            await send({ kind: "close" }).catch(() => { });
        host.remove();
        vi.unstubAllGlobals();
        rmSync(scratch, { recursive: true, force: true });
    }
}, 120000);
