import { useState } from "react";
import { getDesktopClient } from "../lib/desktop-client";

export function McpSharedThumbnail({ projectId, changeId }: { projectId: string; changeId: string }) {
  const [source, setSource] = useState<string | null>(null), [message, setMessage] = useState("");
  const load = async () => { try { const value = await getDesktopClient().getMcpSharedThumbnail({ projectId, changeId }); setSource(value); setMessage(value ? "仅在本机查看，未将图片发送给协作者。" : "该共享资产没有图片。"); } catch (error) { setSource(null); setMessage(error instanceof Error ? error.message : String(error)); } };
  return <div><button type="button" onClick={() => void load()}>本地查看共享图片</button>{source && <img alt="待核对共享素材" className="max-h-40" src={source} />}{message && <p role="status">{message}</p>}</div>;
}
