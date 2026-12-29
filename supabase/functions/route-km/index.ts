// Driving distance from the QAVERA shop to a customer's Google Maps pin.
// Called by the admin page (New order → "Location") with the staff member's
// login; only admins can use it.
//
//   POST { "link": "https://maps.app.goo.gl/…" }   (or "25.2854, 51.5310")
//   ->   { "km": 14.2, "minutes": 19, "lat": 25.28, "lng": 51.53 }
//
// Secret (Supabase → Edge Functions → Secrets):
//   GOOGLE_MAPS_API_KEY  a Google Cloud key with the "Routes API" turned on
// Optional secret:
//   SHOP_LOCATION        the shop as "lat,lng" (default: read from the shop's
//                        Google Maps link below)
// SUPABASE_URL and SUPABASE_ANON_KEY are provided by Supabase.

const SHOP_LINK = "https://maps.app.goo.gl/232khX7N1295W4LY9";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

type Point = { lat: number; lng: number };
type Place = Point | { address: string };

const inQatar = (p: Point) => p.lat > 24 && p.lat < 26.5 && p.lng > 50 && p.lng < 52;

function decodeAll(text: string): string {
  let out = text;
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(out.replace(/\+/g, " "));
      if (next === out) break;
      out = next;
    } catch { break; }
  }
  return out;
}

