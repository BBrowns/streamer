import { expect, test, type Locator, type Page } from "@playwright/test";
import { playbackPlanRequestSchema } from "@streamer/shared";
import {
  FIXTURE_USER_ID,
  FIXTURE_MOVIE_ID,
  installGoldenPathRoutes,
  type GoldenPathScenario,
} from "./fixtures";
import { expectAccessibleSurface } from "./accessibility";
import {
  expectNoHorizontalPageOverflow,
  loginToFixtureShell,
  settleVisualFrame,
} from "./ui-test-helpers";

async function loginAndOpenFixture(page: Page, scenario: GoldenPathScenario) {
  const controls = await loginToFixtureShell(page, { scenario });
  await expect.poll(controls.bridgeProbes).toBeGreaterThan(0);
  await page
    .getByTestId("home-hero")
    .getByRole("button", { name: "View details" })
    .click();
  await expect(page).toHaveURL(
    new RegExp(`/detail/movie/${FIXTURE_MOVIE_ID}$`),
  );
  await expect(page.getByRole("button", { name: "Play" })).toBeEnabled();
  return controls;
}

async function keepBrowserFixtureMediaAlive(page: Page) {
  await page.addInitScript(() => {
    const keepVideoAlive = (element: Element) => {
      if (element instanceof HTMLVideoElement) element.loop = true;
      element.querySelectorAll("video").forEach(keepVideoAlive);
    };

    document.querySelectorAll("video").forEach(keepVideoAlive);
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node instanceof Element) keepVideoAlive(node);
        }
      }
    });
    observer.observe(document, { childList: true, subtree: true });
  });
}

async function settleVisualTheme(
  page: Page,
  scheme: "dark" | "light",
  screenTestId: "settings-screen" | "search-screen",
) {
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
  const expectedBackground =
    scheme === "dark" ? "rgb(8,9,11)" : "rgb(243,242,239)";

  await expect
    .poll(() =>
      page
        .getByTestId(screenTestId)
        .evaluate((element) =>
          getComputedStyle(element).backgroundColor.replace(/\s/g, ""),
        ),
    )
    .toBe(expectedBackground);
  await settleVisualFrame(page);
}

async function expectPointerFocusWithoutKeyboardRing(locator: Locator) {
  await locator.click();
  const outline = await locator.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      style: style.outlineStyle,
      width: Number.parseFloat(style.outlineWidth || "0"),
    };
  });
  expect(outline.style === "none" || outline.width < 3).toBe(true);
}

async function focusWithKeyboard(
  page: Page,
  locator: Locator,
  maximumTabs = 24,
) {
  await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
  for (let index = 0; index < maximumTabs; index += 1) {
    await page.keyboard.press("Tab");
    if (
      await locator.evaluate(
        (element) => element === element.ownerDocument.activeElement,
      )
    ) {
      return;
    }
  }
  throw new Error(
    `Target did not receive keyboard focus after ${maximumTabs} Tabs.`,
  );
}

async function getElementBoxes(locator: Locator) {
  return locator.evaluateAll((elements) =>
    elements.map((element) => {
      const box = element.getBoundingClientRect();
      return {
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        right: box.right,
        bottom: box.bottom,
      };
    }),
  );
}

test("authentication owns the viewport without duplicate navigation", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/login");

  await expect(page.getByText("Welcome Back", { exact: true })).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByPlaceholder("Email")).toBeVisible();
  await expect(page.getByPlaceholder("Password")).toBeVisible();
  await expect(page.getByText("Sign In", { exact: true })).toHaveCount(1);
  await expect(page.getByRole("link", { name: "Home" })).toHaveCount(0);
  await expectNoHorizontalPageOverflow(page);

  await page.screenshot({
    path: testInfo.outputPath(`login-${testInfo.project.name}.png`),
    fullPage: true,
    animations: "disabled",
  });
});

test("onboarding setup remains shell-free and responsive", async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/onboarding/setup");

  await expect(page.getByText("Personalize", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Finish & Sign In" }),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "Home" })).toHaveCount(0);
  await expectNoHorizontalPageOverflow(page);

  await page.screenshot({
    path: testInfo.outputPath(`onboarding-${testInfo.project.name}.png`),
    fullPage: true,
    animations: "disabled",
  });
});

test("Home prefers a landscape backdrop and contains a poster-only fallback", async ({
  page,
}) => {
  await loginToFixtureShell(page);
  await expect(page.getByTestId("home-hero-backdrop")).toBeVisible();
  await expect(page.getByTestId("home-hero-contained-poster")).toHaveCount(0);

  const fallbackPage = await page.context().newPage();
  try {
    await loginToFixtureShell(fallbackPage, { scenario: "poster-only" });
    await expect(
      fallbackPage.getByTestId("home-hero-contained-poster"),
    ).toBeVisible();
    await expect(fallbackPage.getByTestId("home-hero-backdrop")).toHaveCount(0);
  } finally {
    await fallbackPage.close();
  }
});

test("Continue Watching keeps cinematic landscape geometry and a contained legacy fallback", async ({
  page,
}, testInfo) => {
  const progressResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/library/progress" &&
      response.request().method() === "GET",
  );
  await loginToFixtureShell(page, {
    fixture: { progress: "cinematic" },
  });
  const progressPayload = (await (await progressResponse).json()) as {
    items?: unknown[];
  };
  expect(progressPayload.items).toHaveLength(3);
  const cards = page.getByTestId("continue-watching-card");
  const artwork = page.getByTestId("continue-watching-artwork");

  await expect(cards).toHaveCount(3);
  await expect(page.getByTestId("continue-watching-backdrop")).toHaveCount(2);
  await expect(
    page.getByTestId("continue-watching-contained-poster"),
  ).toHaveCount(1);
  const fallbackFrameBox = await artwork.nth(2).boundingBox();
  const fallbackPosterBox = await page
    .getByTestId("continue-watching-contained-poster-artwork")
    .boundingBox();
  expect(fallbackFrameBox).not.toBeNull();
  expect(fallbackPosterBox).not.toBeNull();
  expect(fallbackPosterBox!.x + fallbackPosterBox!.width / 2).toBeGreaterThan(
    fallbackFrameBox!.x + fallbackFrameBox!.width * 0.62,
  );

  const artworkBox = await artwork.first().boundingBox();
  expect(artworkBox).not.toBeNull();
  expect(artworkBox!.width / artworkBox!.height).toBeCloseTo(16 / 9, 1);

  if (testInfo.project.name === "desktop-renderer") {
    const cardBox = await cards.first().boundingBox();
    expect(cardBox).not.toBeNull();
    expect(cardBox!.width).toBeCloseTo(400, 0);

    const quickActions = cards
      .first()
      .getByTestId("continue-watching-quick-actions");
    await expect
      .poll(() =>
        quickActions.evaluate(
          (element) => getComputedStyle(element).pointerEvents,
        ),
      )
      .toBe("none");
    await cards.first().hover();
    await expect
      .poll(() =>
        quickActions.evaluate(
          (element) => getComputedStyle(element).pointerEvents,
        ),
      )
      .toBe("auto");
    await cards
      .first()
      .getByRole("button", { name: "Resume Foundation" })
      .hover();
    await expect
      .poll(() =>
        quickActions.evaluate(
          (element) => getComputedStyle(element).pointerEvents,
        ),
      )
      .toBe("auto");
  }
});

