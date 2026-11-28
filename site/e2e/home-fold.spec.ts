import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { waitFor2dLandscape } from "./landscape-helpers";

const base = process.env.KM_BASE ?? "http://127.0.0.1:8787";

const viewports = [
  { name: "1280", width: 1280, height: 800 },
  { name: "390", width: 390, height: 844 },
] as const;

const schemes = ["dark", "light"] as const;

/** F7 (relaxed by GO-KM-HOME-SCENE, GO-KM-HOME-SHEET-DOWN and now GO-KM-DOORS): at first load, no scrolling,
 *  the search and BOTH door cards are fully in view at 1280x800 and 390x844, in both themes. GO-KM-DOORS puts the
 *  two doors (Online shops = the agent default, Meet in person = the local shelf) inside the hero, which makes the
 *  hero taller than the sky band above the storefront sprite; the store list therefore sits below the fold on both
 *  sizes, so the old desktop first-row-peek assertion is gone. */
for (const vp of viewports) {
  for (const scheme of schemes) {
    test(`home fold ${vp.name} ${scheme}: search and both doors in view, no scroll`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.addInitScript((s) => localStorage.setItem("km-theme", s as string), scheme);
      await page.goto(`${base}/?nomotion=1`);
      await waitFor2dLandscape(page);

      const viewport = page.viewportSize()!;
      const inside = (b: { x: number; y: number; width: number; height: number } | null, what: string) => {
        expect(b, `${what} has a bounding box`).not.toBeNull();
        const box = b!;
        expect(box.x, `${what} left edge`).toBeGreaterThanOrEqual(0);
        expect(box.y, `${what} top edge`).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width, `${what} right edge`).toBeLessThanOrEqual(viewport.width + 0.5);
        expect(box.y + box.height, `${what} bottom edge`).toBeLessThanOrEqual(viewport.height + 0.5);
      };

      // The scene is still drawn as a band and the page did not scroll.
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      const scene = await page.locator(".km-home-scene-gap").boundingBox();
      expect(scene!.height).toBeGreaterThan(24);

      // GO-KM-DOORS: the page is the two doors.
      await expect(page.locator(".km-home-hero h1")).toHaveText("Find a store. Go yourself, or send your agent.");
      await expect(page).toHaveTitle(/^Find a store\. Go yourself, or send your agent\. · KlickyMart$/);

      // The search input and BOTH door cards are fully in view, no scrolling.
      inside(await page.locator("#q").boundingBox(), "search input");
      inside(await page.getByTestId("door-online").boundingBox(), "online shops door");
      inside(await page.getByTestId("door-local").boundingBox(), "in-person door");

      // Door A is the agent default (/check, /q); Door B is the local shelf (/local).
      const doorA = page.getByTestId("door-online");
      await expect(doorA).toContainText("Online shops");
      await expect(doorA.locator('a[href="/check"]')).toBeVisible();
      await expect(doorA.locator('a[href="/q"]')).toBeVisible();
      const doorB = page.getByTestId("door-local");
      await expect(doorB).toContainText("Meet in person");
      await expect(doorB.locator('a[href="/local"]')).toBeVisible();

      // The claim line points at /claim and says ownership does not move rank.
      const claim = page.getByTestId("home-claim");
      await expect(claim).toBeVisible();
      await expect(claim.locator('a[href="/claim"]')).toBeVisible();
      await expect(claim).toContainText("does not move rank");

      // GO-KM-DOORS: the store list sits below the doors and may be below the fold at both sizes.
      const rows = page.locator(".km-home-list .km-result-row");
      expect(await rows.count()).toBeGreaterThanOrEqual(1);
      const firstRow = await rows.first().boundingBox();
      expect(firstRow, "first store row has a bounding box").not.toBeNull();
      expect(firstRow!.y, "first store row top edge is not scrolled off the top").toBeGreaterThanOrEqual(0);
      expect(firstRow!.y, "the first store row starts below the doors").toBeGreaterThan(
        (await page.getByTestId("door-local").boundingBox())!.y,
      );

      // F4: each first-screen label has a (?) disclosure that opens a plain-language definition.
      for (const [testid, label] of [
        ["def-signed-records", "SIGNED RECORDS"],
        ["def-let-agents-in", "let agents in"],
        ["def-btc-private", "take Bitcoin privately"],
      ] as const) {
        const def = page.getByTestId(testid);
        await expect(def, `${label} definition exists`).toBeVisible();
        await expect(def.locator("summary")).toBeVisible();
        await def.locator("summary").click();
        await expect(def.locator("p"), `${label} definition opens`).toBeVisible();
        await def.locator("summary").click();
      }

      // The labels themselves are on the first screen, with a summary next to each.
      const eyebrow = page.locator(".km-home-hero .km-eyebrow");
      await expect(eyebrow).toContainText("SIGNED RECORDS");
      inside(await eyebrow.locator("summary").boundingBox(), "SIGNED RECORDS (?)");
      const story = page.getByTestId("story-line");
      await expect(story).toContainText("let agents in");
      await expect(story).toContainText("take Bitcoin privately");
      inside(await page.getByTestId("def-let-agents-in").locator("summary").boundingBox(), "let agents in (?)");
      inside(await page.getByTestId("def-btc-private").locator("summary").boundingBox(), "take Bitcoin privately (?)");

      await page.screenshot({
        path: `e2e/artifacts/home-scene-${vp.name}-${scheme}.png`,
        animations: "disabled",
        fullPage: false,
      });
    });
  }
}

