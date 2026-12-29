import { PRESETS, type HealthResponse } from "@yoshiyoshi/shared";
import { expect, open, test } from "nsh/test";

test("renders shared Japanese presets and validates discrete gain steps", async () => {
  const app = await open("./App.tsx");
  expect(app.texts()).toContain(PRESETS[0]!.titleJa);
  expect(app.texts()).toContain("契約検証: OK");
  expect(app.texts()).toContain("環境音ゲイン: 40%");

  await app.press("プリセット切替");
  expect(app.texts()).toContain(PRESETS[1]!.titleJa);
  expect(app.texts()).toContain("上限ポーズ: 6000ms · 環境音: なし（声のみ）");

  await app.press("音量ステップ切替");
  expect(app.texts()).toContain("環境音ゲイン: 60%");
});

test("checks local server health over HTTP loopback with shared runtime guard", async () => {
  const healthStub: HealthResponse = {
    ok: true,
    service: "yoshiyoshi-server",
    version: "0.1.0",
    timestamp: "2026-12-29T00:00:00.000Z",
    capabilities: {
      ffmpeg: {
        available: true,
        version: "9.1",
      },
      geminiApiKeyConfigured: true,
    },
  };

  const app = await open("./App.tsx", {
    network: {
      "http://127.0.0.1:8787/api/health": {
        status: 200,
        body: healthStub,
      },
    },
  });

  await app.press("サーバー確認");
  expect(
    app.texts().some((line) => line.startsWith("サーバー状態: ready (ffmpeg 9.1")),
  ).toBe(true);
});