test("horizontal topbar indicator follows each active label without widening the navigation", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name === "phone-web",
    "The compact shell uses native-style tab navigation.",
  );
  await loginToFixtureShell(page);
  const topbar = page.getByTestId("cinematic-topbar");
  await expect(topbar).toBeVisible();
  const initialBackground = await topbar.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  );

  await page.getByTestId("home-screen").evaluate((element) => {
    element.scrollTop = 420;
    element.dispatchEvent(new Event("scroll", { bubbles: true }));
  });

  await expect
    .poll(() =>
      topbar.evaluate((element) => getComputedStyle(element).backgroundColor),
    )
    .not.toBe(initialBackground);
  const topbarBox = await topbar.boundingBox();
  expect(topbarBox).not.toBeNull();
  expect(topbarBox!.y).toBe(0);

  const tabs = [
    { label: "Home", href: "/" },
    { label: "Library", href: "/library" },
    { label: "Downloads", href: "/downloads" },
  ];
  const measureNaturalNavigationWidth = async () => {
    const links = await Promise.all(
      tabs.map(({ label }) =>
        topbar.getByRole("link", { name: label, exact: true }).boundingBox(),
      ),
    );
    const labels = await Promise.all(
      tabs.map(({ label }) =>
        topbar
          .getByRole("link", { name: label, exact: true })
          .getByText(label, { exact: true })
          .boundingBox(),
      ),
    );
    expect(links.every(Boolean)).toBe(true);
    expect(labels.every(Boolean)).toBe(true);
    const gap = await topbar
      .getByRole("link", { name: "Home", exact: true })
      .evaluate((element) => {
        const navigation = element.parentElement;
        return navigation
          ? Number.parseFloat(getComputedStyle(navigation).columnGap) || 0
          : 0;
      });
    const groupWidth =
      links[links.length - 1]!.x + links[links.length - 1]!.width - links[0]!.x;
    const naturalWidth =
      labels.reduce((total, box) => total + box!.width, 0) + gap * 2;

    expect(
      Math.abs(groupWidth - naturalWidth),
      `navigation group ${groupWidth}px should contain only ${naturalWidth}px of labels and existing gaps`,
    ).toBeLessThanOrEqual(2);
    return groupWidth;
  };

  let homeNavigationWidth: number | null = null;
  for (const [index, { label, href }] of [...tabs].entries()) {
    const tab = topbar.getByRole("link", { name: label, exact: true });
    if (index > 0) {
      await tab.click();
      await expect(page).toHaveURL(
        href === "/" ? /\/$/ : new RegExp(`${href}/?$`),
      );
    }

    const labelElement = tab.getByText(label, { exact: true });
    const indicator = tab.getByTestId("topbar-active-indicator");
    await expect(indicator).toBeVisible();
    await expect(topbar.getByTestId("topbar-active-indicator")).toHaveCount(1);
    const [labelBox, indicatorBox] = await Promise.all([
      labelElement.boundingBox(),
      indicator.boundingBox(),
    ]);
    expect(labelBox).not.toBeNull();
    expect(indicatorBox).not.toBeNull();
    expect(Math.abs(indicatorBox!.width - labelBox!.width)).toBeLessThanOrEqual(
      1,
    );
    expect(
      Math.abs(
        indicatorBox!.x +
          indicatorBox!.width / 2 -
          (labelBox!.x + labelBox!.width / 2),
      ),
    ).toBeLessThanOrEqual(1);
    expect(indicatorBox!.y).toBeGreaterThanOrEqual(
      labelBox!.y + labelBox!.height - 1,
    );
    const navigationWidth = await measureNaturalNavigationWidth();
    if (homeNavigationWidth === null) homeNavigationWidth = navigationWidth;
    else expect(navigationWidth).toBeCloseTo(homeNavigationWidth, 0);

    const hoverTarget = tabs[(index + 1) % tabs.length];
    const hoverTab = topbar.getByRole("link", {
      name: hoverTarget.label,
      exact: true,
    });
    const hoverLabel = hoverTab.getByText(hoverTarget.label, { exact: true });
    const activeLabelColor = await labelElement.evaluate(
      (element) => getComputedStyle(element).color,
    );
    const inactiveLabelColor = await hoverLabel.evaluate(
      (element) => getComputedStyle(element).color,
    );
    const idleBackground = await hoverTab.evaluate(
      (element) => getComputedStyle(element).backgroundColor,
    );
    expect(inactiveLabelColor).not.toBe(activeLabelColor);
    await hoverTab.hover();
    await expect
      .poll(() =>
        hoverLabel.evaluate((element) => getComputedStyle(element).color),
      )
      .toBe(activeLabelColor);
    expect(
      await hoverTab.evaluate(
        (element) => getComputedStyle(element).backgroundColor,
      ),
    ).toBe(idleBackground);
    if (index === 0) {
      await page.screenshot({
        path: testInfo.outputPath("topbar-navigation-hover.png"),
        animations: "disabled",
      });
    }
    await page.mouse.move(0, 0);

    await page.screenshot({
      path: testInfo.outputPath(
        `topbar-${href === "/" ? "home" : href.slice(1)}.png`,
      ),
      animations: "disabled",
    });
  }

  await page.goto("/notifications");
  await expect(topbar).toBeVisible();
  await expect(topbar.getByTestId("topbar-active-indicator")).toHaveCount(0);
  await expect
    .poll(() => measureNaturalNavigationWidth())
    .toBeCloseTo(homeNavigationWidth!, 0);
  await page.screenshot({
    path: testInfo.outputPath("topbar-notifications.png"),
    animations: "disabled",
  });
});

test("desktop notification bell opens a compact popover and restores focus", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop-renderer",
    "Compact notifications use their routed mobile presentation.",
  );
  await loginToFixtureShell(page, {
    fixture: { notifications: "populated" },
  });
  const trigger = page.getByRole("button", {
    name: "Notifications, 2 unread",
  });
  await trigger.click();

  const popover = page.getByTestId("desktop-notifications-menu");
  await expect(popover).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
  const popoverBox = await popover.boundingBox();
  expect(popoverBox).not.toBeNull();
  expect(popoverBox!.width).toBeLessThanOrEqual(380);
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test("browse to detail and Play reaches a direct player", async ({ page }) => {
  const controls = await loginAndOpenFixture(page, "direct");
  await page.getByRole("button", { name: "Play" }).click();

  await expect(page).toHaveURL(/\/player$/);
  await expect(page.getByTestId("player-screen")).toBeVisible();
  await expect(page.locator("video")).toBeVisible();

  expect(controls.plannerRequests).toHaveLength(1);
  expect(
    playbackPlanRequestSchema.parse(controls.plannerRequests[0]),
  ).toMatchObject({
    type: "movie",
    id: FIXTURE_MOVIE_ID,
    action: "play",
    deviceProfile: { platform: "web" },
  });
});

test("a no-peers torrent automatically falls back to a direct candidate", async ({
  page,
}) => {
  const controls = await loginAndOpenFixture(page, "torrent-fallback");
  await page.getByRole("button", { name: "Play" }).click();

  await expect(page).toHaveURL(/\/player$/);
  await expect(page.getByTestId("player-screen")).toBeVisible();
  expect(controls.gatewayJobsCreated()).toBe(1);
  expect(controls.plannerRequests[0]?.action).toBe("play");
});

test("no peers is recoverable through in-player source selection", async ({
  page,
}, testInfo) => {
  const controls = await loginAndOpenFixture(page, "no-peers");
  await page.getByRole("button", { name: "Play" }).click();

  await expect(page.getByText("No Peers Found")).toBeVisible();
  const chooseSource = page.getByRole("button", {
    name: "Choose another source",
  });
  await expect(chooseSource).toBeVisible();
  await expect(page.getByRole("button", { name: "Go Back" })).toBeVisible();
  await expect(page).toHaveURL(/\/player$/);
  expect(controls.gatewayJobsCreated()).toBe(1);

  await page.screenshot({
    path: testInfo.outputPath(`player-recovery-${testInfo.project.name}.png`),
    animations: "disabled",
  });
  await chooseSource.click();
  await expect(page).toHaveURL(/\/player$/);
  const sourceOverlay = page.getByTestId("more-sources-overlay");
  await expect(sourceOverlay).toBeVisible();
  await page.getByRole("button", { name: "Close" }).click();
  await expect(sourceOverlay).toBeHidden();
  await expect(page.getByText("No Peers Found")).toBeVisible();
  await expect(page).toHaveURL(/\/player$/);

  await chooseSource.click();
  await expect(sourceOverlay).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sourceOverlay).toBeHidden();
  await expect(page.getByText("No Peers Found")).toBeVisible();
  await expect(page).toHaveURL(/\/player$/);

  await chooseSource.click();
  await expect(sourceOverlay).toBeVisible();
  const sourceChoice = page.getByRole("button", {
    name: /1080P, EN, Ready on this device/,
  });
  await expect(sourceChoice).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath(
      `player-source-overlay-${testInfo.project.name}.png`,
    ),
    animations: "disabled",
  });
  await sourceChoice.click();

  await expect(sourceOverlay).toBeHidden();
  await expect(page).toHaveURL(/\/player$/);
  await expect(page.locator("video")).toBeVisible();
  await expect(page.getByText("No Peers Found")).toHaveCount(0);
  expect(controls.gatewayJobsCreated()).toBe(1);
});

test("selecting a source from regular Detail opens Player", async ({
  page,
}) => {
  await loginAndOpenFixture(page, "direct");

  await page.getByRole("button", { name: "Show more sources" }).click();
  const sourceChoice = page.getByRole("button", {
    name: /Best available, 1080P, EN, Ready on this device/,
  });
  await expect(sourceChoice).toBeVisible();
  await sourceChoice.click();

  await expect(page).toHaveURL(/\/player$/);
  await expect(page.getByTestId("player-screen")).toBeVisible();
});

