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
    step: Number(env.MOVE_STEP || 0),
    rallyMin: Number(env.RALLY_MIN || 0),
  };
}

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dmy = (ms) => { const d = ist(ms); return `${d.getUTCDate()} ${MON[d.getUTCMonth()]}`; };
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

// Follows the current upswing: its base (low), its peak, and how far the rate has fallen back from the peak.
// Returns a warning when a real rally (>= rallyMin) starts giving ground, and a second one when half of it is gone.
export function trackSwing(state, rate, now, cfg) {
  const fresh = () => ({ low: rate, low_at: now, peak: rate, peak_at: now, warned: 0, below: 0 });
  const sw = (state.swing ||= fresh());
  if (rate < sw.low) { state.swing = fresh(); return null; }
  if (rate >= sw.peak) { Object.assign(sw, { peak: rate, peak_at: now, warned: 0, below: 0 }); return null; }
  const gain = sw.peak - sw.low;
  if (!cfg.rallyMin || gain < cfg.rallyMin) return null;

  const drop = sw.peak - rate;
  const first = clamp(0.15 * gain, 0.12, 0.2);
  const second = Math.max(0.5 * gain, first + 0.1);
  const days = Math.max(1, Math.round((sw.peak_at - sw.low_at) / 86400000));
  const per1000 = (r) => 1000 * r * (1 - cfg.fee);
  const facts = [
    usd1(rate),
    `Down ${drop.toFixed(2)} from the peak of ${sw.peak.toFixed(4)} (${dmy(sw.peak_at)}, ${hhmm(ist(sw.peak_at))} IST)`,
    `The rise began at ${sw.low.toFixed(4)} on ${dmy(sw.low_at)}: +${gain.toFixed(2)} over ${days} day${days > 1 ? "s" : ""}, ${Math.round((100 * drop) / gain)}% now given back`,
    `$1,000 → ${inr(per1000(rate))} after fee (${inr(per1000(sw.peak) - per1000(rate))} less than at the peak)`,
  ];

  if (sw.warned === 0) {
    sw.below = drop >= first ? sw.below + 1 : 0;
    // two checks in a row below the line, or one clearly through it, so a single blip doesn't count
    if (sw.below >= 2 || drop >= 1.5 * first) {
      if (drop >= second) {
        state.swing = fresh();
        return { title: `USD/INR dropped sharply from its peak · ${rate.toFixed(4)}`,
                 body: [...facts, "At least half of the rise is already gone. I'm now watching for the next rise from here."].join("\n") };
      }
      sw.warned = 1;
      return { title: `USD/INR falling from its peak · ${rate.toFixed(4)}`,
               body: [...facts, `I'll warn again if it drops to ${(sw.peak - second).toFixed(2)}. A new high above ${sw.peak.toFixed(2)} cancels this.`].join("\n") };
    }
  } else if (drop >= second) {
    const msg = { title: `USD/INR fall deepening · ${rate.toFixed(4)}`,
                  body: [...facts, "At least half of the rise is gone. I'm now watching for the next rise from here."].join("\n") };
    state.swing = fresh();
    return msg;
  }
  return null;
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
const esc = (t) => t.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

let tgChat = null;

async function telegram(env, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) {
    const err = new Error(`telegram ${method}: ${res.status} ${data.description || ""}`);
    err.retryAfter = data.parameters?.retry_after;
    throw err;
  }
  return data.result;
}

const tgSend = (env, msg) =>
  telegram(env, "sendMessage", {
    chat_id: tgChat,
    text: `<b>${esc(msg.priority >= 5 ? "🚨 " + msg.title : msg.title)}</b>\n${esc(msg.body)}`,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: [[{ text: "Open Infinity", url: "https://dashboard.infinityapp.in/" }]] },
  });

// Telegram limits per bot, not per IP, so it is the main channel; ntfy (IP-limited on Workers) is the fallback.
async function send(env, msg) {
  if (env.TG_TOKEN && tgChat) {
    for (let i = 0; i < 3; i++) {
      try {
        await tgSend(env, msg);
        return true;
      } catch (e) {
        console.log(`telegram failed: ${e.message}`);
        await sleep(Math.min((e.retryAfter || 3) * 1000, 20000));
      }
    }
  }
  for (const wait of [0, 3000, 10000]) {
    if (wait) await sleep(wait);
    try {
      await ntfy(env, msg.title, msg.body, msg.priority);
      return true;
    } catch (e) {
      console.log(`ntfy failed: ${e.message}`);
    }
  }
  return false;
}

