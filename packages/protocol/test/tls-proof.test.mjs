import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { inspectTlsProof } from "../dist/tls-proof.js";

const HASH = "sha256:" + "ab".repeat(32);
const good = ["tls_proof", "tlsn", HASH];

describe("inspectTlsProof", () => {
  it("is absent and well-formed when missing", () => {
    assert.deepEqual(inspectTlsProof([]), {
      present: false, well_formed: true, tls_proof_verified: false, trust_delta: 0, warning: null,
    });
  });

  it("accepts a well-formed tag and never verifies it", () => {
    const r = inspectTlsProof([good], 31420);
    assert.equal(r.present, true);
    assert.equal(r.well_formed, true);
    assert.equal(r.tls_proof_verified, false);
    assert.equal(r.trust_delta, 0);
    assert.equal(r.warning, null);
  });

  it("warns on an unknown but shaped scheme without granting trust", () => {
    const r = inspectTlsProof([["tls_proof", "other-scheme", HASH]], 422);
    assert.equal(r.well_formed, true);
    assert.equal(r.warning, "tls_proof_unknown_scheme");
    assert.equal(r.tls_proof_verified, false);
    assert.equal(r.trust_delta, 0);
  });

  it("rejects duplicates, oversize, control chars, and bad refs", () => {
    assert.equal(inspectTlsProof([good, good]).warning, "tls_proof_duplicate");
    const fat = ["tls_proof", "tlsn", HASH, "https://example.com/" + "a".repeat(400)];
    assert.equal(JSON.stringify(fat).length > 512, true);
    assert.equal(inspectTlsProof([fat]).warning, "tls_proof_oversize");
    assert.equal(inspectTlsProof([["tls_proof", "tlsn", HASH + "\n"]]).warning, "tls_proof_malformed");
    assert.equal(inspectTlsProof([["tls_proof", "TLSN", HASH]]).warning, "tls_proof_malformed");
    assert.equal(inspectTlsProof([["tls_proof", "tlsn", "sha256:" + "AB".repeat(32)]]).warning, "tls_proof_malformed");
    assert.equal(inspectTlsProof([["tls_proof", "tlsn", HASH, "https://user:pass@example.com/p"]]).warning, "tls_proof_malformed");
    assert.equal(inspectTlsProof([["tls_proof", "tlsn", HASH, "https://127.0.0.1/p"]]).warning, "tls_proof_malformed");
  });

  it("ignores the tag on other kinds", () => {
    const r = inspectTlsProof([good], 421);
    assert.equal(r.present, false);
    assert.equal(r.tls_proof_verified, false);
  });
});
