import { getSessionUser } from '../../_lib/auth.js';
import { sbSelect, getTodayIST, calculateGradualInstalls } from '../../_lib/supabase.js';

export async function onRequestGet({ request, env }) {
  const sessionUser = await getSessionUser(request, env.SESSION_SECRET);
  if (!sessionUser) return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const url = new URL(request.url);
  const startDate = url.searchParams.get('startDate');
  const endDate = url.searchParams.get('endDate');
  const todayStr = getTodayIST();

  try {
    const links = await sbSelect(env, 'links', `user_id=eq.${sessionUser.id}&order=created_at.desc`);
    const allTimeStats = await sbSelect(env, 'daily_stats', `user_id=eq.${sessionUser.id}`);

    const linkRateMap = {};
    const processedLinks = links.map((l) => {
      linkRateMap[l.id] = Number(l.rate_per_install ?? sessionUser.rate_per_install ?? 0);
      return { ...l, installs: calculateGradualInstalls(l) };
    });

    let allTimeClicks = 0, allTimeInstalls = 0, allTimeGrossEarnings = 0;
    for (const d of allTimeStats) {
      const matched = processedLinks.find((l) => l.id === d.link_id);
      const installs = matched && d.stat_date === todayStr ? matched.installs : (d.installs || 0);
      const rate = linkRateMap[d.link_id] || 0;
      allTimeClicks += d.clicks || 0;
      allTimeInstalls += installs;
      allTimeGrossEarnings += installs * rate;
    }

    let finalLinks = processedLinks;
    let filteredClicks = allTimeClicks;
    let filteredInstalls = allTimeInstalls;
    let filteredEarnings = allTimeGrossEarnings;

    if (startDate && endDate) {
      const filteredStats = await sbSelect(
        env,
        'daily_stats',
        `user_id=eq.${sessionUser.id}&stat_date=gte.${startDate}&stat_date=lte.${endDate}`
      );

      const dailyMap = {};
      filteredClicks = 0;
      filteredInstalls = 0;
      filteredEarnings = 0;

      for (const d of filteredStats) {
        if (!dailyMap[d.link_id]) dailyMap[d.link_id] = { clicks: 0, installs: 0 };
        const matched = processedLinks.find((l) => l.id === d.link_id);
        const installs = matched && d.stat_date === todayStr ? matched.installs : (d.installs || 0);
        const rate = linkRateMap[d.link_id] || 0;

        dailyMap[d.link_id].clicks += d.clicks || 0;
        dailyMap[d.link_id].installs += installs;
        filteredClicks += d.clicks || 0;
        filteredInstalls += installs;
        filteredEarnings += installs * rate;
      }

      finalLinks = links.map((l) => {
        const s = dailyMap[l.id] || { clicks: 0, installs: 0 };
        return { ...l, clicks: s.clicks, installs: s.installs, today_clicks: s.clicks, today_installs: s.installs };
      });
    }

    return Response.json({
      links: finalLinks,
      stats: { totalClicks: filteredClicks, totalInstalls: filteredInstalls, totalEarnings: filteredEarnings },
      payoutStats: { totalClicks: allTimeClicks, totalInstalls: allTimeInstalls, totalEarnings: allTimeGrossEarnings }
    });
  } catch (err) {
    return Response.json({ error: err.message || 'Server error' }, { status: 500 });
  }
}
