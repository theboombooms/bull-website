const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};
const dbUrl = env => (env.SUPABASE_URL || "https://jmptsaetskzedjamitfd.supabase.co").replace(/\/+$/, "") + "/rest/v1/";
const META = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
let RPC = "https://api.devnet.solana.com";
const INCLUDE_FEE_WALLET = true;

const fail = (message, status = 400) => new ApiError(status, message);
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const RULES = {
  mint: v => typeof v === "string" && BASE58.test(v),
  wallet: v => typeof v === "string" && BASE58.test(v),
  creator: v => typeof v === "string" && BASE58.test(v),
  signature: v => typeof v === "string" && /^[A-Za-z0-9+\/]{86}==$/.test(v),
  time: v => Number.isSafeInteger(v) && v > 0,
};
function need(b, ...fields) {
  for (const f of fields) if (!RULES[f](b?.[f])) throw fail("Invalid " + f);
}
const dbFail = status => {
  console.error("Database error", status);
  return reply({ ok: false, error: "Database error, please try again" }, 502);
};

const reply = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { ...cors, "Content-Type": "application/json" }
});
const done = r => r.ok ? reply({ ok: true }) : dbFail(r.status);

function b58(s) {
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = 0n, bytes = [];
  for (const c of s) {
    const i = A.indexOf(c);
    if (i < 0) throw fail("Bad address");
    n = n * 58n + BigInt(i);
  }
  while (n) { bytes.unshift(Number(n & 255n)); n >>= 8n; }
  for (const c of s) { if (c !== "1") break; bytes.unshift(0); }
  return new Uint8Array(bytes);
}

async function rpc(method, params) {
  const r = await fetch(RPC, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  });
  const j = await r.json();
  if (j.error) throw Object.assign(Error("Solana error: " + j.error.message), { rpcRejected: true });
  return j.result;
}

async function firstTx(mint) {
  if (b58(mint).length !== 32) throw fail("Bad address");
  const h = await rpc("getSignaturesForAddress", [mint, { limit: 1000, commitment: "confirmed" }]);
  if (!h.length || h.length === 1000) throw fail("Cannot verify token");
  const t = await rpc("getTransaction", [h.at(-1).signature,
    { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]);
  if (!t || t.meta.err) throw fail("Cannot verify token");
  return t;
}

async function sha(text) {
  return btoa(String.fromCharCode(...new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))));
}

async function creatorOnly(b, text) {
  if (!(Math.abs(Date.now() - b.time) < 300000)) throw fail("Request expired");
  const key = await crypto.subtle.importKey("raw", b58(b.creator), { name: "Ed25519" }, false, ["verify"]);
  const sig = Uint8Array.from(atob(b.signature), c => c.charCodeAt(0));
  if (!await crypto.subtle.verify("Ed25519", key, sig, new TextEncoder().encode(text)))
    throw fail("Bad signature");
  if ((await firstTx(b.mint)).transaction.message.accountKeys[0] !== b.creator)
    throw fail("Only the token creator can do this");
}

function db(env, path, method, body, prefer = "return=representation") {
  const k = env.SUPABASE_SECRET;
  return fetch(dbUrl(env) + path, {
    method,
    headers: {
      apikey: k,
      ...(k.startsWith("eyJ") && { Authorization: "Bearer " + k }),
      "Content-Type": "application/json",
      Prefer: prefer
    },
    body: JSON.stringify(body)
  });
}

async function update(env, mint, fields) {
  const r = await db(env, "bull_tokens?mint=eq." + mint, "PATCH", fields);
  if (r.ok && !(await r.json()).length) return reply({ error: "Token is not listed" }, 400);
  return done(r);
}

