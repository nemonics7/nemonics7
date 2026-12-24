export function sbHeaders(env) {
  return {
    apikey: env.SUPABASE_ANON_KEY,
    Authorization: `Bearer ${env.SUPABASE_ANON_KEY}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation'
  };
}

export async function sbSelect(env, table, queryString = '') {
  const url = `${env.SUPABASE_URL}/rest/v1/${table}${queryString ? `?${queryString}` : ''}`;
  const res = await fetch(url, { headers: sbHeaders(env) });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.message || `Supabase GET ${table} failed`);
  return data;
}

export async function sbInsert(env, table, payload) {
  const url = `${env.SUPABASE_URL}/rest/v1/${table}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: sbHeaders(env),
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.message || `Supabase POST ${table} failed`);
  return data;
}

export async function sbPatch(env, table, matchQuery, payload) {
  const url = `${env.SUPABASE_URL}/rest/v1/${table}?${matchQuery}`;
  const res = await fetch(url, {
    method: 'PATCH',
    headers: sbHeaders(env),
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.message || `Supabase PATCH ${table} failed`);
  return data;
}

export function getTodayIST() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

export function calculateGradualInstalls(link) {
  if (!link.gradual_end_time || !link.gradual_start_time || !link.target_installs) {
    return link.installs || 0;
  }
  const now = Math.floor(Date.now() / 1000);
  if (now >= link.gradual_end_time) return link.target_installs;

  const totalDuration = link.gradual_end_time - link.gradual_start_time;
  const elapsedTime = now - link.gradual_start_time;
  const startInstalls = link.gradual_start_installs ?? link.installs ?? 0;
  const totalDiff = link.target_installs - startInstalls;

  if (totalDuration <= 0 || totalDiff <= 0) return link.target_installs;
  return Math.min(
    startInstalls + Math.floor((totalDiff * elapsedTime) / totalDuration),
    link.target_installs
  );
}
