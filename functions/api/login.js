import { sbSelect } from '../_lib/supabase.js';
import { createSessionCookie } from '../_lib/auth.js';

export async function onRequestPost({ request, env }) {
  try {
    const { username, password } = await request.json();
    const users = await sbSelect(
      env,
      'users',
      `username=eq.${encodeURIComponent(username)}&password=eq.${encodeURIComponent(password)}&limit=1`
    );

    if (!users || users.length === 0) {
      return Response.json({ error: 'Invalid credentials' }, { status: 401 });
    }

    const cookie = await createSessionCookie(users[0], env.SESSION_SECRET);
    return Response.json(
      { success: true, role: users[0].role },
      { headers: { 'Set-Cookie': cookie } }
    );
  } catch {
    return Response.json({ error: 'Server error' }, { status: 500 });
  }
}
