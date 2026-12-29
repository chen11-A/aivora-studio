import { useState } from "react";
import { getDesktopClient } from "../lib/desktop-client";

export function McpSharedThumbnail({ projectId, changeId }: { projectId: string; changeId: string }) {
  const [source, setSource] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  async function load() {
    try {
      const value = await getDesktopClient().getMcpSharedThumbnail({ projectId, changeId });
      setSource(value);
      setMessage(value ? "图片仅在本机显示。" : "该共享素材没有图片。");
    } catch (error) {
      setSource(null);
      setMessage(error instanceof Error ? error.message : String(error));
    }
  }
  return (
    <div>
      <button className="btn-secondary h-7 text-[11px]" type="button" onClick={() => void load()}>
        在本机核对图片
      </button>
      {source && <img alt="待核对的共享素材" className="max-h-40" src={source} />}
      {message && <p role="status">{message}</p>}
    </div>
  );
}
