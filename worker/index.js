// Cloudflare Worker: holds every secret (Google, Groq) so none ship in the app.
// Secrets:   GOOGLE_KEY, GROQ_KEY, APP_TOKEN (optional)   -> set with `wrangler secret put`
// Variables: GROQ_MODEL, SAFE_DEG, UNSAFE_DEG             -> see wrangler.toml

const NEEDS = {
  wheelchair: 'a wheelchair user, who needs step-free, smooth, wide paths with ramps or dropped curbs',
  walker: 'a person using a walker or cane, who needs even surfaces, no stairs or steep slopes, and no obstacles',
  lowvision: 'a person with low vision, who needs clear, predictable paths without obstacles, open holes, or unprotected hazards',
};

// Best-effort per-IP limit (each Worker instance keeps its own counter).
const PER_MINUTE = 40;
const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 60000);
  if (recent.length >= PER_MINUTE) { hits.set(ip, recent); return true; }
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return false;
}

const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...headers } });

function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const toRad = (d) => (d * Math.PI) / 180;
function haversine(a, b) {
  const R = 6371000;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// ---------- slope (Google Elevation API) ----------
// 10 = flat or within SAFE_DEG, falls to 1 just under UNSAFE_DEG, 0 = unsafe (discard).
function slopeScore(absDeg, safe, unsafe) {
  if (absDeg <= safe) return 10;
  if (absDeg >= unsafe) return 0;
  return Math.max(1, Math.round(10 - (9 * (absDeg - safe)) / (unsafe - safe)));
}

async function analyseSlope(polyline, distM, env) {
  const safe = Number(env.SAFE_DEG) || 5;
  const unsafe = Number(env.UNSAFE_DEG) || 10;
  // One elevation sample about every 25 m (the API allows 512 per request).
  const n = Math.min(512, Math.max(3, Math.ceil(distM / 25) + 1));
  const url = 'https://maps.googleapis.com/maps/api/elevation/json' +
    `?path=enc:${encodeURIComponent(polyline)}&samples=${n}&key=${env.GOOGLE_KEY}`;
  const data = await (await fetch(url)).json();
  if (data.status !== 'OK') throw new Error(`Elevation: ${data.status}`);

  const pts = data.results.map((r) => ({ lat: r.location.lat, lng: r.location.lng, el: r.elevation }));
  // 3-point smoothing so one noisy elevation reading does not look like a cliff.
  const el = pts.map((_, i) => {
    const a = Math.max(0, i - 1), b = Math.min(pts.length - 1, i + 1);
    let sum = 0;
    for (let k = a; k <= b; k++) sum += pts[k].el;
    return sum / (b - a + 1);
  });

  const segments = [];
  let maxDeg = 0, worst = 10;
  for (let i = 1; i < pts.length; i++) {
    const len = haversine(pts[i - 1], pts[i]);
    if (len < 1) continue;
    const deg = (Math.atan2(el[i] - el[i - 1], len) * 180) / Math.PI; // + uphill, - downhill
    const score = slopeScore(Math.abs(deg), safe, unsafe);
    maxDeg = Math.max(maxDeg, Math.abs(deg));
    worst = Math.min(worst, score);
    if (score < 10)
      segments.push({ lat: pts[i - 1].lat, lng: pts[i - 1].lng, length: Math.round(len), deg: Math.round(deg * 10) / 10, score });
  }
  return { discard: worst === 0, maxDeg: Math.round(maxDeg * 10) / 10, worst, segments };
}

// ---------- /route ----------
async function route(body, env) {
  const { origin, destination } = body;
  if (typeof origin !== 'string' || typeof destination !== 'string' || origin.length > 200 || destination.length > 200)
    return json({ error: 'Invalid start or destination.' }, 400);
  // Routes API (the replacement for the old Directions API).
  const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'X-Goog-Api-Key': env.GOOGLE_KEY,
      'X-Goog-FieldMask': 'routes.duration,routes.distanceMeters,routes.description,routes.polyline.encodedPolyline',
    },
    body: JSON.stringify({
      origin: { address: origin },
      destination: { address: destination },
      travelMode: 'WALK',
      computeAlternativeRoutes: true,
      units: 'METRIC',
    }),
  });
  const data = await res.json();
  if (!res.ok) return json({ error: data.error?.message || `Routes: ${res.status}` }, 400);
  if (!data.routes?.length) return json({ error: 'No walking route found.' }, 400);

  const routes = await Promise.all(data.routes.map(async (r) => {
    const polyline = r.polyline.encodedPolyline;
    const distM = r.distanceMeters || 0;
    let slope;
    try { slope = await analyseSlope(polyline, distM, env); }
    catch (e) { slope = { discard: false, maxDeg: 0, worst: 10, segments: [], error: e.message }; }
    return {
      summary: r.description || 'Route',
      baseSec: parseInt(r.duration, 10) || 0,   // duration comes back like "812s"
      distanceText: distM >= 1000 ? `${(distM / 1000).toFixed(1)} km` : `${distM} m`,
      polyline,
      slope,
    };
  }));
  return json({ routes });
}

