const CORS = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET, OPTIONS',
	'Access-Control-Allow-Headers': 'Content-Type',
	'Cache-Control': 'no-cache, max-age=0',
	'Content-Type': 'application/json; charset=utf-8',
};

const MENORCA_REGION = 'ESIBA07000003';
const METEOCLIMATIC_RSS = `https://www.meteoclimatic.net/feed/rss/${MENORCA_REGION}`;

let mcCache = null;
let mcCacheTime = 0;
const MC_CACHE_TTL = 120000; // 2 minutes

export default {
	async fetch(request, env) {
		if (request.method === 'OPTIONS') {
			return new Response(null, { headers: CORS });
		}

		const url = new URL(request.url);
		const path = url.pathname;

		try {
			if (path === '/meteoclimatic') {
				return await handleMeteoclimatic();
			}
			if (path === '/aemet') {
				return await handleAemet(env);
			}
			if (path === '/aemet/forecast') {
				const municipio = url.searchParams.get('id') || '07032';
				return await handleAemetForecast(env, municipio);
			}
			return json({ status: 'ok', service: 'menorca-meteo-api', endpoints: ['/meteoclimatic', '/aemet', '/aemet/forecast?id=07032'] });
		} catch (err) {
			return json({ error: err.message }, 500);
		}
	}
};

function json(data, status = 200) {
	return new Response(JSON.stringify(data), { status, headers: CORS });
}

// ============================================================
// METEOCLIMATIC - Parse regional RSS for all Menorca stations
// ============================================================

function parseMeteoclimaticData(text) {
	const stations = [];
	const itemRegex = /<item>([\s\S]*?)<\/item>/g;
	let match;

	while ((match = itemRegex.exec(text)) !== null) {
		const item = match[1];

		const dataMatch = item.match(/\[\[<([A-Z0-9]+);(.+?)>\]\]/);
		if (!dataMatch) continue;

		const stationId = dataMatch[1];
		const rawData = dataMatch[2];

		const latMatch = item.match(/<geo:lat>([\d.]+)<\/geo:lat>/);
		const lonMatch = item.match(/<geo:long>([\d.-]+)<\/geo:long>/);

		// Format: (temp,max,min,icon);(hum,max,min);(press,max,min);(wind,gust,dir);(precip);Name
		const parts = rawData.split(';');

		const parseNum = (s) => {
			if (!s) return null;
			return parseFloat(s.replace(',', '.').replace(/[()]/g, ''));
		};

		// Extract groups - format: (val;val;val)
		const groupRegex = /\(([^)]+)\)/g;
		const groups = [];
		let g;
		while ((g = groupRegex.exec(rawData)) !== null) {
			groups.push(g[1].split(';').map(v => v.trim()));
		}

		if (groups.length < 5) continue;

		// Name is the last part after the last closing paren
		const nameMatch = rawData.match(/\);([^)]+)$/);
		const name = nameMatch ? nameMatch[1].trim() : stationId;

		const temp = groups[0];
		const hum = groups[1];
		const press = groups[2];
		const wind = groups[3];
		const precip = groups[4];

		stations.push({
			id: stationId,
			name: name,
			lat: latMatch ? parseFloat(latMatch[1]) : null,
			lon: lonMatch ? parseFloat(lonMatch[1]) : null,
			temperature: {
				current: parseNum(temp[0]),
				max: parseNum(temp[1]),
				min: parseNum(temp[2]),
			},
			humidity: {
				current: parseNum(hum[0]),
				max: parseNum(hum[1]),
				min: parseNum(hum[2]),
			},
			pressure: {
				current: parseNum(press[0]),
				max: parseNum(press[1]),
				min: parseNum(press[2]),
			},
			wind: {
				speed_kmh: parseNum(wind[0]),
				speed_kn: Math.round(parseNum(wind[0]) * 0.539957 * 10) / 10,
				gust_kmh: parseNum(wind[1]),
				gust_kn: Math.round(parseNum(wind[1]) * 0.539957 * 10) / 10,
				direction: parseNum(wind[2]),
			},
			precipitation_mm: parseNum(precip[0]),
			source: 'meteoclimatic',
		});
	}
	return stations;
}