/** GO-KM-HOME-SCENE: the scene is not buried. Sample points above the hero text and on either side of it
 *  must not be covered by any element with an opaque background (or by a store/hero panel). */
for (const vp of viewports) {
  for (const scheme of schemes) {
    test(`home scene visible ${vp.name} ${scheme}: no opaque panel over the scene`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.addInitScript((s) => localStorage.setItem("km-theme", s as string), scheme);
      await page.goto(`${base}/?nomotion=1`);
      await waitFor2dLandscape(page);

      const hero = await page.locator(".km-home-hero").boundingBox();
      expect(hero, "hero has a bounding box").not.toBeNull();
      const h = hero!;
      const points: [number, number][] =
        vp.width >= 1000
          ? [
              [h.x + h.width * 0.25, h.y - 24],
              [h.x + h.width * 0.75, h.y - 24],
              [h.x - 40, h.y + h.height * 0.3],
              [h.x - 40, h.y + h.height * 0.7],
              [h.x + h.width + 40, h.y + h.height * 0.3],
              [h.x + h.width + 40, h.y + h.height * 0.7],
            ]
          : [
              [h.x + h.width * 0.2, h.y - 20],
              [h.x + h.width * 0.5, h.y - 20],
              [h.x + h.width * 0.8, h.y - 20],
            ];
      expect(points.length).toBe(vp.width >= 1000 ? 6 : 3);

      const hits = await page.evaluate((pts) => {
        const panelSel = [".km-store", ".km-result-row", ".km-hero-panel", ".km-home-hero"];
        const alphaOf = (css: string) => {
          const c = document.createElement("canvas");
          c.width = c.height = 1;
          const ctx = c.getContext("2d")!;
          ctx.clearRect(0, 0, 1, 1);
          ctx.fillStyle = css;
          ctx.fillRect(0, 0, 1, 1);
          return ctx.getImageData(0, 0, 1, 1).data[3]! / 255;
        };
        return pts.map(([x, y]) => {
          const el = document.elementFromPoint(x, y);
          if (!el) return { x, y, tag: null, cls: null, opaque: null, panel: null };
          const chain: Element[] = [];
          let n: Element | null = el;
          while (n && n !== document.body && n !== document.documentElement) {
            chain.push(n);
            n = n.parentElement;
          }
          const opaque = chain.find((e) => alphaOf(getComputedStyle(e).backgroundColor) > 0.5);
          const panel = chain.find((e) => panelSel.some((s) => e.matches(s)));
          return {
            x,
            y,
            tag: el.tagName,
            cls: typeof el.className === "string" ? el.className : null,
            opaque: opaque ? (typeof opaque.className === "string" ? opaque.className : opaque.tagName) : null,
            panel: panel ? (typeof panel.className === "string" ? panel.className : panel.tagName) : null,
          };
        });
      }, points);

      for (const hit of hits) {
        expect(hit.tag, `point ${hit.x},${hit.y} hits an element`).not.toBeNull();
        expect(hit.opaque, `point ${hit.x},${hit.y} is not covered by an opaque background`).toBeNull();
        expect(hit.panel, `point ${hit.x},${hit.y} is not covered by a store/hero panel`).toBeNull();
      }
    });
  }
}

