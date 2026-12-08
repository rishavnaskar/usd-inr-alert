#!/usr/bin/env python3
"""USD/INR alert that reads the same live rate Infinity (infinityapp.in) shows.

    python3 fx_alert.py check     # one check (what launchd runs every 30 min)
    python3 fx_alert.py digest    # rate update push (launchd: 11:00, 16:00, 21:00 IST)
    python3 fx_alert.py status    # current rate, triggers, recent history
    python3 fx_alert.py test      # send a test alert on every channel
"""
import csv
import datetime as dt
import json
import os
import re
import ssl
import subprocess
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
CONFIG = os.path.join(HERE, "config.json")
STATE = os.path.join(HERE, "state.json")
HISTORY = os.path.join(HERE, "history.csv")
LOG = os.path.join(HERE, "fx_alert.log")

INFINITY_URL = "https://tools.infinityapp.in/currency-converter/usd-to-inr"
WISE_URL = "https://wise.com/rates/live?source=USD&target=INR"
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36"
IST = dt.timezone(dt.timedelta(hours=5, minutes=30))
TLS = ssl.create_default_context(cafile="/etc/ssl/cert.pem" if os.path.exists("/etc/ssl/cert.pem") else None)


def now_ist():
    return dt.datetime.now(IST)


def log(msg):
    line = "%s %s" % (now_ist().strftime("%Y-%m-%d %H:%M:%S"), msg)
    print(line)
    with open(LOG, "a", encoding="utf-8") as fh:
        fh.write(line + "\n")


def load(path, default):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return default


def save(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh, indent=2)
    os.replace(tmp, path)


def get(url, timeout=25):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Language": "en-IN,en;q=0.9"})
    with urllib.request.urlopen(req, timeout=timeout, context=TLS) as r:
        return r.read().decode("utf-8", "replace")


def infinity_rate():
    """Infinity's own live mid-market USD->INR rate, as embedded in their converter page."""
    html = get(INFINITY_URL).replace('\\"', '"')
    m = re.search(r'"rates":\{"USD":([0-9.]+)[^}]*\},"timestamp":(\d+),"source":"(\w+)"', html)
    if not m:
        raise RuntimeError("rate block not found on Infinity's converter page (layout changed?)")
    rate, ts, source = float(m.group(1)), int(m.group(2)), m.group(3)
    if not 50 < rate < 200:
        raise RuntimeError("implausible rate %.4f" % rate)
    return rate, dt.datetime.fromtimestamp(ts / 1000, IST), source


def wise_rate():
    try:
        return float(json.loads(get(WISE_URL, 15))["value"])
    except Exception:
        return None


def mac_notify(title, text, sound=True):
    script = 'display notification %s with title %s%s' % (
        json.dumps(text), json.dumps(title), ' sound name "Glass"' if sound else "")
    subprocess.run(["/usr/bin/osascript", "-e", script], capture_output=True, timeout=30)


def ntfy(cfg, title, message, priority):
    body = json.dumps({"topic": cfg["ntfy_topic"], "title": title, "message": message,
                       "priority": priority, "tags": ["moneybag"],
                       "click": "https://dashboard.infinityapp.in/"}).encode("utf-8")
    req = urllib.request.Request(cfg.get("ntfy_server", "https://ntfy.sh").rstrip("/") + "/", data=body,
                                 method="POST", headers={"Content-Type": "application/json", "User-Agent": "fx-alert/1.0"})
    with urllib.request.urlopen(req, timeout=20, context=TLS) as r:
        if r.status >= 300:
            raise RuntimeError("ntfy HTTP %d" % r.status)


def alert(cfg, title, body, urgent=True, priority=None):
    log("ALERT: %s | %s" % (title, body.replace("\n", " / ")))
    sent = []
    channels = [("mac", lambda: mac_notify(title, body.splitlines()[0], urgent))] if sys.platform == "darwin" else []
    if cfg.get("ntfy_topic"):
        channels.append(("ntfy", lambda: ntfy(cfg, title, body, priority or (5 if urgent else 4))))
    for name, fn in channels:
        try:
            fn()
            sent.append(name)
        except Exception as e:
            log("%s failed: %s" % (name, e))
    return sent


def fmt_inr(x):
    return "₹{:,.2f}".format(x)


