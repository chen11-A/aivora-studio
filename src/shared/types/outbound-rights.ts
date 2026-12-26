export const outboundLabels = {
  text: "文字", image: "图片", video: "视频", audio: "音频", template: "模板",
} as const;
export type OutboundKind = keyof typeof outboundLabels;
export const assetSources = ["未声明", "作者原创", "获准使用", "生成素材", "其他来源"] as const;
export type AssetSource = (typeof assetSources)[number];
export type OutboundAssetRule = { id: string; source: AssetSource; localOnly: boolean };
export type OutboundPolicy = {
  revision: number;
  kinds: OutboundKind[];
  rules: OutboundAssetRule[];
  savedAt?: string;
};
export type OutboundChange = {
  projectId: string;
  expectedRevision: number;
  change: { kinds: OutboundKind[] } | { asset: OutboundAssetRule & { updatedAt: string } };
};