/** GO-KM-HOME-SCENE: light mode is tinted to the scene, not white panels. */
for (const vp of viewports) {
  test(`home light mode ${vp.name}: store sheet and rows are not near-white`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.addInitScript(() => localStorage.setItem("km-theme", "light"));
    await page.goto(`${base}/?nomotion=1`);
    await waitFor2dLandscape(page);

    const colors = await page.evaluate(() => {
      const toRgb = (css: string) => {
        const c = document.createElement("canvas");
        c.width = c.height = 1;
        const ctx = c.getContext("2d")!;
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = css;
        ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data;
        return [d[0]!, d[1]!, d[2]!];
      };
      const store = document.querySelector(".km-page-home .km-store")!;
      const row = document.querySelector(".km-page-home .km-result-row")!;
      return {
        store: toRgb(getComputedStyle(store).backgroundColor),
        row: toRgb(getComputedStyle(row).backgroundColor),
      };
    });

    for (const [name, rgb] of [
      ["store sheet", colors.store],
      ["result row", colors.row],
    ] as const) {
      const nearWhite = rgb[0] >= 245 && rgb[1] >= 245 && rgb[2] >= 245;
      expect(nearWhite, `${name} background rgb(${rgb.join(",")}) must not be near-white`).toBe(false);
    }
  });
}

/** GO-KM-HOME-SCENE-FIX (N3): an OS-light first visit has no saved theme, so km.js leaves `data-theme` off
 *  the root. The warm home must still be warm (never near-white), the grade chip and footer links must be AA,
 *  and the whole page must pass axe color-contrast on that path too. */
