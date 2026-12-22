import { describe, expect, it } from "vitest";
import { BunkerMemory } from "../src/bunker";
import { applyClientDraft, renderAfterSignIn } from "../src/app";
import { DRAFT_BANNER, containsSecret, parseDraftFragment, slugifyName } from "../src/draft";

function b64url(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

const stall = {
  v: 1,
  type: "stall",
  d: "sunrise-sourdough",
  name: "Sunrise Sourdough",
  offer: "Country loaves",
  place: "Brooklyn Farmers Market, Stand 4",
  when: "Sat 8am-1pm",
  pay: "Cash",
  country: "us",
  metro: "kansas-city",
};

describe("#draft= decode and secret rejection", () => {
  it("decodes a stall handoff and enables a US metro", () => {
    const parsed = parseDraftFragment(`#draft=${b64url(JSON.stringify(stall))}`);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.draft.type).toBe("stall");
    if (parsed.draft.type !== "stall") return;
    expect(parsed.draft.metro).toBe("kansas-city");
    expect(parsed.draft.country).toBe("us");
  });

  it("hard-rejects nsec1 and xprv in the fragment and in decoded JSON, and caps at 2048", () => {
    const nsec = `nsec1${"q".repeat(20)}`;
    const xprv = `xprv${"1".repeat(20)}`;
    expect(containsSecret(nsec)).toBe(true);
    expect(containsSecret(xprv)).toBe(true);
    expect(parseDraftFragment(`#draft=${nsec}`).ok).toBe(false);
    expect(parseDraftFragment(`#draft=${xprv}`)).toEqual({ ok: false, reason: "secret" });
    const poisoned = { ...stall, name: nsec };
    expect(parseDraftFragment(`#draft=${b64url(JSON.stringify(poisoned))}`)).toEqual({ ok: false, reason: "secret" });
    expect(parseDraftFragment(`#draft=${"a".repeat(2048)}`)).toEqual({ ok: false, reason: "too_large" });
    expect(parseDraftFragment("#draft=not-json")).toEqual({ ok: false, reason: "bad_draft" });
  });

  it("slugifies ASCII names until the slug is edited", () => {
    expect(slugifyName("Sunrise Sourdough")).toBe("sunrise-sourdough");
    expect(slugifyName("Café Loaf")).toBe("cafe-loaf");
    expect(slugifyName("!!!")).toBe("stall");
    document.body.innerHTML = '<div id="app"></div>';
    applyClientDraft("");
    const form = document.getElementById("stall-form") as HTMLFormElement;
    const name = form.elements.namedItem("name") as HTMLInputElement;
    const d = form.elements.namedItem("d") as HTMLInputElement;
    name.value = "Sunrise Sourdough";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    expect(d.value).toBe("sunrise-sourdough");
    expect(d.dataset.manual).toBeUndefined();
    d.value = "kept-slug";
    d.dispatchEvent(new Event("input", { bubbles: true }));
    expect(d.dataset.manual).toBe("1");
    name.value = "Other Name";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    expect(d.value).toBe("kept-slug");
    const offer = document.getElementById("offer-form") as HTMLFormElement;
    const offerName = offer.elements.namedItem("name") as HTMLInputElement;
    const offerD = offer.elements.namedItem("d") as HTMLInputElement;
    offerName.value = "Sunrise Sourdough";
    offerName.dispatchEvent(new Event("input", { bubbles: true }));
    expect(offerD.value).toBe("sunrise-sourdough");
  });
});

describe("draft preservation across sign-in", () => {
  it("keeps pre-filled stall fields across NIP-07 and bunker re-render and never auto-submits", async () => {
    document.body.innerHTML = '<div id="app"></div>';
    applyClientDraft(`#draft=${b64url(JSON.stringify(stall))}`);
    const name = () => (document.querySelector("#stall-form input[name='name']") as HTMLInputElement).value;
    const metro = document.querySelector("#stall-form select[name='metro']") as HTMLSelectElement;
    expect(document.querySelector("[data-testid='draft-loaded-banner']")?.textContent).toBe(DRAFT_BANNER);
    expect(document.querySelector("h3")?.textContent).toContain("30420");
    expect(document.body.textContent).toContain("30421");
    expect(name()).toBe("Sunrise Sourdough");
    expect(metro.disabled).toBe(false);
    expect(metro.value).toBe("kansas-city");
    expect(document.querySelector("[data-testid='status']")?.textContent).toBe(DRAFT_BANNER);
    expect(document.querySelector("[data-testid='status']")?.textContent).not.toContain("Publish:");

    await renderAfterSignIn({ kind: "nip07", pubkey: "ab".repeat(32) }, async () => new Set(), "Signed in with NIP-07.");
    expect(name()).toBe("Sunrise Sourdough");
    expect((document.querySelector("#stall-form input[name='d']") as HTMLInputElement).value).toBe("sunrise-sourdough");
    expect((document.querySelector("#stall-form select[name='metro']") as HTMLSelectElement).value).toBe("kansas-city");
    expect(document.querySelector("[data-testid='draft-loaded-banner']")?.textContent).toBe(DRAFT_BANNER);

    const memory = new BunkerMemory();
    memory.relays = ["wss://relay.example"];
    await renderAfterSignIn({ kind: "nip46", pubkey: "cd".repeat(32), memory }, async () => new Set(), "Signed in with NIP-46.");
    expect(name()).toBe("Sunrise Sourdough");
    expect(document.querySelector("[data-testid='draft-loaded-banner']")).not.toBeNull();
    expect(document.querySelector("[data-testid='publish-status']")).toBeNull();
  });
});