// ---------- /review (Street View + Groq vision, score 1-10) ----------
async function review(body, env) {
  const { lat, lng, heading, length, need } = body;
  const ok = [lat, lng, heading, length].every((n) => typeof n === 'number' && isFinite(n));
  if (!ok || Math.abs(lat) > 90 || Math.abs(lng) > 180 || length <= 0 || length > 500 || !NEEDS[need])
    return json({ error: 'Invalid request.' }, 400);

  const loc = `${lat},${lng}`;
  const meta = await (await fetch(
    `https://maps.googleapis.com/maps/api/streetview/metadata?location=${loc}&radius=30&source=outdoor&key=${env.GOOGLE_KEY}`
  )).json();
  if (meta.status !== 'OK')
    return json({ status: 'nocoverage', score: 10, reason: 'No Street View here, not reviewed.' });

  const img = await fetch(
    `https://maps.googleapis.com/maps/api/streetview?size=640x640&location=${loc}&heading=${Math.round(heading)}` +
    `&fov=90&pitch=-10&radius=30&source=outdoor&key=${env.GOOGLE_KEY}`
  );
  if (!img.ok) return json({ error: 'Street View image failed.' }, 502);
  const dataUrl = `data:image/jpeg;base64,${toBase64(await img.arrayBuffer())}`;

  const len = Math.round(length);
  const prompt = `This Street View image looks along a walking route. The traveler is ${NEEDS[need]}. ` +
    `Rate how accessible the walking path ahead (about ${len} m) is for this traveler on a scale from 1 to 10. ` +
    `10 = completely safe and comfortable: smooth, wide, step-free, no obstacles. ` +
    `Lower the score for each problem: stairs with no ramp, missing or broken sidewalk, construction, ` +
    `parked cars or objects on the path, very narrow or uneven surfaces, missing curb cuts, or anything else unsafe. ` +
    `1 = impassable. Use whole numbers only. ` +
    `Reply with JSON only: {"score": integer from 1 to 10, "reason": string (one short sentence)}.`;

  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${env.GROQ_KEY}` },
    body: JSON.stringify({
      model: env.GROQ_MODEL,
      max_tokens: 800,
      temperature: 0,
      messages: [{ role: 'user', content: [
        { type: 'image_url', image_url: { url: dataUrl } },
        { type: 'text', text: prompt },
      ] }],
    }),
  });
  if (res.status === 429) return json({ error: 'AI rate limit.' }, 429, { 'retry-after': res.headers.get('retry-after') || '15' });
  const data = await res.json();
  if (!res.ok) return json({ error: data.error?.message || 'AI request failed.' }, 502);
  const text = data.choices?.[0]?.message?.content || '';
  const objs = text.match(/\{[^{}]*\}/g);
  if (!objs) return json({ error: 'Unreadable AI answer.' }, 502);
  let parsed;
  try { parsed = JSON.parse(objs[objs.length - 1]); } catch (e) { return json({ error: 'Unreadable AI answer.' }, 502); }
  const score = Math.round(Number(parsed.score));
  if (!isFinite(score)) return json({ error: 'Unreadable AI answer.' }, 502);
  return json({ status: 'ok', score: Math.max(1, Math.min(10, score)), reason: String(parsed.reason || '').slice(0, 300) });
}

export default {
  async fetch(req, env) {
    if (req.method !== 'POST') return json({ error: 'POST only.' }, 405);
    // Optional shared token: deters casual abuse (it can be extracted from the app, so it is not real security).
    if (env.APP_TOKEN && req.headers.get('x-app-token') !== env.APP_TOKEN)
      return json({ error: 'Unauthorized.' }, 401);
    if (limited(req.headers.get('cf-connecting-ip') || 'unknown'))
      return json({ error: 'Too many requests.' }, 429, { 'retry-after': '30' });
    let body;
    try { body = await req.json(); } catch (e) { return json({ error: 'Bad JSON.' }, 400); }
    const path = new URL(req.url).pathname;
    try {
      if (path === '/route') return await route(body, env);
      if (path === '/review') return await review(body, env);
    } catch (e) { return json({ error: 'Server error.' }, 500); }
    return json({ error: 'Not found.' }, 404);
  },
};