def check(cfg):
    state = load(STATE, {"fired": {}, "heads_up": {}, "failures": 0})
    try:
        rate, asof, source = infinity_rate()
    except Exception as e:
        state["failures"] = state.get("failures", 0) + 1
        log("fetch failed (%d in a row): %s" % (state["failures"], e))
        if state["failures"] == 3:
            alert(cfg, "USD/INR watcher can't read Infinity's rate",
                  "3 checks in a row failed: %s\nCheck the app manually until this is fixed." % e, urgent=False)
        save(STATE, state)
        return 0
    if state.get("failures", 0) >= 3:
        alert(cfg, "USD/INR watcher is reading rates again", "Infinity rate now %.4f" % rate, urgent=False)
    state["failures"] = 0

    wise = wise_rate()
    fee = cfg.get("fee_pct", 0.5) / 100
    new = not os.path.exists(HISTORY)
    with open(HISTORY, "a", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        if new:
            w.writerow(["checked_ist", "infinity_rate", "infinity_asof_ist", "source", "wise_rate"])
        w.writerow([now_ist().strftime("%Y-%m-%d %H:%M"), "%.4f" % rate, asof.strftime("%Y-%m-%d %H:%M"),
                    source, "%.4f" % wise if wise else ""])
    log("Infinity %.4f (as of %s IST, %s)%s" % (rate, asof.strftime("%d %b %H:%M"), source,
                                                  ", Wise %.4f" % wise if wise else ""))

    rearm = cfg.get("rearm_gap", 0.25)
    gap = cfg.get("heads_up_gap", 0.2)
    per_1000 = 1000 * rate * (1 - fee)
    for t in sorted(float(x) for x in cfg["triggers"]):
        key = "%.2f" % t
        if rate >= t and not state["fired"].get(key):
            hit = [float(k) for k in state["fired"] if state["fired"][k]] + [t]
            body = ("1 USD = ₹%.4f\nHit your %.2f trigger as of %s IST.\n"
                    "$1,000 → %s after the 0.5%% fee.\n"
                    "Open Infinity and withdraw if you want to lock it in." % (rate, t, asof.strftime("%H:%M"), fmt_inr(per_1000)))
            alert(cfg, "USD/INR hit %.2f 🎯" % t, body, urgent=True)
            state["fired"][key] = now_ist().isoformat(timespec="minutes")
            state["heads_up"][key] = True
        elif state["fired"].get(key) and rate < t - rearm:
            log("re-armed %.2f (rate fell to %.4f)" % (t, rate))
            state["fired"][key] = None
            state["heads_up"][key] = False
        elif gap and t - gap <= rate < t and not state["heads_up"].get(key) and not state["fired"].get(key):
            alert(cfg, "USD/INR nearing %.2f" % t,
                  "1 USD = ₹%.4f\n%.2f away from your %.2f trigger (as of %s IST)." % (
                      rate, t - rate, t, asof.strftime("%H:%M")), urgent=False)
            state["heads_up"][key] = True
        elif state["heads_up"].get(key) and not state["fired"].get(key) and rate < t - gap - rearm:
            state["heads_up"][key] = False

    state.update(last_rate=rate, last_asof=asof.isoformat(timespec="minutes"),
                 last_check=now_ist().isoformat(timespec="minutes"))
    save(STATE, state)
    return 0


def status(cfg):
    rate, asof, source = infinity_rate()
    state = load(STATE, {"fired": {}})
    print("Infinity USD/INR: %.4f (as of %s IST, %s)" % (rate, asof.strftime("%d %b %H:%M"), source))
    wise = wise_rate()
    if wise:
        print("Wise mid-market:  %.4f (cross-check only)" % wise)
    for t in sorted(float(x) for x in cfg["triggers"]):
        fired = state.get("fired", {}).get("%.2f" % t)
        print("  trigger %.2f: %s" % (t, "fired %s" % fired if fired else "armed, %.4f to go" % max(0, t - rate)))
    if os.path.exists(HISTORY):
        rows = list(csv.reader(open(HISTORY, encoding="utf-8")))[1:]
        print("last checks:", ", ".join("%s=%s" % (r[0][-5:], r[1]) for r in rows[-6:]))


def digest(cfg):
    path = os.path.join(HERE, "digest.json")
    prev = load(path, {})
    try:
        rate, asof, _ = infinity_rate()
    except Exception as e:
        alert(cfg, "USD/INR update: rate unavailable", "Couldn't read Infinity's rate: %s" % e, urgent=False)
        return 1
    now = now_ist()
    today = now.strftime("%Y-%m-%d")
    seen = [rate]
    if os.path.exists(HISTORY):
        for r in list(csv.reader(open(HISTORY, encoding="utf-8")))[1:]:
            if r[0].startswith(today):
                seen.append(float(r[1]))
    fee = cfg.get("fee_pct", 0.5) / 100
    lines = ["1 USD = ₹%.4f" % rate, "As of %s IST · $1,000 → %s after fee" % (asof.strftime("%H:%M"), fmt_inr(1000 * rate * (1 - fee)))]
    if prev.get("rate"):
        d = rate - prev["rate"]
        lines.append("%s%.4f since %s update" % ("▲ +" if d > 0 else "▼ " if d < 0 else "■ ", d, prev.get("label", "last")))
    if len(seen) > 1:
        lines.append("Today: low %.4f · high %.4f" % (min(seen), max(seen)))
    left = ["%.2f in %.2f" % (t, t - rate) for t in sorted(float(x) for x in cfg["triggers"]) if t > rate]
    lines.append("Triggers: " + (", ".join(left) if left else "all reached"))
    label = "morning" if 9 <= now.hour < 14 else "afternoon" if 14 <= now.hour < 19 else "evening" if 19 <= now.hour < 24 else now.strftime("%H:%M")
    alert(cfg, "USD/INR %.4f · %s update" % (rate, label), "\n".join(lines), urgent=False)
    save(path, {"rate": rate, "label": label, "at": now.isoformat(timespec="minutes")})
    return 0


def main():
    cfg = load(CONFIG, None)
    if not cfg:
        sys.exit("missing or invalid %s" % CONFIG)
    cfg.update(load(os.path.join(HERE, "config.local.json"), {}))
    if os.environ.get("NTFY_TOPIC"):
        cfg["ntfy_topic"] = os.environ["NTFY_TOPIC"]
    cmd = sys.argv[1] if len(sys.argv) > 1 else "check"
    if cmd == "check":
        sys.exit(check(cfg))
    if cmd == "status":
        return status(cfg)
    if cmd == "digest":
        sys.exit(digest(cfg))
    if cmd == "test":
        rate, asof, _ = infinity_rate()
        print("sent via:", alert(cfg, "USD/INR alert test",
                                 "Watcher is live. Infinity rate now %.4f (as of %s IST). Triggers: %s" % (
                                     rate, asof.strftime("%H:%M"), ", ".join("%.2f" % float(t) for t in cfg["triggers"])),
                                 urgent=False))
        return
    sys.exit(__doc__)


if __name__ == "__main__":
    main()
