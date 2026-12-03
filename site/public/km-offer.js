/* GO-KM-OFFER: post a signed kind 30421 offer on your own stored stall card, in your own signer. No nsec field, no key
 * generation, no files. The `a` tag names the pubkey the signer returns, so the author never types it. Price is text and
 * is sent exactly as typed: the page does not parse it, convert it or sort by it.
 * GO-KM-TAGS: the content also carries one `category` (a slug from the closed list, stored lowercase) and, when any
 * survive the split, `tags`: lowercase, split on every run of characters that are not ASCII letters or digits, keep a
 * token of length 2 through 32, drop a shorter, a longer and a duplicate, keep first-seen order. The split is the same as
 * the server's, so `near-mint` becomes `near`, `mint` and `t-shirt` becomes `shirt`; `a` is dropped. If the category is
 * blank, nothing is signed and nothing is sent. Neither a category nor a tag moves a card or a shop. */
(function () {
  var f = document.getElementById("km-offer-form");
  if (!f) return;
  var st = document.getElementById("km-offer-status");
  var noSigner = document.querySelector('[data-testid="offer-no-signer"]');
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
    var post = function (signed) {
      return fetch("/local/offer", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event: signed }) })
        .then(function (r) { return r.json().then(function (j) { return { r: r, j: j }; }); })
        .then(function (x) {
          st.textContent = x.r.ok && x.j.ok ? "Posted." : "Not posted: " + ((x.j.error && x.j.error.message) || x.j.reason || x.r.status);
        });
    };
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
        return post(signed);
      })
      .catch(function () {
        st.textContent = "Not posted: the signer or the network refused.";
      });
  });
})();
