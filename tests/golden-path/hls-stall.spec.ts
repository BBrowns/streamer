import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { syntheticHlsSegments } from "../fixtures/hls-stall-segment";

let bundle: string;

test.beforeAll(async () => {
  const result = await build({
    stdin: {
      contents: `
        import { HlsWebVideoAdapter } from "./apps/mobile/services/playback/mediaPlayerAdapters/HlsWebVideoAdapter";
        import { hasPlaybackProgressed, normalizePlaybackProgress, startPlaybackStallWatchdog } from "./apps/mobile/components/player/playbackStallWatchdog";
        const video = document.querySelector("video");
        const listeners = new Map();
        const add = video.addEventListener.bind(video);
        const remove = video.removeEventListener.bind(video);
        video.addEventListener = (name, fn, options) => {
          const set = listeners.get(name) || new Set();
          set.add(fn); listeners.set(name, set); add(name, fn, options);
        };
        video.removeEventListener = (name, fn, options) => {
          listeners.get(name)?.delete(fn); remove(name, fn, options);
        };
        const adapter = new HlsWebVideoAdapter();
        adapter.mount(video);
        let started = false, last = performance.now(), stalls = 0, events = 0;
        let progress = normalizePlaybackProgress(undefined, undefined);
        const unsubscribe = adapter.subscribe(event => {
          events++;
          if (event.type === "status_changed" && event.status === "ready") adapter.play();
          if (event.type === "first_frame_rendered") { started = true; last = performance.now(); }
          if (event.type === "time_updated") {
            const next = normalizePlaybackProgress(event.currentTime, event.bufferedPosition);
            if (hasPlaybackProgressed(progress, next)) last = performance.now();
            progress = next;
          }
        });
        const stop = startPlaybackStallWatchdog(() => ({
          now: performance.now(), lastProgressAt: last, hasStarted: started,
          isPlaying: !!adapter.snapshot().playbackIntended, isVisible: true,
          isSeeking: video.seeking, isCasting: false, fallbackInFlight: false,
          fallbackAlreadyTriggered: false, timeoutMs: 800
        }), () => { stalls++; });
        window.stallProbe = {
          read: () => ({ started, stalls, events, progress }),
          load: () => adapter.replaceSource(location.origin + "/a07-fixture/index.m3u8"),
          stop: () => {
            stop(); unsubscribe(); adapter.destroy();
            return Array.from(listeners.values()).reduce((n, set) => n + set.size, 0);
          }
        };
      `,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "browser",
    format: "iife",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [
      {
        name: "omit-test-diagnostics",
        setup(plugin) {
          plugin.onResolve({ filter: /\/playbackDebug$/ }, () => ({
            path: "playbackDebug",
            namespace: "test-diagnostics",
          }));
          plugin.onLoad(
            { filter: /.*/, namespace: "test-diagnostics" },
            () => ({
              contents: "export function recordPlaybackDebugEvent() {}",
            }),
          );
        },
      },
    ],
  });
  bundle = result.outputFiles[0].text;
});

test("local HLS segment delay triggers one stall and releases the surface", async ({
  page,
  baseURL,
}) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let delayed = false;
  await page.route("**/a07-fixture/**", async (route) => {
    const name = new URL(route.request().url()).pathname.split("/").pop();
    if (!name) {
      await route.fulfill({
        contentType: "text/html",
        body: "<video muted playsinline></video>",
      });
    } else if (name === "index.m3u8") {
      await route.fulfill({
        contentType: "application/vnd.apple.mpegurl",
        body: "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:1,\nsegment0.ts\n#EXTINF:1,\nsegment1.ts\n#EXTINF:1,\nsegment2.ts\n#EXT-X-ENDLIST\n",
      });
    } else {
      const index = Number(name.match(/^segment([0-2])\.ts$/)?.[1]);
      if (!Number.isInteger(index)) {
        await route.abort();
        return;
      }
      if (index > 0) {
        delayed = true;
        await gate;
      }
      await route.fulfill({
        contentType: "video/mp2t",
        body: Buffer.from(syntheticHlsSegments[index], "base64"),
      });
    }
  });
  try {
    await page.goto(`${baseURL}/a07-fixture/`);
    await page.addScriptTag({ content: bundle });
    await page.evaluate(() => (window as any).stallProbe.load());
    await expect
      .poll(
        () => page.evaluate(() => (window as any).stallProbe.read().started),
        { timeout: 15000 },
      )
      .toBe(true);
    await expect.poll(() => delayed).toBe(true);
    await expect
      .poll(
        () => page.evaluate(() => (window as any).stallProbe.read().stalls),
        { timeout: 15000 },
      )
      .toBe(1);
    expect(await page.evaluate(() => (window as any).stallProbe.stop())).toBe(
      0,
    );
    const stopped = await page.evaluate(() =>
      (window as any).stallProbe.read(),
    );
    await page.waitForTimeout(1000);
    expect(
      await page.evaluate(() => (window as any).stallProbe.read()),
    ).toEqual(stopped);
  } finally {
    release();
  }
});
