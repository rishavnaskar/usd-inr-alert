const INFINITY_URL = "https://tools.infinityapp.in/currency-converter/usd-to-inr";
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36";
const IST_MS = 5.5 * 3600 * 1000;
const DIGEST_HOURS_IST = [11, 16, 21];

const ist = (ms = Date.now()) => new Date(ms + IST_MS);
const hhmm = (d) => d.toISOString().slice(11, 16);
const day = (d) => d.toISOString().slice(0, 10);
const usd1 = (rate) => `1 USD = ₹${rate.toFixed(4)}`;
const inr = (x) => "₹" + x.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function config(env) {
  return {
    triggers: env.TRIGGERS.split(",").map(Number).sort((a, b) => a - b),
    gap: Number(env.HEADS_UP_GAP),
    rearm: Number(env.REARM_GAP),
    fee: Number(env.FEE_PCT) / 100,
  };
}

async function infinityRate() {
  const res = await fetch(INFINITY_URL, { headers: { "User-Agent": UA, "Accept-Language": "en-IN,en;q=0.9" }, cf: { cacheTtl: 0 } });
  if (!res.ok) throw new Error(`Infinity page HTTP ${res.status}`);
  const html = (await res.text()).replaceAll('\\"', '"');
  const m = html.match(/"rates":\{"USD":([0-9.]+)[^}]*\},"timestamp":(\d+),"source":"(\w+)"/);
  if (!m) throw new Error("rate block not found on Infinity's converter page (layout changed?)");
  const rate = Number(m[1]);
  if (!(rate > 50 && rate < 200)) throw new Error(`implausible rate ${rate}`);
  return { rate, asof: ist(Number(m[2])), source: m[3] };
}

async function ntfy(env, title, message, priority) {
  const res = await fetch("https://ntfy.sh/", {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": "fx-alert/1.0" },
    body: JSON.stringify({ topic: env.NTFY_TOPIC, title, message, priority, tags: ["moneybag"], click: "https://dashboard.infinityapp.in/" }),
  });
  if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ntfy.sh rate-limits by IP and Workers share egress IPs, so 429s happen: retry, then queue for the next run.
async function send(env, msg) {
  for (const wait of [0, 3000, 10000]) {
    if (wait) await sleep(wait);
    try {
      await ntfy(env, msg.title, msg.body, msg.priority);
      return true;
    } catch (e) {
      console.log(`push failed: ${e.message}`);
    }
  }
  return relay(env, msg);
}

// Hand the push to GitHub Actions (workflow relay.yml), whose runners don't share Cloudflare's IPs.
async function relay(env, msg) {
  if (!env.GH_TOKEN) return false;
  const res = await fetch(`https://api.github.com/repos/${env.GH_REPO}/actions/workflows/relay.yml/dispatches`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.GH_TOKEN}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "fx-alert/1.0",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: JSON.stringify({ ref: "main", inputs: { title: msg.title, message: msg.body, priority: String(msg.priority) } }),
  });
  console.log(`relay via GitHub: HTTP ${res.status}`);
  return res.status === 204;
}

let outbox = [];

async function alert(env, title, body, urgent) {
  console.log(`ALERT: ${title} | ${body.replaceAll("\n", " / ")}`);
  const msg = { title, body, priority: urgent ? 5 : 4, at: hhmm(ist()) };
  if (!(await send(env, msg))) outbox.push(msg);
}

async function flushOutbox(env, state) {
  const queued = (state.outbox || []).slice(-10);
  state.outbox = [];
  for (const m of queued) {
    const delayed = { ...m, title: `${m.title} (delayed, from ${m.at} IST)` };
    if (!(await send(env, delayed))) outbox.push(m);
  }
}

async function loadState(env) {
  return (await env.FX.get("state", "json")) || { fired: {}, heads_up: {}, failures: 0 };
}

