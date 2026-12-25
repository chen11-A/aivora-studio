# R42 解包构建与窗口验证准备

旧基线为仓库现存 `release/win-unpacked`，读取其 ASAR 包元数据版本为 **3.0.0**；旧 EXE SHA-256 为 `86B44505C7233411707B3BE0565C735661B8E82BC305D1A5A880D3BB6086911D`，ASAR 为 `A07FD7D5EAE4E64A1F5148E264C849D63B264FCA86F3CDA9771C6B2FD9D720FC`。旧产物只读。当前源码 package 版本也是 3.0.0，所以该实验只能证明旧基线工程与当前代码之间的兼容，不能冒称两个已发行版本的升级。

共享代码稳定后，在仓库根目录执行 `powershell -NoProfile -File artifacts/aivora-50/implementation/r42-unpacked-prep/build.ps1`。它使用本地已安装 Electron 分发目录、现有构建工具和媒体资源，关闭 npm 重建及 Windows 可执行文件签名编辑，并使用代理阻止常规下载；输出到新建的随机 `run-*`，不写共享 `out/` 或 `release/`。这是验证用 unpacked 构建，不是发布签名包。若依赖缓存不足，脚本应失败，不下载补齐。

将输出的绝对 EXE 路径赋给 `$env:AIVORA_R42_CANDIDATE`，再运行 `node artifacts/aivora-50/implementation/r42-unpacked-prep/upgrade-window.cjs`。脚本仅接受此准备目录下的候选，创建全新随机作品库与用户配置；运行旧版 EXE 建多集作品、改镜头、记录素材哈希并关闭，再用候选打开、比对、请求媒体协议和拍摄窗口阶段。日志、哈希、截图均写新 `window-*`。启动真实窗口与桥接，但样本编辑通过桥接调用，不能称全部操作均为用户点击。

尚未执行本脚本或构建，尚无通过结论。原 R42 要求真实安装、升级、卸载后作品与媒体保留，并覆盖跨平台窗口；本次没有安装或卸载授权，且缺少上一正式版本的独立安装环境，以上仍待验。不得运行安装器、修改系统安装或覆盖旧 release。脚本也不进行真实生成、计费或调用供应商。

## 2026-12-25 independent run

`build.ps1` initially hit this machine's broken `npx.ps1`; the existing project-local `pnpm exec` commands now build successfully without downloading or writing shared output. The first window replay preserved in `window-8DphPP` timed out on a new-only help selector; the second `window-vzfoNi` revealed the old version opens a model dialog and the test-created project required a home refresh. The replay now waits for the bridge, refreshes the home list and dismisses the optional dialog. No credentials were supplied.

`run-7826771bdc3b447b8beb3e4f96f6a3c7` is a concurrent development snapshot. `window-zkH1aR/result.json` records successful old 3.0.0 baseline → current 3.0.0 isolated unpacked candidate: two episodes, source fields and media hashes match, the media protocol returns data, and script/storyboard/editor/delivery windows open. The sample was created and edited via the product bridge. No installer, uninstall, signed release, other platform, external service or final frozen version was tested.
