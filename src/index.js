const COOKIE_NAME = "nemonics_session";

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

function getTodayIST() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function toBase64Url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(str) {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function signSession(payloadObj, secret) {
  const encoder = new TextEncoder();
  const payloadB64 = toBase64Url(encoder.encode(JSON.stringify(payloadObj)));
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payloadB64));
  return `${payloadB64}.${toBase64Url(new Uint8Array(sig))}`;
}

async function verifySession(token, secret) {
  if (!token || !token.includes(".")) return null;
  const [payloadB64, sigB64] = token.split(".");
  if (!payloadB64 || !sigB64) return null;

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const ok = await crypto.subtle.verify(
    "HMAC",
    key,
    fromBase64Url(sigB64),
    encoder.encode(payloadB64)
  );
  if (!ok) return null;

  const data = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64)));
  if (!data || !data.exp || Date.now() > data.exp) return null;
  return data.user || null;
}

function sessionCookieHeader(value, maxAgeSec = 86400) {
  return `${COOKIE_NAME}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${maxAgeSec}`;
}

function clearSessionCookieHeader() {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0`;
}

class SupabaseRest {
  constructor(url, key) {
    this.baseUrl = (url || "").replace(/\/+$/, "") + "/rest/v1";
    this.key = key || "";
  }

  async query(table, { method = "GET", params = {}, body = null, prefer = null } = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) qs.set(k, String(v));
    }
    const fullUrl = `${this.baseUrl}/${table}${qs.toString() ? `?${qs.toString()}` : ""}`;
    const headers = {
      apikey: this.key,
      Authorization: `Bearer ${this.key}`,
      "Content-Type": "application/json",
    };
    if (prefer) headers["Prefer"] = prefer;

    const res = await fetch(fullUrl, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
    });

    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }

    if (!res.ok) {
      return { data: null, error: { message: data?.message || res.statusText, status: res.status } };
    }
    return { data, error: null };
  }
}

async function getCurrentUser(request, env) {
  const secret = env.SESSION_SECRET || "nemonics_super_secret_key";
  const cookies = parseCookies(request.headers.get("cookie"));
  return verifySession(cookies[COOKIE_NAME], secret);
}

async function readBody(request) {
  const ct = request.headers.get("content-type") || "";
  if (ct.includes("application/json")) {
    return request.json().catch(() => ({}));
  }
  if (ct.includes("application/x-www-form-urlencoded")) {
    const form = await request.formData().catch(() => null);
    if (!form) return {};
    const obj = {};
    for (const [k, v] of form.entries()) obj[k] = v;
    return obj;
  }
  return request.json().catch(() => ({}));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method;
    const secret = env.SESSION_SECRET || "nemonics_super_secret_key";
    const db = new SupabaseRest(env.SUPABASE_URL, env.SUPABASE_ANON_KEY);

    // --- PAGE ROUTES ---
    if (method === "GET" && (pathname === "/" || pathname === "/login")) {
      return env.ASSETS.fetch(new Request(`${url.origin}/login.html`, request));
    }

    if (method === "GET" && pathname === "/user") {
      const user = await getCurrentUser(request, env);
      if (!user) return Response.redirect(`${url.origin}/login.html`, 302);
      if (user.role === "admin") return Response.redirect(`${url.origin}/admin`, 302);
      return env.ASSETS.fetch(new Request(`${url.origin}/user.html`, request));
    }

    if (method === "GET" && pathname === "/admin") {
      const user = await getCurrentUser(request, env);
      if (!user) return Response.redirect(`${url.origin}/login.html`, 302);
      if (user.role !== "admin") return json({ error: "Forbidden" }, 403);
      return env.ASSETS.fetch(new Request(`${url.origin}/admin.html`, request));
    }

    // --- SHORT URL REDIRECT (/s/:shortCode) ---
    if (method === "GET" && pathname.startsWith("/s/")) {
      const shortCode = decodeURIComponent(pathname.slice(3));
      try {
        const clientIp =
          request.headers.get("cf-connecting-ip") ||
          request.headers.get("x-forwarded-for") ||
          "unknown";
        const todayStr = getTodayIST();

        const { data: links, error: linkErr } = await db.query("links", {
          params: { select: "*", short_code: `eq.${shortCode}`, limit: 1 },
        });
        const link = links?.[0];

        if (linkErr || !link || !link.target_url) {
          return new Response("Link not found or expired.", { status: 404 });
        }

        const { data: existingClick } = await db.query("link_clicks", {
          params: {
            select: "id",
            link_id: `eq.${link.id}`,
            ip_address: `eq.${clientIp}`,
            created_at: `gte.${todayStr}T00:00:00`,
            limit: 1,
          },
        });

        if (!existingClick || existingClick.length === 0) {
          await db.query("link_clicks", {
            method: "POST",
            body: [{ link_id: link.id, ip_address: clientIp }],
          });

          await db.query("links", {
            method: "PATCH",
            params: { id: `eq.${link.id}` },
            body: { clicks: (link.clicks || 0) + 1 },
          });

          const { data: existingDaily } = await db.query("daily_stats", {
            params: {
              select: "id,clicks",
              link_id: `eq.${link.id}`,
              stat_date: `eq.${todayStr}`,
              limit: 1,
            },
          });

          if (existingDaily && existingDaily[0]) {
            await db.query("daily_stats", {
              method: "PATCH",
              params: { id: `eq.${existingDaily[0].id}` },
              body: { clicks: (existingDaily[0].clicks || 0) + 1 },
            });
          } else {
            await db.query("daily_stats", {
              method: "POST",
              body: [
                {
                  link_id: link.id,
                  user_id: link.user_id,
                  clicks: 1,
                  installs: 0,
                  stat_date: todayStr,
                },
              ],
            });
          }
        }

        return Response.redirect(link.target_url.trim(), 302);
      } catch {
        return new Response("Server Error", { status: 500 });
      }
    }

    // --- AUTH ROUTES ---
    if (method === "POST" && pathname === "/api/login") {
      const { username, password } = await readBody(request);
      const { data: users, error } = await db.query("users", {
        params: {
          select: "*",
          username: `eq.${username}`,
          password: `eq.${password}`,
          limit: 1,
        },
      });

      if (error || !users || users.length === 0) {
        return json({ error: "Invalid credentials" }, 401);
      }

      const user = users[0];
      const token = await signSession(
        { user, exp: Date.now() + 86400 * 1000 },
        secret
      );

      return json(
        { success: true, role: user.role },
        200,
        { "Set-Cookie": sessionCookieHeader(token) }
      );
    }

    if (method === "POST" && pathname === "/api/logout") {
      return json({ success: true }, 200, { "Set-Cookie": clearSessionCookieHeader() });
    }

    if (method === "GET" && pathname === "/api/me") {
      const sessionUser = await getCurrentUser(request, env);
      if (!sessionUser) return json({ error: "Unauthorized" }, 401);

      const { data: rows } = await db.query("users", {
        params: { select: "*", id: `eq.${sessionUser.id}`, limit: 1 },
      });
      const currentUser = rows?.[0] || sessionUser;
      const token = await signSession(
        { user: currentUser, exp: Date.now() + 86400 * 1000 },
        secret
      );

      return json(currentUser, 200, { "Set-Cookie": sessionCookieHeader(token) });
    }

    // --- PROTECTED API ROUTES ---
    const user = await getCurrentUser(request, env);
    if (!user && pathname.startsWith("/api/")) {
      return json({ error: "Unauthorized" }, 401);
    }

    if (method === "GET" && pathname === "/api/user/payout-logs") {
      const { data: logs, error } = await db.query("payout_logs", {
        params: { select: "*", user_id: `eq.${user.id}`, order: "created_at.desc" },
      });
      if (error) return json([]);
      return json(logs || []);
    }

    if (method === "GET" && pathname === "/api/user/links") {
      const startDate = url.searchParams.get("startDate");
      const endDate = url.searchParams.get("endDate");

      const { data: links, error } = await db.query("links", {
        params: { select: "*", user_id: `eq.${user.id}`, order: "created_at.desc" },
      });
      if (error) return json({ error: error.message }, 500);

      const linkRateMap = {};
      (links || []).forEach((l) => {
        linkRateMap[l.id] = Number(l.rate_per_install || user.rate_per_install || 0);
      });

      const { data: allTimeStats } = await db.query("daily_stats", {
        params: { select: "*", user_id: `eq.${user.id}` },
      });

      let allTimeClicks = 0,
        allTimeInstalls = 0,
        allTimeGrossEarnings = 0;

      (allTimeStats || []).forEach((d) => {
        const c = d.clicks || 0;
        const i = d.installs || 0;
        const rate = linkRateMap[d.link_id] || 0;
        allTimeClicks += c;
        allTimeInstalls += i;
        allTimeGrossEarnings += i * rate;
      });

      let filteredClicks = allTimeClicks;
      let filteredInstalls = allTimeInstalls;
      let filteredEarnings = allTimeGrossEarnings;
      let filteredLinks = links || [];

      if (startDate && endDate) {
        const { data: filteredDailyStats } = await db.query("daily_stats", {
          params: {
            select: "*",
            user_id: `eq.${user.id}`,
            and: `(stat_date.gte.${startDate},stat_date.lte.${endDate})`,
          },
        });

        const dailyMap = {};
        filteredClicks = 0;
        filteredInstalls = 0;
        filteredEarnings = 0;

        (filteredDailyStats || []).forEach((d) => {
          if (!dailyMap[d.link_id]) dailyMap[d.link_id] = { clicks: 0, installs: 0 };
          dailyMap[d.link_id].clicks += d.clicks || 0;
          dailyMap[d.link_id].installs += d.installs || 0;
          const rate = linkRateMap[d.link_id] || 0;
          filteredClicks += d.clicks || 0;
          filteredInstalls += d.installs || 0;
          filteredEarnings += (d.installs || 0) * rate;
        });

        filteredLinks = (links || []).map((l) => {
          const st = dailyMap[l.id] || { clicks: 0, installs: 0 };
          return {
            ...l,
            clicks: st.clicks,
            installs: st.installs,
            today_clicks: st.clicks,
            today_installs: st.installs,
          };
        });
      } else {
        const linkClicksMap = {};
        const linkInstallsMap = {};
        (allTimeStats || []).forEach((d) => {
          linkClicksMap[d.link_id] = (linkClicksMap[d.link_id] || 0) + (d.clicks || 0);
          linkInstallsMap[d.link_id] = (linkInstallsMap[d.link_id] || 0) + (d.installs || 0);
        });
        filteredLinks = (links || []).map((l) => ({
          ...l,
          clicks: linkClicksMap[l.id] !== undefined ? linkClicksMap[l.id] : l.clicks || 0,
          installs: linkInstallsMap[l.id] !== undefined ? linkInstallsMap[l.id] : l.installs || 0,
        }));
      }

      return json({
        links: filteredLinks,
        stats: {
          totalClicks: filteredClicks,
          totalInstalls: filteredInstalls,
          totalEarnings: filteredEarnings,
        },
        payoutStats: {
          totalClicks: allTimeClicks,
          totalInstalls: allTimeInstalls,
          totalEarnings: allTimeGrossEarnings,
        },
      });
    }

    // --- ADMIN ROUTES ---
    if (pathname.startsWith("/api/admin/") && user.role !== "admin") {
      return json({ error: "Forbidden" }, 403);
    }

    if (method === "GET" && pathname === "/api/admin/users") {
      const { data: users, error } = await db.query("users", {
        params: { select: "id,username,role,rate_per_install" },
      });
      if (error) return json({ error: error.message }, 500);

      const { data: links } = await db.query("links", {
        params: { select: "id,user_id,installs,rate_per_install" },
      });
      const { data: allDailyStats } = await db.query("daily_stats", {
        params: { select: "link_id,installs" },
      });
      const { data: allLogs } = await db.query("payout_logs", {
        params: { select: "user_id,amount" },
      });

      const userDeductionsMap = {};
      (allLogs || []).forEach((l) => {
        userDeductionsMap[l.user_id] = (userDeductionsMap[l.user_id] || 0) + Math.abs(Number(l.amount) || 0);
      });

      const linkInstallsMap = {};
      (allDailyStats || []).forEach((d) => {
        linkInstallsMap[d.link_id] = (linkInstallsMap[d.link_id] || 0) + (d.installs || 0);
      });

      const userMap = {};
      (users || []).forEach((u) => {
        userMap[u.id] = { ...u, total_installs: 0, total_earnings: 0 };
      });

      (links || []).forEach((l) => {
        if (userMap[l.user_id]) {
          const installs = linkInstallsMap[l.id] !== undefined ? linkInstallsMap[l.id] : l.installs || 0;
          const rate = Number(l.rate_per_install || userMap[l.user_id].rate_per_install || 0);
          userMap[l.user_id].total_installs += installs;
          userMap[l.user_id].total_earnings += installs * rate;
        }
      });

      Object.keys(userMap).forEach((uid) => {
        const deductions = userDeductionsMap[uid] || 0;
        userMap[uid].total_earnings = Math.max(0, userMap[uid].total_earnings - deductions);
      });

      return json(Object.values(userMap));
    }

    if (method === "POST" && pathname === "/api/admin/set-rate") {
      const { userId, rate } = await readBody(request);
      const { error } = await db.query("users", {
        method: "PATCH",
        params: { id: `eq.${userId}` },
        body: { rate_per_install: parseFloat(rate) || 0 },
      });
      if (error) return json({ error: error.message }, 500);
      return json({ success: true });
    }

    if (method === "POST" && pathname.startsWith("/api/admin/pay/")) {
      const userId = pathname.split("/").pop();
      const { amount_paid, note } = await readBody(request);

      const { error } = await db.query("users", {
        method: "PATCH",
        params: { id: `eq.${userId}` },
        body: { total_installs: 0 },
      });
      if (error) return json({ error: error.message }, 500);

      await db.query("payout_logs", {
        method: "POST",
        prefer: "return=representation",
        body: [
          {
            user_id: parseInt(userId, 10),
            amount: parseFloat(amount_paid) || 0,
            note: note || "Payout Processed",
          },
        ],
      });

      return json({ success: true, message: "Payment recorded and balance updated" });
    }

    if (method === "POST" && pathname.startsWith("/api/admin/deduct/")) {
      const userId = pathname.split("/").pop();
      const body = await readBody(request);
      const numAmount = parseFloat(body.amount_deducted || body.amount || body.deduction) || 0;
      if (numAmount <= 0) return json({ error: "Invalid deduction amount" }, 400);

      const { data: links } = await db.query("links", {
        params: { select: "*", user_id: `eq.${userId}` },
      });
      const { data: allDailyStats } = await db.query("daily_stats", {
        params: { select: "*", user_id: `eq.${userId}` },
      });

      let totalEarnings = 0;
      const linkRateMap = {};
      (links || []).forEach((l) => {
        linkRateMap[l.id] = Number(l.rate_per_install || 0);
      });
      (allDailyStats || []).forEach((d) => {
        totalEarnings += (d.installs || 0) * (linkRateMap[d.link_id] || 0);
      });

      const { data: userLogs } = await db.query("payout_logs", {
        params: { select: "amount", user_id: `eq.${userId}` },
      });
      const totalPaid = (userLogs || []).reduce((acc, l) => acc + Math.abs(Number(l.amount) || 0), 0);
      const availableBalance = Math.max(0, totalEarnings - totalPaid);

      if (numAmount > availableBalance) {
        return json(
          {
            error: `Cannot deduct ₹${numAmount}. User only has available balance of ₹${availableBalance.toFixed(2)}!`,
          },
          400
        );
      }

      const { error: logErr } = await db.query("payout_logs", {
        method: "POST",
        body: [
          {
            user_id: parseInt(userId, 10),
            amount: -Math.abs(numAmount),
            note: body.note ? `Deduction: ${body.note}` : "Amount Deducted",
          },
        ],
      });
      if (logErr) return json({ error: logErr.message }, 500);

      return json({ success: true, message: "Amount successfully deducted and logged!" });
    }

    if (method === "GET" && pathname === "/api/admin/payout-logs") {
      const { data: logs, error } = await db.query("payout_logs", {
        params: { select: "*", order: "created_at.desc" },
      });
      if (error) return json([]);
      return json(logs || []);
    }

    if (method === "POST" && pathname === "/api/admin/set-link-rate") {
      const { link_id, rate } = await readBody(request);
      const { error } = await db.query("links", {
        method: "PATCH",
        params: { id: `eq.${link_id}` },
        body: { rate_per_install: parseFloat(rate) || 0 },
      });
      if (error) return json({ error: error.message }, 500);
      return json({ success: true, message: "Link rate updated successfully" });
    }

    if (method === "POST" && pathname === "/api/admin/create-user") {
      const { username, password } = await readBody(request);
      const { data, error } = await db.query("users", {
        method: "POST",
        body: [{ username, password, role: "user", total_installs: 0, rate_per_install: 0 }],
      });
      if (error) return json({ error: error.message }, 500);
      return json({ success: true, data });
    }

    if (method === "POST" && pathname === "/api/admin/assign-links") {
      const { user_id, items } = await readBody(request);
      if (!user_id || !Array.isArray(items)) {
        return json({ error: "Invalid data format received" }, 400);
      }
      for (const item of items) {
        const shortCode = Math.random().toString(36).substring(2, 8);
        await db.query("links", {
          method: "POST",
          body: [
            {
              user_id: parseInt(user_id, 10),
              link_name: item.name || "Direct Link",
              target_url: (item.url || "").trim(),
              short_code: shortCode,
              clicks: 0,
              installs: 0,
              rate_per_install: parseFloat(item.rate) || 0,
            },
          ],
        });
      }
      return json({ success: true });
    }

    if (method === "GET" && pathname === "/api/admin/all-links") {
      const { data: links, error: linkError } = await db.query("links", {
        params: { select: "*", order: "created_at.desc" },
      });
      if (linkError) return json({ error: linkError.message }, 500);

      const { data: users } = await db.query("users", { params: { select: "id,username" } });
      const userMap = {};
      (users || []).forEach((u) => {
        userMap[u.id] = u.username;
      });

      const { data: allDailyStats } = await db.query("daily_stats", {
        params: { select: "link_id,stat_date,clicks,installs" },
      });

      const totalsMap = {};
      const fullDailyStatsMap = {};
      const todayStr = getTodayIST();
      const dailyMap = {};

      (allDailyStats || []).forEach((d) => {
        if (!totalsMap[d.link_id]) totalsMap[d.link_id] = { clicks: 0, installs: 0 };
        totalsMap[d.link_id].clicks += d.clicks || 0;
        totalsMap[d.link_id].installs += d.installs || 0;

        if (!fullDailyStatsMap[d.link_id]) fullDailyStatsMap[d.link_id] = [];
        fullDailyStatsMap[d.link_id].push(d);

        if (d.stat_date === todayStr) {
          dailyMap[d.link_id] = { clicks: d.clicks || 0, installs: d.installs || 0 };
        }
      });

      const enriched = (links || []).map((link) => ({
        ...link,
        clicks: totalsMap[link.id] ? totalsMap[link.id].clicks : link.clicks || 0,
        installs: totalsMap[link.id] ? totalsMap[link.id].installs : link.installs || 0,
        username: userMap[link.user_id] || "Unassigned",
        today_clicks: dailyMap[link.id] ? dailyMap[link.id].clicks : 0,
        today_installs: dailyMap[link.id] ? dailyMap[link.id].installs : 0,
        daily_stats: fullDailyStatsMap[link.id] || [],
      }));

      return json(enriched);
    }

    if (method === "POST" && pathname === "/api/admin/adjust-stats") {
      const { link_id, clicks, installs } = await readBody(request);
      const { error } = await db.query("links", {
        method: "PATCH",
        params: { id: `eq.${link_id}` },
        body: { clicks: parseInt(clicks, 10), installs: parseInt(installs, 10) },
      });
      if (error) return json({ error: error.message }, 500);
      return json({ success: true });
    }

    if (method === "POST" && pathname === "/api/admin/delete-link") {
      const { link_id } = await readBody(request);
      const { error } = await db.query("links", {
        method: "DELETE",
        params: { id: `eq.${link_id}` },
      });
      if (error) return json({ error: error.message }, 500);
      return json({ success: true });
    }

    if (method === "POST" && pathname === "/api/admin/edit-daily-stats") {
      const { link_id, user_id, stat_date, clicks, installs } = await readBody(request);
      if (!link_id || !stat_date) {
        return json({ error: "Link ID and Stat Date are required" }, 400);
      }

      const newClicks = parseInt(clicks, 10) || 0;
      const newInstalls = parseInt(installs, 10) || 0;

      const { data: existing } = await db.query("daily_stats", {
        params: { select: "id", link_id: `eq.${link_id}`, stat_date: `eq.${stat_date}`, limit: 1 },
      });

      if (existing && existing[0]) {
        await db.query("daily_stats", {
          method: "PATCH",
          params: { id: `eq.${existing[0].id}` },
          body: { clicks: newClicks, installs: newInstalls },
        });
      } else {
        await db.query("daily_stats", {
          method: "POST",
          body: [
            {
              link_id: parseInt(link_id, 10),
              user_id: parseInt(user_id, 10),
              stat_date,
              clicks: newClicks,
              installs: newInstalls,
            },
          ],
        });
      }

      const { data: allStats } = await db.query("daily_stats", {
        params: { select: "clicks,installs", link_id: `eq.${link_id}` },
      });

      if (allStats) {
        let totalLinkClicks = 0;
        let totalLinkInstalls = 0;
        allStats.forEach((s) => {
          totalLinkClicks += s.clicks || 0;
          totalLinkInstalls += s.installs || 0;
        });

        await db.query("links", {
          method: "PATCH",
          params: { id: `eq.${link_id}` },
          body: { clicks: totalLinkClicks, installs: totalLinkInstalls },
        });
      }

      return json({ success: true, message: "Daily stats updated successfully!" });
    }

    // --- STATIC ASSETS FALLBACK ---
    return env.ASSETS.fetch(request);
  },
};