test("player launch exposes the real control chrome", async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await loginAndOpenFixture(page, "direct");
  await page.getByRole("button", { name: "Play" }).click();

  await expect(page.getByTestId("player-screen")).toBeVisible();
  const playControl = page.getByRole("button", { name: "Play playback" });
  const pauseControl = page.getByRole("button", { name: "Pause playback" });
  await expect(playControl.or(pauseControl)).toBeVisible();
  if (await pauseControl.isVisible()) {
    await pauseControl.click();
  }
  await expect(playControl).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Playback settings" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Playback settings" }),
  ).toHaveCount(1);
  await expect(
    page.getByRole("button", { name: "Audio, subtitles, and source" }),
  ).toHaveCount(0);
  await expect(page.getByText(/empty string/i)).toHaveCount(0);

  const hitZones = [
    page.getByTestId("player-hit-zone-left"),
    page.getByTestId("player-hit-zone-center"),
    page.getByTestId("player-hit-zone-right"),
  ];
  for (const zone of hitZones) {
    await expect(zone).toHaveAttribute("tabindex", "-1");
    expect(
      await zone.evaluate((element) => {
        const style = getComputedStyle(element);
        return style.outlineStyle === "none" || style.outlineWidth === "0px";
      }),
    ).toBe(true);
  }

  if (testInfo.project.name === "phone-web") {
    const statusRow = page.getByTestId("player-controls-status-row");
    const actionRow = page.getByTestId("player-controls-action-row");
    const [statusBox, actionBox] = await Promise.all([
      statusRow.boundingBox(),
      actionRow.boundingBox(),
    ]);
    expect(statusBox).not.toBeNull();
    expect(actionBox).not.toBeNull();
    expect(actionBox!.y).toBeGreaterThanOrEqual(
      statusBox!.y + statusBox!.height - 1,
    );
  }

  if (testInfo.project.name === "desktop-renderer") {
    const close = page.getByRole("button", { name: "Close" });
    const seekBack = page.getByRole("button", {
      name: /Seek back/,
    });
    const settings = page.getByRole("button", {
      name: "Playback settings",
    });
    const progress = page.getByRole("slider", {
      name: /Playback progress/,
    });
    const [playBox, closeBox, seekBackBox, settingsBox, progressBox] =
      await Promise.all([
        playControl.boundingBox(),
        close.boundingBox(),
        seekBack.boundingBox(),
        settings.boundingBox(),
        progress.boundingBox(),
      ]);
    for (const box of [
      playBox,
      closeBox,
      seekBackBox,
      settingsBox,
      progressBox,
    ]) {
      expect(box).not.toBeNull();
    }
    expect(playBox!.width).toBeLessThanOrEqual(68);
    expect(playBox!.height).toBeLessThanOrEqual(68);
    expect(closeBox!.width).toBeLessThanOrEqual(48);
    expect(closeBox!.height).toBeLessThanOrEqual(48);
    expect(seekBackBox!.width).toBeLessThanOrEqual(52);
    expect(seekBackBox!.height).toBeLessThanOrEqual(52);
    expect(progressBox!.y).toBeGreaterThan(800);
    expect(settingsBox!.y).toBeLessThanOrEqual(72);
  }

  await page.screenshot({
    path: testInfo.outputPath(`player-preview-${testInfo.project.name}.png`),
    animations: "disabled",
  });
});

test("player timeline preview and adaptive settings remain usable", async ({
  page,
}, testInfo) => {
  test.skip(
    !["phone-web", "desktop-renderer"].includes(testInfo.project.name),
    "Focused player visual evidence is captured at compact and large widths.",
  );
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  // Keep the short direct fixture alive while the desktop settings flow
  // exercises diagnostics and subtitle controls.
  await keepBrowserFixtureMediaAlive(page);
  await loginAndOpenFixture(page, "direct");
  await page.getByRole("button", { name: "Play" }).click();

  await expect(page).toHaveURL(/\/player$/);
  const playerScreen = page.getByTestId("player-screen");
  await expect(playerScreen).toBeVisible();
  // Pointer movement reveals the chrome; a click would toggle it closed.
  await playerScreen.hover({ position: { x: 8, y: 8 } });
  const timeline = page.getByTestId("player-progress-slider");
  await expect(timeline).toBeVisible();
  await expect(timeline).toHaveAttribute("aria-label", "Playback progress");
  const timelineBox = await timeline.boundingBox();
  expect(timelineBox).not.toBeNull();
  await page.mouse.move(
    timelineBox!.x + timelineBox!.width * 0.64,
    timelineBox!.y + timelineBox!.height / 2,
  );
  await expect(page.getByTestId("player-timeline-preview")).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath(
      `player-scrubbing-preview-${testInfo.project.name}.png`,
    ),
    animations: "disabled",
  });

  await page.getByRole("button", { name: "Playback settings" }).click();
  await expect(page.getByTestId("player-settings-sheet")).toBeVisible();
  await page.getByRole("button", { name: "Playback diagnostics" }).click();
  const diagnosticsScroll = page.getByTestId(
    "player-settings-diagnostics-scroll",
  );
  await expect(diagnosticsScroll).toBeVisible();
  const lastDiagnostic = diagnosticsScroll.getByText("Subtitle providers", {
    exact: true,
  });
  await lastDiagnostic.scrollIntoViewIfNeeded();
  await expect(lastDiagnostic).toBeInViewport();
  expect(
    await diagnosticsScroll.evaluate((element) => element.scrollTop),
  ).toBeGreaterThan(0);
  const diagnosticsBack = page.getByRole("button", {
    name: "Back to playback settings",
  });
  if (testInfo.project.name === "desktop-renderer") {
    await expect(diagnosticsBack).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(diagnosticsBack).toBeFocused();
  }
  await diagnosticsBack.click();
  await page.getByRole("tab", { name: "Subtitles" }).click();
  await expect(
    page.getByRole("button", { name: "Reset subtitle style" }),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath(`player-settings-${testInfo.project.name}.png`),
    animations: "disabled",
  });
});

test("playback diagnostics reaches the last row in a short sheet", async ({
  page,
}, testInfo) => {
  test.skip(
    !["phone-web", "desktop-renderer"].includes(testInfo.project.name),
    "Check compact and desktop overlay layouts.",
  );
  test.setTimeout(60_000);
  await page.setViewportSize(
    testInfo.project.name === "phone-web"
      ? { width: 380, height: 497 }
      : { width: 1280, height: 636 },
  );
  await page.emulateMedia({ reducedMotion: "reduce" });
  await keepBrowserFixtureMediaAlive(page);
  await loginAndOpenFixture(page, "direct");
  await page.getByRole("button", { name: "Play" }).click();
  await expect(page.getByTestId("player-screen")).toBeVisible();
  await page.getByTestId("player-screen").hover({ position: { x: 8, y: 8 } });
  await page.getByRole("button", { name: "Playback settings" }).click();
  await page.getByRole("button", { name: "Playback diagnostics" }).click();

  const sheet = page.getByTestId("player-settings-sheet");
  const scroll = page.getByTestId("player-settings-diagnostics-scroll");
  const last = scroll.getByText("Subtitle providers", { exact: true });
  await scroll.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(last).toBeInViewport({ ratio: 1 });
  const [sheetBox, scrollBox, lastBox] = await Promise.all([
    sheet.boundingBox(),
    scroll.boundingBox(),
    last.boundingBox(),
  ]);
  expect(sheetBox).not.toBeNull();
  expect(scrollBox).not.toBeNull();
  expect(lastBox).not.toBeNull();
  expect(scrollBox!.y + scrollBox!.height).toBeLessThanOrEqual(
    sheetBox!.y + sheetBox!.height + 1,
  );
  expect(lastBox!.y + lastBox!.height).toBeLessThanOrEqual(
    sheetBox!.y + sheetBox!.height + 1,
  );
});

test("player volume owns its browser keyboard controls", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop-renderer",
    "Player keyboard ownership is a desktop browser contract.",
  );
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  // The direct fixture is only 520ms long. Keep this browser-only keyboard
  // contract alive long enough to exercise every control without the source
  // ending and triggering the normal fallback teardown.
  await keepBrowserFixtureMediaAlive(page);
  await loginAndOpenFixture(page, "direct");
  await page.getByRole("button", { name: "Play" }).click();

  await expect(page).toHaveURL(/\/player$/);
  await expect(page.getByTestId("player-screen")).toBeVisible();
  const pause = page.getByRole("button", { name: "Pause playback" });
  const volume = page.getByRole("slider", { name: "Volume" });
  // The player starts playback asynchronously. Wait for that stable state so
  // this test measures keyboard ownership instead of racing the initial
  // Play -> Pause label transition.
  await expect(pause).toBeVisible();
  await expect(volume).toBeVisible();

  await focusWithKeyboard(page, volume);
  await expect(volume).toBeFocused();
  const focusOutline = await volume.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      style: style.outlineStyle,
      width: Number.parseFloat(style.outlineWidth || "0"),
    };
  });
  expect(focusOutline.style).toBe("solid");
  expect(focusOutline.width).toBeGreaterThanOrEqual(3);

  await page.keyboard.press("Home");
  await expect(volume).toHaveAttribute("aria-valuenow", "0");
  await page.keyboard.press("ArrowRight");
  await expect(volume).toHaveAttribute("aria-valuenow", "10");
  await page.keyboard.press("ArrowUp");
  await expect(volume).toHaveAttribute("aria-valuenow", "20");
  await page.keyboard.press("ArrowLeft");
  await expect(volume).toHaveAttribute("aria-valuenow", "10");
  await page.keyboard.press("ArrowDown");
  await expect(volume).toHaveAttribute("aria-valuenow", "0");
  await page.keyboard.press("End");
  await expect(volume).toHaveAttribute("aria-valuenow", "100");

  // Space belongs to the focused adjustable control and must not bubble into
  // the global play/pause shortcut.
  await page.keyboard.press("Space");
  await expect(volume).toBeFocused();
  await expect(pause).toBeVisible();
});

