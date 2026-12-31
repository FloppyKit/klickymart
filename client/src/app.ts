/** Zero-server KlickyMart client. Dynamic text is assigned with textContent only. */

import { CATEGORIES, COUNTRIES, METROS } from "./catalog.js";
import { lightningQrDataUrl } from "./qr.js";
import { el, lud16ToLightning, renderExternalLink, safeHttpsHref, safePaymentHref } from "./dom.js";
import {
  buildNip99ExportEvent,
  buildOfferEvent,
  buildRepostTaskEvent,
  buildStallEvent,
  buildTaskAcceptanceEvent,
  buildTaskClaimEvent,
  buildTaskNeedEvent,
  parseWorkerInput,
  type PayoutChoice,
} from "./events.js";
import { decodeViewer, emptySession, installBunkerWipe, sessionPubkey, signInBunker, signInNip07, signOut, signTemplate, type Session } from "./identity.js";
import {
  BUNKER_ISOLATION_WARNING,
  PUBLIC_TASK_WARNING,
  bunkerOutsidePrivatePool,
  defaultRelayProfile,
  loadRelayProfile,
  privateAckApplies,
  saveRelayProfile,
  showsPublicTaskWarning,
  type RelayProfile,
} from "./profiles.js";
import { validateRelayUrl } from "./relay-url.js";
import { loadBoard, loadFollowSet, loadFollows, loadNip99Listings, loadShelf, loadStores, publishEvent } from "./relay-client.js";
import { areaMatches, filterOnly, orderFollowsFirst } from "./order.js";
import { bucketTasks, extractRecurringBlueprints, renderClaimBlocks, userFacingPayout, type RecurringBlueprint, type TaskBucket } from "./tasks.js";
import {
  DEFAULT_CRAWLER_PUBKEY,
  TRUSTED_CRAWLER_LIST_STORAGE_KEY,
  TRUSTED_CRAWLER_STORAGE_KEY,
  parseNip51Coord,
  emptyStoreFilters,
  filterStores,
  parsePubkeyList,
  selectWinningStores,
  trustedAuthorSet,
  type StoreFilters,
} from "./stores.js";
import { newestByKey, type Ingested } from "./verify-ingest.js";
import { DRAFT_BANNER, parseDraftFragment, slugifyName, type OfferHandoff, type StallHandoff } from "./draft.js";
import { onArbitrationAction, renderArbitrationPanel, resetArbiterUi, signerCanEncrypt, type PrivateEvidenceSigner } from "./arbitration.js";
import { nip99ToOfferView, type ParsedCrawlRecord, type ParsedNip99Listing, type ParsedStall, type ParsedStallOffer, type ParsedTaskAcceptance, type ParsedTaskNeed } from "@klickymart/protocol";

type ViewName = "stalls" | "tasks" | "stores" | "arbitration";

interface AppState {
  profile: RelayProfile;
  session: Session;
  viewer: string;
  follows: Set<string>;
  view: ViewName;
  status: string;
  stalls: ParsedStall[];
  offers: ParsedStallOffer[];
  showNip99: boolean;
  nip99Listings: ParsedNip99Listing[];
  ingested: Ingested;
  selected: string;
  country: string;
  metro: string;
  category: string;
  tag: string;
  storeFilters: StoreFilters;
  trusted: string[];
  crawlerListCoord: string;
  includeFollows: boolean;
  stores: ParsedCrawlRecord[];
  reviews: Ingested["reviews"];
  stallForm: StallFormState;
  offerForm: OfferFormState;
  draftBanner: boolean;
  draftType: "stall" | "offer" | null;
}

interface StallFormState {
  d: string;
  name: string;
  offer: string;
  place: string;
  when: string;
  pay: string;
  link: string;
  country: string;
  metro: string;
  workers: string;
  dManual: boolean;
  editing: boolean;
}

interface OfferFormState {
  stall: string;
  d: string;
  name: string;
  price: string;
  note: string;
  link: string;
  tags: string;
  category: string;
  dManual: boolean;
  editing: boolean;
}

function emptyStallForm(): StallFormState {
  return { d: "", name: "", offer: "", place: "", when: "", pay: "", link: "", country: "", metro: "", workers: "", dManual: false, editing: false };
}

function emptyOfferForm(): OfferFormState {
  return { stall: "", d: "", name: "", price: "", note: "", link: "", tags: "", category: "", dManual: false, editing: false };
}

const state: AppState = {
  profile: defaultRelayProfile(),
  session: emptySession(),
  viewer: "",
  follows: new Set(),
  view: "stalls",
  status: "Read-only. Nothing is published until you sign.",
  stalls: [],
  offers: [],
  showNip99: false,
  nip99Listings: [],
  ingested: { stalls: [], offers: [], needs: [], fulfillments: [], acceptances: [], stores: [], reviews: [], nip99Listings: [] },
  selected: "",
  country: "",
  metro: "",
  category: "",
  tag: "",
  storeFilters: emptyStoreFilters(),
  trusted: [DEFAULT_CRAWLER_PUBKEY],
  crawlerListCoord: "",
  includeFollows: false,
  stores: [],
  reviews: [],
  stallForm: emptyStallForm(),
  offerForm: emptyOfferForm(),
  draftBanner: false,
  draftType: null,
};

