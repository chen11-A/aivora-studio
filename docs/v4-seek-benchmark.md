# Optional F09 seek benchmark

This is a diagnostic, not a release gate based on universal latency targets.
Build the current app and use a real desktop display (Linux CI: Xvfb; Windows: normal interactive runner).

```sh
pnpm v4:build
xvfb-run -a node scripts/v4-seek-benchmark.mjs  # Linux CI
node scripts/v4-seek-benchmark.mjs              # desktop with display
node scripts/v4-seek-worker-benchmark.mjs       # actual media API, no display needed
```

Use `AIVORA_V4_FFMPEG` and `AIVORA_V4_FFPROBE` for explicitly installed tools; otherwise PATH.
Both scripts independently generate only synthetic color/ID marker clips, with eight 7.5s output placements (1800 frames total)
and mixed input CFR rates 30, 24000/1001 and 30000/1001. The output is 30fps, not a test of 29.97 output support. No source material
from a real project is accessed or uploaded. The scripts write timestamped JSON to `artifacts/v4-benchmark/`.

- GUI benchmark uses actual Electron application UI, real media import/adoption and timecode seek. Independently decodes each new
  preview PNG marker and verifies its actual source frame identity, including 14 sides of seven cuts. Captures the requested and
  presented UI frame, driver-to-readout feedback and complete preview latency separately. The playback section records actual
  browser frame callbacks/readout and dropped frame counters; it does not claim independently decoded pixel identity for every
  continuously played frame. App process metrics are snapshots and may omit FFmpeg child processes. GUI timings include Playwright
  overhead; they are not direct hardware input timestamps.
- Worker benchmark uses actual `compileTimeline` and `previewFrame` loaded from source through Vite SSR, no mock, no GUI claim.
  Validates every requested frame's real decoded pixels, measures media preview API completion, reports the Node process RSS/CPU
  separately (FFmpeg child CPU/RSS not included); GUI feedback and continuous playback remain unmeasured. No network server is started.
- Cold denotes first request to each chosen frame in a fresh benchmark session (OS caches not evicted); warm repeats the same
  requests, not proof of a cache hit. Fixture setup, independent PNG decoding and report serialization are excluded from seek timing.
  The GUI script also records the built bundle hashes and source/build metadata; worker script records source tree, script hash,
  source file hashes, tool/runtime versions and machine metadata. Preserve failed JSON separately from passed results.
- Compare only like-for-like machine, build, dimensions, fixture, tools and timing definition. Do not infer larger-film performance,
  zero lag, hardware/GPU behavior or a production model's performance from these synthetic sources.

Initial worker API result (Linux cloud, AMD EPYC 9V74, 9 logical CPUs, ~9.73 GiB RAM, FFmpeg 7.1.6,
P3D fixed source tree; 160×90 sources -> 640×360 output): 32/32 decoded markers correct. Cold p50 691ms / p95 2231ms;
warm p50 176ms / p95 803ms. Process RSS snapshots ~118–131 MiB, excluding FFmpeg children. Variable cloud load may influence these measurements.
Actual Electron P3E build succeeded, but this cloud environment had no X server / Xvfb and Electron headless Ozone closed
under runtime restrictions; no GUI latency result from this machine. Run the optional real GUI benchmark on a suitable CI/desktop runner
before evaluating input-to-feedback or playback performance.