for (const vp of viewports) {
  test(`home os-light first visit ${vp.name}: warm sheet, AA chip and footer, no saved theme`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.goto(`${base}/?nomotion=1`);
    await waitFor2dLandscape(page);

    const firstVisit = await page.evaluate(() => ({
      osLight: matchMedia("(prefers-color-scheme: light)").matches,
      savedTheme: localStorage.getItem("km-theme"),
      dataTheme: document.documentElement.getAttribute("data-theme"),
    }));
    expect(firstVisit.osLight, "OS reports a light color scheme").toBe(true);
    expect(firstVisit.savedTheme, "no saved km-theme on a first visit").toBeNull();
    expect(firstVisit.dataTheme, "no data-theme attribute on a first visit").toBeNull();

    const colors = await page.evaluate(() => {
      const toRgb = (css: string) => {
        const c = document.createElement("canvas");
        c.width = c.height = 1;
        const ctx = c.getContext("2d")!;
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = css;
        ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data;
        return [d[0]!, d[1]!, d[2]!];
      };
      const store = document.querySelector(".km-page-home .km-store")!;
      const row = document.querySelector(".km-page-home .km-result-row")!;
      const footer = document.querySelector(".km-page-home .km-footer")!;
      return {
        store: toRgb(getComputedStyle(store).backgroundColor),
        row: toRgb(getComputedStyle(row).backgroundColor),
        footer: toRgb(getComputedStyle(footer).backgroundColor),
      };
    });

    for (const [name, rgb] of [
      ["store sheet", colors.store],
      ["result row", colors.row],
      ["footer", colors.footer],
    ] as const) {
      const nearWhite = rgb[0] >= 245 && rgb[1] >= 245 && rgb[2] >= 245;
      expect(nearWhite, `${name} background rgb(${rgb.join(",")}) must not be near-white on an OS-light first visit`).toBe(false);
    }

    // The two AA misses in the light-home axe run: the BTC grade chip ink and the footer links.
    const ratios = await page.evaluate(() => {
      const toRgb = (css: string) => {
        const cv = document.createElement("canvas");
        cv.width = cv.height = 1;
        const ctx = cv.getContext("2d")!;
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = css;
        ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data;
        return [d[0]!, d[1]!, d[2]!];
      };
      const alphaOf = (css: string) => {
        const cv = document.createElement("canvas");
        cv.width = cv.height = 1;
        const ctx = cv.getContext("2d")!;
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = css;
        ctx.fillRect(0, 0, 1, 1);
        return ctx.getImageData(0, 0, 1, 1).data[3]! / 255;
      };
      // Background actually seen behind the text: the nearest ancestor with a mostly-opaque fill.
      const effBg = (el: Element) => {
        let n: Element | null = el;
        while (n) {
          const bg = getComputedStyle(n).backgroundColor;
          if (alphaOf(bg) > 0.5) return toRgb(bg);
          n = n.parentElement;
        }
        return [255, 255, 255];
      };
      const relLum = (rgb: number[]) => {
        const f = (v: number) => {
          v /= 255;
          return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * f(rgb[0]!) + 0.7152 * f(rgb[1]!) + 0.0722 * f(rgb[2]!);
      };
      const measure = (el: Element) => {
        const bg = effBg(el);
        const fg = toRgb(getComputedStyle(el).color);
        const l1 = relLum(fg);
        const l2 = relLum(bg);
        return { bg, fg, ratio: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05) };
      };
      const chips = Array.from(document.querySelectorAll(".km-page-home .km-grade")).map(measure);
      const footerLinks = Array.from(document.querySelectorAll(".km-page-home .km-footer a")).map(measure);
      const worst = (xs: { bg: number[]; fg: number[]; ratio: number }[]) =>
        xs.length ? xs.reduce((a, b) => (b.ratio < a.ratio ? b : a)) : { bg: [255, 255, 255], fg: [0, 0, 0], ratio: 0 };
      return { chips: chips.length, grade: worst(chips), footerLink: worst(footerLinks) };
    });

    expect(ratios.chips, "the home store list renders BTC grade chips").toBeGreaterThanOrEqual(1);
    expect(
      ratios.grade.ratio,
      `weakest grade chip rgb(${ratios.grade.fg.join(",")}) on rgb(${ratios.grade.bg.join(",")})`,
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      ratios.footerLink.ratio,
      `weakest footer link rgb(${ratios.footerLink.fg.join(",")}) on rgb(${ratios.footerLink.bg.join(",")})`,
    ).toBeGreaterThanOrEqual(4.5);

    await page.screenshot({
      path: `e2e/artifacts/home-scene-${vp.name}-oslight.png`,
      animations: "disabled",
      fullPage: false,
    });

    const results = await new AxeBuilder({ page }).analyze();
    const serious = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    expect(serious).toEqual([]);
  });
}

/** GO-KM-HOME-SCENE: result-row name text meets WCAG AA (4.5:1) on its row background, both schemes. */
for (const scheme of schemes) {
  test(`home result row name contrast ${scheme}: AA 4.5:1`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.addInitScript((s) => localStorage.setItem("km-theme", s as string), scheme);
    await page.goto(`${base}/?nomotion=1`);
    await waitFor2dLandscape(page);

    const c = await page.evaluate(() => {
      const toRgb = (css: string) => {
        const cv = document.createElement("canvas");
        cv.width = cv.height = 1;
        const ctx = cv.getContext("2d")!;
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = css;
        ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data;
        return [d[0]!, d[1]!, d[2]!];
      };
      const relLum = (rgb: number[]) => {
        const f = (v: number) => {
          v /= 255;
          return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * f(rgb[0]!) + 0.7152 * f(rgb[1]!) + 0.0722 * f(rgb[2]!);
      };
      const contrast = (a: number[], b: number[]) => {
        const l1 = relLum(a);
        const l2 = relLum(b);
        const hi = Math.max(l1, l2);
        const lo = Math.min(l1, l2);
        return (hi + 0.05) / (lo + 0.05);
      };
      const row = document.querySelector(".km-home-list .km-result-row")!;
      const name = row.querySelector(".km-tag-id a")!;
      const bg = toRgb(getComputedStyle(row).backgroundColor);
      const fg = toRgb(getComputedStyle(name).color);
      return { bg, fg, ratio: contrast(fg, bg) };
    });

    expect(c.ratio, `name text rgb(${c.fg.join(",")}) on row rgb(${c.bg.join(",")})`).toBeGreaterThanOrEqual(4.5);
  });
}

