(function () {
  var f = document.getElementById("km-stall-form");
  if (!f) return;
  var st = document.getElementById("km-stall-status");
  var noSigner = document.querySelector('[data-testid="stall-no-signer"]');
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
    var ev = { kind: 30420, created_at: Math.floor(Date.now() / 1000), tags: [["d", val("d")]], content: JSON.stringify(content) };
    st.textContent = "Waiting for your signer…";
    Promise.resolve(signer.signEvent(ev)).then(function (signed) {
      return fetch("/local", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event: signed }) });
    }).then(function (r) {
      return r.json().then(function (j) { return { r: r, j: j }; });
    }).then(function (x) {
      st.textContent = x.r.ok && x.j.ok ? "Posted." : "Not posted: " + ((x.j.error && x.j.error.message) || x.j.reason || x.r.status);
    }).catch(function () {
      st.textContent = "Not posted: the signer or the network refused.";
    });
  });
})();
