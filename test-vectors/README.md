# PassSign test vectors

This folder holds test vectors for the PassSign draft (Document 6, RFC Draft v0.1), as listed in section 13 item 10. The first set covers step 3 of the verification procedure in section 7.3: it checks the WebAuthn assertion against the credential public key, recomputes the challenge from the manifest, and confirms the type `webauthn.get`. The set is `B` in the ranking proposed in #8.

## Cases

| Case | Change from `b-01` | Expected | Check that should fail |
|---|---|---|---|
| `b-01` | none | pass | none, all three pass |
| `b-02` | the challenge is the hash of a second manifest that differs only in `nonce`, and therefore in its signature | fail | challenge |
| `b-03` | `type` is `webauthn.create` | fail | type |
| `b-04` | the assertion is signed with the test key `other passkey` (see Keys) | fail | signature |

Each negative case is designed to fail one of the three checks (challenge, type, signature) and pass the other two. The signatures in `b-02` and `b-03` are valid, because those cases are signed again after the change.

## Files in each case

| File | Content |
|---|---|
| `manifest.jws` | the manifest as a compact JWS, ASCII, no newline at the end |
| `clientDataJSON` | the exact bytes covered by the signature |
| `authenticatorData.bin` | raw bytes: RP ID hash, flags `0x05` (UP and UV), counter 0 |
| `signature.bin` | ES256 signature in DER, as WebAuthn requires |
| `credential.jwk` | the passkey public key to check against, EC P-256 |
| `expected.json` | the expected result and the intermediate values |
| `SHA256SUMS` | SHA-256 of every other file in the folder |

A checker first confirms `SHA256SUMS`, so that two implementations know they read the same bytes, and only then compares results. The values in `intermediate` are the ones a verifier computes from the files. In `b-02`, `challenge_b64url` is therefore the value recomputed from `manifest.jws`, and it differs from the value in `clientDataJSON`.

## How the challenge is read

1. Hash the bytes of `manifest.jws` with SHA-256. The input is the whole compact JWS, including the signature part, not the decoded payload.
2. The 32 bytes of the hash are the WebAuthn challenge.
3. The `challenge` member of `clientDataJSON` is the base64url form of those 32 bytes, without padding (43 characters). This is the string given in section 7.2 step 3.

This is the reading set out in #8.

## Checking the cases

`check-step3.mjs` reads all files of one case folder, checks `SHA256SUMS` and step 3, and prints one line of JSON with the result and the intermediate values. Only then does it compare with `expected.json`: `case`, `section`, `step`, `result`, `rp_id` and `intermediate`; `reason` is free text and is not compared. It exits with 0 if they agree, 1 if they differ or `expected.json` is missing or unreadable, 2 on wrong usage and 3 on an internal error.

```
node check-step3.mjs b-01
```

It uses the Node standard library only. It was run with Node 22. Besides the checks named in step 3, it also checks the RP ID hash, the UP and UV flags, the BE and BS flags, `origin`, `crossOrigin` and `topOrigin`. Whether step 3 includes these is one of the open points below. The RP ID `example.org` and the origin `https://example.org` are fixed in the checker, because the draft does not say where a verifier takes them from.

## How the cases were checked

Two implementations check each other. `check-step3.mjs` accepts `b-01` and rejects `b-02`, `b-03` and `b-04`, each for the expected reason, with the intermediate values in `expected.json`. The cases were built by a Python program that comes with its own checker. That checker agrees with a second set of four cases in this form, built together with `check-step3.mjs`. Both sides follow the reading of the challenge above. Neither the Python programs nor the second set are part of this folder.

`check-step3.mjs` also rejects 35 damaged inputs, such as malformed DER, duplicate JSON members or a padded challenge. They are not part of this set.

## Open points in the draft

Feedback is welcome on three points in the draft.

- **Encoding.** Could section 7.2, step 3 specify that `get()` receives the 32 bytes of the SHA-256 digest and that `clientDataJSON.challenge` contains their unpadded base64url encoding?
- **Hash input.** Could we make explicit that the hash covers the exact ASCII bytes of the complete compact JWS, including the signature segment?
- **Offline checks.** Section 7.3, step 3 already calls out the credential public key, challenge and type. Which additional WebAuthn checks apply offline, and how should a verifier obtain the expected RP ID and allowed origins?

## What the cases do not check

- **Origin and RP ID.** They are always `https://example.org` and `example.org`. No case has a wrong one.
- **Age.** `iat` is fixed at 2026-12-29T00:00:00Z. No case tests freshness or replay.
- **User verification.** The UV flag is always set. No case clears it.
- **Step 2, the ORP signature on the manifest.** The draft does not name an algorithm. The cases use ES256, and step 3 does not depend on that choice. The ORP public key is not in the case folders.
- **All other steps,** including the evidence record, timestamps, tier and class.

## Keys

All keys are test keys. Each private key is `d = SHA-256("PassSign test key, never use: " || label) mod (n - 1) + 1`, with the label in ASCII and n the order of P-256. The passkey in `credential.jwk` has the label `passkey`, the key that signed `b-04` has `other passkey`, and the key that signed `manifest.jws` has `orp`. Anyone can compute these private keys. Never use them for anything else.

Assisted by little helpers.