test("Escape cancels source preparation through the active session", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop-renderer",
    "Escape cancellation is a desktop keyboard contract.",
  );
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  const controls = await loginAndOpenFixture(page, "preparing-cancellable");
  await page.getByRole("button", { name: "Play" }).click();

  await expect(page).toHaveURL(/\/player$/);
  await expect.poll(controls.gatewayJobsCreated).toBeGreaterThan(0);
  const cancel = page.getByRole("button", {
    name: "Cancel source preparation",
  });
  await expect(cancel).toBeVisible();
  expect(controls.gatewayJobsCancelled()).toBe(0);
  const cancelBox = await cancel.boundingBox();
  expect(cancelBox).not.toBeNull();
  expect(cancelBox!.y).toBeLessThanOrEqual(32);
  expect(cancelBox!.x + cancelBox!.width).toBeGreaterThanOrEqual(1380);
  await expect(page.getByText("1 peers", { exact: true })).toBeVisible();
  await expect(page.getByText(/^\d+%$/)).toHaveCount(0);

  await page.screenshot({
    path: testInfo.outputPath(
      `player-preparation-cancellable-${testInfo.project.name}.png`,
    ),
    animations: "disabled",
  });

  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(
    new RegExp(`/detail/movie/${FIXTURE_MOVIE_ID}$`),
  );
  await expect.poll(controls.gatewayJobsCancelled).toBeGreaterThan(0);
});

test("bridge unavailable produces a recoverable player state", async ({
  page,
}) => {
  await loginAndOpenFixture(page, "bridge-unavailable");
  await page.getByRole("button", { name: "Play" }).click();

  await expect(page).toHaveURL(/\/player$/);
  await expect(page.getByText("Bridge Not Ready")).toBeVisible();
  await page.getByRole("button", { name: "More options" }).click();
  const sourcesDevices = page.getByRole("button", {
    name: "Sources & Devices",
  });
  await expect(sourcesDevices).toBeVisible();
  await sourcesDevices.click();
  await expect(page).toHaveURL(/\/settings\/sources$/);
});

test("download eligibility uses a planner action", async ({ page }) => {
  const downloadControls = await loginAndOpenFixture(
    page,
    "download-unsupported",
  );
  const plannerRequestCount = downloadControls.plannerRequests.length;
  await page.getByRole("button", { name: "Download" }).click();
  await expect(page.getByText("No compatible viewing option")).toBeVisible();
  expect(downloadControls.plannerRequests.slice(plannerRequestCount)).toEqual(
    expect.arrayContaining([expect.objectContaining({ action: "download" })]),
  );
});

test("cast eligibility uses a planner action and lists displays", async ({
  page,
}) => {
  const castControls = await installGoldenPathRoutes(page, "cast-ready");
  await page.goto("/login");
  await page.getByPlaceholder("Email").fill("qa@example.test");
  await page.getByPlaceholder("Password").fill("fixture-password");
  await page.getByTestId("login-submit").click();
  await expect(page.getByTestId("home-screen")).toBeVisible();
  await page
    .getByTestId("home-hero")
    .getByRole("button", { name: "View details" })
    .click();
  await expect(page).toHaveURL(
    new RegExp(`/detail/movie/${FIXTURE_MOVIE_ID}$`),
  );
  const plannerRequestCount = castControls.plannerRequests.length;
  await page.getByRole("button", { name: "Cast to device" }).click();
  const castDialog = page.getByRole("dialog");
  await expect(castDialog.getByText("Cast", { exact: true })).toBeVisible();
  await expect(castDialog.getByText("Golden Path Adventure")).toBeVisible();
  await expect(
    castDialog.getByText("Source ready. Choose a display."),
  ).toBeVisible();
  await expect(castDialog.getByText("Fixture Living Room")).toBeVisible();
  // Detail preflight may finish a play request after the cast request.
  // Require a new cast plan without depending on concurrent request order.
  expect(castControls.plannerRequests.slice(plannerRequestCount)).toEqual(
    expect.arrayContaining([expect.objectContaining({ action: "cast" })]),
  );
});

test("primary surfaces remain responsive and keyboard accessible", async ({
  page,
}, testInfo) => {
  await installGoldenPathRoutes(page, "direct");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/login");
  await page.getByPlaceholder("Email").fill("qa@example.test");
  await page.getByPlaceholder("Password").fill("fixture-password");
  await page.getByTestId("login-submit").click();
  await expect(page.getByTestId("home-screen")).toBeVisible();

  const hero = page.getByTestId("home-hero");
  const heroPrimaryAction = hero.getByTestId("home-hero-primary-action");
  await focusWithKeyboard(page, heroPrimaryAction);
  await expect(heroPrimaryAction).toBeFocused();
  expect(await page.locator("button button").count()).toBe(0);
  expect(
    await heroPrimaryAction.evaluate((element) => {
      const style = getComputedStyle(element);
      return (
        style.outlineStyle !== "none" &&
        Number.parseFloat(style.outlineWidth || "0") >= 3
      );
    }),
  ).toBe(true);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(await page.evaluate(() => window.innerWidth + 1));
  await page.screenshot({
    path: testInfo.outputPath(`home-${testInfo.project.name}.png`),
    fullPage: true,
    animations: "disabled",
  });

  if (testInfo.project.name === "phone-web") {
    await page.getByRole("tab", { name: "Downloads" }).click();
  } else {
    await page.getByRole("link", { name: "Downloads" }).click();
  }
  await expect(page).toHaveURL(/\/downloads$/);
  const emptyAction = page.getByRole("button", {
    name: "Browse movies and shows",
  });
  const smartDownloads = page.getByText("Smart Downloads", { exact: true });
  await expect(emptyAction).toBeVisible();
  await expect(smartDownloads).toBeVisible();
  const actionBox = await emptyAction.boundingBox();
  const panelTitleBox = await smartDownloads.boundingBox();
  expect(actionBox).not.toBeNull();
  expect(panelTitleBox).not.toBeNull();
  expect(panelTitleBox!.y).toBeGreaterThanOrEqual(
    actionBox!.y + actionBox!.height,
  );
  await page.screenshot({
    path: testInfo.outputPath(`downloads-${testInfo.project.name}.png`),
    fullPage: true,
    animations: "disabled",
  });
});

test("pointer focus stays quiet while keyboard focus remains explicit", async ({
  page,
}, testInfo) => {
  await loginToFixtureShell(page);
  const isCompact = testInfo.project.name === "phone-web";
  const searchNavigation = isCompact
    ? page.getByRole("tab", { name: "Search" })
    : page.getByTestId("cinematic-topbar").getByRole("button", {
        name: "Search",
      });

  if (isCompact) {
    // The mobile-web project has touch enabled, so a tap is not treated as a
    // pointer-focus assertion. Pointer modality is covered by the other three
    // window projects.
    await searchNavigation.tap();
    await expect(page).toHaveURL(/\/search$/);
    await page.keyboard.press("Tab");
  } else {
    await expectPointerFocusWithoutKeyboardRing(searchNavigation);
    await expect(page.getByTestId("command-palette")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("command-palette")).toHaveCount(0);
    await focusWithKeyboard(page, searchNavigation);
  }

  const focused = page.locator(":focus");
  await expect(focused).toBeVisible();
  await expect
    .poll(() =>
      focused.evaluate((element) => {
        const style = getComputedStyle(element);
        return (
          style.outlineStyle !== "none" &&
          Number.parseFloat(style.outlineWidth || "0") >= 3
        );
      }),
    )
    .toBe(true);

  if (!isCompact) {
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("command-palette")).toBeVisible();
  }
});

test("Library grid uses bounded fixed cards at every window class", async ({
  page,
}, testInfo) => {
  await loginToFixtureShell(page);
  await page.goto("/library");

  const cards = page.locator('[data-testid^="library-card-library:"]');
  await expect(cards).toHaveCount(9);
  await settleVisualFrame(page);

  const boxes = await getElementBoxes(cards);
  const firstRow = boxes
    .filter((box) => Math.abs(box.y - boxes[0].y) <= 2)
    .sort((left, right) => left.x - right.x);
  const expectedColumns: Record<string, { minimum: number; maximum: number }> =
    {
      "phone-web": { minimum: 2, maximum: 2 },
      "tablet-portrait-web": { minimum: 3, maximum: 3 },
      "tablet-landscape-web": { minimum: 4, maximum: 5 },
      "desktop-renderer": { minimum: 5, maximum: 7 },
    };
  const expectedGutters: Record<string, number> = {
    "phone-web": 20,
    "tablet-portrait-web": 24,
    "tablet-landscape-web": 40,
    "desktop-renderer": 56,
  };
  const expected = expectedColumns[testInfo.project.name];

  expect(firstRow.length).toBeGreaterThanOrEqual(expected.minimum);
  expect(firstRow.length).toBeLessThanOrEqual(expected.maximum);
  expect(firstRow[0].x).toBe(expectedGutters[testInfo.project.name]);
  for (const box of firstRow) {
    expect(Math.abs(box.width - firstRow[0].width)).toBeLessThanOrEqual(1);
    expect(box.width).toBeGreaterThanOrEqual(112);
    expect(box.width).toBeLessThanOrEqual(220);
  }
  for (let index = 1; index < firstRow.length; index += 1) {
    const gap = firstRow[index].x - firstRow[index - 1].right;
    expect(gap).toBeGreaterThanOrEqual(15);
    expect(gap).toBeLessThanOrEqual(17);
  }
  if (testInfo.project.name === "desktop-renderer") {
    expect(firstRow[0].width).toBeGreaterThanOrEqual(180);
  }
  await expectNoHorizontalPageOverflow(page);
});