async function saveToken(b, env) {
  need(b, "mint");
  const acc = await rpc("getAccountInfo", [b.mint, { encoding: "jsonParsed", commitment: "confirmed" }]);
  const i = acc.value?.data?.parsed?.info;
  if (acc.value?.owner !== TOKEN || !i || i.mintAuthority || i.freezeAuthority ||
      i.decimals !== 6 || i.supply !== "1000000000000000")
    return reply({ error: "Not a BULL-style token" }, 400);
  const t = await firstTx(b.mint), message = t.transaction.message;
  const loaded = t.meta.loadedAddresses;
  const keys = [...message.accountKeys, ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])];
  // Meteora creates the metadata in an inner instruction, so check both.
  if (env.POOL_CONFIG && !keys.includes(env.POOL_CONFIG)) throw fail("Token was not launched on BULL PAD");
  const all = [...message.instructions, ...(t.meta.innerInstructions ?? []).flatMap(i => i.instructions)];
  const ix = all.find(x => keys[x.programIdIndex] === META &&
    keys[x.accounts[1]] === b.mint && b58(x.data)[0] === 33);
  if (!ix) return reply({ error: "No token name found" }, 400);
  const d = b58(ix.data);
  let at = 1;
  const str = () => {
    const len = new DataView(d.buffer).getUint32(at, true);
    const s = new TextDecoder().decode(d.slice(at + 4, at + 4 + len));
    at += 4 + len;
    return s;
  };
  const name = str(), symbol = str();
  return done(await db(env, "bull_tokens?on_conflict=mint", "POST",
    { mint: b.mint, name, symbol }, "resolution=ignore-duplicates"));
}

async function saveWallet(b, env) {
  need(b, "mint", "wallet", "creator", "signature", "time");
  if (b58(b.wallet).length !== 32) return reply({ error: "Bad address" }, 400);
  await creatorOnly(b, `BULL fee wallet\nToken: ${b.mint}\nWallet: ${b.wallet}\nTime: ${b.time}`);
  return done(await db(env, "bull_fee_wallets?on_conflict=mint", "POST",
    { mint: b.mint, wallet: b.wallet, status: "saved" }, "resolution=merge-duplicates"));
}

async function saveProfile(b, env) {
  need(b, "mint", "creator", "signature", "time");
  const { mint, description, image } = b;
  if (typeof description !== "string" || description.length > 200 ||
      !/^data:image\/jpeg;base64,[A-Za-z0-9+\/=]{100,40000}$/.test(image))
    return reply({ error: "Bad picture or description" }, 400);
  await creatorOnly(b, `BULL token profile\nToken: ${mint}\nContent: ${await sha(description + image)}\nTime: ${b.time}`);
  return update(env, mint, { description, image });
}

