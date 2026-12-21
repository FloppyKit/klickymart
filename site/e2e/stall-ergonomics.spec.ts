/** GO-KM-STALL-ERGONOMICS-1: kind numbers stay visible, #draft= reviews without posting, CSP stays closed. */
import { test, expect } from "@playwright/test";

const base = process.env.KM_BASE ?? "http://127.0.0.1:8787";

function draftHash(payload: Record<string, unknown>): string {
  return `#draft=${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
}

test("local and offer forms keep kind numbers and a closed connect-src", async ({ page }) => {
  const local = await page.goto(`${base}/local`);
  const csp = local?.headers()["content-security-policy"] ?? "";
  expect(csp).toContain("connect-src 'self' wss://relay.klickymart.com wss://nos.lol wss://relay.primal.net");
  expect(csp).toContain("script-src 'self'");
  expect(csp).not.toContain("wss: ws:");
  await expect(page.getByText("30420").first()).toBeVisible();
  await expect(page.getByText("30421").first()).toBeVisible();
  await expect(page.locator('input[name="name"]').first()).toHaveAttribute("placeholder", "Sunrise Sourdough");
  await expect(page.getByTestId("stall-no-signer")).toBeVisible();
  await expect(page.getByTestId("copy-unsigned-stall")).toBeVisible();
  await expect(page.getByTestId("open-in-client-stall")).toBeVisible();
  await expect(page.getByTestId("offer-stall-picker-wrap")).toBeHidden();

  const offer = await page.goto(`${base}/local/offer`);
  const offerCsp = offer?.headers()["content-security-policy"] ?? "";
  expect(offerCsp).toContain("connect-src 'self' wss://relay.klickymart.com wss://nos.lol wss://relay.primal.net");
  expect(offerCsp).not.toContain("wss: ws:");
  await expect(page.getByText("30421").first()).toBeVisible();
  await expect(page.getByText("30420").first()).toBeVisible();
});

test("#draft= pre-fills the stall form and never posts", async ({ page }) => {
  const posts: string[] = [];
  page.on("request", (req) => {
    if (req.method() === "POST") posts.push(req.url());
  });
  const hash = draftHash({
    v: 1,
    type: "stall",
    d: "sunrise-sourdough",
    name: "Sunrise Sourdough",
    offer: "Country loaves & bagels",
    place: "Brooklyn Farmers Market, Stand 4",
    when: "Sat 8am-1pm",
    pay: "Cash",
    country: "us",
    metro: "new-york",
  });
  await page.goto(`${base}/local${hash}`);
  await expect(page.getByTestId("draft-loaded-banner")).toHaveText("Draft loaded — review every field below, then click Sign and post.");
  await expect(page.locator('#km-stall-form input[name="name"]')).toHaveValue("Sunrise Sourdough");
  await expect(page.locator('#km-stall-form input[name="d"]')).toHaveValue("sunrise-sourdough");
  await expect(page.locator('#km-stall-form select[name="metro"]')).toHaveValue("new-york");
  expect(posts.filter((u) => u.includes("/local"))).toEqual([]);
});