// Finds a pin in a Google Maps link (or in a Google Maps page).
function findPoint(raw: string): Point | null {
  const text = decodeAll(raw);
  const num = "(-?\\d{1,3}\\.\\d+)";
  const patterns = [
    new RegExp(`!3d${num}!4d${num}`),                                                    // the place's own pin
    new RegExp(`[?&](?:q|query|ll|daddr|destination|center|sll)=(?:loc:)?\\s*${num}\\s*,\\s*\\+?${num}`),
    new RegExp(`/(?:search|place|dir/[^/]*)/\\s*${num}\\s*,\\s*\\+?${num}`),
    new RegExp(`^\\s*${num}\\s*,\\s*${num}\\s*$`),                                         // typed "25.28, 51.53"
    new RegExp(`@${num},${num}`),                                                        // where the map was looking
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) {
      const p = { lat: Number(m[1]), lng: Number(m[2]) };
      if (Number.isFinite(p.lat) && Number.isFinite(p.lng)) return p;
    }
  }
  // Dropped pins written like 25°19'37.8"N 51°31'12.3"E
  const dms = text.match(/(\d{1,2})°\s*(\d{1,2})['′]\s*([\d.]+)["″]?\s*([NS])[\s,+]*(\d{1,3})°\s*(\d{1,2})['′]\s*([\d.]+)["″]?\s*([EW])/i);
  if (dms) {
    const deg = (d: string, m: string, s: string, h: string) =>
      (Number(d) + Number(m) / 60 + Number(s) / 3600) * (/[SW]/i.test(h) ? -1 : 1);
    return { lat: deg(dms[1], dms[2], dms[3], dms[4]), lng: deg(dms[5], dms[6], dms[7], dms[8]) };
  }
  // Google Maps page: the map's centre in its preview image, or its start-up data [zoom, lng, lat]
  const page = text.match(/\[\[\[\d+(?:\.\d+)?,\s*(5[01]\.\d+),\s*(2[456]\.\d+)\]/);
  if (page) return { lat: Number(page[2]), lng: Number(page[1]) };
  return null;
}

// "?q=Villaggio Mall" style links: the place's name, for Google to find.
function findAddress(raw: string): string | null {
  const text = decodeAll(raw);
  const q = text.match(/[?&](?:q|query|daddr|destination)=([^&]+)/);
  if (q && q[1].trim()) return q[1].trim();
  const place = text.match(/\/maps\/place\/([^/@?]+)/);
  if (place && place[1].trim()) return place[1].trim();
  return null;
}

// Google's pages escape links inside scripts: \u003d, \u0026, \/ and &amp;
const unescapePage = (t: string) => t
  .replace(/\\x([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
  .replace(/\\u003d/gi, "=").replace(/\\u0026/gi, "&").replace(/\\u002f/gi, "/").replace(/\\\//g, "/").replace(/&amp;/g, "&");

// A Google Maps link written inside a page (meta refresh, script redirect, canonical link).
function linkInPage(page: string, current: string): string | null {
  const meta = page.match(/http-equiv=["']?refresh["']?[^>]*content=["'][^"']*url=([^"'>]+)/i);
  if (meta) return meta[1].trim();
  const re = /https?:\/\/(?:www\.)?(?:google\.[a-z.]+\/maps[^"'\s<>\\]*|maps\.google\.[a-z.]+\/[^"'\s<>\\]*)/gi;
  for (const m of page.matchAll(re)) {
    const link = m[0];
    if (link !== current && (findPoint(link) || findAddress(link) || /\/maps\/(?:place|search|dir)\//.test(link) || /[?&]q=/.test(link))) return link;
  }
  return null;
}

// Follows short links (maps.app.goo.gl, goo.gl/maps) until a pin shows up.
// trail: the pages visited, written to the function's Logs to see what Google answered.
async function resolvePlace(input: string, trail: string[] = []): Promise<Place | null> {
  const direct = findPoint(input);
  if (direct) return direct;
  if (!/^https?:\/\//i.test(input.trim())) return input.trim().length > 3 ? { address: input.trim() } : null;

  let url = input.trim();
  let lastAddress: string | null = findAddress(url);
  const seen = new Set<string>();
  for (let hop = 0; hop < 10 && !seen.has(url); hop++) {
    seen.add(url);
    // Short links answer a plain client with a redirect to the map, but a browser with a page.
    const short = /^https?:\/\/(?:maps\.app\.goo\.gl|goo\.gl)\//i.test(url);
    const res = await fetch(url, {
      redirect: "manual",
      headers: {
        "User-Agent": short && hop < 2 ? "curl/8.5.0"
          : "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
        "Accept-Language": "en",
        // Skip Google's cookie-consent page (shown to servers in Europe).
        "Cookie": "CONSENT=YES+cb.20210720-07-p0.en+FX+410; SOCS=CAESEwgDEgk0ODE3Nzk3MjQaAmVuIAEaBgiA_LyaBg",
      },
    });
    const location = res.headers.get("location");
    trail.push(`${res.status} ${url.slice(0, 160)}`);
    if (location && res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      url = new URL(location, url).toString();
      const p = findPoint(url);
      if (p) { trail.push(`pin in ${url.slice(0, 160)}`); return p; }
      lastAddress = findAddress(url) || lastAddress;
      continue;
    }
    const body = res.ok ? unescapePage((await res.text()).slice(0, 600000)) : "";
    if (!res.ok) await res.body?.cancel();
    const p = findPoint(url) || findPoint(body);
    if (p) { trail.push("pin in page"); return p; }
    const next = body && linkInPage(body, url);
    if (next) {
      const q = findPoint(next);
      if (q) { trail.push(`pin in page link ${next.slice(0, 160)}`); return q; }
      lastAddress = findAddress(next) || lastAddress;
      url = new URL(next, url).toString();
      continue;
    }
    // A short link's page with nothing usable: ask again as a browser once.
    if (short && hop < 2) { seen.delete(url); hop = 1; trail.push("page instead of a redirect; asking again"); continue; }
    const links = [...body.matchAll(/https?:\/\/[^"'\s<>\\)]+/g)].map(m => m[0]).filter(l => !/gstatic|googleapis|w3\.org|schema\.org/.test(l));
    trail.push(`no pin; links in page: ${[...new Set(links)].slice(0, 12).join(" | ") || "none"}`);
    trail.push(`page starts: ${body.replace(/\s+/g, " ").slice(0, 300)}`);
    break;
  }
  return lastAddress ? { address: lastAddress } : null;
}

let shopCache: Point | null = null;
async function shopPoint(): Promise<Point> {
  if (shopCache) return shopCache;
  const fixed = Deno.env.get("SHOP_LOCATION");
  const p = fixed ? findPoint(fixed) : (await resolvePlace(SHOP_LINK).then(r => (r && "lat" in r ? r : null)));
  if (!p) throw new Error("Could not read the shop's location. Add the secret SHOP_LOCATION as \"lat,lng\".");
  shopCache = p;
  return p;
}

const waypoint = (p: Place) => "lat" in p
  ? { location: { latLng: { latitude: p.lat, longitude: p.lng } } }
  : { address: `${p.address}, Qatar` };

async function isAdmin(req: Request): Promise<boolean> {
  const auth = req.headers.get("Authorization") || "";
  const url = Deno.env.get("SUPABASE_URL");
  const anon = Deno.env.get("SUPABASE_ANON_KEY");
  if (!auth || !url || !anon) return false;
  const res = await fetch(`${url}/rest/v1/rpc/is_admin`, {
    method: "POST",
    headers: { Authorization: auth, apikey: anon, "Content-Type": "application/json" },
    body: "{}",
  });
  return res.ok && (await res.json()) === true;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply({ error: "Use POST" }, 405);

  try {
    if (!(await isAdmin(req))) return reply({ error: "Only QAVERA staff can do this" }, 403);
    const key = Deno.env.get("GOOGLE_MAPS_API_KEY");
    if (!key) return reply({ error: "Add the secret GOOGLE_MAPS_API_KEY in Supabase first." }, 500);

    const { link } = await req.json().catch(() => ({ link: "" }));
    const input = String(link || "").trim().slice(0, 2000);
    if (!input) return reply({ error: "Paste the Google Maps link first." }, 400);

    const trail: string[] = [];
    const place = await resolvePlace(input, trail);
    console.log("route-km link:", input, "\n" + trail.join("\n"), "\n->", JSON.stringify(place));
    if (!place) return reply({ error: "No location found in this link. Ask the customer to share their location on WhatsApp or send a Google Maps pin." }, 422);
    if ("lat" in place && !inQatar(place)) return reply({ error: "This pin is not in Qatar. Check the link." }, 422);

    const shop = await shopPoint();
    const res = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": key,
        "X-Goog-FieldMask": "routes.distanceMeters,routes.duration",
      },
      body: JSON.stringify({
        origin: waypoint(shop),
        destination: waypoint(place),
        travelMode: "DRIVE",
        routingPreference: "TRAFFIC_UNAWARE",
        units: "METRIC",
        regionCode: "QA",
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data?.error?.message || `Google error ${res.status}`;
      return reply({ error: /API key|not authorized|has not been used|disabled|billing/i.test(msg)
        ? `Google refused the key: ${msg}` : msg }, 502);
    }
    const route = data?.routes?.[0];
    if (!route?.distanceMeters) return reply({ error: "Google found no driving route to this location." }, 422);

    const km = Math.round(route.distanceMeters / 100) / 10;
    const minutes = Math.round(parseInt(String(route.duration || "0"), 10) / 60);
    return reply({
      km,
      minutes,
      ...("lat" in place ? { by: "pin", lat: place.lat, lng: place.lng } : { by: "name", address: place.address }),
    });
  } catch (err) {
    console.error("route-km:", err);
    return reply({ error: (err as Error).message || "Something went wrong" }, 500);
  }
});