// Finds the chat of whoever last messaged the bot and saves it as the alert destination.
async function linkTelegram(env) {
  if (!env.TG_TOKEN) return { linked: false, reason: "TG_TOKEN secret not set" };
  const updates = await telegram(env, "getUpdates", { limit: 100, allowed_updates: ["message"] });
  const chat = updates.map((u) => u.message?.chat).filter((c) => c?.type === "private").pop();
  if (!chat) return { linked: false, reason: "no message found: send /start to the bot, then retry" };
  const state = await loadState(env);
  state.tg_chat = chat.id;
  await env.FX.put("state", JSON.stringify(state));
  tgChat = chat.id;
  await tgSend(env, { title: "USD/INR alerts linked", body: "This chat now gets your rate updates (11:00, 16:00, 21:00 IST) and the 94 / 94.5 / 95 alerts.", priority: 4 });
  return { linked: true, name: chat.first_name };
}

let outbox = [];
let sentCount = 0;

async function alert(env, title, body, urgent) {
  console.log(`ALERT: ${title} | ${body.replaceAll("\n", " / ")}`);
  const msg = { title, body, priority: urgent ? 5 : 4, at: hhmm(ist()) };
  if (await send(env, msg)) sentCount++;
  else outbox.push(msg);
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

async function check(env, cfg, state, mode) {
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
  const sentBefore = outbox.length + sentCount;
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
  const turn = trackSwing(state, rate, Date.now(), cfg);
  if (turn) await alert(env, turn.title, turn.body, true);
  const ref = state.move_ref ?? state.digest?.rate ?? rate;
  const moved = rate - ref;
  if (outbox.length + sentCount > sentBefore) {
    state.move_ref = rate;
  } else if (mode !== "digest" && cfg.step && Math.abs(moved) >= cfg.step) {
    const up = moved > 0;
    const next = cfg.triggers.find((t) => t > rate);
    await alert(env, `USD/INR ${up ? "▲ up" : "▼ down"} ${Math.abs(moved).toFixed(2)} · ${rate.toFixed(4)}`,
      [usd1(rate),
       `${up ? "Up" : "Down"} ${Math.abs(moved).toFixed(4)} from ${ref.toFixed(4)} (${state.move_ref_at || "last update"}) · as of ${hhmm(asof)} IST`,
       `$1,000 → ${inr(per1000)} after fee`,
       `Today: low ${state.low.toFixed(4)} · high ${state.high.toFixed(4)}`,
       next ? `Next trigger ${next.toFixed(2)} in ${(next - rate).toFixed(2)}` : "All triggers reached"].join("\n"), false);
    state.move_ref = rate;
    state.move_ref_at = `${hhmm(ist())} IST`;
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
  const sw = state.swing;
  if (sw && cfg.rallyMin && sw.peak - sw.low >= cfg.rallyMin)
    lines.push(`Rising since ${dmy(sw.low_at)} (${sw.low.toFixed(2)}): peak ${sw.peak.toFixed(4)} on ${dmy(sw.peak_at)}${sw.warned ? ", now falling back" : ""}`);
  const left = cfg.triggers.filter((t) => t > rate).map((t) => `${t.toFixed(2)} in ${(t - rate).toFixed(2)}`);
  lines.push("Triggers: " + (left.length ? left.join(", ") : "all reached"));
  await alert(env, `USD/INR ${rate.toFixed(4)} · ${label} update`, lines.join("\n"), false);
  state.digest = { rate, label, at: ist().toISOString().slice(0, 16) };
  state.move_ref = rate;
  state.move_ref_at = `${label} update`;
}

async function run(env, mode) {
  const cfg = config(env);
  const state = await loadState(env);
  tgChat = state.tg_chat || null;
  outbox = [];
  sentCount = 0;
  await flushOutbox(env, state);
  const r = await check(env, cfg, state, mode);
  if (mode === "digest") await digest(env, cfg, state, r);
  if (mode === "test")
    await alert(env, "USD/INR alert test",
      r ? `${usd1(r.rate)}\nWatcher is live (rate as of ${hhmm(r.asof)} IST). Triggers: ${cfg.triggers.map((t) => t.toFixed(2)).join(", ")}`
        : "Watcher is live, but Infinity's rate couldn't be read just now.", false);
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
      if (mode === "link") return Response.json(await linkTelegram(env));
      if (!["check", "digest", "test"].includes(mode)) return new Response("bad mode", { status: 400 });
      return Response.json(await run(env, mode));
    }
    const s = await loadState(env);
    return Response.json({ last_rate: s.last_rate, last_asof_ist: s.last_asof, last_check_ist: s.last_check, fired: s.fired });
  },
};
