(function () {
  var f = document.getElementById("km-stall-form");
  if (!f) return;
  var st = document.getElementById("km-stall-status");
  var noSigner = document.querySelector('[data-testid="stall-no-signer"]');
  // GO-KM-AREA: a metro is only for the US. The select is enabled only while the country is us; changing the country
  // away from us leaves the metro out of the signed content entirely. No key is generated here and there is no nsec.
  var countryEl = f.querySelector('[name="country"]');
  var metroEl = f.querySelector('[name="metro"]');
  var country = function () { return countryEl ? String(countryEl.value).toLowerCase() : ""; };
  var syncMetro = function () {
    if (!metroEl) return;
    var us = country() === "us";
    metroEl.disabled = !us;
    if (!us) metroEl.value = "";
  };
  if (countryEl) countryEl.addEventListener("change", syncMetro);
  syncMetro();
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
    return fetch("/local", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event: signed }) })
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
  f.addEventListener("submit", function (e) {
    e.preventDefault();
    var val = function (n) { var el = f.querySelector('[name="' + n + '"]'); return el ? String(el.value).trim() : ""; };
    var content = { name: val("name"), offer: val("offer"), place: val("place"), when: val("when"), pay: val("pay") };
    var link = val("link");
    if (link) content.link = link;
    content.country = country();
    var metro = country() === "us" ? val("metro").toLowerCase() : "";
    if (metro) content.metro = metro;
    var ev = { kind: 30420, created_at: Math.floor(Date.now() / 1000), tags: [["d", val("d")]], content: JSON.stringify(content) };
    var relays = selectedRelays();
    var mirror = wantMirror();
    st.textContent = "Waiting for your signer…";
    Promise.resolve(signer.signEvent(ev)).then(function (signed) {
      if (!signed) throw new Error("the signer returned no event");
      var pub = publicEvent(signed);
      // Relay-first, then mirror. Neither waits on the other: a mirror failure does not undo a relay publish,
      // an unchecked mirror does not block relays, and the mirror still runs if some relays fail.
      var relayP = publishRelays(pub, relays);
      var mirrorP = mirror ? mirrorPost(pub) : Promise.resolve({ skipped: true });
      return Promise.all([relayP, mirrorP]);
    }).then(function (pair) {
      say(pair[0], pair[1]);
    }).catch(function () {
      st.textContent = "Not posted: the signer or the network refused.";
    });
  });
})();
