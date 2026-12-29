import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import { resolveStudioRuntime } from "./lib/studio-runtime";
import { initTheme } from "./lib/theme";

initTheme();

const rootEl = document.getElementById("root");
if (!rootEl) throw new Error("Missing #root element");

const root = createRoot(rootEl);
const runtime = resolveStudioRuntime(window);
if (runtime === "blocked") {
  root.render(
    <main role="alert" style={{ padding: 32 }}>
      <h1>无法连接桌面应用</h1>
      <p>编辑已暂停，以免修改无法保存。请重试连接。若仍无法连接，请重启 AIVORA Studio。</p>
      <button type="button" className="btn-primary" onClick={() => window.location.reload()}>
        重试连接
      </button>
    </main>,
  );
} else {
  void import("./App")
    .then(({ App }) => root.render(
      <StrictMode>
        <App demo={runtime === "demo"} />
      </StrictMode>,
    ))
    .catch(() => root.render(
      <main role="alert" style={{ padding: 32 }}>应用启动失败，请重启并查看日志。</main>,
    ));
}
