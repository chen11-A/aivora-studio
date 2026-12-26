import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openSqlite } from "../storage/sqlite-driver";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { DirectorService } from "../skills/director-service";
import { OAuthManager } from "./auth-manager";
import { createSecretVault } from "./secret-vault";

const tempDirs: string[] = [];
const openProjectStores: ProjectStore[] = [];
const openGlobalStores: GlobalConfigStore[] = [];

afterEach(() => {
  while (openProjectStores.length > 0) openProjectStores.pop()!.closeAll();
  while (openGlobalStores.length > 0) {
    try {
      openGlobalStores.pop()!.close();
    } catch {
      // Already closed explicitly inside test
    }
  }
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function createEnv(backend: "basic_text" | "unavailable" | "dpapi") {
  const dir = mkdtempSync(path.join(tmpdir(), "aivora-gpt-vault-"));
  tempDirs.push(dir);
  const vault = createSecretVault({
    isEncryptionAvailable: () => backend !== "unavailable",
    getSelectedStorageBackend: () => (backend === "unavailable" ? "basic_text" : backend),
    encryptString: (plain) => Buffer.from(plain, "utf8"),
    decryptString: (buf) => buf.toString("utf8"),
  });
  const projects = new ProjectStore(path.join(dir, "ws"));
  const globalConfig = new GlobalConfigStore(path.join(dir, "app"), vault);
  openProjectStores.push(projects);
  openGlobalStores.push(globalConfig);
  const ws = projects.createProject({ name: "GPT登录复现测试", aspectRatio: "16:9", stylePreset: "悬疑" });
  const epId = ws.episodes[0]!.id;
  projects.updateEpisode({
    projectId: ws.project.id,
    episodeId: epId,
    scriptText: "露天码头夜风刺骨，林晚把铜钥匙交给沈叔，头顶旧灯笼保持熄灭。",
  });
  return { dir, projects, globalConfig, projectId: ws.project.id, epId };
}

describe("GPT login credential storage failure & zero silent offline fallback", () => {
  it("reproduces cloud/headless basic_text & unavailable vault failure, refuses stale connected state, and NEVER silently falls back to offline split", async () => {
    for (const badBackend of ["basic_text", "unavailable"] as const) {
      const env = createEnv(badBackend);
      let networkCalls = 0;

      // Even if a stale global.db row marked chatgpt-web connected, vault failure MUST force disconnected + explicit error copy!
      env.globalConfig.close();
      const rawDb = openSqlite(path.join(env.dir, "app", "global.db"));
      rawDb.run(
        `UPDATE oauth_accounts SET status = 'connected', account_label = 'stale@user.test', session_cipher_b64 = 'abc' WHERE provider_id = 'chatgpt-web'`,
      );
      rawDb.close();

      const reopenedVault = createSecretVault({
        isEncryptionAvailable: () => badBackend !== "unavailable",
        getSelectedStorageBackend: () => "basic_text",
        encryptString: (plain) => Buffer.from(plain, "utf8"),
        decryptString: (buf) => buf.toString("utf8"),
      });
      const reopenedConfig = new GlobalConfigStore(path.join(env.dir, "app"), reopenedVault);
      openGlobalStores.push(reopenedConfig);
      const oauthReopened = new OAuthManager(reopenedConfig, async () => undefined);
      const directorReopened = new DirectorService(
        env.projects,
        reopenedConfig,
        oauthReopened,
        (async () => {
          networkCalls += 1;
          return new Response("unexpected", { status: 500 });
        }) as typeof fetch,
      );

      const snap = reopenedConfig.getSnapshot();
      expect(snap.vaultAvailable).toBe(false);
      const chatgptAcc = snap.oauthAccounts.find((a) => a.providerId === "chatgpt-web")!;
      expect(chatgptAcc.status).toBe("disconnected");
      expect(chatgptAcc.accountLabel).toBeNull();
      expect(chatgptAcc.note).toContain("未登录／本机无法安全保存凭证");
      expect(() => reopenedConfig.loadOAuthSession("chatgpt-web")).toThrow(/未登录／本机无法安全保存凭证/);

      // Starting OAuth login MUST surface explicit credential-storage failure
      const loginRes = await oauthReopened.startLogin("chatgpt-web");
      expect(loginRes.ok).toBe(false);
      expect(loginRes.status).toBe("error");
      expect(loginRes.message).toContain("未登录／本机无法安全保存凭证");

      // Director AI split & default proposeSplit MUST fail explicitly instead of silently running offline rule split
      const splitAiRes = await directorReopened.proposeSplit({
        projectId: env.projectId,
        episodeId: env.epId,
        mode: "ai",
      });
      expect(splitAiRes.ok).toBe(false);
      expect(splitAiRes.errorCode).toBe("AUTH_VAULT_UNAVAILABLE");
      expect(splitAiRes.proposal).toBeUndefined();
      expect(splitAiRes.message).toContain("未登录／本机无法安全保存凭证");

      const splitDefaultRes = await directorReopened.proposeSplit({
        projectId: env.projectId,
        episodeId: env.epId,
      });
      expect(splitDefaultRes.ok).toBe(false);
      expect(splitDefaultRes.proposal).toBeUndefined();

      // Action polish MUST also refuse silent offline fallback when vault is unavailable
      const ws = env.projects.openProject(env.projectId);
      const firstShot = ws.shots[0]!;
      const polishRes = await directorReopened.proposeActionPolish({
        projectId: env.projectId,
        shotId: firstShot.id,
      });
      expect(polishRes.ok).toBe(false);
      expect(polishRes.message).toContain("未登录／本机无法安全保存凭证");
      expect(networkCalls).toBe(0);
    }
  });

  it("blocks disconnected ChatGPT OAuth script route without network calls or offline fallback", async () => {
    const env = createEnv("dpapi");
    const script = { source: "oauth", sourceId: "chatgpt-web", modelId: "gpt-4.1" } as const;
    expect(() => env.globalConfig.updateRouting({ script })).toThrow(/重新登录/);
    // A saved route can outlive its login after upgrading an older workspace.
    const legacy = openSqlite(path.join(env.dir, "app", "global.db"));
    try {
      legacy.run("INSERT INTO model_routing(capability,source,source_id,model_id,updated_at) VALUES(?,?,?,?,?)",
        "script", script.source, script.sourceId, script.modelId, new Date().toISOString());
    } finally { legacy.close(); }
    expect(env.globalConfig.getSnapshot().routing.script).toEqual(script);
    let fetches = 0;
    const oauth = new OAuthManager(env.globalConfig, async () => undefined);
    const director = new DirectorService(
      env.projects,
      env.globalConfig,
      oauth,
      (async () => {
        fetches += 1;
        return new Response("unexpected", { status: 500 });
      }) as typeof fetch,
    );

    const res = await director.proposeSplit({
      projectId: env.projectId,
      episodeId: env.epId,
      mode: "ai",
    });
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe("OAUTH_NOT_LOGGED_IN");
    expect(res.proposal).toBeUndefined();
    expect(res.message).toContain("未登录");
    expect(fetches).toBe(0);
  });

  /**
   * IMPORTANT: Controlled mocked-OAuth regression test ONLY.
   * Uses a mock ChatGPT token + stub Responses endpoint to verify persistence of
   * Director split -> Apply -> Reopen Project; this is NOT a real OpenAI OAuth login test.
   */
  it("[controlled regression only] completes ChatGPT OAuth split -> apply -> reopen project when vault & token are present", async () => {
    const env = createEnv("dpapi");
    // The mock response refers to an existing zone. Declare it on this episode only.
    env.projects.withProjectDb(env.projectId, (db) =>
      db.run("UPDATE scenes SET location_zone_id = ?, location_zone_label = ? WHERE episode_id = ?",
        "zone_open_dock", "露天码头", env.epId),
    );
    env.globalConfig.saveOAuthSession({
      providerId: "chatgpt-web",
      status: "connected",
      accountLabel: "director@example.test",
      models: ["gpt-4.1"],
      catalog: { names: { "gpt-4.1": "GPT-4.1" }, fetchedAt: new Date().toISOString(), listedCount: 1 },
      sessionPayload: {
        subject: "fixture", scopes: ["openid", "resource.invoke", "chatgpt.tokens.use.direct"], accessToken: "mock_gpt_token",
        refreshToken: "mock_refresh",
        clientId: "cid_mock",
        expiresAtMs: Date.now() + 3_600_000,
        email: "director@example.test",
      },
    });
    env.globalConfig.updateRouting({
      script: { source: "oauth", sourceId: "chatgpt-web", modelId: "gpt-4.1" },
      image: null,
      video: null,
      tts: null,
    });

    const oauth = new OAuthManager(env.globalConfig, async () => undefined);
    const director = new DirectorService(env.projects, env.globalConfig, oauth, (async () =>
      new Response(
        "data: " + JSON.stringify({
          type: "response.output_text.delta", delta: JSON.stringify({
            scenes: [
              {
                title: "第一场 · 露天码头",
                summary: "码头交接钥匙",
                locationZoneId: "zone_open_dock",
                locationZoneLabel: "露天码头",
                shots: [
                  {
                    title: "镜 01 · 码头递钥匙",
                    scale: "中景",
                    cameraMove: "固定",
                    durationSec: 4,
                    visualPrompt: "露天码头林晚递钥匙给沈叔，头顶灯笼保持熄灭。",
                    dialogue: "",
                    speaker: "",
                    subtitle: "",
                    sourceExcerpt: "露天码头夜风刺骨，林晚把铜钥匙交给沈叔，头顶旧灯笼保持熄灭。",
                    characters: ["林晚", "沈叔"],
                    continuityIn: {
                      locationZoneId: "zone_open_dock",
                      locationZoneLabel: "露天码头",
                      lights: [{ fixture: "灯笼", state: "unlit" }],
                    },
                    continuityOut: {
                      locationZoneId: "zone_open_dock",
                      locationZoneLabel: "露天码头",
                      lights: [{ fixture: "灯笼", state: "unlit" }],
                    },
                  },
                ],
              },
            ],
          }),
        }) + '\n\ndata: {"type":"response.completed"}\n\n',
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      )) as typeof fetch);

    const proposed = await director.proposeSplit({
      projectId: env.projectId,
      episodeId: env.epId,
      mode: "ai",
    });
    expect(proposed.ok, proposed.message).toBe(true);
    expect(proposed.proposal?.sourceMode).toBe("ai");

    const applied = director.applyProposal({
      projectId: env.projectId,
      episodeId: env.epId,
      proposal: proposed.proposal!,
    });
    expect(applied.ok).toBe(true);

    // Reopen project from disk to confirm continuity & shots persisted cleanly
    env.projects.closeAll();
    const freshStore = new ProjectStore(path.join(env.dir, "ws"));
    openProjectStores.push(freshStore);
    const reopenedWs = freshStore.openProject(env.projectId);
    const epShots = reopenedWs.shots.filter((s) => s.episodeId === env.epId);
    expect(epShots).toHaveLength(1);
    expect(epShots[0]!.performanceSheet?.continuityIn?.locationZoneLabel).toBe("露天码头");
    expect(epShots[0]!.performanceSheet?.continuityIn?.lights?.[0]?.state).toBe("unlit");
  });
});