async function handleMeteoclimatic() {
	const now = Date.now();
	if (mcCache && (now - mcCacheTime) < MC_CACHE_TTL) {
		return json({ stations: mcCache, cached: true, timestamp: new Date(mcCacheTime).toISOString() });
	}

	const resp = await fetch(METEOCLIMATIC_RSS, {
		headers: { 'User-Agent': 'MenorcaMeteoApp/1.0' },
	});

	if (!resp.ok) {
		return json({ error: `Meteoclimatic returned ${resp.status}` }, 502);
	}

	const text = await resp.text();
	const stations = parseMeteoclimaticData(text);

	mcCache = stations;
	mcCacheTime = now;

	return json({ stations, cached: false, timestamp: new Date().toISOString() });
}

// ============================================================
// AEMET - Proxy observation data (needs AEMET_API_KEY env var)
// ============================================================

async function handleAemet(env) {
	const apiKey = env.AEMET_API_KEY;
	if (!apiKey) {
		return json({
			error: 'AEMET_API_KEY not configured',
			help: 'Register at https://opendata.aemet.es/centrodedescargas/altaUsuario and set the key with: wrangler secret put AEMET_API_KEY'
		}, 501);
	}

	const resp = await fetch(
		`https://opendata.aemet.es/opendata/api/observacion/convencional/todas/?api_key=${apiKey}`
	);
	const meta = await resp.json();

	if (!meta.datos) {
		return json({ error: 'AEMET returned no data URL', raw: meta }, 502);
	}

	const dataResp = await fetch(meta.datos);
	const allStations = await dataResp.json();

	const menorcaIds = ['B893', 'B825B', 'B801', 'B806'];
	const menorca = allStations.filter(s => menorcaIds.includes(s.idema));

	return json({
		stations: menorca.map(s => ({
			id: s.idema,
			name: s.ubi,
			lat: s.lat ? parseFloat(s.lat.replace(',', '.')) : null,
			lon: s.lon ? parseFloat(s.lon.replace(',', '.')) : null,
			temperature: s.ta != null ? parseFloat(s.ta) : null,
			humidity: s.hr != null ? parseFloat(s.hr) : null,
			pressure: s.pres != null ? parseFloat(s.pres) : null,
			wind_speed_kmh: s.vv != null ? parseFloat(s.vv) : null,
			wind_speed_kn: s.vv != null ? Math.round(parseFloat(s.vv) * 0.539957 * 10) / 10 : null,
			wind_direction: s.dv != null ? parseFloat(s.dv) : null,
			wind_gust_kmh: s.vmax != null ? parseFloat(s.vmax) : null,
			wind_gust_kn: s.vmax != null ? Math.round(parseFloat(s.vmax) * 0.539957 * 10) / 10 : null,
			timestamp: s.fint,
			source: 'aemet',
		})),
		timestamp: new Date().toISOString(),
	});
}

async function handleAemetForecast(env, municipio) {
	const apiKey = env.AEMET_API_KEY;
	if (!apiKey) {
		return json({ error: 'AEMET_API_KEY not configured' }, 501);
	}

	const resp = await fetch(
		`https://opendata.aemet.es/opendata/api/prediccion/especifica/municipio/horaria/${municipio}/?api_key=${apiKey}`
	);
	const meta = await resp.json();

	if (!meta.datos) {
		return json({ error: 'AEMET returned no data URL', raw: meta }, 502);
	}

	const dataResp = await fetch(meta.datos);
	const forecast = await dataResp.json();

	return json({ forecast, municipio, timestamp: new Date().toISOString() });
}