/** GO-KM-HOME-HERO-CLEAR: the hero tile used to sit on top of the storefront sprite, so the shop was either
 *  blurred out or the headline was unreadable over it. The shop is drawn on #km-landscape, not as a DOM
 *  element, so public/km-landscape.js exports the sprite box it draws into as `window.__kmLandscapeStore`
 *  (a read-only geometry export; GO-KM-HOME-SHEET-DOWN replaced the copied storeGeom constants here). */
type LandscapeStoreBox = { x: number; y: number; w: number; h: number; scale: number; horizon: number };
type ShopperBox = { x: number; y: number; w: number; h: number; depth: number; alpha?: number; orange?: boolean };

async function landscapeGeometry(page: import("@playwright/test").Page) {
  return page.evaluate(() => {
    const w = window as unknown as { __kmLandscapeStore?: unknown; __kmShoppers?: unknown };
    return {
      store: (w.__kmLandscapeStore ?? null) as null | { x: number; y: number; w: number; h: number; scale: number; horizon: number },
      shoppers: (w.__kmShoppers ?? []) as { x: number; y: number; w: number; h: number; depth: number }[],
    };
  });
}

for (const vp of viewports) {
  for (const scheme of schemes) {
    test(`home hero clear of the storefront ${vp.name} ${scheme}: hero box and shop sprite do not overlap`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.addInitScript((s) => localStorage.setItem("km-theme", s as string), scheme);
      await page.goto(`${base}/?nomotion=1`);
      await waitFor2dLandscape(page);

      // The scene is viewport-fixed, so both boxes are read at the top of the page.
      expect(await page.evaluate(() => window.scrollY)).toBe(0);

      const { store } = await landscapeGeometry(page);
      expect(store, "the landscape exports the storefront sprite box").not.toBeNull();
      const shop = store!;

      // GO-KM-DOORS: the hero now carries the two door cards, so the hero BOX is taller than the sky band by
      // design and its scrim fades out over the doors. What still has to clear the shop is the headline:
      // the h1 is never drawn over the storefront sprite, and keeps the >= 8px of sky the GO asks for.
      const head = await page.locator(".km-home-hero h1").boundingBox();
      expect(head, "the headline has a bounding box").not.toBeNull();
      const h = head!;

      const overlaps = h.x < shop.x + shop.w && shop.x < h.x + h.width && h.y < shop.y + shop.h && shop.y < h.y + h.height;
      expect(
        overlaps,
        `headline box ${JSON.stringify(h)} must not overlap the storefront sprite ${JSON.stringify(shop)}`,
      ).toBe(false);

      // Above the shop, not below it, with the >= 8px of sky the GO asks for.
      const sky = shop.y - (h.y + h.height);
      expect(sky, `sky between the headline and the shop sprite`).toBeGreaterThanOrEqual(8);

      // Desktop: the search row still sits above the shop. On phones the compact hero is taller than the
      // narrow sky band, so the first-screen contract (search + both doors in view) is what applies there.
      if (vp.width >= 1000) {
        const input = await page.locator("#q").boundingBox();
        expect(input, "search input has a bounding box").not.toBeNull();
        expect(input!.y + input!.height, "search input sits above the shop").toBeLessThanOrEqual(shop.y);
      }
    });
  }
}

/** GO-KM-HOME-SHEET-DOWN: the store-list sheet used to start at 499px (1280x800) / 539px (390x844), which cut
 *  the shop off mid-road and hid the shopper robots walking in front of it. The sheet now starts below the road
 *  band, and the hero sits ~20px above the storefront sprite instead of ~50px. Both boxes are read from the
 *  landscape's own geometry export (`window.__kmLandscapeStore` / `window.__kmShoppers`), never from copies of
 *  the drawing constants, so a change to storeGeom or the walker layout moves these boxes with it. */
