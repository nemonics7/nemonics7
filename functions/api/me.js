import { getSessionUser } from '../_lib/auth.js';
import { sbSelect } from '../_lib/supabase.js';

export async function onRequestGet({ request, env }) {
  const sessionUser = await getSessionUser(request, env.SESSION_SECRET);
  if (!sessionUser) return Response.json({ error: 'Unauthorized' }, { status: 401 });

  try {
    const rows = await sbSelect(env, 'users', `id=eq.${sessionUser.id}&limit=1`);
    return Response.json(rows[0] || sessionUser);
  } catch {
    return Response.json(sessionUser);
  }
}