async function saveLinks(b, env) {
  need(b, "mint", "creator", "signature", "time");
  const { mint, website, x, telegram } = b;
  const ok = (v, re) => typeof v === "string" && v.length <= 200 && (v === "" || re.test(v));
  if (!ok(website, /^https:\/\/[^\s"'<>]+\.[^\s"'<>]+$/) ||
      !ok(x, /^https:\/\/x\.com\/\w{1,15}$/) ||
      !ok(telegram, /^https:\/\/t\.me\/\w{4,32}$/))
    return reply({ error: "Bad link" }, 400);
  await creatorOnly(b, `BULL token links\nToken: ${mint}\nContent: ${await sha([website, x, telegram].join("\n"))}\nTime: ${b.time}`);
  return update(env, mint, { website, x, telegram });
}

async function tap(b, env, request) {
  need(b, "wallet");
  const to = b58(b.wallet);
  if (to.length !== 32) return reply({ error: "Bad address" }, 400);
  const secret = b58(env.FAUCET_KEY);
  const day = new Date().toISOString().slice(0, 10);
  const k = env.SUPABASE_SECRET;
  const c = await fetch(dbUrl(env) + "bull_drops?select=id&or=(status.is.null,status.neq.failed)&day=eq." + day, {
    headers: { apikey: k, ...(k.startsWith("eyJ") && { Authorization: "Bearer " + k }) }
  });
  if (!c.ok) return dbFail(c.status);
  if ((await c.json()).length >= 20) return reply({ error: "Daily limit reached" }, 429);

  const ip = await sha(day + (request.headers.get("CF-Connecting-IP") || "local-dev"));
  const ins = await db(env, "bull_drops", "POST", { wallet: b.wallet, amount: 0.01, ip, day });
  if (ins.status === 409) return reply({ error: "Already claimed today" }, 429);
  if (!ins.ok) return ins.status === 429 ? reply({ ok: false, error: "Daily limit reached" }, 429) : dbFail(ins.status);
  const [row] = await ins.json();

  const mark = async fields => {
    try {
      const r = await db(env, "bull_drops?id=eq." + row.id, "PATCH", fields);
      if (!r.ok) console.error("Cannot update drop", row.id, r.status);
    } catch (e) { console.error("Cannot update drop", row.id, e); }
  };

  let tx, sending = false;
  try {
    const pkcs8 = new Uint8Array([48,46,2,1,0,48,5,6,3,43,101,112,4,34,4,32, ...secret.slice(0, 32)]);
    const key = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"]);
    const { value } = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
    const msg = new Uint8Array([1, 0, 1, 3, ...secret.slice(32), ...to, ...new Array(32).fill(0),
      ...b58(value.blockhash), 1, 2, 2, 0, 1, 12, 2, 0, 0, 0, 128, 150, 152, 0, 0, 0, 0, 0]);
    const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", key, msg));
    sending = true;
    tx = await rpc("sendTransaction",
      [btoa(String.fromCharCode(1, ...sig, ...msg)), { encoding: "base64" }]);
  } catch (e) {
    console.error("tap failed:", e);
    // Connection dropped while sending: the transaction may still have landed.
    await mark({ status: sending && !e.rpcRejected ? "unknown" : "failed" });
    return reply({ ok: false, error: "Could not send SOL, please try again later" }, 502);
  }
  await mark({ tx, status: "sent" });
  return reply({ ok: true, tx });
}

class ApiError extends Error {
  constructor(status, publicMessage) {
    super(publicMessage);
    this.status = status;
  }
}

async function supabase(env, path, init = {}) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET) {
    console.error("SUPABASE_URL / SUPABASE_SECRET is not set");
    throw new ApiError(500, "Server is not configured");
  }

  const key = env.SUPABASE_SECRET.trim();
  const headers = { apikey: key, "Content-Type": "application/json", ...init.headers };
  if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`;

  let res;
  try {
    res = await fetch(`${env.SUPABASE_URL.replace(/\/+$/, "")}/rest/v1/${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    console.error("Supabase unreachable:", err.name);
    if (err.name === "TimeoutError") throw new ApiError(504, "Database took too long to respond");
    throw new ApiError(502, "Unable to reach database");
  }

  if (!res.ok) {
    const detail = await res.json().catch(() => ({}));
    console.error("Supabase error", res.status, detail.code, detail.message);
    if (detail.code === "23505") throw new ApiError(409, "Data already exists");
    if (res.status === 429 || res.status >= 500) {
      throw new ApiError(503, "Database is busy, please try again");
    }
    throw new ApiError(502, "Failed to process data");
  }

  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

function publicToken(r) {
  return {
    mint: r.mint,
    name: r.name,
    symbol: r.symbol,
    description: r.description ?? "",
    image: r.image ?? r.image_url ?? "",
    website: r.website ?? "",
    x: r.x ?? r.twitter ?? "",
    telegram: r.telegram ?? "",
    created_at: r.created_at ?? null,
  };
}

async function handleGetTokens(env) {
  try {
    const rows = await supabase(
      env,
      "bull_tokens?select=*&order=created_at.desc.nullslast&limit=100"
    );
    const tokens = rows.map(publicToken);

    if (INCLUDE_FEE_WALLET && tokens.length) {
      try {
        const list = tokens.map((t) => `"${encodeURIComponent(t.mint)}"`).join(",");
        const fees = await supabase(env, `bull_fee_wallets?select=*&mint=in.(${list})`);
        const byMint = new Map(fees.map((f) => [f.mint, f.wallet]));
        for (const t of tokens) t.fee_wallet = byMint.get(t.mint) ?? null;
      } catch {
        // Fee wallet is optional: still return the token list.
      }
    }

    return reply({ ok: true, tokens });
  } catch (err) {
    if (!(err instanceof ApiError)) console.error("GET /api/tokens:", err);
    return reply(
      { ok: false, error: err instanceof ApiError ? err.message : "Server error" },
      err instanceof ApiError ? err.status : 500
    );
  }
}

async function stats(env) {
  const [tokens, drops] = await Promise.all([
    supabase(env, "bull_tokens?select=mint"),
    supabase(env, "bull_drops?select=wallet,amount,tx,created_at&status=eq.sent&order=id.desc&limit=1000")
  ]);
  let balance = null;
  try { balance = (await rpc("getBalance", [enc58(b58(env.FAUCET_KEY).slice(32))])).value / 1e9; }
  catch (e) { console.error("balance:", e); }
  const since = Date.now() - 86400000;
  const day = drops.filter(d => Date.parse(d.created_at) > since);
  const sum = list => Number(list.reduce((n, d) => n + Number(d.amount || 0), 0).toFixed(4));
  return reply({ ok: true, payout: 0.01, balance, launches: tokens.length,
    claims: drops.length, claims24h: day.length, sol: sum(drops), sol24h: sum(day),
    recent: drops.slice(0, 8).map(d => ({ time: d.created_at, wallet: d.wallet, amount: d.amount, tx: d.tx })) });
}

function enc58(bytes) {
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = 0n, s = "";
  for (const x of bytes) n = n * 256n + BigInt(x);
  while (n) { s = A[Number(n % 58n)] + s; n /= 58n; }
  for (const x of bytes) { if (x) break; s = "1" + s; }
  return s;
}

// ===== Creator faucet =====
const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const P = 2n ** 255n - 19n;
const modpow = (b, e) => { let r = 1n; for (b %= P; e; e >>= 1n, b = b * b % P) if (e & 1n) r = r * b % P; return r; };
const D = (P - 121665n) * modpow(121666n, P - 2n) % P;
function onCurve(bytes) {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = y * 256n + BigInt(i === 31 ? bytes[i] & 127 : bytes[i]);
  const y2 = y * y % P, uv = (y2 - 1n + P) * ((D * y2 + 1n) % P) % P;
  return uv === 0n || modpow(uv, (P - 1n) / 2n) === 1n;
}
async function ataAddress(owner, mint) {
  for (let bump = 255; bump >= 0; bump--) {
    const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array([
      ...owner, ...b58(TOKEN), ...mint, bump, ...b58(ATA), ...new TextEncoder().encode("ProgramDerivedAddress")])));
    if (!onCurve(h)) return h;
  }
  throw Error("No token address");
}