test("desktop media rails bound navigation and reveal the final caption", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop-renderer",
    "Pointer arrows are a large-screen contract; compact layouts use touch swipe.",
  );
  await loginToFixtureShell(page);

  const rail = page.getByTestId("catalog-rail-fixture-addon-movie-featured");
  await expect(rail).toBeVisible();
  const back = rail.getByRole("button", { name: "Scroll left" });
  const forward = rail.getByRole("button", { name: "Scroll right" });
  await expect(back).toBeDisabled();
  await expect(forward).toBeEnabled();

  for (
    let attempt = 0;
    attempt < 10 && (await forward.isEnabled());
    attempt += 1
  ) {
    await forward.click();
    await page.waitForTimeout(250);
  }
  await expect(forward).toBeDisabled();
  await expect(back).toBeEnabled();

  const lastCard = rail.locator("[data-catalog-card]").last();
  const [railBox, lastCardBox] = await Promise.all([
    rail.boundingBox(),
    lastCard.boundingBox(),
  ]);
  expect(railBox).not.toBeNull();
  expect(lastCardBox).not.toBeNull();
  expect(lastCardBox!.x).toBeGreaterThanOrEqual(railBox!.x - 1);
  expect(lastCardBox!.x + lastCardBox!.width).toBeLessThanOrEqual(
    railBox!.x + railBox!.width + 1,
  );
  expect(lastCardBox!.y + lastCardBox!.height).toBeLessThanOrEqual(
    railBox!.y + railBox!.height + 1,
  );
});

test("Living Cinema Settings uses an adaptive dashboard and focused detail panes", async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await loginToFixtureShell(page);
  await page.goto("/settings");

  await expect(page.getByTestId("settings-screen")).toBeVisible();
  await settleVisualTheme(page, "dark", "settings-screen");
  await expectNoHorizontalPageOverflow(page);
  if (testInfo.project.name === "phone-web") {
    await expect(page.getByTestId("settings-overview")).toBeVisible();
  } else {
    await expect(page.getByTestId("settings-dashboard")).toBeVisible();
    if (testInfo.project.name === "desktop-renderer") {
      const [appearanceBox, playbackBox] = await Promise.all([
        page.getByTestId("settings-dashboard-appearance").boundingBox(),
        page.getByTestId("settings-dashboard-playback").boundingBox(),
      ]);
      expect(appearanceBox).not.toBeNull();
      expect(playbackBox).not.toBeNull();
      expect(playbackBox!.x).toBeGreaterThan(appearanceBox!.x);
    }
  }
  await page.screenshot({
    path: testInfo.outputPath(
      `settings-overview-dark-${testInfo.project.name}.png`,
    ),
    fullPage: true,
    animations: "disabled",
  });

  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.reload();
  await expect(page.getByTestId("settings-screen")).toBeVisible();
  await settleVisualTheme(page, "light", "settings-screen");
  await page.screenshot({
    path: testInfo.outputPath(
      `settings-overview-light-${testInfo.project.name}.png`,
    ),
    fullPage: true,
    animations: "disabled",
  });

  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.reload();
  await settleVisualTheme(page, "dark", "settings-screen");

  if (testInfo.project.name === "phone-web") {
    await page.getByTestId("settings-category-playback").click();
  } else {
    await page.goto("/settings/playback");
  }
  await expect(page).toHaveURL(/\/settings\/playback$/);
  await expect(page.getByTestId("settings-detail-playback")).toBeVisible();
  await expectNoHorizontalPageOverflow(page);
  await page.screenshot({
    path: testInfo.outputPath(
      `settings-playback-dark-${testInfo.project.name}.png`,
    ),
    fullPage: true,
    animations: "disabled",
  });

  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.reload();
  await expect(page.getByTestId("settings-detail-playback")).toBeVisible();
  await settleVisualTheme(page, "light", "settings-screen");
  await page.screenshot({
    path: testInfo.outputPath(
      `settings-playback-light-${testInfo.project.name}.png`,
    ),
    fullPage: true,
    animations: "disabled",
  });
});

test("Sources and Advanced expose mutually exclusive responsibilities", async ({
  page,
}) => {
  await loginToFixtureShell(page);

  await page.goto("/settings/sources");
  const sources = page.getByTestId("sources-consumer-section");
  await expect(sources).toBeVisible();
  await expect(sources.getByText("Content Add-ons")).toBeVisible();
  await expect(sources.getByText("Local Playback Service")).toBeVisible();
  await expect(sources.getByText("Casting & Devices")).toBeVisible();
  await expect(page.getByTestId("sources-advanced-section")).toHaveCount(0);
  await expectNoHorizontalPageOverflow(page);

  await page.goto("/settings/advanced");
  const advanced = page.getByTestId("sources-advanced-section");
  await expect(advanced).toBeVisible();
  await expect(
    advanced.getByText("Connection settings", { exact: true }),
  ).toBeVisible();
  await expect(
    advanced.getByText("Playback service maintenance", { exact: true }),
  ).toBeVisible();
  await expect(
    advanced.getByText("Ready to play", { exact: true }),
  ).toHaveCount(0);
  await expect(page.getByTestId("sources-consumer-section")).toHaveCount(0);
  await expectNoHorizontalPageOverflow(page);
});

test("key non-media UI states meet WCAG A/AA accessibility rules", async ({
  page,
}, testInfo) => {
  test.skip(
    !["phone-web", "desktop-renderer"].includes(testInfo.project.name),
    "Axe covers the compact and large window classes; visual golden paths cover the intermediate layouts.",
  );

  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await loginToFixtureShell(page);
  await expect(page.getByTestId("home-screen")).toBeVisible();
  if (testInfo.project.name === "phone-web") {
    for (const label of ["Home", "Search", "Library", "Downloads"]) {
      const tab = page.getByRole("tab", { name: label });
      await expect(tab).toBeVisible();
      const geometry = await tab.evaluate((element) => {
        const labelNode = Array.from(element.querySelectorAll("*")).find(
          (node) =>
            node.textContent?.trim() === element.getAttribute("aria-label") &&
            node.children.length === 0,
        );
        if (!labelNode) throw new Error("Tab label not found");
        const labelRect = labelNode.getBoundingClientRect();
        const tabRect = element.getBoundingClientRect();
        return {
          labelTop: labelRect.top,
          labelBottom: labelRect.bottom,
          tabTop: tabRect.top,
          tabBottom: tabRect.bottom,
          viewportBottom: window.innerHeight,
          clientHeight: labelNode.clientHeight,
          scrollHeight: labelNode.scrollHeight,
        };
      });
      expect(geometry.labelTop).toBeGreaterThanOrEqual(geometry.tabTop);
      expect(geometry.scrollHeight).toBeLessThanOrEqual(geometry.clientHeight);
      expect(geometry.labelBottom).toBeLessThanOrEqual(geometry.tabBottom);
      expect(geometry.labelBottom).toBeLessThanOrEqual(geometry.viewportBottom);
    }
  }
  await expectAccessibleSurface(page, '[data-testid="home-screen"]', "Home");

  await page.goto("/settings/playback");
  await expect(page.getByTestId("settings-detail-playback")).toBeVisible();
  await expectAccessibleSurface(
    page,
    '[data-testid="settings-screen"]',
    "Settings playback",
  );

  await page.goto("/search?q=Golden");
  await expect(page.getByTestId("search-results-grid")).toBeVisible();
  const loadedSearchCard = page.getByTestId(
    `search-result-movie-${FIXTURE_MOVIE_ID}`,
  );
  await expect(loadedSearchCard.locator("img")).toHaveCount(1);
  await expect(loadedSearchCard).toHaveAccessibleName(
    "Golden Path Adventure, Movie, 2026, 8.8",
  );
  await expectAccessibleSurface(
    page,
    '[data-testid="search-screen"]',
    "Search results",
  );

  if (testInfo.project.name === "phone-web") return;

  await page.keyboard.press("Meta+k");
  const commandPalette = page.getByTestId("command-palette");
  await expect(commandPalette).toBeVisible();
  await expectAccessibleSurface(page, '[role="dialog"]', "Command palette");
});

