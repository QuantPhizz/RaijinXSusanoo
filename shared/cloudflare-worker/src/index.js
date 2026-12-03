export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/health" && request.method === "GET") {
      return jsonResponse({
        status:   "ok",
        version:  "2.0.0",
        worker:   "raijin-susanoo-gateway",
        env:      env.ENV ?? "unknown",
        pdt_rule: "ELIMINATED — June 4 2026",
      }, 200);
    }

    if (url.pathname === "/webhook" && request.method === "POST") {
      return await handleWebhook(request, env);
    }

    return jsonResponse({ error: "Not found" }, 404);
  }
};

async function handleWebhook(request, env) {
  if (!env.WEBHOOK_SECRET) {
    return jsonResponse({ error: "Server auth not configured" }, 500);
  }
  const rawInbound = await request.text();
  let payload;
  try {
    payload = JSON.parse(rawInbound);
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }

  const sigAlg = (request.headers.get("X-Sig-Alg") || "").trim();
  let authOk = false;
  if (sigAlg === "v1-hmac-sha256") {
    const ts = (request.headers.get("X-Timestamp") || "").trim();
    const nonce = (request.headers.get("X-Nonce") || "").trim();
    const sig = (request.headers.get("X-Signature-256") || "").trim().toLowerCase();
    const tsNum = Number(ts);
    if (Number.isInteger(tsNum) && Math.abs(Math.floor(Date.now() / 1000) - tsNum) <= 300 && sig) {
      const expected = await hmacSha256(env.WEBHOOK_SECRET, nonce ? `${ts}.${nonce}.${rawInbound}` : `${ts}.${rawInbound}`);
      authOk = await sha256Equal(sig, expected);
    }
  } else if (payload && typeof payload === "object") {
    authOk = await sha256Equal(payload.secret, env.WEBHOOK_SECRET);
  }
  if (!authOk) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }

  const system = (payload.system || "").toUpperCase();
  if (system !== "RAIJIN" && system !== "SUSANOO") {
    return jsonResponse({ error: "Invalid system — must be RAIJIN or SUSANOO" }, 422);
  }

  const required = ["ticker", "direction", "price", "timestamp"];
  for (const field of required) {
    if (payload[field] === undefined || payload[field] === null || payload[field] === "") {
      return jsonResponse({ error: `Missing required field: ${field}` }, 422);
    }
  }

  const direction = (payload.direction || "").toUpperCase();
  if (direction !== "BUY" && direction !== "SELL") {
    return jsonResponse({ error: "Invalid direction — must be BUY or SELL" }, 422);
  }

  const { secret: _redactedSecret, ...sanitizedPayload } = payload;

  let d1Id = null;
  try {
    const result = await env.DB.prepare(
      `INSERT INTO signal_log (system, ticker, direction, price, raw_payload)
       VALUES (?, ?, ?, ?, ?)`
    ).bind(system, payload.ticker, direction, payload.price, JSON.stringify(sanitizedPayload)).run();
    d1Id = result.meta?.last_row_id ?? null;
  } catch (e) {
    console.error("D1 write failed (non-fatal):", e.message);
  }

  const endpoint = system === "RAIJIN"
    ? `${env.FASTAPI_URL}/raijin/signal`
    : `${env.FASTAPI_URL}/susanoo/signal`;

  let forwardStatus = 0;
  let responseBody  = {};

  try {
    const rawForward = JSON.stringify(sanitizedPayload);
    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = crypto.randomUUID();
    const signature = await hmacSha256(env.WEBHOOK_SECRET, `${ts}.${nonce}.${rawForward}`);
    const forwardResp = await fetch(endpoint, {
      method:  "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Signature-256": signature,
        "X-Timestamp": ts,
        "X-Nonce": nonce,
        "X-Sig-Alg": "v1-hmac-sha256",
      },
      body: rawForward,
    });
    forwardStatus = forwardResp.status;
    responseBody  = await forwardResp.json().catch(() => ({}));

    if (d1Id !== null) {
      try {
        await env.DB.prepare(
          `UPDATE signal_log SET forwarded = 1, forward_status_code = ? WHERE id = ?`
        ).bind(forwardStatus, d1Id).run();
      } catch (_) {}
    }

    return jsonResponse(responseBody, forwardStatus);

  } catch (e) {
    console.error("FastAPI forward failed:", e.message);
    if (d1Id !== null) {
      try {
        await env.DB.prepare(
          `UPDATE signal_log SET forwarded = 0, forward_status_code = -1 WHERE id = ?`
        ).bind(d1Id).run();
      } catch (_) {}
    }
    return jsonResponse({
      error:  "FastAPI unreachable — signal logged to D1 for recovery",
      system: system,
      ticker: payload.ticker,
      d1_id:  d1Id,
    }, 502);
  }
}

async function sha256Equal(a, b) {
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(a))),
    crypto.subtle.digest("SHA-256", enc.encode(String(b))),
  ]);
  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(left, right);
  }
  const va = new Uint8Array(left);
  const vb = new Uint8Array(right);
  let diff = va.length ^ vb.length;
  for (let i = 0; i < va.length; i++) {
    diff |= va[i] ^ vb[i];
  }
  return diff === 0;
}

async function hmacSha256(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    },
  });
}