async function check(env, cfg, state) {
  let r;
  try {
    r = await infinityRate();
  } catch (e) {
    state.failures = (state.failures || 0) + 1;
    console.log(`fetch failed (${state.failures} in a row): ${e.message}`);
    if (state.failures === 3)
      await alert(env, "USD/INR watcher can't read Infinity's rate", `3 checks in a row failed: ${e.message}\nCheck the app manually until this is fixed.`, false);
    return null;
  }
  if ((state.failures || 0) >= 3) await alert(env, "USD/INR watcher is reading rates again", `${usd1(r.rate)}`, false);
  state.failures = 0;

  const { rate, asof } = r;
  const today = day(ist());
  if (state.day !== today) Object.assign(state, { day: today, low: rate, high: rate });
  state.low = Math.min(state.low, rate);
  state.high = Math.max(state.high, rate);

  const per1000 = 1000 * rate * (1 - cfg.fee);
  for (const t of cfg.triggers) {
    const key = t.toFixed(2);
    const fired = state.fired[key];
    if (rate >= t && !fired) {
      await alert(env, `USD/INR hit ${key} 🎯`,
        `${usd1(rate)}\nHit your ${key} trigger as of ${hhmm(asof)} IST.\n$1,000 → ${inr(per1000)} after the 0.5% fee.\nOpen Infinity and withdraw if you want to lock it in.`, true);
      state.fired[key] = ist().toISOString().slice(0, 16);
      state.heads_up[key] = true;
    } else if (fired && rate < t - cfg.rearm) {
      console.log(`re-armed ${key} (rate fell to ${rate.toFixed(4)})`);
      state.fired[key] = null;
      state.heads_up[key] = false;
    } else if (cfg.gap && t - cfg.gap <= rate && rate < t && !state.heads_up[key] && !fired) {
      await alert(env, `USD/INR nearing ${key}`,
        `${usd1(rate)}\n${(t - rate).toFixed(2)} away from your ${key} trigger (as of ${hhmm(asof)} IST).`, false);
      state.heads_up[key] = true;
    } else if (state.heads_up[key] && !fired && rate < t - cfg.gap - cfg.rearm) {
      state.heads_up[key] = false;
    }
  }
  Object.assign(state, { last_rate: rate, last_asof: asof.toISOString().slice(0, 16), last_check: ist().toISOString().slice(0, 16) });
  console.log(`Infinity ${rate.toFixed(4)} as of ${hhmm(asof)} IST (${r.source})`);
  return r;
}

async function digest(env, cfg, state, r) {
  if (!r) {
    await alert(env, "USD/INR update: rate unavailable", "Couldn't read Infinity's rate this time. Check the app directly.", false);
    return;
  }
  const { rate, asof } = r;
  const h = ist().getUTCHours();
  const label = h >= 9 && h < 14 ? "morning" : h >= 14 && h < 19 ? "afternoon" : h >= 19 ? "evening" : hhmm(ist());
  const lines = [usd1(rate), `As of ${hhmm(asof)} IST · $1,000 → ${inr(1000 * rate * (1 - cfg.fee))} after fee`];
  const prev = state.digest;
  if (prev?.rate) {
    const d = rate - prev.rate;
    lines.push(`${d > 0 ? "▲ +" : d < 0 ? "▼ " : "■ "}${d.toFixed(4)} since ${prev.label || "last"} update`);
  }
  if (state.high > state.low) lines.push(`Today: low ${state.low.toFixed(4)} · high ${state.high.toFixed(4)}`);
  const left = cfg.triggers.filter((t) => t > rate).map((t) => `${t.toFixed(2)} in ${(t - rate).toFixed(2)}`);
  lines.push("Triggers: " + (left.length ? left.join(", ") : "all reached"));
  await alert(env, `USD/INR ${rate.toFixed(4)} · ${label} update`, lines.join("\n"), false);
  state.digest = { rate, label, at: ist().toISOString().slice(0, 16) };
}

async function run(env, mode) {
  const cfg = config(env);
  const state = await loadState(env);
  outbox = [];
  await flushOutbox(env, state);
  const r = await check(env, cfg, state);
  if (mode === "digest") await digest(env, cfg, state, r);
  if (mode === "test")
    await alert(env, "USD/INR alert test",
      r ? `${usd1(r.rate)}\nWatcher is live on Cloudflare (rate as of ${hhmm(r.asof)} IST). Triggers: ${cfg.triggers.map((t) => t.toFixed(2)).join(", ")}`
        : "Watcher is live on Cloudflare, but Infinity's rate couldn't be read just now.", false);
  state.outbox = outbox;
  await env.FX.put("state", JSON.stringify(state));
  return { queued: outbox.length, state, rate: r && { rate: r.rate, asof: r.asof.toISOString().slice(0, 16), source: r.source } };
}

export default {
  async scheduled(event, env, ctx) {
    const now = ist(event.scheduledTime);
    const mode = now.getUTCMinutes() === 0 && DIGEST_HOURS_IST.includes(now.getUTCHours()) ? "digest" : "check";
    ctx.waitUntil(run(env, mode));
  },

  async fetch(req, env) {
    const url = new URL(req.url);
    const mode = url.searchParams.get("mode");
    if (mode) {
      if (url.searchParams.get("key") !== env.NTFY_TOPIC) return new Response("forbidden", { status: 403 });
      if (mode === "relay")
        return Response.json({ relayed: await relay(env, { title: "USD/INR relay test", body: "Sent through the GitHub relay, used when ntfy refuses Cloudflare's IPs.", priority: 4 }) });
      if (!["check", "digest", "test"].includes(mode)) return new Response("bad mode", { status: 400 });
      return Response.json(await run(env, mode));
    }
    const s = await loadState(env);
    return Response.json({ last_rate: s.last_rate, last_asof_ist: s.last_asof, last_check_ist: s.last_check, fired: s.fired });
  },
};
