import { sbSelect, sbInsert, sbPatch, getTodayIST } from '../_lib/supabase.js';

export async function onRequestGet({ params, request, env }) {
  const shortCode = params.code;
  const ip = request.headers.get('CF-Connecting-IP') || request.headers.get('x-forwarded-for') || 'unknown';
  const todayStr = getTodayIST();

  try {
    const rows = await sbSelect(env, 'links', `short_code=eq.${encodeURIComponent(shortCode)}&limit=1`);
    const link = rows?.[0];
    if (!link?.target_url) return new Response('Link not found or expired.', { status: 404 });

    const existingClick = await sbSelect(
      env,
      'link_clicks',
      `link_id=eq.${link.id}&ip_address=eq.${encodeURIComponent(ip)}&created_at=gte.${todayStr}T00:00:00&limit=1`
    );

    if (!existingClick?.length) {
      await sbInsert(env, 'link_clicks', [{ link_id: link.id, ip_address: ip }]);
      await sbPatch(env, 'links', `id=eq.${link.id}`, { clicks: (link.clicks || 0) + 1 });

      const daily = await sbSelect(env, 'daily_stats', `link_id=eq.${link.id}&stat_date=eq.${todayStr}&limit=1`);
      if (daily?.length) {
        await sbPatch(env, 'daily_stats', `id=eq.${daily[0].id}`, { clicks: (daily[0].clicks || 0) + 1 });
      } else {
        await sbInsert(env, 'daily_stats', [{
          link_id: link.id,
          user_id: link.user_id,
          clicks: 1,
          installs: 0,
          stat_date: todayStr
        }]);
      }
    }

    return Response.redirect(link.target_url.trim(), 302);
  } catch {
    return new Response('Server Error', { status: 500 });
  }
}
