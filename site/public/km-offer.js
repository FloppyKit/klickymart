/* GO-KM-OFFER: post a signed kind 30421 offer on your own stored stall card, in your own signer. No nsec field, no key
 * generation, no files. The `a` tag names the pubkey the signer returns, so the author never types it. Price is text and
 * is sent exactly as typed: the page does not parse it, convert it or sort by it.
 * GO-KM-TAGS: the content also carries one `category` (a slug from the closed list, stored lowercase) and, when any
 * survive the split, `tags`: lowercase, split on every run of characters that are not ASCII letters or digits, keep a
 * token of length 2 through 32, drop a shorter, a longer and a duplicate, keep first-seen order. The split is the same as
 * the server's, so `near-mint` becomes `near`, `mint` and `t-shirt` becomes `shirt`; `a` is dropped. If the category is
 * blank, nothing is signed and nothing is sent. Neither a category nor a tag moves a card or a shop.
 * GO-KM-PHASE2-RELAY-FIRST: after NIP-07 signs, the public event is published to the selected allowlisted relays and,
 * unless the mirror box is unchecked, also POSTed here. Only the signed public event leaves the page. */
(function () {
  var f = document.getElementById("km-offer-form");
  if (!f) return;
  var st = document.getElementById("km-offer-status");
  var noSigner = document.querySelector('[data-testid="offer-no-signer"]');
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
    if (/nsec1[02-9ac-hj-np-z]{20,}/.test(s)) throw new Error("refusing to send a secret");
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
  var say = function (rel, mir) {
    var relayPart = "Relays: " + rel.ok + "/" + rel.total + " published" + (rel.error ? " (" + rel.error + ")" : "");
    var mirrorPart = mir.skipped ? "Local mirror: skipped" : (mir.ok ? "Local mirror: posted" : "Local mirror: not posted: " + (mir.why || "refused"));
    st.textContent = relayPart + ". " + mirrorPart + ".";
  };
  var signer = (typeof window !== "undefined" && window.nostr && typeof window.nostr.signEvent === "function") ? window.nostr : null;
  if (!signer) {
    if (noSigner) noSigner.hidden = false;
    var b = f.querySelector("button[type=submit]");
    if (b) b.disabled = true;
    return;
  }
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
  f.addEventListener("submit", function (e) {
    e.preventDefault();
    var val = function (n) { var el = f.querySelector('[name="' + n + '"]'); return el ? String(el.value).trim() : ""; };
    var category = val("category").toLowerCase();
    if (!category) {
      st.textContent = "Not posted: pick a category.";
      return;
    }
    var content = { name: val("name"), price: val("price"), category: category };
    var tags = splitTags(val("tags"));
    if (tags.length) content.tags = tags;
    var note = val("note");
    if (note) content.note = note;
    var link = val("link");
    if (link) content.link = link;
    var stall = val("stall");
    var item = val("item");
    var relays = selectedRelays();
    var mirror = wantMirror();
    st.textContent = "Waiting for your signer…";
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
      .then(function (pair) { say(pair[0], pair[1]); })
      .catch(function () {
        st.textContent = "Not posted: the signer or the network refused.";
      });
  });
})();
