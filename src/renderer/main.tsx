import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import { initTheme } from "./lib/theme";

initTheme();

const rootEl = document.getElementById("root");
if (!rootEl) throw new Error("Missing #root element");

const root = createRoot(rootEl);
const demo = !window.aivora && window.location.protocol !== "file:" && new URLSearchParams(window.location.search).get("demo") === "1";
if (!window.aivora && !demo) {
  root.render(<main role="alert" style={{ padding: 32 }}>
    <h1>无法连接桌面应用</h1>
    <p>为保护作品，编辑已停止。请重启应用并检查桌面桥接日志。</p>
    <button type="button" onClick={() => window.location.reload()}>重试</button>
  </main>);
} else {
  void import("./App").then(({ App }) => root.render(
    <StrictMode>
      {demo && <div role="status" style={{ position: "fixed", bottom: 32, right: 8, zIndex: 40, pointerEvents: "none", background: "#78350f", color: "white", padding: "4px 10px", fontSize: 11, borderRadius: 6 }}>浏览器演示：示例数据关闭后丢失</div>}
      <App />
    </StrictMode>,
  )).catch(() => root.render(<main role="alert" style={{ padding: 32 }}>应用启动失败，请重启并查看日志。</main>));
}