const faucetAddress = env => enc58(b58(env.FAUCET_KEY).slice(32));

async function faucetAccount(env, mint) {
  const r = await rpc("getTokenAccountsByOwner", [faucetAddress(env), { mint }, { encoding: "jsonParsed", commitment: "confirmed" }]);
  const list = r.value.map(a => ({ address: a.pubkey, amount: BigInt(a.account.data.parsed.info.tokenAmount.amount) }));
  return list.sort((a, b) => (b.amount > a.amount ? 1 : -1))[0] || { address: null, amount: 0n };
}

async function listed(env, mint) {
  const rows = await supabase(env, "bull_tokens?select=mint,faucet_amount&mint=eq." + mint);
  if (!rows.length) throw fail("Token is not listed", 404);
  return rows[0];
}

async function faucetInfo(env, mint) {
  need({ mint }, "mint");
  const [row, acc] = await Promise.all([listed(env, mint), faucetAccount(env, mint)]);
  return reply({ ok: true, address: faucetAddress(env), amount: row.faucet_amount || 0, balance: Number(acc.amount) / 1e6 });
}

async function setupFaucet(b, env) {
  need(b, "mint", "creator", "signature", "time");
  if (!Number.isInteger(b.amount) || b.amount < 0 || b.amount > 1000000) throw fail("Amount must be 0 to 1000000");
  await creatorOnly(b, `BULL coin faucet\nToken: ${b.mint}\nAmount: ${b.amount}\nTime: ${b.time}`);
  return update(env, b.mint, { faucet_amount: b.amount });
}