function $(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing ${id}`);
  return node;
}

function setStatus(text: string): void {
  state.status = text;
  const node = document.getElementById("status");
  if (node) node.textContent = text;
}

function field(form: HTMLFormElement, name: string): string {
  const elNode = form.elements.namedItem(name);
  if (!elNode || !("value" in elNode)) return "";
  return String((elNode as HTMLInputElement).value);
}

function fillSelect(select: HTMLSelectElement, rows: ReadonlyArray<readonly [string, string]>, placeholder: string): void {
  select.appendChild(el("option", { text: placeholder, attrs: { value: "" } }));
  for (const [value, label] of rows) select.appendChild(el("option", { text: label, attrs: { value } }));
}

function boardKey(pubkey: string, d: string): string {
  return `${pubkey}:${d}`;
}

function selectedBoard(): { pubkey: string; d: string } | null {
  const [pubkey, d] = state.selected.split(":");
  if (!pubkey || !d) return null;
  return { pubkey, d };
}

const VALID_CATEGORY_SLUGS = new Set(CATEGORIES.map(([slug]) => slug));

function selectedStall(): ParsedStall | null {
  const board = selectedBoard();
  if (!board) return null;
  const matches = newestByKey(
    state.stalls.filter((s) => s.pubkey === board.pubkey && s.d === board.d),
    (s) => boardKey(s.pubkey, s.d),
  );
  return matches[0] ?? null;
}

function boardAllowedWorkers(): ReadonlySet<string> | null {
  const stall = selectedStall();
  if (!stall || !stall.workers.length) return null;
  return new Set(stall.workers.map((w) => w.toLowerCase()));
}

function snapshotForms(): void {
  const stall = document.getElementById("stall-form");
  const offer = document.getElementById("offer-form");
  if (stall instanceof HTMLFormElement) captureStall(stall);
  if (offer instanceof HTMLFormElement) captureOffer(offer);
}

function renderShell(opts: { snapshot?: boolean } = {}): void {
  if (opts.snapshot) snapshotForms();
  const root = $("app");
  root.replaceChildren();
  const header = el("header", { className: "km-top" });
  header.append(
    el("p", { className: "km-brand", text: "KlickyMart" }),
    el("h1", { text: "Zero-Server Client & Family Task Board" }),
    el("p", { className: "km-note", testid: "no-nsec-note", text: "No nsec pasting. This client never asks for a secret key. Sign with NIP-07 or a bunker:// remote signer. Keys stay in the signer." }),
  );
  root.append(header, relayBar(), identityBar(), banner(), viewNav(), el("p", { className: "km-status", testid: "status", attrs: { id: "status" }, text: state.status }));
  const main = el("main", { attrs: { id: "main" } });
  root.append(main);
  renderMain();
}

function relayBar(): HTMLElement {
  const box = el("section", { className: "km-panel", testid: "relay-bar" });
  box.append(el("h2", { text: "Relay profile" }));
  const mode = el("div", { className: "km-row" });
  const pub = el("input", { attrs: { type: "radio", name: "relay-mode", value: "public", id: "mode-public" } });
  const priv = el("input", { attrs: { type: "radio", name: "relay-mode", value: "private", id: "mode-private" } });
  if (state.profile.mode === "private") priv.checked = true;
  else pub.checked = true;
  mode.append(pub, el("label", { text: "Public Mode", attrs: { for: "mode-public" } }), priv, el("label", { text: "Private / Family Mode", attrs: { for: "mode-private" } }));
  const pubs = el("textarea", { attrs: { id: "public-relays", rows: "3" } });
  pubs.value = state.profile.publicRelays.join("\n");
  const privUrl = el("input", { attrs: { id: "private-relay", type: "text", placeholder: "ws://127.0.0.1:7777", autocomplete: "off" } });
  privUrl.value = state.profile.privateRelay;
  const apply = el("button", { text: "Apply relays", attrs: { type: "button", id: "apply-relays" } });
  apply.dataset.testid = "apply-relays";
  const ack = el("input", { attrs: { type: "checkbox", id: "ack-private-relay" } });
  ack.checked = state.profile.privateRelayAck === true;
  ack.dataset.testid = "ack-private-relay";
  const guide = renderExternalLink("https://github.com/FloppyKit/klickymart/blob/main/docs/MIRROR.md", "Private family relay setup (docs/MIRROR.md)");
  guide.dataset.testid = "mirror-link";
  box.append(
    mode,
    el("label", { text: "Public relays (one wss URL per line)" }),
    pubs,
    el("label", { text: "Private / Family relay" }),
    privUrl,
    ack,
    el("label", { text: "I operate this relay privately", attrs: { for: "ack-private-relay" } }),
    el("p", { className: "km-note", text: "This acknowledgement applies only to a custom relay you run. It never hides the warning for known public relays." }),
    apply,
    guide,
  );
  const insecure = activeInsecure();
  if (insecure) box.append(el("p", { className: "km-badge", testid: "insecure-relay-badge", text: "Non-TLS relay. ws:// is limited to loopback, LAN, or Tailscale." }));
  return box;
}

function activeInsecure(): boolean {
  const relays = state.profile.mode === "private" ? [state.profile.privateRelay] : state.profile.publicRelays;
  return relays.some((r) => {
    const v = validateRelayUrl(r);
    return v.ok && v.insecure;
  });
}

function identityBar(): HTMLElement {
  const box = el("section", { className: "km-panel", testid: "identity-bar" });
  box.append(el("h2", { text: "Identity" }));
  const pk = sessionPubkey(state.session);
  box.append(el("p", { testid: "session-kind", text: pk ? `${state.session.kind} ${pk.slice(0, 12)}…` : "Read-only browse. No key required." }));
  const viewer = el("input", { attrs: { id: "viewer-pubkey", type: "text", placeholder: "optional npub or hex for follows", autocomplete: "off" } });
  viewer.value = state.viewer;
  const bunker = el("input", { attrs: { id: "bunker-uri", type: "password", placeholder: "bunker://…?relay=wss://…&secret=…", autocomplete: "off" } });
  bunker.dataset.testid = "bunker-uri";
  const row = el("div", { className: "km-row" });
  row.append(
    button("Sign in with NIP-07", "nip07-signin"),
    button("Sign in with NIP-46", "bunker-signin"),
    button("Sign out", "sign-out"),
    button("Load follows", "load-follows"),
  );
  box.append(el("label", { text: "Viewer follows (optional)" }), viewer, el("label", { text: "bunker:// URI (memory only)" }), bunker, row);
  if (state.session.kind === "nip46" && bunkerOutsidePrivatePool(state.profile, state.session.memory.relays)) {
    box.append(el("p", { className: "km-banner", testid: "bunker-isolation-warning", text: BUNKER_ISOLATION_WARNING }));
  }
  return box;
}

function button(text: string, testid: string): HTMLButtonElement {
  const b = el("button", { text, attrs: { type: "button" } });
  b.dataset.testid = testid;
  return b;
}

function banner(): HTMLElement {
  const show = showsPublicTaskWarning(state.profile);
  const node = el("p", { className: show ? "km-banner" : "km-banner km-hidden", testid: "privacy-banner", text: PUBLIC_TASK_WARNING });
  if (!show) node.hidden = true;
  return node;
}

function viewNav(): HTMLElement {
  const nav = el("nav", { className: "km-views" });
  for (const [id, label] of [["stalls", "Local Stalls & Offers"], ["tasks", "Family Task Board"], ["stores", "Store Directory"], ["arbitration", "Arbitration"]] as const) {
    const b = button(label, `view-${id}`);
    if (state.view === id) b.classList.add("is-on");
    nav.append(b);
  }
  return nav;
}

function renderMain(): void {
  const main = $("main");
  main.replaceChildren();
  if (state.view === "stalls") main.append(stallView());
  else if (state.view === "tasks") main.append(taskView());
  else if (state.view === "arbitration") main.append(arbitrationView());
  else main.append(storeView());
  paintCurrent();
}

function paintCurrent(): void {
  if (state.view === "stalls") paintStalls();
  else if (state.view === "tasks") paintTasks();
  else if (state.view === "stores") paintStores();
}

function arbitrationView(): HTMLElement {
  return renderArbitrationPanel({
    crawlerListCoord: state.crawlerListCoord,
    viewerPubkey: sessionPubkey(state.session),
    canEncrypt: signerCanEncrypt(privateSigner()),
  });
}

function privateSigner(): PrivateEvidenceSigner | null {
  if (state.session.kind === "nip07") {
    const nostr = (globalThis as unknown as { nostr?: PrivateEvidenceSigner }).nostr;
    return nostr ?? null;
  }
  if (state.session.kind === "nip46") return state.session.memory.signer;
  return null;
}

function stallView(): HTMLElement {
  const wrap = el("section", { testid: "view-stalls-panel" });
  wrap.append(el("h2", { text: "Local Stalls & Offers" }));
  if (state.draftBanner) {
    wrap.append(
      el("p", { className: "km-banner", testid: "draft-loaded-banner", text: DRAFT_BANNER }),
      button("Clear Draft", "clear-draft"),
    );
  }
  wrap.append(filters(), stallForm(), offerForm(), el("div", { attrs: { id: "stall-list" } }));
  return wrap;
}

function filters(): HTMLElement {
  const form = el("form", { className: "km-filters", attrs: { id: "area-filter" } });
  const country = el("select", { attrs: { name: "country", id: "filter-country" } });
  fillSelect(country, COUNTRIES, "All countries");
  country.value = state.country;
  const metro = el("select", { attrs: { name: "metro", id: "filter-metro" } });
  fillSelect(metro, METROS, "All US metros");
  metro.disabled = state.country !== "us";
  metro.value = state.metro;
  const category = el("select", { attrs: { name: "category", id: "filter-category" } });
  fillSelect(category, CATEGORIES, "All categories");
  category.value = state.category;
  const tag = el("input", { attrs: { name: "tag", id: "filter-tag", placeholder: "tag" } });
  tag.value = state.tag;
  const nip99Box = el("input", { attrs: { type: "checkbox", name: "show-nip99", id: "toggle-nip99" } });
  nip99Box.checked = state.showNip99;
  const nip99Label = el("label", { className: "km-check" });
  nip99Label.append(nip99Box, " Show NIP-99 (30402) interop listings");
  form.append(el("label", { text: "Country" }), country, el("label", { text: "US metro" }), metro, el("label", { text: "Category" }), category, el("label", { text: "Tag" }), tag, nip99Label, button("Apply filters", "apply-filters"));
  return form;
}

const STALL_PLACEHOLDERS: Record<string, string> = {
  name: "Sunrise Sourdough",
  offer: "Country loaves & bagels",
  place: "Brooklyn Farmers Market, Stand 4",
  when: "Sat 8am-1pm",
  pay: "Cash, Lightning (you@wallet.com)",
};

function setNamed(form: HTMLFormElement, name: string, value: string): void {
  const node = form.elements.namedItem(name);
  if (node && "value" in node) (node as HTMLInputElement).value = value;
}

function syncStallMetro(form: HTMLFormElement): void {
  const metro = form.elements.namedItem("metro") as HTMLSelectElement | null;
  if (!metro) return;
  const us = field(form, "country") === "us";
  metro.disabled = !us;
  if (!us) metro.value = "";
}

function writeStallForm(form: HTMLFormElement): void {
  const f = state.stallForm;
  for (const name of ["d", "name", "offer", "place", "when", "pay", "link", "country", "workers"] as const) setNamed(form, name, f[name]);
  syncStallMetro(form);
  if (f.country === "us") setNamed(form, "metro", f.metro);
  const d = form.elements.namedItem("d") as HTMLInputElement | null;
  if (d) {
    if (f.dManual) d.dataset.manual = "1";
    else delete d.dataset.manual;
  }
  const note = form.querySelector("[data-testid='stall-editing-note']");
  if (note instanceof HTMLElement) note.hidden = !f.editing;
}

function captureStall(form: HTMLFormElement): void {
  const d = form.elements.namedItem("d") as HTMLInputElement | null;
  state.stallForm = {
    d: field(form, "d"),
    name: field(form, "name"),
    offer: field(form, "offer"),
    place: field(form, "place"),
    when: field(form, "when"),
    pay: field(form, "pay"),
    link: field(form, "link"),
    country: field(form, "country"),
    metro: field(form, "country") === "us" ? field(form, "metro") : "",
    workers: field(form, "workers"),
    dManual: state.stallForm.dManual || d?.dataset.manual === "1",
    editing: state.stallForm.editing,
  };
}

function stallForm(): HTMLFormElement {
  const form = el("form", { className: "km-form", attrs: { id: "stall-form" } });
  form.dataset.testid = "stall-form";
  form.append(el("h3", { text: "Post a Local Stall (30420)" }));
  for (const [name, label] of [["d", "Slug"], ["name", "Name"], ["offer", "Offer"], ["place", "Place"], ["when", "When"], ["pay", "Pay"], ["link", "Link (https)"]] as const) {
    const input = el("input", { attrs: { name, autocomplete: "off" } });
    if (STALL_PLACEHOLDERS[name]) input.placeholder = STALL_PLACEHOLDERS[name];
    form.append(el("label", { text: label }), input);
  }
  const country = el("select", { attrs: { name: "country" } });
  fillSelect(country, COUNTRIES, "Country");
  const metro = el("select", { attrs: { name: "metro" } });
  fillSelect(metro, METROS, "US metro (optional)");
  const workers = el("textarea", { attrs: { name: "workers", placeholder: "Optional worker allowlist (npub or 64-hex, one per line)" } });
  const note = el("p", { className: "km-note", testid: "stall-editing-note", text: "Publishing replaces the previous version." });
  note.hidden = true;
  form.append(el("label", { text: "Country" }), country, el("label", { text: "Metro" }), metro, el("label", { text: "Approved Workers (optional, v1.1)" }), workers, note, el("button", { text: "Publish", attrs: { type: "submit" } }));
  writeStallForm(form);
  const onStallEdit = (ev: Event) => {
    const target = ev.target as HTMLInputElement | null;
    if (target?.name === "d") {
      state.stallForm.dManual = true;
      target.dataset.manual = "1";
    }
    if (target?.name === "country") syncStallMetro(form);
    if (target?.name === "name" && !state.stallForm.dManual) {
      const d = form.elements.namedItem("d") as HTMLInputElement;
      d.value = slugifyName(target.value);
    }
    captureStall(form);
  };
  form.addEventListener("input", onStallEdit);
  form.addEventListener("change", onStallEdit);
  return form;
}

function writeOfferForm(form: HTMLFormElement): void {
  const f = state.offerForm;
  for (const name of ["stall", "d", "name", "price", "note", "link", "tags", "category"] as const) setNamed(form, name, f[name]);
  const d = form.elements.namedItem("d") as HTMLInputElement | null;
  if (d) {
    if (f.dManual) d.dataset.manual = "1";
    else delete d.dataset.manual;
  }
  const note = form.querySelector("[data-testid='offer-editing-note']");
  if (note instanceof HTMLElement) note.hidden = !f.editing;
}

function captureOffer(form: HTMLFormElement): void {
  const d = form.elements.namedItem("d") as HTMLInputElement | null;
  state.offerForm = {
    stall: field(form, "stall"),
    d: field(form, "d"),
    name: field(form, "name"),
    price: field(form, "price"),
    note: field(form, "note"),
    link: field(form, "link"),
    tags: field(form, "tags"),
    category: field(form, "category"),
    dManual: state.offerForm.dManual || d?.dataset.manual === "1",
    editing: state.offerForm.editing,
  };
}

function offerForm(): HTMLFormElement {
  const form = el("form", { className: "km-form", attrs: { id: "offer-form" } });
  form.dataset.testid = "offer-form";
  form.append(el("h3", { text: "Publish offer (30421)" }));
  const picker = el("select", { attrs: { name: "stall-picker" } });
  picker.dataset.testid = "offer-stall-picker";
  picker.append(el("option", { text: "Choose your stall (optional)", attrs: { value: "" } }));
  const stall = el("input", { attrs: { name: "stall", autocomplete: "off", placeholder: "your stall slug" } });
  form.append(el("label", { text: "Your stall" }), picker, el("label", { text: "Stall slug" }), stall);
  for (const [name, label, placeholder] of [["d", "Offer slug", ""], ["name", "Name", "Sunrise Sourdough"], ["price", "Price", "$8 / loaf or 10,000 sats"], ["note", "Note", ""], ["link", "Link (https)", ""], ["tags", "Tags (comma)", ""]] as const) {
    const input = el("input", { attrs: { name, autocomplete: "off" } });
    if (placeholder) input.placeholder = placeholder;
    form.append(el("label", { text: label }), input);
  }
  const category = el("select", { attrs: { name: "category" } });
  fillSelect(category, CATEGORIES, "Category");
  const note = el("p", { className: "km-note", testid: "offer-editing-note", text: "Publishing replaces the previous version." });
  note.hidden = true;
  form.append(el("label", { text: "Category" }), category, note, el("button", { text: "Publish offer", attrs: { type: "submit" } }));
  writeOfferForm(form);
  picker.addEventListener("change", () => {
    if (picker.value) {
      stall.value = picker.value;
      state.offerForm.stall = picker.value;
    }
    captureOffer(form);
  });
  const onOfferEdit = (ev: Event) => {
    const target = ev.target as HTMLInputElement | null;
    if (target?.name === "d") {
      state.offerForm.dManual = true;
      target.dataset.manual = "1";
    }
    if (target?.name === "name" && !state.offerForm.dManual) {
      const d = form.elements.namedItem("d") as HTMLInputElement;
      d.value = slugifyName(target.value);
    }
    captureOffer(form);
  };
  form.addEventListener("input", onOfferEdit);
  form.addEventListener("change", onOfferEdit);
  return form;
}

function paintOfferStallPicker(): void {
  const select = document.querySelector("[data-testid='offer-stall-picker']") as HTMLSelectElement | null;
  if (!select) return;
  const me = sessionPubkey(state.session);
  const chosen = state.offerForm.stall;
  select.replaceChildren();
  select.append(el("option", { text: "Choose your stall (optional)", attrs: { value: "" } }));
  if (me) {
    const mine = newestByKey(state.stalls.filter((s) => s.pubkey === me), (s) => boardKey(s.pubkey, s.d));
    for (const stall of mine) {
      select.append(el("option", { text: `${stall.name} (${stall.d})`, attrs: { value: stall.d } }));
    }
  }
  if ([...select.options].some((o) => o.value === chosen)) select.value = chosen;
}

function paintStalls(): void {
  const host = document.getElementById("stall-list");
  if (!host) return;
  host.replaceChildren();
  const ordered = orderFollowsFirst(newestByKey(state.stalls, (s) => boardKey(s.pubkey, s.d)), state.follows);
  const shown = filterOnly(ordered, (s) => areaMatches(s.country, s.metro, state.country, state.metro));
  if (!shown.length) host.append(el("p", { testid: "stall-empty", text: "No stalls in this view." }));
  for (const stall of shown) {
    const card = el("article", { className: "km-card", testid: "stall-card" });
    card.dataset.board = boardKey(stall.pubkey, stall.d);
    card.append(el("h3", { text: stall.name }), el("p", { text: stall.offer }), el("p", { text: `${stall.place} · ${stall.country}${stall.metro ? " · " + stall.metro : ""}` }), el("p", { text: stall.pay }), el("p", { className: "km-muted", text: stall.pubkey }));
    if (stall.workers.length) {
      card.append(el("p", { className: "km-muted", testid: "stall-workers-badge", text: `Worker allowlist: ${stall.workers.length} approved key${stall.workers.length === 1 ? "" : "s"}` }));
    }
    if (stall.link) card.append(renderExternalLink(stall.link, stall.link));
    const me = sessionPubkey(state.session);
    if (me && me === stall.pubkey) {
      const editStall = button("Edit", "edit-stall");
      editStall.dataset.board = boardKey(stall.pubkey, stall.d);
      card.append(editStall);
    }
    const offers = orderFollowsFirst(newestByKey(state.offers.filter((o) => o.pubkey === stall.pubkey && o.stall_d === stall.d), (o) => `${o.pubkey}:${o.d}`), state.follows);
    const filtered = filterOnly(offers, (o) => (!state.category || o.category === state.category) && (!state.tag || o.tags.includes(state.tag)));
    for (const offer of filtered) {
      const row = el("div", { className: "km-offer", testid: "offer-card" });
      row.append(el("p", { text: `${offer.name} ${offer.price}` }), el("p", { text: offer.category }));
      if (offer.note) row.append(el("p", { text: offer.note }));
      if (offer.link) row.append(renderExternalLink(offer.link, offer.link));
      if (me && me === offer.pubkey) {
        const exp = button("Export as NIP-99 (30402)", "export-nip99");
        exp.dataset.offerKey = `${offer.pubkey}:${offer.d}`;
        exp.dataset.location = stall.place;
        row.append(exp);
        const editOffer = button("Edit", "edit-offer");
        editOffer.dataset.offerKey = `${offer.pubkey}:${offer.d}`;
        editOffer.dataset.board = boardKey(stall.pubkey, stall.d);
        row.append(editOffer);
      }
      card.append(row);
    }
    const pick = button("Open family board", "pick-board");
    pick.dataset.board = boardKey(stall.pubkey, stall.d);
    card.append(pick);
    host.append(card);
  }
  if (state.showNip99) {
    const sec = el("section", { testid: "nip99-section" });
    sec.append(el("h3", { text: "NIP-99 (30402) Interop Listings (read-only, follows first)" }));
    const bridged = orderFollowsFirst(
      state.nip99Listings.map((l) => nip99ToOfferView(l, VALID_CATEGORY_SLUGS)),
      state.follows,
    );
    const filteredNip99 = filterOnly(
      bridged,
      (item) => (!state.category || item.category === state.category) && (!state.tag || item.tags.includes(state.tag)),
    );
    if (!filteredNip99.length) {
      sec.append(el("p", { testid: "nip99-empty", text: "No verified NIP-99 listings in this view." }));
    }
    for (const item of filteredNip99) {
      const card = el("article", { className: "km-card", testid: "nip99-card" });
      card.append(
        el("h4", { text: `${item.name} — ${item.price}` }),
        el("p", { text: `${item.category}${item.location ? " · " + item.location : ""}${item.status === "sold" ? " · SOLD" : ""}` }),
      );
      if (item.note) card.append(el("p", { text: item.note }));
      card.append(el("p", { className: "km-muted", text: `NIP-99 author: ${item.pubkey}` }));
      sec.append(card);
    }
    host.append(sec);
  }
  paintOfferStallPicker();
}

function taskView(): HTMLElement {
  const wrap = el("section", { testid: "view-tasks-panel" });
  wrap.append(el("h2", { text: "Family Task Board" }), boardPicker(), taskForm(), el("div", { attrs: { id: "task-list" } }));
  return wrap;
}

function boardPicker(): HTMLElement {
  const box = el("div");
  const select = el("select", { attrs: { id: "board-picker" } });
  select.dataset.testid = "board-picker";
  select.append(el("option", { text: "Select a Task Board", attrs: { value: "" } }));
  for (const stall of newestByKey(state.stalls, (s) => boardKey(s.pubkey, s.d))) {
    const value = boardKey(stall.pubkey, stall.d);
    select.append(el("option", { text: `${stall.name} (${stall.d})`, attrs: { value } }));
  }
  select.value = state.selected;
  box.append(el("label", { text: "Task Board" }), select, button("Load Task Board", "load-board"));
  return box;
}

function taskForm(): HTMLFormElement {
  const form = el("form", { className: "km-form", attrs: { id: "task-form" } });
  form.dataset.testid = "task-form";
  form.append(el("h3", { text: "Post Task (420)" }));
  for (const [name, label] of [["title", "Title"], ["description", "Description"], ["reward", "Reward (optional)"], ["due", "Due note (optional)"]] as const) {
    const input = name === "description" ? el("textarea", { attrs: { name } }) : el("input", { attrs: { name, autocomplete: "off" } });
    form.append(el("label", { text: label }), input);
  }
  const recur = el("select", { attrs: { name: "recur" } });
  for (const [val, label] of [["", "One-time task"], ["daily", "Daily blueprint"], ["weekly", "Weekly blueprint"], ["biweekly", "Biweekly blueprint"], ["monthly", "Monthly blueprint"]] as const) {
    recur.append(el("option", { text: label, attrs: { value: val } }));
  }
  form.append(el("label", { text: "Repeat / Blueprint (optional, v1.1)" }), recur, el("button", { text: "Post Task", attrs: { type: "submit" } }));
  return form;
}

function blueprintPanel(blueprints: RecurringBlueprint[], canMint: boolean): HTMLElement {
  const sec = el("section", { className: "km-panel", testid: "blueprint-panel" });
  sec.append(el("h3", { text: "Recurring Task Blueprints (v1.1)" }));
  sec.append(el("p", { className: "km-muted", text: "Relays never auto-sign. Mint fresh 420 instances with one click from your signer." }));
  const due = blueprints.filter((b) => b.dueToMint);
  if (canMint && due.length > 0) {
    const batch = button(`Mint due tasks (${due.length})`, "mint-due-blueprints");
    sec.append(batch);
  }
  for (const bp of blueprints) {
    const row = el("div", { className: "km-offer", testid: "blueprint-row" });
    row.dataset.need = bp.template.id;
    const statusText = bp.hasActiveInstance ? "Active instance open" : "Ready to mint";
    row.append(
      el("p", { text: `${bp.template.title} · repeats ${bp.recur}${bp.template.reward ? " · " + bp.template.reward : ""} · ${statusText}` }),
    );
    if (canMint) {
      const mintOne = button("Mint now", "mint-blueprint");
      mintOne.dataset.need = bp.template.id;
      row.append(mintOne);
    }
    sec.append(row);
  }
  return sec;
}

function paintTasks(): void {
  const host = document.getElementById("task-list");
  if (!host) return;
  host.replaceChildren();
  const board = selectedBoard();
  const allowedWorkers = boardAllowedWorkers();
  const policyText = allowedWorkers
    ? `Worker allowlist active: ${allowedWorkers.size} approved key${allowedWorkers.size === 1 ? "" : "s"} (unlisted 421 claims ignored).`
    : "Open board (follows first; no worker allowlist on 30420).";
  host.append(el("p", { className: "km-muted", testid: "board-worker-policy", text: policyText }));
  const needs = board ? state.ingested.needs.filter((n) => n.stall_owner === board.pubkey && n.stall_d === board.d) : state.ingested.needs;
  const blueprints = extractRecurringBlueprints(needs, state.ingested.fulfillments, state.ingested.acceptances, allowedWorkers);
  const me = sessionPubkey(state.session);
  const canMint = Boolean(me && board && me === board.pubkey);
  if (blueprints.length > 0) {
    host.append(blueprintPanel(blueprints, canMint));
  }
  const buckets = bucketTasks(
    orderFollowsFirst(needs, state.follows),
    state.ingested.fulfillments,
    state.ingested.acceptances,
    state.follows,
    showsPublicTaskWarning(state.profile),
    allowedWorkers,
  );
  host.append(taskColumn("Open", "task-open", buckets.open), taskColumn("Submitted / Waiting Review", "task-submitted", buckets.submitted), taskColumn("Completed & Paid", "task-completed", buckets.completed));
}

function taskColumn(title: string, testid: string, rows: TaskBucket[]): HTMLElement {
  const col = el("section", { testid });
  col.append(el("h3", { text: title }));
  if (!rows.length) col.append(el("p", { text: "None." }));
  for (const row of rows) col.append(taskCard(row));
  return col;
}

function paidViaLabel(acceptance: ParsedTaskAcceptance): string {
  const tags: string[][] = [];
  if (acceptance.payout_rail) tags.push(["payout", acceptance.payout_rail, acceptance.payout_proof ?? ""]);
  if (acceptance.payout_rail === "zap" || acceptance.payout_rail === "preimage") tags.push(["method", "lightning"]);
  return userFacingPayout(tags) ?? "unspecified";
}

function taskCard(row: TaskBucket): HTMLElement {
  const card = el("article", { className: "km-card", testid: "task-card" });
  card.dataset.need = row.need.id;
  card.append(el("h4", { text: row.need.title }), el("p", { text: row.need.description }));
  if (row.need.reward) card.append(el("p", { text: `Reward: ${row.need.reward}` }));
  if (row.need.due) card.append(el("p", { text: `Due: ${row.need.due}` }));
  if (row.need.recur) card.append(el("p", { className: "km-muted", testid: "task-recur", text: `Repeats: ${row.need.recur}` }));
  const me = sessionPubkey(state.session);
  card.append(renderClaimBlocks(row, Boolean(me && me === row.need.pubkey && row.derived.state === "submitted")));
  if (row.derived.state !== "completed") {
    const note = el("input", { attrs: { name: "claim-note", placeholder: "Completion note", autocomplete: "off" } });
    note.dataset.testid = "claim-note-input";
    const claim = button("Mark Done / Claim (421)", "claim-task");
    claim.dataset.need = row.need.id;
    card.append(note, claim);
  }
  if (me && me === row.need.pubkey) {
    const repost = button("Re-post Task", "repost-task");
    repost.dataset.need = row.need.id;
    card.append(repost);
  }
  if (row.derived.acceptance) {
    card.append(el("p", { text: `Paid via ${paidViaLabel(row.derived.acceptance)}` }));
    const proof = row.derived.acceptance.payout_proof ?? "";
    const qr = lightningQrDataUrl(proof);
    if (qr) {
      const img = el("img", { attrs: { alt: "Lightning payment QR" } });
      img.dataset.testid = "lightning-qr";
      img.src = qr;
      card.append(img);
    }
    const href = safePaymentHref(proof) ?? lud16ToLightning(proof);
    if (href) card.append(renderExternalLink(href, href));
  }
  return card;
}

function storeView(): HTMLElement {
  const wrap = el("section", { testid: "view-stores-panel" });
  wrap.append(el("h2", { text: "Store Directory & Reviews" }));
  const form = el("form", { className: "km-filters", attrs: { id: "store-filter" } });
  const q = el("input", { attrs: { name: "query", placeholder: "domain or name" } });
  q.value = state.storeFilters.query;
  const pay = el("select", { attrs: { name: "pay" } });
  for (const value of ["", "lightning", "btc-onchain", "cashu", "card"]) pay.append(el("option", { text: value || "Any payment rail", attrs: { value } }));
  pay.value = state.storeFilters.pay;
  const btcpriv = el("select", { attrs: { name: "btcpriv" } });
  for (const value of ["", "noacct", "selfhosted", "ecash", "nokyc"]) btcpriv.append(el("option", { text: value || "Any BTC privacy trait", attrs: { value } }));
  btcpriv.value = state.storeFilters.btcpriv;
  const guest = el("input", { attrs: { type: "checkbox", name: "guest" } });
  guest.checked = state.storeFilters.guest;
  const tos = el("input", { attrs: { type: "checkbox", name: "tos" } });
  tos.checked = state.storeFilters.tosOk;
  const reachable = el("input", { attrs: { type: "checkbox", name: "reachable" } });
  reachable.checked = state.storeFilters.reachable;
  const follows = el("input", { attrs: { type: "checkbox", name: "include-follows" } });
  follows.checked = state.includeFollows;
  follows.dataset.testid = "include-follows";
  const listCoord = el("input", {
    attrs: {
      type: "text",
      name: "crawler-list",
      id: "crawler-list-coord",
      placeholder: "30000:<npub-or-hex>:klickymart-crawlers",
      autocomplete: "off",
    },
  });
  listCoord.value = state.crawlerListCoord;
  const trusted = el("textarea", { attrs: { name: "trusted", id: "trusted-crawlers", rows: "2" } });
  trusted.value = state.trusted.join("\n");
  form.append(
    el("label", { text: "Search" }), q,
    el("label", { text: "Payment rail" }), pay,
    el("label", { text: "BTC privacy" }), btcpriv,
    el("label", { text: "Guest checkout" }), guest,
    el("label", { text: "tos:ok" }), tos,
    el("label", { text: "Reachable" }), reachable,
    el("label", { text: "Include NIP-02 follows as trusted crawlers" }), follows,
    el("label", { text: "NIP-51 crawler list (optional)" }), listCoord,
    button("Load crawler list", "load-crawler-list"),
    el("label", { text: "Trusted crawler pubkeys" }), trusted,
    button("Apply store filters", "apply-store-filters"),
    button("Load stores", "load-stores"),
  );
  wrap.append(form, el("div", { attrs: { id: "store-list" } }));
  return wrap;
}

function paintStores(): void {
  const host = document.getElementById("store-list");
  if (!host) return;
  host.replaceChildren();
  const trustedOrder = state.trusted;
  const { winners, scoutCountByDomain } = selectWinningStores(state.stores, trustedOrder, state.includeFollows ? state.follows : new Set());
  const ordered = orderFollowsFirst(winners, state.follows);
  const shown = filterStores(ordered, state.storeFilters);
  if (!shown.length) host.append(el("p", { testid: "store-empty", text: "No verified store records in this view." }));
  for (const store of shown) {
    const card = el("article", { className: "km-card", testid: "store-card" });
    card.dataset.domain = store.domain;
    const name = typeof store.record.name === "string" ? store.record.name : store.domain;
    card.append(el("h3", { text: name }), el("p", { text: store.domain }), el("p", { text: store.status }), el("p", { className: "km-muted", text: store.labels.join(" ") }));
    const scoutCount = scoutCountByDomain.get(store.domain.toLowerCase()) ?? 0;
    if (scoutCount > 1) {
      card.append(el("p", { className: "km-muted", testid: "store-scout-count", text: `observed by ${scoutCount} trusted crawlers` }));
    }
    const reviews = orderFollowsFirst(state.reviews.filter((r) => r.domain === store.domain), state.follows);
    for (const review of reviews) {
      const row = el("p", { testid: "store-review", text: review.note });
      card.append(row);
    }
    host.append(card);
  }
}

export async function renderAfterSignIn(next: Session, refresh: () => Promise<Set<string>>, status: string): Promise<void> {
  state.viewer = sessionPubkey(next) ?? "";
  try {
    state.follows = await refresh();
  } catch {
    state.follows = new Set();
  }
  renderShell({ snapshot: true });
  setStatus(status);
}

async function refreshFollows(): Promise<Set<string>> {
  const pk = sessionPubkey(state.session) ?? decodeViewer(state.viewer);
  if (!pk) {
    state.follows = new Set();
    return state.follows;
  }
  state.follows = await loadFollows(state.profile, pk);
  return state.follows;
}

async function refreshShelf(): Promise<void> {
  const loaded = await loadShelf(state.profile);
  state.stalls = loaded.stalls;
  state.offers = loaded.offers;
  state.nip99Listings = state.showNip99 ? await loadNip99Listings(state.profile) : [];
  paintStalls();
}

async function refreshBoard(): Promise<void> {
  const board = selectedBoard();
  if (!board) return;
  state.ingested = await loadBoard(state.profile, board.pubkey, board.d);
  state.stalls = newestByKey([...state.stalls, ...state.ingested.stalls], (s) => boardKey(s.pubkey, s.d));
  paintTasks();
}

async function refreshStores(): Promise<void> {
  const authors = [...trustedAuthorSet(state.trusted, state.follows, state.includeFollows)];
  const loaded = await loadStores(state.profile, authors);
  state.stores = loaded.stores;
  state.reviews = loaded.reviews;
  paintStores();
}

async function onPublish(event: Awaited<ReturnType<typeof signTemplate>>): Promise<void> {
  const results = await publishEvent(state.profile, event);
  const summary = results.map((r) => `${r.relay} ${r.status}`).join("; ") || "no relays";
  setStatus(`Publish: ${summary}`);
  const host = document.getElementById("status");
  if (host) host.dataset.testid = "publish-status";
}

function readProfileFromDom(): RelayProfile {
  const mode = (document.getElementById("mode-private") as HTMLInputElement | null)?.checked ? "private" : "public";
  const publicRelays = ((document.getElementById("public-relays") as HTMLTextAreaElement | null)?.value ?? "")
    .split(/\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const privateRelay = (document.getElementById("private-relay") as HTMLInputElement | null)?.value ?? "";
  return { mode, publicRelays, privateRelay };
}

function applyProfile(next: RelayProfile): void {
  if (next.mode === "private") {
    const v = validateRelayUrl(next.privateRelay);
    if (!v.ok) throw new Error(v.reason);
    next = { ...next, privateRelay: v.url, publicRelays: next.publicRelays };
  }
  const pubs: string[] = [];
  for (const raw of next.publicRelays) {
    const v = validateRelayUrl(raw);
    if (!v.ok) throw new Error(v.reason);
    pubs.push(v.url);
  }
  if (next.mode === "public" && pubs.length === 0) throw new Error("Public Mode needs at least one relay");
  const ackBox = document.getElementById("ack-private-relay") as HTMLInputElement | null;
  const privateRelayAck = next.mode === "private" && Boolean(ackBox?.checked) && privateAckApplies(next.privateRelay);
  state.profile = {
    mode: next.mode,
    publicRelays: pubs.length ? pubs : defaultRelayProfile().publicRelays,
    privateRelay: next.privateRelay,
    privateRelayAck,
  };
  saveRelayProfile(localStorage, state.profile);
}

function prefillTask(need: ParsedTaskNeed): void {
  const form = document.getElementById("task-form") as HTMLFormElement | null;
  if (!form) return;
  (form.elements.namedItem("title") as HTMLInputElement).value = need.title;
  (form.elements.namedItem("description") as HTMLTextAreaElement).value = need.description;
  (form.elements.namedItem("reward") as HTMLInputElement).value = need.reward ?? "";
  (form.elements.namedItem("due") as HTMLInputElement).value = need.due ?? "";
  const recurEl = form.elements.namedItem("recur") as HTMLSelectElement | null;
  if (recurEl) recurEl.value = need.recur ?? "";
}

async function handleClick(ev: Event): Promise<void> {
  const t = (ev.target as HTMLElement | null)?.closest("button");
  if (!t) return;
  const id = t.dataset.testid ?? "";
  try {
    if (id === "view-stalls" || id === "view-tasks" || id === "view-stores" || id === "view-arbitration") {
      state.view = id.slice(5) as ViewName;
      renderShell({ snapshot: true });
      if (state.view === "stalls") await refreshShelf();
      if (state.view === "tasks") await refreshBoard();
      if (state.view === "stores") await refreshStores();
      return;
    }
    if (id.startsWith("arb-")) {
      const status = await onArbitrationAction(id, {
        profile: state.profile,
        viewerPubkey: sessionPubkey(state.session),
        crawlerListCoord: state.crawlerListCoord,
        storage: localStorage,
        sign: (draft) => signTemplate(state.session, draft),
        publish: async (event) => { await onPublish(event); },
        signer: privateSigner(),
      });
      renderShell({ snapshot: true });
      if (status) setStatus(status);
      return;
    }
    if (id === "apply-relays") {
      applyProfile(readProfileFromDom());
      renderShell({ snapshot: true });
      setStatus(state.profile.mode === "private" ? "Private / Family Mode. Public relays are not in the pool." : "Public Mode.");
      return;
    }
    if (id === "nip07-signin") {
      const next = await signInNip07();
      await signOut(state.session);
      state.session = next;
      await renderAfterSignIn(next, () => refreshFollows(), "Signed in with NIP-07.");
      return;
    }
    if (id === "bunker-signin") {
      const uri = (document.getElementById("bunker-uri") as HTMLInputElement).value;
      const next = await signInBunker(uri);
      (document.getElementById("bunker-uri") as HTMLInputElement).value = "";
      await signOut(state.session);
      state.session = next;
      await renderAfterSignIn(next, () => refreshFollows(), "Signed in with NIP-46. The bunker secret is only in memory.");
      return;
    }
    if (id === "sign-out") {
      state.session = await signOut(state.session);
      renderShell({ snapshot: true });
      setStatus("Signed out. Signer material cleared.");
      return;
    }
    if (id === "load-follows") {
      state.viewer = (document.getElementById("viewer-pubkey") as HTMLInputElement).value;
      const pk = decodeViewer(state.viewer);
      if (!pk) throw new Error("Viewer must be an npub or 64-hex public key");
      state.follows = await loadFollows(state.profile, pk);
      setStatus(`Loaded ${state.follows.size} follows.`);
      paintStalls();
      paintTasks();
      paintStores();
      return;
    }
    if (id === "apply-filters") {
      const form = document.getElementById("area-filter") as HTMLFormElement;
      state.country = field(form, "country");
      state.metro = field(form, "metro");
      state.category = field(form, "category");
      state.tag = field(form, "tag").trim().toLowerCase();
      const wantNip99 = Boolean((form.elements.namedItem("show-nip99") as HTMLInputElement | null)?.checked);
      const changedNip99 = wantNip99 !== state.showNip99;
      state.showNip99 = wantNip99;
      if (changedNip99 && state.showNip99) {
        state.nip99Listings = await loadNip99Listings(state.profile);
      } else if (!state.showNip99) {
        state.nip99Listings = [];
      }
      paintStalls();
      return;
    }
    if (id === "clear-draft") {
      state.draftBanner = false;
      state.draftType = null;
      state.stallForm = emptyStallForm();
      state.offerForm = emptyOfferForm();
      renderShell();
      setStatus("Draft cleared. Nothing was signed or submitted.");
      return;
    }
    if (id === "edit-stall") {
      const stall = state.stalls.find((s) => boardKey(s.pubkey, s.d) === t.dataset.board);
      const me = sessionPubkey(state.session);
      if (!stall || !me || me !== stall.pubkey) throw new Error("Only the stall author can edit this stall");
      state.view = "stalls";
      state.stallForm = {
        d: stall.d,
        name: stall.name,
        offer: stall.offer,
        place: stall.place,
        when: stall.when,
        pay: stall.pay,
        link: stall.link ?? "",
        country: stall.country,
        metro: stall.metro ?? "",
        workers: stall.workers.join("\n"),
        dManual: true,
        editing: true,
      };
      renderShell();
      document.getElementById("stall-form")?.scrollIntoView({ behavior: "smooth", block: "start" });
      setStatus("Publishing replaces the previous version.");
      return;
    }
    if (id === "edit-offer") {
      const offer = state.offers.find((o) => `${o.pubkey}:${o.d}` === t.dataset.offerKey);
      const me = sessionPubkey(state.session);
      if (!offer || !me || me !== offer.pubkey) throw new Error("Only the offer author can edit this offer");
      state.view = "stalls";
      state.selected = t.dataset.board || boardKey(offer.pubkey, offer.stall_d);
      state.offerForm = {
        stall: offer.stall_d,
        d: offer.d,
        name: offer.name,
        price: offer.price,
        note: offer.note ?? "",
        link: offer.link ?? "",
        tags: offer.tags.join(", "),
        category: offer.category,
        dManual: true,
        editing: true,
      };
      renderShell();
      document.getElementById("offer-form")?.scrollIntoView({ behavior: "smooth", block: "start" });
      setStatus("Publishing replaces the previous version.");
      return;
    }
    if (id === "export-nip99") {
      const key = t.dataset.offerKey ?? "";
      const offer = state.offers.find((o) => `${o.pubkey}:${o.d}` === key);
      if (!offer) throw new Error("Offer not loaded");
      const me = sessionPubkey(state.session);
      if (!me || me !== offer.pubkey) throw new Error("Only the offer author can export as NIP-99");
      const tpl = buildNip99ExportEvent({
        d: offer.d,
        name: offer.name,
        price: offer.price,
        note: offer.note,
        link: offer.link,
        category: offer.category,
        tags: offer.tags,
        location: t.dataset.location || null,
      });
      const signed = await signTemplate(state.session, tpl);
      await onPublish(signed);
      if (state.showNip99) await refreshShelf();
      return;
    }
    if (id === "mint-blueprint") {
      const need = state.ingested.needs.find((n) => n.id === t.dataset.need);
      if (!need) throw new Error("Blueprint not loaded");
      const me = sessionPubkey(state.session);
      if (!me || me !== need.pubkey) throw new Error("Only the board owner can mint recurring tasks");
      const signed = await signTemplate(state.session, buildRepostTaskEvent(need));
      await onPublish(signed);
      await refreshBoard();
      return;
    }
    if (id === "mint-due-blueprints") {
      const board = selectedBoard();
      const me = sessionPubkey(state.session);
      if (!me || !board || me !== board.pubkey) throw new Error("Only the board owner can mint recurring tasks");
      const needs = state.ingested.needs.filter((n) => n.stall_owner === board.pubkey && n.stall_d === board.d);
      const blueprints = extractRecurringBlueprints(needs, state.ingested.fulfillments, state.ingested.acceptances, boardAllowedWorkers());
      const due = blueprints.filter((b) => b.dueToMint);
      if (!due.length) {
        setStatus("All recurring tasks already have an open or submitted instance.");
        return;
      }
      let baseNow = Math.floor(Date.now() / 1000);
      let minted = 0;
      for (const bp of due) {
        const ts = Math.max(baseNow, bp.template.created_at + 1);
        baseNow = ts + 1;
        const signed = await signTemplate(state.session, buildRepostTaskEvent(bp.template, ts));
        await onPublish(signed);
        minted++;
      }
      setStatus(`Minted ${minted} due recurring task${minted === 1 ? "" : "s"}.`);
      await refreshBoard();
      return;
    }
    if (id === "pick-board" || id === "load-board") {
      const board = t.dataset.board || (document.getElementById("board-picker") as HTMLSelectElement).value;
      state.selected = board;
      state.view = "tasks";
      renderShell({ snapshot: true });
      await refreshBoard();
      return;
    }
    if (id === "claim-task") {
      const card = t.closest("article");
      const note = (card?.querySelector("[data-testid='claim-note-input']") as HTMLInputElement | null)?.value ?? "";
      const need = state.ingested.needs.find((n) => n.id === t.dataset.need);
      if (!need) throw new Error("Task not loaded");
      const signed = await signTemplate(state.session, buildTaskClaimEvent(need.id, need.pubkey, note));
      await onPublish(signed);
      await refreshBoard();
      return;
    }
    if (id === "repost-task") {
      const need = state.ingested.needs.find((n) => n.id === t.dataset.need);
      if (!need) throw new Error("Task not loaded");
      prefillTask(need);
      const signed = await signTemplate(state.session, buildRepostTaskEvent(need));
      await onPublish(signed);
      await refreshBoard();
      return;
    }
    if (id === "load-crawler-list") {
      const form = document.getElementById("store-filter") as HTMLFormElement;
      const rawCoord = field(form, "crawler-list");
      const parsed = parseNip51Coord(rawCoord, decodeViewer);
      if (!parsed) throw new Error("Crawler list must be 30000:<npub-or-hex>:<d-tag>");
      state.crawlerListCoord = parsed.raw;
      localStorage.setItem(TRUSTED_CRAWLER_LIST_STORAGE_KEY, parsed.raw);
      const loaded = await loadFollowSet(state.profile, parsed.pubkey, parsed.d);
      if (!loaded.length) {
        setStatus(`No verified NIP-51 crawler list found for ${parsed.raw}.`);
        return;
      }
      state.trusted = loaded;
      localStorage.setItem(TRUSTED_CRAWLER_STORAGE_KEY, JSON.stringify(state.trusted));
      const ta = document.getElementById("trusted-crawlers") as HTMLTextAreaElement | null;
      if (ta) ta.value = state.trusted.join("\n");
      setStatus(`Loaded ${loaded.length} trusted crawlers from NIP-51 list.`);
      await refreshStores();
      return;
    }
    if (id === "apply-store-filters" || id === "load-stores") {
      const form = document.getElementById("store-filter") as HTMLFormElement;
      state.storeFilters = {
        query: field(form, "query"),
        pay: field(form, "pay"),
        btcpriv: field(form, "btcpriv"),
        guest: (form.elements.namedItem("guest") as HTMLInputElement).checked,
        tosOk: (form.elements.namedItem("tos") as HTMLInputElement).checked,
        reachable: (form.elements.namedItem("reachable") as HTMLInputElement).checked,
      };
      state.includeFollows = (form.elements.namedItem("include-follows") as HTMLInputElement).checked;
      state.trusted = parsePubkeyList(field(form, "trusted"));
      if (!state.trusted.length) state.trusted = [DEFAULT_CRAWLER_PUBKEY];
      localStorage.setItem(TRUSTED_CRAWLER_STORAGE_KEY, JSON.stringify(state.trusted));
      if (id === "load-stores") await refreshStores();
      else paintStores();
      return;
    }
  } catch (err) {
    setStatus(err instanceof Error ? err.message : "Action failed");
  }
}

async function handleSubmit(ev: Event): Promise<void> {
  const form = ev.target as HTMLFormElement;
  if (!(form instanceof HTMLFormElement)) return;
  ev.preventDefault();
  try {
    if (form.id === "stall-form") {
      const draft = buildStallEvent({
        d: field(form, "d"),
        name: field(form, "name"),
        offer: field(form, "offer"),
        place: field(form, "place"),
        when: field(form, "when"),
        pay: field(form, "pay"),
        link: field(form, "link"),
        country: field(form, "country"),
        metro: field(form, "metro"),
        workers: parseWorkerInput(field(form, "workers")),
      });
      if (field(form, "link") && !safeHttpsHref(field(form, "link"))) throw new Error("Link must be https");
      const signed = await signTemplate(state.session, draft);
      await onPublish(signed);
      state.selected = boardKey(signed.pubkey, field(form, "d").trim().toLowerCase());
      clearPublishedDraft("stall");
      await refreshShelf();
      return;
    }
    if (form.id === "offer-form") {
      const me = sessionPubkey(state.session);
      const board = selectedBoard();
      const stallD = field(form, "stall").trim().toLowerCase() || (board && board.pubkey === me ? board.d : "");
      if (!me || !stallD) throw new Error("Enter your own stall slug before posting an offer");
      const link = field(form, "link");
      if (link && !safeHttpsHref(link)) throw new Error("Link must be https");
      const signed = await signTemplate(state.session, buildOfferEvent({
        d: field(form, "d"),
        stallD,
        ownerPubkey: me,
        name: field(form, "name"),
        price: field(form, "price"),
        note: field(form, "note"),
        link,
        category: field(form, "category"),
        tags: field(form, "tags").split(",").map((s) => s.trim()).filter(Boolean),
      }));
      await onPublish(signed);
      state.selected = boardKey(me, stallD);
      clearPublishedDraft("offer");
      await refreshShelf();
      return;
    }
    if (form.id === "task-form") {
      const me = sessionPubkey(state.session);
      const board = selectedBoard();
      if (!me || !board || board.pubkey !== me) throw new Error("Select your own Task Board before posting a task");
      const signed = await signTemplate(state.session, buildTaskNeedEvent({
        stallD: board.d,
        ownerPubkey: me,
        title: field(form, "title"),
        description: field(form, "description"),
        reward: field(form, "reward"),
        due: field(form, "due"),
        recur: field(form, "recur"),
      }));
      await onPublish(signed);
      await refreshBoard();
      return;
    }
    if (form.dataset.testid === "approve-paid") {
      const signed = await signTemplate(state.session, buildTaskAcceptanceEvent({
        needId: form.dataset.need ?? "",
        fulfillmentId: form.dataset.fulfillment ?? "",
        workerPubkey: form.dataset.worker ?? "",
        rail: field(form, "rail") as PayoutChoice,
        proof: field(form, "proof"),
        note: "Approved and marked paid.",
      }));
      await onPublish(signed);
      await refreshBoard();
    }
  } catch (err) {
    setStatus(err instanceof Error ? err.message : "Publish failed");
  }
}

function clearPublishedDraft(kind: "stall" | "offer"): void {
  if (kind === "stall") state.stallForm = emptyStallForm();
  else state.offerForm = emptyOfferForm();
  if (state.draftType === kind) {
    state.draftBanner = false;
    state.draftType = null;
  }
  const form = document.getElementById(kind === "stall" ? "stall-form" : "offer-form") as HTMLFormElement | null;
  if (form && kind === "stall") writeStallForm(form);
  if (form && kind === "offer") writeOfferForm(form);
  if (!state.draftBanner) {
    document.querySelector("[data-testid='draft-loaded-banner']")?.remove();
    document.querySelector("[data-testid='clear-draft']")?.remove();
  }
}

function applyStallHandoff(draft: StallHandoff): void {
  const manual = draft.d !== null;
  state.stallForm = {
    ...emptyStallForm(),
    d: manual ? draft.d! : slugifyName(draft.name),
    name: draft.name,
    offer: draft.offer,
    place: draft.place,
    when: draft.when,
    pay: draft.pay,
    link: draft.link,
    country: draft.country,
    metro: draft.country === "us" ? draft.metro : "",
    dManual: manual,
  };
}

function applyOfferHandoff(draft: OfferHandoff): void {
  const manual = draft.item !== null;
  state.offerForm = {
    ...emptyOfferForm(),
    stall: draft.stall,
    d: manual ? draft.item! : slugifyName(draft.name),
    name: draft.name,
    price: draft.price,
    note: draft.note,
    link: draft.link,
    tags: draft.tags,
    category: draft.category,
    dManual: manual,
  };
}

let wiredRoot: HTMLElement | null = null;

function ensureMounted(): void {
  const root = document.getElementById("app");
  if (!root) return;
  if (wiredRoot !== root) {
    wiredRoot = root;
    root.addEventListener("click", (ev) => { void handleClick(ev); });
    root.addEventListener("submit", (ev) => { void handleSubmit(ev); });
  }
  renderShell();
}

/** Load `#draft=` into memory and the stalls view. Never signs or submits. Values survive later paint/sign-in. */
export function applyClientDraft(rawHash: string): void {
  const parsed = parseDraftFragment(rawHash);
  if (!parsed.ok) {
    if (parsed.reason !== "absent") {
      state.draftBanner = false;
      state.draftType = null;
      state.status = "Draft refused.";
    }
    ensureMounted();
    if (!parsed.ok && parsed.reason !== "absent") setStatus("Draft refused.");
    return;
  }
  state.view = "stalls";
  state.draftBanner = true;
  state.draftType = parsed.draft.type;
  if (parsed.draft.type === "stall") applyStallHandoff(parsed.draft);
  else applyOfferHandoff(parsed.draft);
  state.status = DRAFT_BANNER;
  ensureMounted();
  setStatus(DRAFT_BANNER);
}

function boot(): void {
  state.profile = loadRelayProfile(localStorage);
  try {
    const savedList = localStorage.getItem(TRUSTED_CRAWLER_LIST_STORAGE_KEY);
    if (savedList) state.crawlerListCoord = savedList;
    const raw = localStorage.getItem(TRUSTED_CRAWLER_STORAGE_KEY);
    if (raw) {
      const parsed = parsePubkeyList(JSON.parse(raw).join?.("\n") ?? String(raw));
      if (parsed.length) state.trusted = parsed;
    }
  } catch { /* keep default crawler pubkey */ }
  resetArbiterUi(localStorage);
  installBunkerWipe(() => state.session, (s) => { state.session = s; });
  applyClientDraft(location.hash);
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => { /* static host may not allow a worker */ });
  }
}

boot();