test("catalog and search cards remain accessible when poster artwork fails", async ({
  page,
}, testInfo) => {
  test.skip(
    !["phone-web", "desktop-renderer"].includes(testInfo.project.name),
    "The card accessibility check covers compact and large window classes.",
  );

  await loginToFixtureShell(page);
  let failedPosters = 0;
  await page.route("**/golden-path-poster.svg", async (route) => {
    failedPosters += 1;
    await route.abort();
  });
  await page.reload();
  await expect(page.getByTestId("home-screen")).toBeVisible();
  await expect.poll(() => failedPosters).toBeGreaterThan(0);

  if (testInfo.project.name === "desktop-renderer") {
    const catalogCard = page
      .locator('[data-catalog-card="true"]')
      .filter({ hasText: "Second Fixture" })
      .first();
    await expect(catalogCard).toBeVisible();
    await expect(catalogCard.locator("img")).toHaveCount(0);
    await expect(catalogCard).toHaveAccessibleName(
      "Movie, Second Fixture, 2026, 8.8",
    );
    await expect(
      catalogCard.locator("..").getByText("Second Fixture", { exact: true }),
    ).toHaveCount(2);
    await expectAccessibleSurface(
      page,
      '[data-testid="home-screen"]',
      "Home without poster artwork",
    );
    if (process.env.STREAMER_CAPTURE_FALLBACK) {
      await testInfo.attach("home-without-poster", {
        body: await page.screenshot(),
        contentType: "image/png",
      });
    }
  }

  await page.goto("/search?q=Golden");
  const searchCard = page.getByTestId(
    `search-result-movie-${FIXTURE_MOVIE_ID}`,
  );
  await expect(searchCard).toBeVisible();
  await expect(searchCard.locator("img")).toHaveCount(0);
  await expect(searchCard).toHaveAccessibleName(
    "Golden Path Adventure, Movie, 2026, 8.8",
  );
  await expect(
    searchCard
      .locator("..")
      .getByText("Golden Path Adventure", { exact: true }),
  ).toHaveCount(2);
  await expectAccessibleSurface(
    page,
    '[data-testid="search-screen"]',
    "Search without poster artwork",
  );
  if (process.env.STREAMER_CAPTURE_FALLBACK) {
    await testInfo.attach("search-without-poster", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
  }
  await searchCard.click({ position: { x: 20, y: 20 } });
  await expect(page).toHaveURL(/\/detail\/movie\//);
});

test("Search keeps active retrieval focused and results media-first", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await loginToFixtureShell(page);
  await page.goto("/search");

  await expect(page.getByTestId("search-screen")).toBeVisible();
  await settleVisualTheme(page, "dark", "search-screen");
  await expect(page.getByTestId("search-discovery")).toBeVisible();
  await expect(page.getByTestId("search-discovery-type-tabs")).toBeVisible();
  await expect(
    page.getByTestId("catalog-rail-fixture-addon-movie-featured"),
  ).toBeVisible();
  await expect(page.getByTestId("search-results-type-tabs")).toHaveCount(0);
  const searchShell = page.getByTestId("search-field-container");
  await expect(searchShell).toBeVisible();
  const searchShellBox = await searchShell.boundingBox();
  expect(searchShellBox).not.toBeNull();
  expect(searchShellBox!.height).toBeGreaterThanOrEqual(56);
  expect(searchShellBox!.height).toBeLessThanOrEqual(64);
  expect(searchShellBox!.width).toBeLessThanOrEqual(762);

  const pageTitle = page.getByText("Find a movie or series", { exact: true });
  if (testInfo.project.name === "phone-web") {
    await expect(pageTitle).toHaveCount(0);
    await expect(
      page.getByText("Search", { exact: true }).first(),
    ).toBeVisible();
  } else {
    const titleBox = await pageTitle.boundingBox();
    expect(titleBox).not.toBeNull();
    expect(Math.abs(searchShellBox!.x - titleBox!.x)).toBeLessThanOrEqual(2);
    expect(searchShellBox!.y).toBeGreaterThanOrEqual(
      titleBox!.y + titleBox!.height,
    );
  }
  await expectNoHorizontalPageOverflow(page);
  await page.screenshot({
    path: testInfo.outputPath(`search-empty-dark-${testInfo.project.name}.png`),
    fullPage: true,
    animations: "disabled",
  });

  let searchField = page.getByTestId("search-field");
  await searchField.fill("Golden");
  await expect(page.getByTestId("search-suggestions")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "View all 6 results" }),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath(
      `search-suggestions-dark-${testInfo.project.name}.png`,
    ),
    animations: "disabled",
  });

  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.reload();
  await expect(page.getByTestId("search-discovery")).toBeVisible();
  await settleVisualTheme(page, "light", "search-screen");
  await page.screenshot({
    path: testInfo.outputPath(
      `search-empty-light-${testInfo.project.name}.png`,
    ),
    fullPage: true,
    animations: "disabled",
  });

  searchField = page.getByTestId("search-field");
  await searchField.fill("Golden");
  await expect(page.getByTestId("search-suggestions")).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath(
      `search-suggestions-light-${testInfo.project.name}.png`,
    ),
    animations: "disabled",
  });

  await searchField.press("Enter");
  await expect(page.getByTestId("search-results-grid")).toBeVisible();
  const typeTabs = page.getByTestId("search-results-type-tabs");
  await expect(typeTabs).toBeVisible();
  await expect(typeTabs.getByRole("tab")).toHaveCount(3);
  await expect(typeTabs.getByRole("tab", { name: "All" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const typeTabsBox = await typeTabs.boundingBox();
  expect(typeTabsBox).not.toBeNull();
  expect(typeTabsBox!.height).toBeGreaterThanOrEqual(44);
  expect(typeTabsBox!.height).toBeLessThanOrEqual(54);
  expect(typeTabsBox!.width).toBeLessThanOrEqual(290);

  const movieTab = typeTabs.getByRole("tab", { name: "Movies" });
  await movieTab.click();
  await expect(movieTab).toHaveAttribute("aria-selected", "true");
  await expect
    .poll(() => new URL(page.url()).searchParams.get("type"))
    .toBe("movie");
  const allTab = typeTabs.getByRole("tab", { name: "All" });
  await allTab.click();
  await expect(allTab).toHaveAttribute("aria-selected", "true");
  await expect
    .poll(() => new URL(page.url()).searchParams.get("type"))
    .toBeNull();
  const resultsBox = await page
    .getByTestId("search-results-grid")
    .boundingBox();
  expect(resultsBox).not.toBeNull();
  // The active-query presentation intentionally reserves a second line for
  // the result count beneath the query title. Keep the large layout compact
  // enough to show the result grid in the first viewport without preserving
  // the old single-line heading threshold.
  expect(resultsBox!.y).toBeLessThan(
    testInfo.project.name === "desktop-renderer" ? 400 : 460,
  );
  await expectNoHorizontalPageOverflow(page);

  const filterToggle = page.getByTestId("search-filter-toggle");
  if ((await filterToggle.count()) === 1) {
    await filterToggle.click();
  }
  const lightFilterPanel = page.getByTestId("search-filter-panel");
  await expect(lightFilterPanel).toBeVisible();
  await expect(
    lightFilterPanel.getByText("Filters", { exact: true }),
  ).toBeVisible();
  await settleVisualFrame(page);
  await page.screenshot({
    path: testInfo.outputPath(
      `search-filters-light-${testInfo.project.name}.png`,
    ),
    animations: "disabled",
  });
  await page.reload();
  await expect(page.getByTestId("search-results-grid")).toBeVisible();
  await settleVisualTheme(page, "light", "search-screen");
  await settleVisualFrame(page);
  await page.screenshot({
    path: testInfo.outputPath(
      `search-results-light-${testInfo.project.name}.png`,
    ),
    fullPage: true,
    animations: "disabled",
  });

  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.reload();
  await expect(page.getByTestId("search-results-grid")).toBeVisible();
  await settleVisualTheme(page, "dark", "search-screen");
  await settleVisualFrame(page);
  await page.screenshot({
    path: testInfo.outputPath(
      `search-results-dark-${testInfo.project.name}.png`,
    ),
    fullPage: true,
    animations: "disabled",
  });
  const darkFilterToggle = page.getByTestId("search-filter-toggle");
  if ((await darkFilterToggle.count()) === 1) {
    await darkFilterToggle.click();
  }
  const darkFilterPanel = page.getByTestId("search-filter-panel");
  await expect(darkFilterPanel).toBeVisible();
  await expect(
    darkFilterPanel.getByText("Filters", { exact: true }),
  ).toBeVisible();
  await settleVisualFrame(page);
  await page.screenshot({
    path: testInfo.outputPath(
      `search-filters-dark-${testInfo.project.name}.png`,
    ),
    animations: "disabled",
  });

  await page.goto("/search");
  await expect(page.getByTestId("search-discovery")).toBeVisible();
  await expect(page.getByText("Golden", { exact: true })).toBeVisible();
  await settleVisualTheme(page, "dark", "search-screen");
  await page.screenshot({
    path: testInfo.outputPath(
      `search-recent-dark-${testInfo.project.name}.png`,
    ),
    fullPage: true,
    animations: "disabled",
  });

  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.reload();
  await expect(page.getByTestId("search-discovery")).toBeVisible();
  await settleVisualTheme(page, "light", "search-screen");
  await page.screenshot({
    path: testInfo.outputPath(
      `search-recent-light-${testInfo.project.name}.png`,
    ),
    fullPage: true,
    animations: "disabled",
  });
});

test("Search distinguishes a completed search with no results", async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await loginToFixtureShell(page, { scenario: "search-empty" });
  await page.goto("/search?q=Impossible%20Fixture");
  await expect(
    page.getByText("No titles found", { exact: true }),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath(
      `search-no-results-dark-${testInfo.project.name}.png`,
    ),
    fullPage: true,
    animations: "disabled",
  });
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.reload();
  await expect(
    page.getByText("No titles found", { exact: true }),
  ).toBeVisible();
  await settleVisualTheme(page, "light", "search-screen");
  await page.screenshot({
    path: testInfo.outputPath(
      `search-no-results-light-${testInfo.project.name}.png`,
    ),
    fullPage: true,
    animations: "disabled",
  });
});

