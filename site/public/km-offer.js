/* GO-KM-OFFER: post a signed kind 30421 offer on your own stored stall card, in your own signer. No nsec field, no key
 * generation, no files. The `a` tag names the pubkey the signer returns, so the author never types it. Price is text and
 * is sent exactly as typed: the page does not parse it, convert it or sort by it.
 * GO-KM-TAGS: the content also carries one `category` (a slug from the closed list, stored lowercase) and, when any
 * survive the split, `tags`: lowercase, split on every run of characters that are not ASCII letters or digits, keep a
 * token of length 2 through 32, drop a shorter, a longer and a duplicate, keep first-seen order. The split is the same as
 * the server's, so `near-mint` becomes `near`, `mint` and `t-shirt` becomes `shirt`; `a` is dropped. If the category is
 * blank, nothing is signed and nothing is sent. Neither a category nor a tag moves a card or a shop.
 * GO-KM-PHASE2-RELAY-FIRST: after NIP-07 signs, the public event is published to the selected allowlisted relays and,
 * unless the mirror box is unchecked, also POSTed here. Only the signed public event leaves the page.
 * GO-KM-STALL-ERGONOMICS-1: #draft= pre-fills for review and never auto-submits. nsec1 and xprv are refused. */
(function () {
  var f = document.getElementById("km-offer-form");
  if (!f) return;
  var st = document.getElementById("km-offer-status");
  var noSigner = document.querySelector('[data-testid="offer-no-signer"]');
  var SECRET = /nsec1[02-9ac-hj-np-z]{20,}/i;
  var XPRV = /xprv[1-9A-HJ-NP-Za-km-z]{20,}/;
  var itemEl = f.querySelector('input[name="item"]');
  var nameEl = f.querySelector('input[name="name"]');
  var val = function (n) { var el = f.querySelector('[name="' + n + '"]'); return el ? String(el.value).trim() : ""; };
  var setVal = function (n, v) { var el = f.querySelector('[name="' + n + '"]'); if (el) el.value = v == null ? "" : String(v); };
  var slugify = function (name) {
    var s = String(name).normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
    s = s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    if (s.length > 64) s = s.slice(0, 64).replace(/-+$/g, "");
    return s || "stall";
  };
  if (itemEl) itemEl.addEventListener("input", function () { itemEl.dataset.manual = "1"; });
  if (nameEl) nameEl.addEventListener("input", function () {
    if (!itemEl || itemEl.dataset.manual === "1") return;
    itemEl.value = slugify(nameEl.value);
  });
  var b64urlEncode = function (s) {
    var bytes = new TextEncoder().encode(s);
    var bin = "";
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  };
  var b64urlDecode = function (s) {
    var pad = String(s).replace(/-/g, "+").replace(/_/g, "/");
    while (pad.length % 4) pad += "=";
    var bin = atob(pad);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i) & 255;
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  };
  var hasSecret = function (s) { return SECRET.test(s) || XPRV.test(s); };
  var say = function (text) { if (st) st.textContent = text; };
  var splitTags = function (raw) {
    var parts = String(raw).toLowerCase().split(/[^a-z0-9]+/);
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var w = parts[i];
      if (w.length < 2 || w.length > 32) continue;
      if (out.indexOf(w) > -1) continue;
      out.push(w);
    }
    return out;
  };
  var contentFromForm = function () {
    var category = val("category").toLowerCase();
    var content = { name: val("name"), price: val("price"), category: category };
    var tags = splitTags(val("tags"));
    if (tags.length) content.tags = tags;
    var note = val("note");
    if (note) content.note = note;
    var link = val("link");
    if (link) content.link = link;
    return content;
  };
  var copyBtn = document.querySelector('[data-testid="copy-unsigned-offer"]');
  if (copyBtn) copyBtn.addEventListener("click", function () {
    try {
      var content = contentFromForm();
      var ev = {
        kind: 30421,
        created_at: Math.floor(Date.now() / 1000),
        tags: [["d", val("item")], ["a", "30420:<YOUR_64_HEX_PUBKEY>:" + val("stall")]],
        content: JSON.stringify(content)
      };
      var text = JSON.stringify(ev);
      if (hasSecret(text)) throw new Error("refusing a secret");
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { say("Unsigned event JSON copied. Sign it elsewhere, then POST it to /local/offer."); }, function () { say(text); });
      } else say(text);
    } catch (e) { say("Not copied: refusing a secret."); }
  });
  var openClient = document.querySelector('[data-testid="open-in-client-offer"]');
  if (openClient) openClient.addEventListener("click", function (e) {
    e.preventDefault();
    var payload = { v: 1, type: "offer", stall: val("stall"), item: val("item"), name: val("name"), category: val("category").toLowerCase(), price: val("price") };
    var tags = splitTags(val("tags"));
    if (tags.length) payload.tags = tags;
    var note = val("note");
    if (note) payload.note = note;
    var link = val("link");
    if (link) payload.link = link;
    var raw = JSON.stringify(payload);
    if (hasSecret(raw)) { say("Not opened: refusing a secret."); return; }
    location.assign("/client/#draft=" + b64urlEncode(raw));
  });
  var loadDraft = function () {
    var h = location.hash || "";
    if (!h || h.length > 2048 || h.indexOf("#draft=") !== 0) return;
    var raw = h.slice("#draft=".length);
    if (!raw || hasSecret(raw)) { say("Draft refused."); return; }
    var o;
    try {
      var json = b64urlDecode(raw);
      if (hasSecret(json)) { say("Draft refused."); return; }
      o = JSON.parse(json);
    } catch (e) { return; }
    if (!o || typeof o !== "object" || o.v !== 1 || o.type !== "offer") return;
    if (typeof o.stall === "string") setVal("stall", o.stall);
    if (typeof o.name === "string") setVal("name", o.name);
    if (typeof o.price === "string") setVal("price", o.price);
    if (typeof o.category === "string") setVal("category", String(o.category).toLowerCase());
    if (Array.isArray(o.tags)) setVal("tags", o.tags.join(" "));
    else if (typeof o.tags === "string") setVal("tags", o.tags);
    if (typeof o.note === "string") setVal("note", o.note);
    if (typeof o.link === "string") setVal("link", o.link);
    if (itemEl) {
      if (typeof o.item === "string" && o.item) {
        itemEl.value = o.item;
        itemEl.dataset.manual = "1";
      } else if (itemEl.dataset.manual !== "1") {
        itemEl.value = slugify(val("name"));
      }
    }
    var banner = document.createElement("p");
    banner.className = "km-lead";
    banner.setAttribute("data-testid", "draft-loaded-banner");
    banner.textContent = "Draft loaded — review every field below, then click Sign and post.";
    if (!document.querySelector('[data-testid="draft-loaded-banner"]')) f.parentNode.insertBefore(banner, f);
  };
  loadDraft();
  var allowed = String(f.getAttribute("data-allowed") || "").split(/\s+/).filter(Boolean);
  var ensurePicker = function () {
    if (f.querySelector('input[name="relay"]') || !allowed.length) return;
    var fs = document.createElement("fieldset");
    fs.className = "km-relay-pick";
    fs.setAttribute("data-testid", "offer-relays");
    var legend = document.createElement("legend");
    legend.textContent = "Relays";
    fs.appendChild(legend);
    allowed.forEach(function (r, i) {
      var lab = document.createElement("label");
      var inp = document.createElement("input");
      inp.type = "checkbox";
      inp.name = "relay";
      inp.value = r;
      inp.checked = i === 0;
      lab.appendChild(inp);
      lab.appendChild(document.createTextNode(" " + r));
      fs.appendChild(lab);
    });
    var mirror = document.createElement("label");
    var box = document.createElement("input");
    box.type = "checkbox";
    box.name = "mirror";
    box.checked = true;
    mirror.appendChild(box);
    mirror.appendChild(document.createTextNode(" Also mirror to this site"));
    fs.appendChild(mirror);
    f.appendChild(fs);
  };
  ensurePicker();
  var selectedRelays = function () {
    var out = [];
    var boxes = f.querySelectorAll('input[name="relay"]');
    for (var i = 0; i < boxes.length; i++) {
      var b = boxes[i];
      if (!b.checked) continue;
      var v = String(b.value);
      if (allowed.indexOf(v) === -1 || out.indexOf(v) !== -1) continue;
      out.push(v);
    }
    return out;
  };
  var wantMirror = function () {
    var el = f.querySelector('input[name="mirror"]');
    return el ? !!el.checked : true;
  };
  var publicEvent = function (ev) {
    var out = { id: ev.id, pubkey: ev.pubkey, created_at: ev.created_at, kind: ev.kind, tags: ev.tags, content: ev.content, sig: ev.sig };
    var s = JSON.stringify(out);
    if (hasSecret(s)) throw new Error("refusing to send a secret");
    return out;
  };
  var RELAY_TIMEOUT_MS = 8000;
  var withTimeout = function (p) {
    return new Promise(function (resolve) {
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        resolve(false);
      }, RELAY_TIMEOUT_MS);
      Promise.resolve(p).then(function () {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      }, function () {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(false);
      });
    });
  };
  var closePool = function (pool, relays) {
    try {
      if (pool && typeof pool.destroy === "function") pool.destroy();
      else if (pool && typeof pool.close === "function") pool.close(relays);
    } catch (e2) { /* socket already gone */ }
  };
  var publishRelays = function (signed, relays) {
    var NT = window.NostrTools;
    if (!relays.length) return Promise.resolve({ ok: 0, total: 0 });
    if (!NT || typeof NT.SimplePool !== "function") return Promise.resolve({ ok: 0, total: relays.length, error: "nostr-tools pool missing" });
    var pool = new NT.SimplePool();
    var pending = null;
    try {
      var pubs = pool.publish(relays, signed);
      var list = Array.isArray(pubs) ? pubs : [pubs];
      pending = Promise.all(list.map(withTimeout)).then(function (flags) {
        var ok = 0;
        for (var i = 0; i < flags.length; i++) if (flags[i]) ok++;
        return { ok: ok, total: relays.length };
      }, function () {
        return { ok: 0, total: relays.length, error: "publish failed" };
      });
      return pending;
    } catch (e) {
      return Promise.resolve({ ok: 0, total: relays.length, error: "publish failed" });
    } finally {
      if (pending) {
        pending.then(function () { closePool(pool, relays); }, function () { closePool(pool, relays); });
      } else {
        closePool(pool, relays);
      }
    }
  };
  var mirrorPost = function (signed) {
    return fetch("/local/offer", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event: signed }) })
      .then(function (r) { return r.json().then(function (j) { return { r: r, j: j }; }, function () { return { r: r, j: {} }; }); })
      .then(function (x) {
        if (x.r.ok && x.j.ok) return { ok: true };
        return { ok: false, why: (x.j.error && x.j.error.message) || x.j.reason || String(x.r.status) };
      }, function () { return { ok: false, why: "the network refused" }; });
  };
  var sayPair = function (rel, mir) {
    var relayPart = "Relays: " + rel.ok + "/" + rel.total + " published" + (rel.error ? " (" + rel.error + ")" : "");
    var mirrorPart = mir.skipped ? "Local mirror: skipped" : (mir.ok ? "Local mirror: posted" : "Local mirror: not posted: " + (mir.why || "refused"));
    say(relayPart + ". " + mirrorPart + ".");
  };
  var revealPicker = function (list, pk) {
    var mine = [];
    for (var i = 0; i < list.length; i++) {
      if (String(list[i].pubkey || "").toLowerCase() === pk) mine.push(list[i]);
    }
    if (!mine.length) return;
    var sel = document.getElementById("km-offer-stall-picker");
    var wrap = document.querySelector('[data-testid="offer-stall-picker-wrap"]');
    if (!sel || !wrap) return;
    for (var j = 0; j < mine.length; j++) {
      var opt = document.createElement("option");
      opt.value = mine[j].d;
      opt.textContent = (mine[j].name || mine[j].d) + " (" + mine[j].d + ")";
      sel.appendChild(opt);
    }
    sel.addEventListener("change", function () {
      if (sel.value) setVal("stall", sel.value);
    });
    wrap.hidden = false;
  };
  var cardsFromDom = function () {
    var out = [];
    var nodes = document.querySelectorAll(".km-stall-card[data-pubkey][data-d]");
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].getAttribute("data-testid") === "item") continue;
      out.push({ pubkey: nodes[i].getAttribute("data-pubkey"), d: nodes[i].getAttribute("data-d"), name: nodes[i].getAttribute("data-name") || nodes[i].getAttribute("data-d") });
    }
    return out;
  };
  var wireEdits = function (pk) {
    var rows = document.querySelectorAll('[data-testid="stall-offer"][data-pubkey], [data-testid="item"][data-pubkey]');
    for (var i = 0; i < rows.length; i++) {
      (function (row) {
        if (String(row.getAttribute("data-pubkey") || "").toLowerCase() !== pk) return;
        var btn = row.querySelector('[data-testid="edit-offer"]');
        if (!btn) return;
        btn.hidden = false;
        btn.addEventListener("click", function () {
          setVal("stall", row.getAttribute("data-stall") || "");
          setVal("name", row.getAttribute("data-name") || "");
          setVal("price", row.getAttribute("data-price") || "");
          setVal("category", (row.getAttribute("data-category") || "").toLowerCase());
          setVal("tags", row.getAttribute("data-tags") || "");
          setVal("note", row.getAttribute("data-note") || "");
          setVal("link", row.getAttribute("data-link") || "");
          if (itemEl) { itemEl.value = row.getAttribute("data-d") || ""; itemEl.dataset.manual = "1"; }
          var note = document.querySelector('[data-testid="offer-editing-note"]');
          if (note) note.hidden = false;
          say("Editing existing offer — saving replaces the previous version.");
          f.scrollIntoView({ behavior: "smooth", block: "start" });
        });
      })(rows[i]);
    }
  };
  var signer = (typeof window !== "undefined" && window.nostr && typeof window.nostr.signEvent === "function") ? window.nostr : null;
  if (signer && typeof signer.getPublicKey === "function") {
    Promise.resolve(signer.getPublicKey()).then(function (pk) {
      if (!pk) return;
      var key = String(pk).toLowerCase();
      wireEdits(key);
      var onOfferPage = /\/local\/offer\/?$/.test(location.pathname || "");
      if (onOfferPage) {
        fetch("/local.json", { headers: { accept: "application/json" } }).then(function (r) { return r.json(); }).then(function (j) {
          var items = (j && j.items) || [];
          revealPicker(items.map(function (it) { return { pubkey: it.pubkey, d: it.d, name: it.name }; }), key);
        }, function () { /* shelf unread: manual slug still works */ });
      } else {
        revealPicker(cardsFromDom(), key);
      }
    }, function () { /* signer declined; manual slug still works */ });
  }
  if (!signer) {
    if (noSigner) noSigner.hidden = false;
    var b = f.querySelector("button[type=submit]");
    if (b) b.disabled = true;
    return;
  }
  f.addEventListener("submit", function (e) {
    e.preventDefault();
    var category = val("category").toLowerCase();
    if (!category) {
      say("Not posted: pick a category.");
      return;
    }
    var content = contentFromForm();
    if (hasSecret(JSON.stringify(content)) || hasSecret(val("stall")) || hasSecret(val("item"))) {
      say("Not posted: refusing a secret.");
      return;
    }
    var stall = val("stall");
    var item = val("item");
    var relays = selectedRelays();
    var mirror = wantMirror();
    say("Waiting for your signer…");
    Promise.resolve(signer.getPublicKey ? signer.getPublicKey() : null)
      .then(function (pk) {
        if (!pk) throw new Error("the signer returned no public key");
        var key = String(pk).toLowerCase();
        var ev = {
          kind: 30421,
          created_at: Math.floor(Date.now() / 1000),
          tags: [["d", item], ["a", "30420:" + key + ":" + stall]],
          content: JSON.stringify(content)
        };
        return signer.signEvent(ev);
      })
      .then(function (signed) {
        if (!signed) throw new Error("the signer returned no event");
        var pub = publicEvent(signed);
        var relayP = publishRelays(pub, relays);
        var mirrorP = mirror ? mirrorPost(pub) : Promise.resolve({ skipped: true });
        return Promise.all([relayP, mirrorP]);
      })
      .then(function (pair) { sayPair(pair[0], pair[1]); })
      .catch(function () {
        say("Not posted: the signer or the network refused.");
      });
  });
})();
