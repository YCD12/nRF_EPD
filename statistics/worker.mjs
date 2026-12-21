const origin = 'https://ycd12.github.io';
const headers = {
  'Access-Control-Allow-Origin': origin,
  'Access-Control-Allow-Methods': 'POST',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '600',
  'Cache-Control': 'no-store'
};
const profiles = ['full', 'lite', 'tri', 'bw', 'unknown'];
const deviceKey = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
export const beijingDay = ms => new Date(ms + 8 * 3600000).toISOString().slice(0, 10);

function valid(event) {
  if (!event || !['home', 'dfu'].includes(event.page)) return false;
  switch (event.type) {
    case 'read': return true;
    case 'visit': return typeof event.visitor === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(event.visitor);
    case 'connect': return deviceKey(event.device) && profiles.includes(event.profile) &&
      Number.isInteger(event.version) && event.version >= 0 && event.version <= 255;
    case 'transfer': return event.page === 'dfu' && typeof event.success === 'boolean' &&
      (event.device === undefined || deviceKey(event.device));
    default: return false;
  }
}

export async function record(db, event, day) {
  const queries = [];
  const add = (sql, ...args) => {
    const statement = db.prepare(sql);
    queries.push(args.length ? statement.bind(...args) : statement);
  };
  if (event.type === 'visit') {
    add(`INSERT INTO visitors VALUES (?, ?, ?) ON CONFLICT(day, visitor)
         DO UPDATE SET dfu=1 WHERE excluded.dfu=1 AND visitors.dfu=0`,
      day, event.visitor, Number(event.page === 'dfu'));
  } else if (event.type === 'connect') {
    add(`INSERT INTO devices(device,profile,version) VALUES (?, ?, ?) ON CONFLICT(device)
         DO UPDATE SET profile=CASE WHEN excluded.profile='unknown' THEN devices.profile ELSE excluded.profile END,
         version=excluded.version`, event.device, event.profile, event.version);
  } else if (event.type === 'transfer') {
    add('UPDATE transfers SET attempts=attempts+1, successes=successes+? WHERE id=1', Number(event.success));
    if (event.success && event.device) {
      add(`INSERT INTO devices(device,upgraded_day) VALUES (?, ?) ON CONFLICT(device)
           DO UPDATE SET upgraded_day=excluded.upgraded_day`, event.device, day);
    }
  }
  const first = queries.length;
  if (event.page === 'dfu') {
    add(`SELECT (SELECT COUNT(*) FROM visitors WHERE day=? AND dfu=1) today,
         (SELECT COUNT(*) FROM devices WHERE upgraded_day IS NOT NULL) upgraded,
         (SELECT COUNT(*) FROM devices WHERE upgraded_day=?) todayUpgraded`, day, day);
  } else {
    add('SELECT (SELECT COUNT(*) FROM visitors WHERE day=?) today, (SELECT COUNT(*) FROM devices) connected', day);
  }
  if (event.debug === true) {
    add('SELECT profile, COUNT(*) n FROM devices GROUP BY profile');
    add('SELECT version, COUNT(*) n FROM devices WHERE version IS NOT NULL GROUP BY version');
    add('SELECT attempts, successes FROM transfers WHERE id=1');
  }
  const results = await db.batch(queries);
  const counts = results[first].results[0];
  if (event.debug === true) {
    counts.details = {
      profiles: Object.fromEntries(results[first + 1].results.map(row => [row.profile, row.n])),
      versions: Object.fromEntries(results[first + 2].results.map(row => ['0x' + row.version.toString(16).toUpperCase().padStart(2, '0'), row.n])),
      ...results[first + 3].results[0]
    };
  }
  return counts;
}

export default {
  async scheduled(controller, env) {
    await env.DB.prepare('DELETE FROM visitors WHERE day < ?').bind(beijingDay(controller.scheduledTime)).run();
  },
  async fetch(request, env) {
    const reject = status => new Response(null, { status, headers });
    if (request.headers.get('Origin') !== origin || new URL(request.url).pathname !== '/') return reject(403);
    if (request.method === 'OPTIONS') return reject(204);
    if (request.method !== 'POST') return reject(405);
    if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return reject(415);
    if (Number(request.headers.get('Content-Length')) > 1024) return reject(413);
    const { success } = await env.LIMIT.limit({ key: request.headers.get('CF-Connecting-IP') || 'unknown' });
    if (!success) return reject(429);
    // Some clients and proxies omit Content-Length. Bound the actual stream too.
    if (!request.body) return reject(400);
    const bytes = new Uint8Array(1024);
    let size = 0, event;
    try {
      for await (const chunk of request.body) {
        if (size + chunk.byteLength > bytes.length) return reject(413);
        bytes.set(chunk, size);
        size += chunk.byteLength;
      }
      event = JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
    } catch { return reject(400); }
    if (!valid(event)) return reject(400);
    const counts = await record(env.DB, event, beijingDay(Date.now()));
    return Response.json(counts, { headers });
  }
};