for (const vp of viewports) {
  for (const scheme of schemes) {
    test(`home sheet down ${vp.name} ${scheme}: sheet clears the shop and the walking robots`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.addInitScript((s) => localStorage.setItem("km-theme", s as string), scheme);
      await page.goto(`${base}/?nomotion=1`);
      await waitFor2dLandscape(page);

      expect(await page.evaluate(() => window.scrollY)).toBe(0);

      const geom = await landscapeGeometry(page);
      expect(geom.store, "the landscape exports the storefront sprite box").not.toBeNull();
      const shop: LandscapeStoreBox = geom.store!;
      expect(shop.h, "the exported storefront box has a height").toBeGreaterThan(0);
      const shopBottom = shop.y + shop.h;

      const sheet = await page.locator(".km-page-home .km-store").boundingBox();
      expect(sheet, "the store sheet has a bounding box").not.toBeNull();
      const sheetTop = sheet!.y;

      // 1. The sheet starts below the whole storefront sprite, with the GO's 8px of clearance.
      expect(
        sheetTop,
        `store sheet top ${sheetTop} must be at least 8px below the storefront bottom ${shopBottom}`,
      ).toBeGreaterThanOrEqual(shopBottom + 8);

      // 2. At least one walking robot sprite is above the sheet top, and no robot is cut off by it.
      const shoppers: ShopperBox[] = geom.shoppers;
      expect(shoppers.length, "the landscape exports the walking shoppers").toBeGreaterThanOrEqual(1);
      const above = shoppers.filter((b) => b.y + b.h <= sheetTop);
      expect(
        above.length,
        `at least one robot sprite is fully above the sheet top ${sheetTop}; robots ${JSON.stringify(shoppers)}`,
      ).toBeGreaterThanOrEqual(1);
      expect(
        shoppers.filter((b) => b.y >= sheetTop),
        `no robot sprite starts below the sheet top ${sheetTop}`,
      ).toEqual([]);

      // 3. GO-KM-DOORS: the hero's headline still sits in the sky band above the shop with the GO's 8px of
      //    clearance. The hero box itself is no longer required to fit that band: the two door cards live in
      //    the hero below the headline, over the scene, by design.
      const head = await page.locator(".km-home-hero h1").boundingBox();
      expect(head, "the headline has a bounding box").not.toBeNull();
      const sky = shop.y - (head!.y + head!.height);
      expect(sky, `sky between the headline and the shop sprite`).toBeGreaterThanOrEqual(8);

      // 4. The search and both door cards are fully on the first screen.
      for (const sel of ["#q", '[data-testid="door-online"]', '[data-testid="door-local"]'] as const) {
        const box = await page.locator(sel).boundingBox();
        expect(box, `${sel} has a bounding box`).not.toBeNull();
        expect(box!.y + box!.height, `${sel} bottom edge`).toBeLessThanOrEqual(vp.height);
      }
    });
  }
}

/** GO-KM-DOORS: the in-person shelf is a real page with a wall and an empty state (no fake stalls, no list,
 *  no sort), reachable from the nav and from the home page's second door, and the home claim line links to
 *  /claim. Online shops stay the agent default: the nav still leads with Search, and /local says a person
 *  has to show up to finish. */
for (const vp of viewports) {
  for (const scheme of schemes) {
    test(`local shelf ${vp.name} ${scheme}: wall, empty state and nav`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.addInitScript((s) => localStorage.setItem("km-theme", s as string), scheme);
      await page.goto(`${base}/local`);
      await waitFor2dLandscape(page);

      await expect(page.locator("main h1")).toHaveText("Meet in person.");
      await expect(page.getByTestId("local-wall")).toHaveText(
        "Agents can find these. A person has to show up to finish.",
      );
      await expect(page.getByTestId("local-empty")).toHaveText("No stalls listed yet.");
      // No stall rows, no scores: the shelf is empty until a real stall is listed.
      expect(await page.locator(".km-result-row").count()).toBe(0);
      await expect(page.locator('.km-nav a[href="/local"]')).toHaveAttribute("aria-current", "page");
    });
  }
}

test("home doors navigate: local shelf from Door B, claim from the claim line", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${base}/?nomotion=1`);
  await waitFor2dLandscape(page);

  await page.getByTestId("door-local").locator('a[href="/local"]').click();
  await expect(page).toHaveURL(/\/local$/);
  await expect(page.getByTestId("local-wall")).toBeVisible();

  await page.goto(`${base}/?nomotion=1`);
  await page.getByTestId("home-claim").locator('a[href="/claim"]').click();
  await expect(page).toHaveURL(/\/claim$/);
  await expect(page.locator("main h1")).toHaveText("Claim your domain.");
});
