#!/usr/bin/env node
// Checker for PassSign Document 6 (Draft v0.1), section 7.3 step 3.
// Written from the text of Document 6 and WebAuthn Level 3 only. Node standard library only.
//
//   node check-step3.mjs <case folder>
//
// stdout: exactly one JSON line {"case","result","reason","intermediate"}
// stderr: one line saying whether expected.json (read only afterwards) agrees
// exit:   0 agrees, 1 does not agree or is unreadable, 2 wrong usage, 3 internal error
import { createHash, createPublicKey, verify as ecVerify } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const RP_ID = 'example.org';              // fixed by the agreed form, not by Document 6
const ORIGIN = 'https://example.org';     // the same
const DATA = ['manifest.jws', 'clientDataJSON', 'authenticatorData.bin', 'signature.bin', 'credential.jwk'];
const ALL = [...DATA, 'expected.json'];
const MAX_FILE = 1 << 20;
const MAX_DEPTH = 64;

class Bad extends Error {}
const need = (ok, msg) => { if (!ok) throw new Bad(msg); };
export const sha256 = b => createHash('sha256').update(b).digest();
const latin = b => b.toString('latin1');

// base64url without padding (RFC 4648 section 5, RFC 7515 section 2); rejects non-zero spare bits.
export function b64uDecode(s, what) {
  need(typeof s === 'string' && /^[A-Za-z0-9_-]+$/.test(s), `${what} is not unpadded base64url`);
  const b = Buffer.from(s, 'base64url');
  need(b.toString('base64url') === s, `${what} is not canonical base64url`);
  return b;
}

// JSON (RFC 8259) that refuses duplicate member names at every level. Objects become Maps.
export function parseJson(text, what) {
  let i = 0;
  const bad = why => { throw new Bad(`${what} is not acceptable JSON: ${why}`); };
  const ws = () => { while (i < text.length && ' \t\n\r'.includes(text[i])) i++; };
  const STR = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
  const NUM = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  const take = re => { re.lastIndex = i; const m = re.exec(text); if (m) i = re.lastIndex; return m && m[0]; };
  const str = () => { const t = take(STR); if (t === null) bad('string expected'); return JSON.parse(t); };
  function value(depth) {
    if (depth > MAX_DEPTH) bad('nested too deeply');
    ws();
    const c = text[i];
    if (c === undefined) bad('unexpected end');
    if (c === '"') return str();
    if (c === '{') {
      const o = new Map(); i++; ws();
      if (text[i] === '}') { i++; return o; }
      for (;;) {
        ws(); const k = str(); ws();
        if (o.has(k)) bad(`duplicate member ${JSON.stringify(k)}`);
        if (text[i++] !== ':') bad('colon expected');
        o.set(k, value(depth + 1)); ws();
        const d = text[i++];
        if (d === '}') return o;
        if (d !== ',') bad('comma or closing brace expected');
      }
    }
    if (c === '[') {
      const a = []; i++; ws();
      if (text[i] === ']') { i++; return a; }
      for (;;) {
        a.push(value(depth + 1)); ws();
        const d = text[i++];
        if (d === ']') return a;
        if (d !== ',') bad('comma or closing bracket expected');
      }
    }
    for (const [w, v] of [['true', true], ['false', false], ['null', null]])
      if (text.startsWith(w, i)) { i += w.length; return v; }
    const n = take(NUM);
    if (n === null) bad('value expected');
    return Number(n);
  }
  const v = value(0); ws();
  if (i !== text.length) bad('trailing data');
  need(v instanceof Map, `${what} is not a JSON object`);
  return v;
}

// P-256 domain parameters (public constants)
const P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const big = b => BigInt('0x' + (b.toString('hex') || '0'));

export function readJwk(bytes) {
  const j = parseJson(new TextDecoder('utf-8').decode(bytes), 'credential.jwk');
  need(j.get('kty') === 'EC', 'credential.jwk: kty is not EC');
  need(j.get('crv') === 'P-256', 'credential.jwk: crv is not P-256');
  need(!j.has('d'), 'credential.jwk: contains a private key');
  need(!j.has('alg') || j.get('alg') === 'ES256', 'credential.jwk: alg is not ES256');
  need(!j.has('use') || j.get('use') === 'sig', 'credential.jwk: use is not sig');
  need(!j.has('key_ops') || (Array.isArray(j.get('key_ops')) && j.get('key_ops').includes('verify')),
    'credential.jwk: key_ops does not allow verify');
  const x = b64uDecode(j.get('x'), 'credential.jwk: x'), y = b64uDecode(j.get('y'), 'credential.jwk: y');
  need(x.length === 32 && y.length === 32, 'credential.jwk: coordinate is not 32 bytes');
  const X = big(x), Y = big(y);
  need(X < P && Y < P && (Y * Y - (X * X * X - 3n * X + B)) % P === 0n, 'credential.jwk: point is not on P-256');
  return createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: j.get('x'), y: j.get('y') } });
}

