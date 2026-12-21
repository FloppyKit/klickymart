(function () {
  var f = document.getElementById("km-stall-form");
  if (!f) return;
  var st = document.getElementById("km-stall-status");
  var noSigner = document.querySelector('[data-testid="stall-no-signer"]');
  var SECRET = /nsec1[02-9ac-hj-np-z]{20,}/i;
  var XPRV = /xprv[1-9A-HJ-NP-Za-km-z]{20,}/;
  // GO-KM-AREA: a metro is only for the US. The select is enabled only while the country is us; changing the country
  // away from us leaves the metro out of the signed content entirely. No key is generated here and there is no nsec.
  var countryEl = f.querySelector('[name="country"]');
  var metroEl = f.querySelector('[name="metro"]');
  var dEl = f.querySelector('input[name="d"]');
  var nameEl = f.querySelector('input[name="name"]');
  var country = function () { return countryEl ? String(countryEl.value).toLowerCase() : ""; };
  var syncMetro = function () {
    if (!metroEl) return;
    var us = country() === "us";
    metroEl.disabled = !us;
    if (!us) metroEl.value = "";
  };
  if (countryEl) countryEl.addEventListener("change", syncMetro);
  syncMetro();
  var val = function (n) { var el = f.querySelector('[name="' + n + '"]'); return el ? String(el.value).trim() : ""; };
  var setVal = function (n, v) { var el = f.querySelector('[name="' + n + '"]'); if (el) el.value = v == null ? "" : String(v); };
  var slugify = function (name) {
    var s = String(name).normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
    s = s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    if (s.length > 64) s = s.slice(0, 64).replace(/-+$/g, "");
    return s || "stall";
  };
  if (dEl) dEl.addEventListener("input", function () { dEl.dataset.manual = "1"; });
  if (nameEl) nameEl.addEventListener("input", function () {
    if (!dEl || dEl.dataset.manual === "1") return;
    dEl.value = slugify(nameEl.value);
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
  var contentFromForm = function () {
    var content = { name: val("name"), offer: val("offer"), place: val("place"), when: val("when"), pay: val("pay") };
    var link = val("link");
    if (link) content.link = link;
    content.country = country();
    var metro = country() === "us" ? val("metro").toLowerCase() : "";
    if (metro) content.metro = metro;
    return content;
  };
  var unsignedEvent = function () {
    var ev = { kind: 30420, created_at: Math.floor(Date.now() / 1000), tags: [["d", val("d")]], content: JSON.stringify(contentFromForm()) };
    var s = JSON.stringify(ev);
    if (hasSecret(s)) throw new Error("refusing a secret");
    return s;
  };
  var say = function (text) { if (st) st.textContent = text; };
  var copyBtn = document.querySelector('[data-testid="copy-unsigned-stall"]');
  if (copyBtn) copyBtn.addEventListener("click", function () {
    try {
      var text = unsignedEvent();
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { say("Unsigned event JSON copied. Sign it elsewhere, then POST it to /local."); }, function () { say(text); });
      } else say(text);
    } catch (e) { say("Not copied: refusing a secret."); }
  });
  var openClient = document.querySelector('[data-testid="open-in-client-stall"]');
  if (openClient) openClient.addEventListener("click", function (e) {
    e.preventDefault();
    var payload = { v: 1, type: "stall", d: val("d"), name: val("name"), offer: val("offer"), place: val("place"), when: val("when"), pay: val("pay"), country: country() };
    var metro = country() === "us" ? val("metro").toLowerCase() : "";
    if (metro) payload.metro = metro;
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
    if (!o || typeof o !== "object" || o.v !== 1 || o.type !== "stall") return;
    if (typeof o.name === "string") setVal("name", o.name);
    if (typeof o.offer === "string") setVal("offer", o.offer);
    if (typeof o.place === "string") setVal("place", o.place);
    if (typeof o.when === "string") setVal("when", o.when);
    if (typeof o.pay === "string") setVal("pay", o.pay);
    if (typeof o.link === "string") setVal("link", o.link);
    if (typeof o.country === "string" && countryEl) {
      countryEl.value = String(o.country).toLowerCase();
      syncMetro();
    }
    if (typeof o.metro === "string" && metroEl && country() === "us") metroEl.value = String(o.metro).toLowerCase();
    if (dEl) {
      if (typeof o.d === "string" && o.d) {
        dEl.value = o.d;
        dEl.dataset.manual = "1";
      } else if (dEl.dataset.manual !== "1") {
        dEl.value = slugify(val("name"));
      }
    }
    var banner = document.createElement("p");
    banner.className = "km-lead";
    banner.setAttribute("data-testid", "draft-loaded-banner");
    banner.textContent = "Draft loaded — review every field below, then click Sign and post.";
    f.parentNode.insertBefore(banner, f);
  };
  loadDraft();
  var wireEdits = function (pk) {
    var cards = document.querySelectorAll(".km-stall-card[data-pubkey]");
    for (var i = 0; i < cards.length; i++) {
      (function (card) {
        if (String(card.getAttribute("data-pubkey") || "").toLowerCase() !== pk) return;
        var btn = card.querySelector('[data-testid="edit-stall"]');
        if (!btn) return;
        btn.hidden = false;
        btn.addEventListener("click", function () {
          setVal("name", card.getAttribute("data-name") || "");
          setVal("offer", card.getAttribute("data-offer") || "");
          setVal("place", card.getAttribute("data-place") || "");
          setVal("when", card.getAttribute("data-when") || "");
          setVal("pay", card.getAttribute("data-pay") || "");
          setVal("link", card.getAttribute("data-link") || "");
          var ctry = card.getAttribute("data-country") || "";
          if (countryEl) { countryEl.value = ctry; syncMetro(); }
          var metro = card.getAttribute("data-metro") || "";
          if (metroEl && country() === "us" && metro) metroEl.value = metro;
          if (dEl) { dEl.value = card.getAttribute("data-d") || ""; dEl.dataset.manual = "1"; }
          var note = document.querySelector('[data-testid="stall-editing-note"]');
          if (note) note.hidden = false;
          say("Editing existing stall — saving replaces the previous version.");
          f.scrollIntoView({ behavior: "smooth", block: "start" });
        });
      })(cards[i]);
    }
  };
  // Relays are strictly the page's data-allowed list (the same URLs as CSP connect-src). Nothing else is contacted.
  var allowed = String(f.getAttribute("data-allowed") || "").split(/\s+/).filter(Boolean);
  var ensurePicker = function () {
    if (f.querySelector('input[name="relay"]') || !allowed.length) return;
    var fs = document.createElement("fieldset");
    fs.className = "km-relay-pick";
    fs.setAttribute("data-testid", "stall-relays");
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
    return fetch("/local", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event: signed }) })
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
  var signer = (typeof window !== "undefined" && window.nostr && typeof window.nostr.signEvent === "function") ? window.nostr : null;
  if (!signer) {
    if (noSigner) noSigner.hidden = false;
    var b = f.querySelector("button[type=submit]");
    if (b) b.disabled = true;
    return;
  }
  if (typeof signer.getPublicKey === "function") {
    Promise.resolve(signer.getPublicKey()).then(function (pk) {
      if (pk) wireEdits(String(pk).toLowerCase());
    }, function () { /* no key, no edit buttons */ });
  }
  f.addEventListener("submit", function (e) {
    e.preventDefault();
    var content = contentFromForm();
    var raw = JSON.stringify(content);
    if (hasSecret(raw)) { say("Not posted: refusing a secret."); return; }
    var ev = { kind: 30420, created_at: Math.floor(Date.now() / 1000), tags: [["d", val("d")]], content: JSON.stringify(content) };
    var relays = selectedRelays();
    var mirror = wantMirror();
    say("Waiting for your signer…");
    Promise.resolve(signer.signEvent(ev)).then(function (signed) {
      if (!signed) throw new Error("the signer returned no event");
      var pub = publicEvent(signed);
      // Relay-first, then mirror. Neither waits on the other: a mirror failure does not undo a relay publish,
      // an unchecked mirror does not block relays, and the mirror still runs if some relays fail.
      var relayP = publishRelays(pub, relays);
      var mirrorP = mirror ? mirrorPost(pub) : Promise.resolve({ skipped: true });
      return Promise.all([relayP, mirrorP]);
    }).then(function (pair) {
      sayPair(pair[0], pair[1]);
    }).catch(function () {
      say("Not posted: the signer or the network refused.");
    });
  });
})();