test("Search explains when no searchable provider is installed", async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await loginToFixtureShell(page, { scenario: "search-no-provider" });
  await page.goto("/search?q=The%20Matrix");
  await expect(
    page.getByText("A searchable catalog is required", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Manage add-ons" }),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath(
      `search-no-provider-dark-${testInfo.project.name}.png`,
    ),
    fullPage: true,
    animations: "disabled",
  });
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.reload();
  await expect(
    page.getByText("A searchable catalog is required", { exact: true }),
  ).toBeVisible();
  await settleVisualTheme(page, "light", "search-screen");
  await page.screenshot({
    path: testInfo.outputPath(
      `search-no-provider-light-${testInfo.project.name}.png`,
    ),
    fullPage: true,
    animations: "disabled",
  });
});

test("Search distinguishes unavailable providers from missing capability", async ({
  page,
}) => {
  await loginToFixtureShell(page, { scenario: "search-unavailable" });
  await page.goto("/search?q=The%20Matrix");
  await expect(
    page.getByText("Sources are temporarily unavailable", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect(
    page.getByText("A searchable catalog is required", { exact: true }),
  ).toHaveCount(0);
});

test("Detail, Settings, and Search adapt without overflow at intermediate widths", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  test.skip(
    testInfo.project.name !== "desktop-renderer",
    "Intermediate resizes run once in the desktop browser project.",
  );
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await loginToFixtureShell(page);

  for (const viewport of [
    { width: 768, height: 1024 },
    { width: 1024, height: 768 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto("/settings");
    await expect(page.getByTestId("settings-screen")).toBeVisible();
    await expect(page.getByTestId("settings-dashboard")).toBeVisible();
    await expect(page.getByTestId("settings-overview")).toHaveCount(0);
    await expect(page.getByTestId("settings-detail-account")).toHaveCount(0);
    const [appearanceBox, playbackBox] = await Promise.all([
      page.getByTestId("settings-dashboard-appearance").boundingBox(),
      page.getByTestId("settings-dashboard-playback").boundingBox(),
    ]);
    expect(appearanceBox).not.toBeNull();
    expect(playbackBox).not.toBeNull();
    if (viewport.width === 1024) {
      expect(playbackBox!.x).toBeGreaterThan(appearanceBox!.x);
    } else {
      expect(Math.abs(playbackBox!.x - appearanceBox!.x)).toBeLessThanOrEqual(
        1,
      );
      expect(playbackBox!.y).toBeGreaterThan(appearanceBox!.y);
    }
    await expectNoHorizontalPageOverflow(page);
    await page.goto("/settings/playback");
    await expect(page.getByTestId("settings-detail-playback")).toBeVisible();
    await expect(page.getByTestId("settings-overview")).toHaveCount(0);

    await page.goto("/search?q=Golden");
    await expect(page.getByTestId("search-screen")).toBeVisible();
    await expect(page.getByTestId("search-results-grid")).toBeVisible();
    await expect(page.getByTestId("search-filter-toggle")).toBeVisible();
    await expect(page.getByTestId("search-filter-panel")).toHaveCount(0);
    await expectNoHorizontalPageOverflow(page);
    await page.getByTestId("search-filter-toggle").click();
    await expect(page.getByTestId("search-filter-panel")).toBeVisible();
    await page.getByRole("button", { name: "Close filters" }).last().click();

    await page.goto(`/detail/movie/${FIXTURE_MOVIE_ID}`);
    const topbar = page.getByTestId("cinematic-topbar");
    const back = page.getByRole("button", {
      name: "Back to previous screen",
    });
    await expect(topbar).toBeVisible();
    await expect(back).toBeVisible();
    const [topbarBox, backBox] = await Promise.all([
      topbar.boundingBox(),
      back.boundingBox(),
    ]);
    expect(topbarBox).not.toBeNull();
    expect(backBox).not.toBeNull();
    expect(backBox!.y).toBeGreaterThanOrEqual(topbarBox!.y + topbarBox!.height);
    await expect
      .poll(() =>
        topbar.evaluate(
          (element) => element.scrollWidth <= element.clientWidth,
        ),
      )
      .toBe(true);
    await expectNoHorizontalPageOverflow(page);
  }
});

test("legacy Settings and Search URLs redirect to canonical routes", async ({
  page,
}) => {
  await loginToFixtureShell(page);

  await page.goto("/sources");
  await expect(page).toHaveURL(/\/settings\/sources$/);
  await expect(page.getByTestId("settings-detail-sources")).toBeVisible();

  await page.goto("/settings/not-a-section");
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByTestId("settings-screen")).toBeVisible();

  await page.goto(
    "/search/results?q=Golden&type=movie&provider=fixture-addon&sort=relevance",
  );
  await expect(page).toHaveURL(/\/search\?/);
  const canonicalUrl = new URL(page.url());
  expect(canonicalUrl.searchParams.get("q")).toBe("Golden");
  expect(canonicalUrl.searchParams.get("type")).toBe("movie");
  expect(canonicalUrl.searchParams.get("provider")).toBe("fixture-addon");
  expect(canonicalUrl.searchParams.has("sort")).toBe(false);
});

test("Command Palette distinguishes submit from deliberate title navigation", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name === "phone-web",
    "Compact uses the canonical fullscreen Search tab.",
  );
  await loginToFixtureShell(page);
  await page.keyboard.press("/");
  await expect(page.getByTestId("command-palette")).toHaveCount(0);
  await page.keyboard.press("k");
  await expect(page.getByTestId("command-palette")).toHaveCount(0);
  await page.keyboard.press("Meta+k");
  const commandPalette = page.getByTestId("command-palette");
  await expect(commandPalette).toBeVisible();
  const field = commandPalette.getByTestId("command-search-field");
  await field.fill("Golden");
  await expect(
    commandPalette.getByTestId(`search-result-movie-${FIXTURE_MOVIE_ID}`),
  ).toBeVisible();
  await field.press("Enter");
  await expect(page).toHaveURL(/\/search\?q=Golden/);

  await page.keyboard.press("Control+k");
  await expect(commandPalette).toBeVisible();
  const controlField = commandPalette.getByTestId("command-search-field");
  await controlField.fill("Golden");
  await expect(
    commandPalette.getByTestId(`search-result-movie-${FIXTURE_MOVIE_ID}`),
  ).toBeVisible();
  await controlField.press("Enter");
  await expect(page).toHaveURL(/\/search\?q=Golden/);
  await expect(page.getByTestId("command-palette")).toHaveCount(0);

  await page.keyboard.press("Meta+k");
  await expect(commandPalette).toBeVisible();
  const reopenedField = commandPalette.getByTestId("command-search-field");
  await reopenedField.fill("Golden");
  const firstPaletteSuggestion = commandPalette.getByTestId(
    `search-suggestion-movie-${FIXTURE_MOVIE_ID}`,
  );
  // The submitted Search page underneath the modal contains the same result
  // card. Wait for the palette's debounced suggestion before navigating it.
  await expect(firstPaletteSuggestion).toBeVisible();
  await reopenedField.press("ArrowDown");
  await expect(page.getByTestId("search-suggestion-announcement")).toHaveText(
    "Golden Path Adventure",
  );
  await reopenedField.press("Enter");
  await expect(page).toHaveURL(
    new RegExp(`/detail/movie/${FIXTURE_MOVIE_ID}$`),
  );
});