// Ecdsa-Sig-Value ::= SEQUENCE { r INTEGER, s INTEGER }, strict DER (WebAuthn L3, signature formats)
export function checkDer(sig) {
  const w = 'signature is not a DER Ecdsa-Sig-Value';
  need(sig.length >= 8 && sig[0] === 0x30 && sig[1] < 0x80 && sig[1] === sig.length - 2, w);
  let o = 2;
  for (const name of ['r', 's']) {
    need(o + 2 <= sig.length && sig[o] === 0x02, w);
    const len = sig[o + 1], v = sig.subarray(o + 2, o + 2 + len);
    need(len >= 1 && len <= 33 && v.length === len, w);
    need(v[0] < 0x80 && !(len > 1 && v[0] === 0 && v[1] < 0x80), w);
    need(big(v) > 0n && big(v) < N, `signature: ${name} is out of range`);
    o += 2 + len;
  }
  need(o === sig.length, w);
}

// Length of one well-formed definite-length CBOR item at o; only used for extension data.
function cborEnd(b, o, depth = 0) {
  const w = 'authenticatorData: extension data is not one CBOR map';
  need(depth <= 16 && o < b.length, w);
  const major = b[o] >> 5, ai = b[o] & 31; o++;
  let n = ai;
  if (ai >= 24) {
    need(ai <= 27, w);
    const l = 1 << (ai - 24);
    need(o + l <= b.length, w);
    n = Number(big(b.subarray(o, o + l))); o += l;
  }
  if (major === 2 || major === 3) { need(o + n <= b.length, w); return o + n; }
  if (major === 4 || major === 5) {
    need(n <= b.length, w);
    for (let k = 0; k < (major === 5 ? 2 * n : n); k++) o = cborEnd(b, o, depth + 1);
    return o;
  }
  if (major === 6) return cborEnd(b, o, depth + 1);
  return o;
}

// The WebAuthn part. Returns every problem found, so a case can show that it fails for one reason only.
export function verifyAssertion({ challenge, clientDataJSON, authenticatorData, signature, jwk }) {
  const problems = [];
  const step = f => { try { f(); } catch (e) { if (!(e instanceof Bad)) throw e; problems.push(e.message); } };
  step(() => {
    // WebAuthn "UTF-8 decode": strips a BOM and replaces malformed sequences.
    const C = parseJson(new TextDecoder('utf-8').decode(clientDataJSON), 'clientDataJSON');
    step(() => need(C.get('type') === 'webauthn.get', 'clientDataJSON: type is not webauthn.get'));
    step(() => need(C.get('challenge') === challenge.toString('base64url'),
      'clientDataJSON: challenge is not the hash of manifest.jws'));
    step(() => need(C.get('origin') === ORIGIN, 'clientDataJSON: origin is not the expected one'));
    step(() => need(!C.has('crossOrigin') || C.get('crossOrigin') === false, 'clientDataJSON: crossOrigin is not false'));
    step(() => need(!C.has('topOrigin'), 'clientDataJSON: unexpected topOrigin'));
  });
  step(() => {
    const a = authenticatorData;
    need(a.length >= 37, 'authenticatorData: shorter than 37 bytes');
    const f = a[32];
    step(() => need(a.subarray(0, 32).equals(sha256(RP_ID)), 'authenticatorData: rpIdHash is not the expected one'));
    step(() => need(f & 0x01, 'authenticatorData: UP is not set'));
    step(() => need(f & 0x04, 'authenticatorData: UV is not set'));
    step(() => need(f & 0x08 || !(f & 0x10), 'authenticatorData: BS is set without BE'));
    step(() => need(!(f & 0x40), 'authenticatorData: AT is set in an assertion'));
    if (f & 0x80) step(() => need(a[37] >> 5 === 5 && cborEnd(a, 37) === a.length,
      'authenticatorData: extension data is not one CBOR map'));
    else if (!(f & 0x40)) step(() => need(a.length === 37, 'authenticatorData: trailing bytes'));
  });
  let key = null, der = false;
  step(() => { key = readJwk(jwk); });
  step(() => { checkDer(signature); der = true; });
  if (key && der) step(() => need(
    ecVerify('sha256', Buffer.concat([authenticatorData, sha256(clientDataJSON)]), { key, dsaEncoding: 'der' }, signature),
    'signature does not verify with credential.jwk'));
  return problems;
}

