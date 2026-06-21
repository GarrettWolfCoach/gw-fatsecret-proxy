// GW Portal — FatSecret micro-service (the "API proxy server" FatSecret recommends).
//
// WHY THIS EXISTS: FatSecret whitelists API access by source IP. Netlify functions use
// rotating AWS IPs that can't be whitelisted. This tiny service runs on ONE box with a
// FIXED public IP (which you whitelist in the FatSecret console — you get 15 slots), holds
// the OAuth2 credentials, manages the access token, CACHES results to stay under FatSecret's
// rate limit as you scale, and returns foods already shaped for the GW Portal food search.
//
// Zero dependencies — Node 18+ only (native fetch + http). Run: `node server.js`
//
// ENV:
//   FATSECRET_CLIENT_ID      (required)  FatSecret OAuth2 client id
//   FATSECRET_CLIENT_SECRET  (required)  FatSecret OAuth2 client secret
//   PROXY_SHARED_SECRET      (required)  shared secret; callers must send it as ?key= or x-proxy-key
//   PORT                     (optional)  default 8080
//   CACHE_TTL_MS             (optional)  result cache TTL, default 21600000 (6h)
//   DETAIL_FANOUT            (optional)  how many search hits to enrich with full nutrients, default 12

const http = require('http')
const { URL } = require('url')

const CLIENT_ID = process.env.FATSECRET_CLIENT_ID || ''
const CLIENT_SECRET = process.env.FATSECRET_CLIENT_SECRET || ''
const SHARED_SECRET = process.env.PROXY_SHARED_SECRET || ''
const PORT = Number(process.env.PORT) || 8080
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS) || 6 * 60 * 60 * 1000
const DETAIL_FANOUT = Number(process.env.DETAIL_FANOUT) || 12

const TOKEN_URL = 'https://oauth.fatsecret.com/connect/token'
const SEARCH_URL = 'https://platform.fatsecret.com/rest/foods/search/v1'
const DETAIL_URL = 'https://platform.fatsecret.com/rest/food/v4'

// ---------- helpers ----------
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0 }
function asArray(v) { return v ? (Array.isArray(v) ? v : [v]) : [] }

// ---------- OAuth token cache ----------
let tokenCache = { token: '', exp: 0 }
async function getToken() {
  if (!CLIENT_ID || !CLIENT_SECRET) return ''
  const now = Math.floor(Date.now() / 1000)
  if (tokenCache.token && tokenCache.exp - 60 > now) return tokenCache.token
  const basic = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials&scope=basic',
  })
  if (!res.ok) throw new Error(`token ${res.status}`)
  const data = await res.json()
  const token = String(data?.access_token || '')
  if (token) tokenCache = { token, exp: now + (num(data?.expires_in) || 86400) }
  return token
}

// ---------- FatSecret -> GW food shape (mirrors netlify usda-food-search mapFood) ----------
const NUTRIENT_FIELDS = {
  calories: 'calories', carbohydrate: 'carbs', protein: 'protein', fat: 'fat',
  saturated_fat: 'saturatedFat', polyunsaturated_fat: 'polyunsaturatedFat',
  monounsaturated_fat: 'monounsaturatedFat', trans_fat: 'transFat', cholesterol: 'cholesterol',
  sodium: 'sodium', potassium: 'potassium', fiber: 'fiber', sugar: 'sugar',
  added_sugars: 'addedSugar', vitamin_d: 'vitaminD', vitamin_a: 'vitaminA',
  vitamin_c: 'vitaminC', calcium: 'calcium', iron: 'iron',
}