test("Command Palette keeps the all-results row keyboard reachable", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name === "phone-web",
    "Compact uses the canonical fullscreen Search tab.",
  );
  await loginToFixtureShell(page);
  await page.keyboard.press("Meta+k");
  const field = page.getByTestId("command-search-field");
  await field.fill("Golden");
  await expect(page.getByTestId("command-search-suggestions")).toBeVisible();
  await expect(
    page.getByTestId(`search-suggestion-movie-${FIXTURE_MOVIE_ID}`),
  ).toBeVisible();
  await field.press("ArrowDown");
  await field.press("ArrowUp");
  await expect(
    page.getByTestId("search-suggestion-announcement"),
  ).toContainText("View all 6 results");
  await field.press("Enter");
  await expect(page).toHaveURL(/\/search\?q=Golden/);
});

test("Search clear, resubmit, back, and forward restore route state", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop-renderer",
    "Browser-history state is exercised once in the desktop renderer.",
  );
  await loginToFixtureShell(page);
  await page.goto("/search");

  let field = page.getByTestId("search-field");
  await field.fill("Golden");
  await field.press("Enter");
  await expect(page.getByTestId("search-results-grid")).toBeVisible();

  const typeTabs = page.getByTestId("search-results-type-tabs");
  await typeTabs.getByRole("tab", { name: "Movies" }).click();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("type"))
    .toBe("movie");

  await page.goBack();
  await expect(page.getByTestId("search-results-grid")).toBeVisible();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("q"))
    .toBe("Golden");
  await expect
    .poll(() => new URL(page.url()).searchParams.get("type"))
    .toBeNull();
  await expect(
    page.getByTestId("search-results-type-tabs").getByRole("tab", {
      name: "All",
    }),
  ).toHaveAttribute("aria-selected", "true");

  await page.goBack();
  await expect(page.getByTestId("search-discovery")).toBeVisible();
  await expect(page.getByTestId("search-results-type-tabs")).toHaveCount(0);
  await expect.poll(() => new URL(page.url()).pathname).toBe("/search");
  await expect.poll(() => new URL(page.url()).search).toBe("");

  await page.goForward();
  await expect(page.getByTestId("search-results-grid")).toBeVisible();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("q"))
    .toBe("Golden");
  await expect
    .poll(() => new URL(page.url()).searchParams.get("type"))
    .toBeNull();

  await page.goForward();
  await expect(page.getByTestId("search-results-grid")).toBeVisible();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("type"))
    .toBe("movie");
  await expect(
    page.getByTestId("search-results-type-tabs").getByRole("tab", {
      name: "Movies",
    }),
  ).toHaveAttribute("aria-selected", "true");

  await page.getByRole("button", { name: "Clear search" }).click();
  await expect(page.getByTestId("search-discovery")).toBeVisible();
  await expect.poll(() => new URL(page.url()).search).toBe("");

  field = page.getByTestId("search-field");
  await field.fill("Golden");
  await field.press("Enter");
  await expect(page.getByTestId("search-results-grid")).toBeVisible();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("q"))
    .toBe("Golden");
});

test("partial provider failures keep successful Search results visible", async ({
  page,
}, testInfo) => {
  await loginToFixtureShell(page, { scenario: "search-partial" });
  await page.goto("/search?q=Golden");

  await expect(page.getByTestId("search-results-grid")).toBeVisible();
  await expect(
    page.getByText(/Some sources could not be reached/i),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath(
      `search-partial-dark-${testInfo.project.name}.png`,
    ),
    fullPage: true,
    animations: "disabled",
  });
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.reload();
  await expect(page.getByTestId("search-results-grid")).toBeVisible();
  await expect(
    page.getByText(/Some sources could not be reached/i),
  ).toBeVisible();
  await settleVisualTheme(page, "light", "search-screen");
  await page.screenshot({
    path: testInfo.outputPath(
      `search-partial-light-${testInfo.project.name}.png`,
    ),
    fullPage: true,
    animations: "disabled",
  });
});

test("resetting Search filters clears provider and URL state", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop-renderer",
    "The large-screen filter popover keeps this URL assertion deterministic.",
  );
  await loginToFixtureShell(page);
  await page.goto(
    "/search?q=Golden&type=movie&year=2026&provider=fixture-addon&sort=year",
  );
  await expect(page.getByTestId("search-results-grid")).toBeVisible();
  await page.getByRole("button", { name: "Open search filters" }).click();
  await expect(page.getByTestId("search-filter-overlay")).toBeVisible();
  await page.getByRole("button", { name: "Reset filters" }).click();

  await expect
    .poll(() => {
      const url = new URL(page.url());
      return ["type", "year", "provider", "sort"].filter((key) =>
        url.searchParams.has(key),
      );
    })
    .toEqual([]);
});

test("Notifications group populated records and recover a failed mark-read", async ({
  page,
}) => {
  await loginToFixtureShell(page, {
    fixture: { notifications: "mark-read-fails-once" },
    fixedTime: "2026-07-18T15:00:00.000Z",
  });
  await page.goto("/notifications");
  await expect(page.getByTestId("notifications-list")).toBeVisible();
  await expect(page.getByText("Today", { exact: true })).toBeVisible();
  const unread = page.getByTestId(
    "notification-00000000-0000-4000-8000-000000000101",
  );
  await unread.click();
  await expect(page.getByRole("alert")).toBeVisible();
  const retry = page.getByRole("button", { name: "Retry" });
  const responsePromise = page.waitForResponse(
    (candidate) =>
      candidate.url().includes("/api/notifications/") &&
      candidate.request().method() === "PATCH" &&
      candidate.status() === 200,
  );
  await retry.click();
  const response = await responsePromise;
  const body = (await response.json()) as {
    status: string;
    notification: { userId: string; read: boolean };
  };
  expect(body).toMatchObject({
    status: "success",
    notification: { userId: FIXTURE_USER_ID, read: true },
  });
});

test("Add-ons expose a recoverable install retry and successful state", async ({
  page,
}) => {
  const controls = await loginToFixtureShell(page, {
    fixture: { addonInstall: "fail-once" },
  });
  await page.goto("/addons");
  await page
    .getByLabel("Manifest URL")
    .fill("https://fixture.example.test/recommendations.json");
  await page.getByRole("button", { name: "Install" }).click();
  await expect(
    page.getByText(/Fixture installation failed once/i),
  ).toBeVisible();
  await page.getByRole("button", { name: "Install" }).click();
  await expect(
    page.getByText("You can now browse and search this content.", {
      exact: true,
    }),
  ).toBeVisible();
  expect(controls.addonInstallAttempts()).toBe(2);
});

test("Downloads presents active, attention, and offline-ready states", async ({
  page,
}) => {
  await loginToFixtureShell(page, { downloads: "mixed" });
  await page.goto("/downloads");
  await expect(
    page.getByText("Fixture in progress", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Fixture needs attention", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Fixture ready offline", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Ready 1", exact: true }).click();
  await expect(
    page.getByText("Fixture ready offline", { exact: true }),
  ).toBeVisible();
});

test("Continue Watching opens and prefetches the selected special", async ({
  page,
}, testInfo) => {
  await loginToFixtureShell(page);
  await page.route("**/api/library/progress", async (route) => {
    await route.fulfill({
      json: {
        items: [
          {
            id: "00000000-0000-4000-8000-000000000209",
            userId: FIXTURE_USER_ID,
            type: "series",
            itemId: "continue-special",
            title: "Special Fixture",
            season: 0,
            episode: 2,
            currentTime: 60,
            duration: 120,
            durationSource: "media",
            lastWatched: "2026-07-18T14:45:00.000Z",
          },
        ],
      },
    });
  });
  await page.route("**/api/meta/series/continue-special", async (route) => {
    await route.fulfill({
      json: {
        meta: {
          id: "continue-special",
          type: "series",
          name: "Special Fixture",
          videos: [
            { id: "special-2", title: "Second special", season: 0, episode: 2 },
            {
              id: "regular-2",
              title: "Regular episode",
              season: 1,
              episode: 2,
            },
          ],
        },
      },
    });
  });
  const plans: unknown[] = [];
  await page.route("**/api/playback/plan**", async (route) => {
    plans.push(route.request().postDataJSON());
    await route.fulfill({
      status: 503,
      json: { error: "Fixture transport unavailable" },
    });
  });
  await page.reload();
  const card = page
    .getByTestId("continue-watching-card")
    .filter({ hasText: "Special Fixture" });
  await expect(card).toBeVisible();
  await expect(card).toContainText("S0 E2");
  if (process.env.STREAMER_A05_EVIDENCE_DIR) {
    await page.screenshot({
      path:
        process.env.STREAMER_A05_EVIDENCE_DIR +
        "/row-" +
        testInfo.project.name +
        ".png",
    });
  }
  await card
    .getByRole("button", { name: /view details: special fixture/i })
    .click();
  await expect(page).toHaveURL(
    /\/detail\/series\/continue-special\?.*season=0.*episode=2/,
  );
  await expect
    .poll(() => plans)
    .toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "series",
          id: "continue-special",
          season: 0,
          episode: 2,
        }),
      ]),
    );
  if (process.env.STREAMER_A05_EVIDENCE_DIR) {
    await page.screenshot({
      path:
        process.env.STREAMER_A05_EVIDENCE_DIR +
        "/detail-" +
        testInfo.project.name +
        ".png",
    });
  }
});