async function claim(b, env, request) {
  need(b, "mint", "wallet");
  const secret = b58(env.FAUCET_KEY), from = secret.slice(32), to = b58(b.wallet), mint = b58(b.mint);
  if (to.length !== 32 || mint.length !== 32 || b.wallet === faucetAddress(env)) throw fail("Bad address");
  const { faucet_amount } = await listed(env, b.mint);
  if (!faucet_amount) throw fail("This coin has no faucet yet");
  const source = await faucetAccount(env, b.mint);
  const units = BigInt(faucet_amount) * 1000000n;
  if (source.amount < units) throw fail("The faucet is empty");

  const day = new Date().toISOString().slice(0, 10);
  const today = await supabase(env, "bull_coin_drops?select=id&status=neq.failed&day=eq." + day);
  if (today.length >= 50) throw fail("Daily limit reached", 429);
  const ip = await sha(day + (request.headers.get("CF-Connecting-IP") || "local-dev"));
  const ins = await db(env, "bull_coin_drops", "POST", { day, mint: b.mint, wallet: b.wallet, ip });
  if (ins.status === 409) throw fail("Already claimed today", 429);
  if (!ins.ok) return ins.status === 429 ? reply({ ok: false, error: "Daily limit reached" }, 429) : dbFail(ins.status);
  const [row] = await ins.json();
  const mark = f => db(env, "bull_coin_drops?id=eq." + row.id, "PATCH", f).catch(e => console.error("mark:", e));

  let tx, sending = false;
  try {
    const dest = await ataAddress(to, mint);
    const amount = new Uint8Array(8);
    new DataView(amount.buffer).setBigUint64(0, units, true);
    const { value } = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
    // Accounts: 0 faucet, 1 source, 2 destination, 3 recipient, 4 mint, 5 system, 6 token, 7 ATA
    const msg = new Uint8Array([1, 0, 5, 8, ...from, ...b58(source.address), ...dest, ...to, ...mint,
      ...new Array(32).fill(0), ...b58(TOKEN), ...b58(ATA), ...b58(value.blockhash), 2,
      7, 6, 0, 2, 3, 4, 5, 6, 1, 1,
      6, 4, 1, 4, 2, 0, 10, 12, ...amount, 6]);
    const pkcs8 = new Uint8Array([48,46,2,1,0,48,5,6,3,43,101,112,4,34,4,32, ...secret.slice(0, 32)]);
    const key = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"]);
    const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", key, msg));
    sending = true;
    tx = await rpc("sendTransaction", [btoa(String.fromCharCode(1, ...sig, ...msg)), { encoding: "base64" }]);
  } catch (e) {
    console.error("claim failed:", e);
    await mark({ status: sending && !e.rpcRejected ? "unknown" : "failed" });
    throw fail("Could not send coins, please try again later", 502);
  }
  await mark({ tx, status: "sent" });
  return reply({ ok: true, tx });
}

// Anti-bot check: active only when TURNSTILE_SECRET is set.
async function human(body, env, request) {
  if (!env.TURNSTILE_SECRET) return;
  const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: String(body?.captcha || ""),
      remoteip: request.headers.get("CF-Connecting-IP") || "" })
  });
  if (!(await r.json()).success) throw fail("Please complete the human check", 403);
}

// ===== Special faucet: GitHub account age + Cloudflare human check =====
async function githubUser(code, env) {
  const headers = { Accept: "application/json", "User-Agent": "bull-pad" };
  const t = await (await fetch("https://github.com/login/oauth/access_token", {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code })
  })).json();
  if (!t.access_token) throw fail("GitHub sign-in expired, please sign in again", 401);
  const r = await fetch("https://api.github.com/user", { headers: { ...headers, Authorization: "Bearer " + t.access_token } });
  if (!r.ok) throw fail("Could not read your GitHub account", 502);
  return r.json();
}

