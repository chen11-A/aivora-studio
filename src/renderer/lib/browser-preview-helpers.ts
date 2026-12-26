export function makeDemoSvgDataUrl(
  title: string,
  subtitle: string,
  tag: string,
  bg1: string,
  bg2: string,
  accent: string,
): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${bg1}"/><stop offset="100%" stop-color="${bg2}"/></linearGradient></defs><rect width="1280" height="720" fill="url(#g)"/><rect x="44" y="44" width="1192" height="632" rx="12" fill="none" stroke="#fff" stroke-opacity="0.12"/><rect x="76" y="76" width="176" height="34" rx="17" fill="${accent}" fill-opacity="0.22" stroke="${accent}" stroke-opacity="0.7"/><text x="164" y="99" text-anchor="middle" fill="#F3F6FB" font-family="sans-serif" font-size="16" font-weight="600">${tag}</text><text x="76" y="400" fill="#F8FAFC" font-family="sans-serif" font-size="44" font-weight="700">${title}</text><text x="76" y="452" fill="#CBD5E1" font-family="sans-serif" font-size="22">${subtitle}</text><text x="76" y="644" fill="#94A3B8" font-family="sans-serif" font-size="16">AIVORA STUDIO · 16:9</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export const desktopOnly = (message: string) => async () => ({ ok: false as const, message });
export const projectDesktopOnly = (message: string) => async ({ projectId }: { projectId: string }) => ({
  ok: false as const,
  projectId,
  message,
});
export const noopUnsub = () => () => undefined;