function checkSums(files) {
  const w = 'SHA256SUMS';
  need(files.has(w), `${w}: file is missing`);
  for (const n of ALL) need(files.has(n), `${w}: ${n} is missing in the folder`);
  for (const n of files.keys()) need(n === w || ALL.includes(n), `${w}: unexpected file ${JSON.stringify(n)}`);
  const seen = new Set();
  const lines = latin(files.get(w)).split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const l of lines) {
    const m = /^([0-9a-f]{64}) [ *]([A-Za-z0-9._-]+)$/.exec(l);
    need(m, `${w}: malformed line`);
    need(ALL.includes(m[2]), `${w}: lists an unknown file`);
    need(!seen.has(m[2]), `${w}: lists ${m[2]} twice`);
    seen.add(m[2]);
    need(sha256(files.get(m[2])).toString('hex') === m[1], `${w}: ${m[2]} does not match`);
  }
  for (const n of ALL) need(seen.has(n), `${w}: does not list ${n}`);
}

// files: Map name -> Buffer. expected.json is hashed here, but its content is not looked at.
export function checkCase(name, files) {
  const out = { case: name, result: 'fail', reason: '',
    intermediate: { manifest_sha256: null, challenge_b64url: null, client_data_sha256: null } };
  try { checkSums(files); } catch (e) { if (!(e instanceof Bad)) throw e; out.reason = e.message; return out; }
  const m = files.get('manifest.jws'), problems = [];
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(latin(m)) || latin(m).endsWith('\n'))
    problems.push('manifest.jws is not a compact JWS without line end');
  const challenge = sha256(m);
  out.intermediate = { manifest_sha256: challenge.toString('hex'), challenge_b64url: challenge.toString('base64url'),
    client_data_sha256: sha256(files.get('clientDataJSON')).toString('hex') };
  problems.push(...verifyAssertion({ challenge, clientDataJSON: files.get('clientDataJSON'),
    authenticatorData: files.get('authenticatorData.bin'), signature: files.get('signature.bin'),
    jwk: files.get('credential.jwk') }));
  out.result = problems.length ? 'fail' : 'pass';
  out.reason = problems.length ? problems.join('; ') : 'the assertion satisfies section 7.3 step 3';
  return out;
}

// Returns the list of differences. "reason" is free text and is not compared.
export function compareExpected(out, bytes) {
  let e;
  try { e = parseJson(new TextDecoder('utf-8').decode(bytes), 'expected.json'); }
  catch (x) { if (!(x instanceof Bad)) throw x; return [x.message]; }
  const d = [];
  const want = { case: out.case, section: '7.3', step: 3, result: out.result, rp_id: RP_ID };
  for (const [k, v] of Object.entries(want)) if (e.get(k) !== v) d.push(k);
  const im = e.get('intermediate');
  for (const [k, v] of Object.entries(out.intermediate))
    if (!(im instanceof Map) || im.get(k) !== v) d.push(`intermediate.${k}`);
  return d;
}

export function readFolder(dir) {
  const files = new Map();
  for (const n of readdirSync(dir)) {
    const st = lstatSync(join(dir, n));
    need(st.isFile(), `folder: ${JSON.stringify(n)} is not a regular file`);
    need(st.size <= MAX_FILE, `folder: ${JSON.stringify(n)} is too large`);
    files.set(n, readFileSync(join(dir, n)));
  }
  return files;
}

function main(args) {
  if (args.length !== 1) { console.error('usage: node check-step3.mjs <case folder>'); return 2; }
  const name = basename(resolve(args[0]));
  let out, files = null, internal = false;
  try { files = readFolder(args[0]); out = checkCase(name, files); }
  catch (e) {
    internal = !(e instanceof Bad) && !e.code;
    out = { case: name, result: 'fail', reason: e instanceof Bad ? e.message : internal ? 'internal error' : `folder cannot be read (${e.code})`,
      intermediate: { manifest_sha256: null, challenge_b64url: null, client_data_sha256: null } };
  }
  console.log(JSON.stringify(out));
  if (internal) { console.error('expected.json: not compared, internal error'); return 3; }
  if (!files?.has('expected.json')) { console.error('expected.json: not available'); return 1; }
  const diff = compareExpected(out, files.get('expected.json'));
  console.error(diff.length ? `expected.json: DIFFERS in ${diff.join(', ')}` : 'expected.json: agrees');
  return diff.length ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)))
  process.exitCode = main(process.argv.slice(2));