async function special(b, env, request) {
  if (!env.TURNSTILE_SECRET || !env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) throw fail("Special faucet is not set up", 503);
  need(b, "wallet");
  if (typeof b.code !== "string" || !b.code || b.code.length > 100) throw fail("Sign in with GitHub first", 401);
  const to = b58(b.wallet);
  if (to.length !== 32) throw fail("Bad address");
  await human(b, env, request);
  const user = await githubUser(b.code, env);
  const minDays = Number(env.GITHUB_MIN_DAYS || 30);
  if (!(Date.now() - Date.parse(user.created_at) >= minDays * 86400000))
    throw fail("GitHub account too new (it must be at least " + minDays + " days old)", 403);

  const amount = 0.05, secret = b58(env.FAUCET_KEY), day = new Date().toISOString().slice(0, 10);
  const ip = await sha(day + (request.headers.get("CF-Connecting-IP") || "local-dev"));
  const ins = await db(env, "bull_special_drops", "POST", { day, github_id: user.id, wallet: b.wallet, ip });
  if (ins.status === 409) throw fail("Already claimed today", 429);
  if (ins.status === 429) throw fail("Daily limit reached", 429);
  if (!ins.ok) return dbFail(ins.status);
  const [row] = await ins.json();
  const mark = f => db(env, "bull_special_drops?id=eq." + row.id, "PATCH", f).catch(e => console.error("mark:", e));

  let tx, sending = false;
  try {
    const lamports = new Uint8Array(8);
    new DataView(lamports.buffer).setBigUint64(0, BigInt(amount * 1e9), true);
    const { value } = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
    const msg = new Uint8Array([1, 0, 1, 3, ...secret.slice(32), ...to, ...new Array(32).fill(0), ...b58(value.blockhash),
      1, 2, 2, 0, 1, 12, 2, 0, 0, 0, ...lamports]);
    const pkcs8 = new Uint8Array([48,46,2,1,0,48,5,6,3,43,101,112,4,34,4,32, ...secret.slice(0, 32)]);
    const key = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"]);
    const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", key, msg));
    sending = true;
    tx = await rpc("sendTransaction", [btoa(String.fromCharCode(1, ...sig, ...msg)), { encoding: "base64" }]);
  } catch (e) {
    console.error("special failed:", e);
    await mark({ status: sending && !e.rpcRejected ? "unknown" : "failed" });
    throw fail("Could not send SOL, please try again later", 502);
  }
  await mark({ tx, status: "sent" });
  return reply({ ok: true, tx, amount });
}

export default {
  async fetch(request, env) {
    RPC = env.RPC_URL || RPC;
    cors["Access-Control-Allow-Origin"] = env.ALLOWED_ORIGIN || "https://theboombooms.github.io";
    const path = new URL(request.url).pathname;
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const post = { "/api/token": saveToken, "/api/fee-wallet": saveWallet,
      "/api/profile": saveProfile, "/api/links": saveLinks, "/api/tap": tap, "/api/faucet-setup": setupFaucet, "/api/claim": claim, "/api/special": special }[path];
    // Without FAUCET_KEY the tap and creator faucets are fully off.
    if (!env.FAUCET_KEY && ["/api/tap", "/api/claim", "/api/faucet-setup", "/api/special"].includes(path))
      return reply({ ok: false, error: "Faucet is not available here" }, 403);
    if (request.method === "POST" && post) {
      try {
        const raw = await request.text();
        if (raw.length > 100000) throw fail("Request too large", 413);
        const body = JSON.parse(raw);
        if (path === "/api/tap" || path === "/api/claim") await human(body, env, request);
        return await post(body, env, request);
      }
      catch (e) {
        if (e instanceof ApiError) return reply({ ok: false, error: e.message }, e.status);
        console.error("POST " + path, e);
        const badJson = e instanceof SyntaxError;
        return reply({ ok: false, error: badJson ? "Invalid JSON body" : "Server error" }, badJson ? 400 : 500);
      }
    }
    if (request.method !== "GET") return reply({ error: "Method not allowed" }, 405);
    if (path === "/") return reply({ project: "BULL", status: "online", version: "1.5.0", mode: "simulation" });
    if (path === "/api/settings") return reply({ project: "BULL", allocation: 30, mode: "simulation", status: "active" });
    if (path === "/api/health") return reply({ status: "healthy", api: "bull-api", timestamp: new Date().toISOString() });
    if (path === "/api/faucet") {
      try { return await faucetInfo(env, new URL(request.url).searchParams.get("mint")); }
      catch (e) {
        console.error("faucet:", e);
        return reply({ ok: false, error: e instanceof ApiError ? e.message : "Faucet unavailable" }, e.status || 502);
      }
    }
    if (path === "/api/tokens") return handleGetTokens(env);
    if (path === "/api/stats") {
      try { return await stats(env); }
      catch (e) { console.error("stats:", e); return reply({ ok: false, error: "Stats unavailable" }, 502); }
    }
    return reply({ error: "Not found", project: "BULL" }, 404);
  }
};