function mapDetail(food) {
  if (!food || !food.food_id) return null
  const servings = asArray(food.servings?.serving)
  if (!servings.length) return null
  const gramServing = servings.find(s => String(s.metric_serving_unit || '').toLowerCase() === 'g' && num(s.metric_serving_amount) > 0)
  const primary = servings[0]
  const base = gramServing || primary
  const grams = num(base.metric_serving_amount)
  const usableGrams = String(base.metric_serving_unit || '').toLowerCase() === 'g' && grams > 0 ? grams : 0
  const scale = usableGrams ? 100 / usableGrams : 1
  const nutrients = {}
  for (const [fsKey, appKey] of Object.entries(NUTRIENT_FIELDS)) {
    const v = num(base[fsKey])
    if (v > 0) nutrients[appKey] = Math.round(v * scale * 1000) / 1000
  }
  if (!(num(nutrients.calories) > 0)) return null
  nutrients.netCarbs = Math.max(0, num(nutrients.carbs) - num(nutrients.fiber))
  const brand = String(food.brand_name || '').trim()
  const name = String(food.food_name || '').trim()
  if (!name) return null
  const household = String(primary.serving_description || '').trim()
  const servingSize = usableGrams || 100
  return {
    fdcId: `fs_${food.food_id}`,
    description: brand ? `${name} · ${brand}` : name,
    brandName: brand,
    dataType: 'FatSecret',
    servingSize,
    servingUnit: 'g',
    householdServing: household,
    servingLabel: household ? `${household} (${Math.round(servingSize)} g)` : '',
    ingredients: '',
    macrosPer100g: nutrients,
    nutrientsPer100g: nutrients,
    source: brand ? `FatSecret · ${brand}` : 'FatSecret',
  }
}

async function fetchDetail(foodId, token) {
  try {
    const res = await fetch(`${DETAIL_URL}?food_id=${encodeURIComponent(foodId)}&format=json`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    })
    if (!res.ok) return null
    const data = await res.json()
    if (data?.error) return null
    return mapDetail(data?.food)
  } catch { return null }
}

async function searchFatSecret(expression, maxResults) {
  const token = await getToken()
  if (!token) return []
  const url = `${SEARCH_URL}?search_expression=${encodeURIComponent(expression)}&format=json&max_results=${maxResults}`
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } })
  if (!res.ok) throw new Error(`search ${res.status}`)
  const data = await res.json()
  if (data?.error) throw new Error(`fatsecret ${data.error.code}: ${data.error.message}`)
  const hits = asArray(data?.foods?.food)
  if (!hits.length) return []
  const ids = hits.slice(0, DETAIL_FANOUT).map(h => h.food_id).filter(Boolean)
  const detailed = await Promise.all(ids.map(id => fetchDetail(id, token)))
  return detailed.filter(Boolean)
}

// ---------- result cache (in-memory, TTL) ----------
const cache = new Map() // key -> { exp, foods }
function cacheGet(key) {
  const hit = cache.get(key)
  if (hit && hit.exp > Date.now()) return hit.foods
  if (hit) cache.delete(key)
  return null
}
function cacheSet(key, foods) {
  cache.set(key, { exp: Date.now() + CACHE_TTL_MS, foods })
  if (cache.size > 5000) cache.delete(cache.keys().next().value) // crude cap
}

// ---------- HTTP server ----------
function send(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
  res.end(payload)
}

const server = http.createServer(async (req, res) => {
  let parsed
  try { parsed = new URL(req.url, `http://localhost:${PORT}`) } catch { return send(res, 400, { error: 'bad url' }) }
  const path = parsed.pathname

  if (path === '/health') return send(res, 200, { ok: true, cacheSize: cache.size, hasCreds: Boolean(CLIENT_ID && CLIENT_SECRET) })

  if (path === '/search') {
    // auth: shared secret so only our Netlify function can use this proxy
    const key = parsed.searchParams.get('key') || req.headers['x-proxy-key'] || ''
    if (!SHARED_SECRET || key !== SHARED_SECRET) return send(res, 401, { error: 'unauthorized' })

    const q = String(parsed.searchParams.get('expression') || '').trim()
    if (q.length < 2) return send(res, 200, { foods: [] })
    const maxResults = Math.min(50, Math.max(1, num(parsed.searchParams.get('max')) || 20))
    const cacheKey = `${q.toLowerCase()}::${maxResults}`

    const cached = cacheGet(cacheKey)
    if (cached) return send(res, 200, { foods: cached, cached: true })

    try {
      const foods = await searchFatSecret(q, maxResults)
      cacheSet(cacheKey, foods)
      return send(res, 200, { foods })
    } catch (e) {
      // Don't cache failures. Surface a hint (IP-not-whitelisted is the common one).
      return send(res, 200, { foods: [], error: String(e?.message || e) })
    }
  }

  return send(res, 404, { error: 'not found' })
})

server.listen(PORT, () => {
  console.log(`[fatsecret-proxy] listening on :${PORT} | creds=${Boolean(CLIENT_ID && CLIENT_SECRET)} | cacheTTL=${CACHE_TTL_MS}ms`)
})
