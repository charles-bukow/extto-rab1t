/**
 * ExtTO Cloud Bridge v5.0.0 (Cloudflare Worker)
 * Scraper: ExtTO.org
 * Debrid: Premiumize DirectDL (optional) — falls back to magnet links
 */

const TMDB_API_KEY = "f051e7366c6105ad4f9aafe4733d9dae";
const EXTTO_BASE = "https://extto.org";
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const fileCache = new Map();
const CACHE_TTL = 1800000; // 30 mins

// ============================================
// PREMIUMIZE DIRECTDL
// ============================================
class Premiumize {
    constructor(apiKey) {
        this.apiKey = apiKey.replace('pr=', '');
        this.baseUrl = 'https://www.premiumize.me/api';
        this.batchSize = 99;
    }

    async checkCacheStatuses(hashes) {
        try {
            const results = {};
            const batches = [];
            for (let i = 0; i < hashes.length; i += this.batchSize) {
                batches.push(hashes.slice(i, i + this.batchSize));
            }
            for (let i = 0; i < batches.length; i++) {
                const batch = batches[i];
                const params = new URLSearchParams();
                batch.forEach(h => params.append('items[]', h));
                const data = await this.makeRequest('GET', `/cache/check?${params}`);
                batch.forEach((hash, idx) => {
                    results[hash] = { cached: data.response[idx], service: 'Premiumize' };
                });
                if (i < batches.length - 1) await new Promise(r => setTimeout(r, 500));
            }
            return results;
        } catch (e) {
            console.error('❌ Cache check failed:', e);
            return {};
        }
    }

    async getFileList(magnetLink) {
        const hash = extractInfoHash(magnetLink);
        const cacheKey = `files:${hash}`;
        if (fileCache.has(cacheKey)) {
            const cached = fileCache.get(cacheKey);
            if (Date.now() - cached.timestamp < CACHE_TTL) return cached.data;
            fileCache.delete(cacheKey);
        }
        try {
            const formData = new URLSearchParams();
            formData.append('src', magnetLink);
            formData.append('apikey', this.apiKey);
            const data = await this.makeRequest('POST', '/transfer/directdl', {
                body: formData,
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
            });
            const files = (data.content || []).map(file => ({
                path: file.path,
                size: file.size,
                link: file.link,
                isVideo: /\.(mkv|mp4|avi|mov|wmv|m4v|webm)$/i.test(file.path),
                isSubtitle: /\.(srt|sub|ass|ssa|vtt)$/i.test(file.path),
                extension: file.path.split('.').pop().toLowerCase()
            }));
            fileCache.set(cacheKey, { data: files, timestamp: Date.now() });
            return files;
        } catch (e) {
            console.error('❌ getFileList failed:', e);
            return [];
        }
    }

    async makeRequest(method, path, opts = {}) {
        const retries = 3;
        let lastError;
        for (let i = 0; i < retries; i++) {
            try {
                const url = `${this.baseUrl}${path}`;
                const finalUrl = method === 'GET'
                    ? `${url}${url.includes('?') ? '&' : '?'}apikey=${this.apiKey}`
                    : url;
                const response = await fetch(finalUrl, { ...opts, method });
                const data = await response.json();
                if (data.status === 'error') throw new Error(`API Error: ${data.message}`);
                return data;
            } catch (e) {
                lastError = e;
                if (i < retries - 1) await new Promise(r => setTimeout(r, 2000));
            }
        }
        throw lastError;
    }
}

// ============================================
// SMART FILE SELECTION
// ============================================
class FileSelector {
    static findBestMovieFile(files) {
        const videoFiles = files.filter(f => f.isVideo);
        if (!videoFiles.length) return null;
        const scored = videoFiles.map(f => ({ ...f, score: this.scoreMovieFile(f) }));
        scored.sort((a, b) => b.score - a.score);
        return scored[0];
    }

    static scoreMovieFile(file) {
        const filename = file.path.toLowerCase();
        let score = 100;
        const sizeMB = file.size / (1024 * 1024);
        if (sizeMB > 500)  score += 300;
        if (sizeMB > 1000) score += 200;
        if (sizeMB > 2000) score += 150;
        if (sizeMB > 5000) score += 100;
        const bad = ['sample','trailer','preview','extras','bonus','deleted','behind','making','interview','featurette'];
        if (bad.some(kw => filename.includes(kw))) score -= 800;
        if (file.extension === 'mkv') score += 50;
        if (file.extension === 'mp4') score += 40;
        const depth = file.path.split('/').length;
        if (depth <= 2) score += 100;
        return score;
    }

    static findEpisodeFile(files, season, episode) {
        const videoFiles = files.filter(f => f.isVideo);
        for (const file of videoFiles) {
            const match = file.path.match(/s(\d{1,2})e(\d{1,2})/i);
            if (match && parseInt(match[1]) === season && parseInt(match[2]) === episode) return file;
        }
        return null;
    }

    static extractMetadata(filename) {
        const name = filename.toLowerCase();
        const metadata = { quality: this.extractQuality(name), hdr: [], codec: null, audio: null };
        if (/hdr10\+/i.test(name)) metadata.hdr.push('HDR10+');
        else if (/hdr10/i.test(name)) metadata.hdr.push('HDR10');
        if (/dolby.?vision|dv/i.test(name)) metadata.hdr.push('DV');
        if (/[hx].?265|hevc/i.test(name)) metadata.codec = 'HEVC';
        else if (/[hx].?264|avc/i.test(name)) metadata.codec = 'H.264';
        else if (/av1/i.test(name)) metadata.codec = 'AV1';
        if (/atmos/i.test(name)) metadata.audio = 'Atmos';
        else if (/7\.1/i.test(name)) metadata.audio = '7.1';
        else if (/5\.1/i.test(name)) metadata.audio = '5.1';
        return metadata;
    }

    static extractQuality(text) {
        if (/2160p|4k|uhd/i.test(text)) return '4K';
        if (/1080p/i.test(text)) return '1080p';
        if (/720p/i.test(text)) return '720p';
        if (/480p/i.test(text)) return '480p';
        return 'SD';
    }
}

// ============================================
// HELPERS
// ============================================
function extractInfoHash(magnetLink) {
    const match = magnetLink?.match(/btih:([a-fA-F0-9]{40})/i);
    return match ? match[1].toUpperCase() : null;
}

function formatFileSize(bytes) {
    if (!bytes) return '';
    const gb = bytes / (1024 ** 3);
    return gb >= 1 ? `${gb.toFixed(1)} GB` : `${(bytes / (1024 ** 2)).toFixed(0)} MB`;
}

async function getTMDBDetails(imdbId) {
    try {
        const res = await fetch(`https://api.themoviedb.org/3/find/${imdbId}?api_key=${TMDB_API_KEY}&external_source=imdb_id`);
        const data = await res.json();
        if (data.movie_results?.[0]) {
            const m = data.movie_results[0];
            return { title: m.title, year: m.release_date?.substring(0, 4) || '', type: 'movie' };
        }
        if (data.tv_results?.[0]) {
            const s = data.tv_results[0];
            return { title: s.name, year: s.first_air_date?.substring(0, 4) || '', type: 'series' };
        }
        return null;
    } catch (e) {
        console.error('❌ TMDB error:', e);
        return null;
    }
}

function extractTorrentData(html) {
    const torrents = [];
    const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/g;
    let match;
    while ((match = rowRegex.exec(html)) !== null) {
        const row = match[1];
        if (!row.includes('magnet:')) continue;
        const titleMatch = row.match(/<span class="name"><b>(.*?)<\/b><\/span>/) || row.match(/title="([^"]+)"/);
        const magnetMatch = row.match(/href="(magnet:\?xt=urn:btih:([a-zA-Z0-9]+)[^"]+)"/i);
        const sizeMatch = row.match(/<span>([0-9.]+\s*[KMGT]?B)<\/span>/);
        const seedMatch = row.match(/<span class="text-success">(\d+)<\/span>/);
        if (titleMatch && magnetMatch) {
            torrents.push({
                title: titleMatch[1].replace(/<[^>]*>/g, '').trim(),
                magnetLink: magnetMatch[1].replace(/&amp;/g, '&'),
                infoHash: magnetMatch[2].toUpperCase(),
                size: sizeMatch ? sizeMatch[1] : 'N/A',
                seeds: seedMatch ? parseInt(seedMatch[1]) : 0,
                source: 'ExtTO'
            });
        }
    }
    return torrents;
}

function matchesEpisode(title, season, episode) {
    const s = season.toString().padStart(2, '0');
    const e = episode.toString().padStart(2, '0');
    return [`S${s}E${e}`, `${s}x${e}`, `S${s}.E${e}`].some(p => new RegExp(p, 'i').test(title));
}

function corsHeaders() {
    return {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': '*',
        'Content-Type': 'application/json'
    };
}

// ============================================
// CATALOG LOGIC
// ============================================
async function fetchCatalogItems(skip = 0) {
    const cacheKey = `cat-${skip}`;
    if (fileCache.has(cacheKey)) return fileCache.get(cacheKey).data;
    try {
        const page = Math.floor(skip / 100) + 1;
        const url = `${EXTTO_BASE}/browse/?sort=age&order=desc&sub_cat=40&cat=1&page=${page}`;
        const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
        const html = await res.text();
        const torrents = extractTorrentData(html);
        const items = [];
        const seen = new Set();
        for (const t of torrents.slice(0, 40)) {
            const showName = t.title.split(/\s+S\d+/i)[0].trim();
            if (seen.has(showName)) continue;
            seen.add(showName);
            const tmdbRes = await fetch(`https://api.themoviedb.org/3/search/tv?api_key=${TMDB_API_KEY}&query=${encodeURIComponent(showName)}`);
            const searchData = await tmdbRes.json();
            const show = searchData.results?.[0];
            if (show) {
                const extRes = await fetch(`https://api.themoviedb.org/3/tv/${show.id}/external_ids?api_key=${TMDB_API_KEY}`);
                const extIds = await extRes.json();
                if (extIds.imdb_id) {
                    items.push({
                        id: extIds.imdb_id,
                        type: 'series',
                        name: show.name,
                        poster: `https://image.tmdb.org/t/p/w500${show.poster_path}`,
                        description: show.overview,
                        releaseInfo: (show.first_air_date || '').split('-')[0]
                    });
                }
            }
        }
        fileCache.set(cacheKey, { data: items, timestamp: Date.now() });
        return items;
    } catch { return []; }
}

// ============================================
// CONFIGURATOR UI
// ============================================
function getUI(origin) {
    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <title>ExtTO Cloud Bridge</title>
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <script src="https://cdn.tailwindcss.com"><\/script>
    <style>
        body { background-color: #050507; color: #fff; font-family: ui-sans-serif, system-ui; }
        .glass { background: rgba(255,255,255,0.02); backdrop-filter: blur(20px); border: 1px solid rgba(255,255,255,0.05); }
        .neon-text { color: #3b82f6; text-shadow: 0 0 15px rgba(59,130,246,0.5); }
        @keyframes slide { from { opacity: 0; transform: translateY(20px); } to { opacity: 1; transform: translateY(0); } }
        .animate-in { animation: slide 0.6s ease-out forwards; }
    </style>
</head>
<body class="flex items-center justify-center min-h-screen p-6">
    <div class="max-w-md w-full glass p-10 rounded-[3rem] space-y-8 relative shadow-2xl">
        <div class="absolute -top-16 -left-16 w-64 h-64 bg-blue-600/10 blur-[100px] rounded-full"></div>
        <div class="absolute -bottom-16 -right-16 w-64 h-64 bg-indigo-600/10 blur-[100px] rounded-full"></div>

        <div class="text-center space-y-4 relative">
            <div class="flex justify-center">
               <div class="p-4 bg-blue-500/10 rounded-2xl border border-blue-500/20 shadow-lg">
                  <svg class="w-10 h-10 text-blue-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10"></path></svg>
               </div>
            </div>
            <h1 class="text-4xl font-black neon-text italic tracking-tighter uppercase">ExtTO Bridge</h1>
            <p class="text-zinc-500 text-[10px] font-black uppercase tracking-[0.4em]">Cloudflare Edge Runtime v5.0</p>
        </div>

        <div class="p-4 rounded-2xl border border-yellow-500/20 bg-yellow-500/5 text-yellow-300 text-xs leading-relaxed">
            <strong class="font-black uppercase tracking-widest block mb-1">⚡ Premiumize is optional</strong>
            With a key: instant DirectDL streams from cached torrents.<br>
            Without a key: magnet links (needs a torrent client or other debrid).
        </div>

        <div class="space-y-6 relative">
            <div class="space-y-2">
                <label class="text-[11px] font-black text-zinc-600 uppercase tracking-widest px-1">Premiumize API Key <span class="text-zinc-700">(optional)</span></label>
                <input id="apiKey" type="password" placeholder="Leave blank for magnet links..."
                    class="w-full bg-black/40 border border-white/5 p-5 rounded-2xl text-sm focus:border-blue-500/50 outline-none transition-all placeholder:text-zinc-700 font-mono">
            </div>
            <button onclick="generate()" class="w-full bg-blue-600 hover:bg-blue-500 text-white font-black py-5 rounded-2xl transition-all active:scale-[0.98] uppercase text-xs tracking-widest shadow-xl shadow-blue-900/20">
                Generate Addon Link
            </button>
        </div>

        <div id="result" class="hidden space-y-4 pt-8 border-t border-white/5 animate-in">
            <div id="modeTag" class="text-center text-[10px] font-black uppercase tracking-widest py-2 rounded-xl"></div>
            <div class="p-6 bg-blue-500/5 border border-blue-500/10 rounded-3xl">
                <p class="text-[10px] font-black text-blue-500 uppercase tracking-widest text-center mb-3">Manifest URL</p>
                <div id="manifestUrl" class="text-[10px] font-mono break-all text-zinc-400 bg-black/40 p-4 rounded-xl border border-white/5 text-center leading-relaxed"></div>
            </div>
            <button onclick="copy()" id="copyBtn" class="w-full bg-white text-black font-black py-5 rounded-2xl text-xs uppercase tracking-widest hover:bg-zinc-100 transition-all active:scale-[0.98]">
                Copy to Clipboard
            </button>
        </div>

        <footer class="text-center opacity-40">
            <p class="text-[9px] font-black uppercase tracking-[0.2em] text-zinc-500 leading-relaxed">
                Deployed on Cloudflare Global Edge<br>
                ExtTO Scraper + Optional Premiumize DirectDL v5
            </p>
        </footer>
    </div>

    <script>
        function generate() {
            const key = document.getElementById('apiKey').value.trim();
            const base = window.location.origin;
            const url = key ? base + '/manifest.json?key=' + encodeURIComponent(key) : base + '/manifest.json';
            document.getElementById('manifestUrl').innerText = url;
            const modeTag = document.getElementById('modeTag');
            if (key) {
                modeTag.textContent = '⚡ Premiumize DirectDL mode';
                modeTag.className = 'text-center text-[10px] font-black uppercase tracking-widest py-2 rounded-xl bg-blue-500/10 text-blue-400 border border-blue-500/20';
            } else {
                modeTag.textContent = '🧲 Magnet link mode';
                modeTag.className = 'text-center text-[10px] font-black uppercase tracking-widest py-2 rounded-xl bg-zinc-500/10 text-zinc-400 border border-zinc-500/20';
            }
            document.getElementById('result').classList.remove('hidden');
        }
        function copy() {
            navigator.clipboard.writeText(document.getElementById('manifestUrl').innerText);
            const btn = document.getElementById('copyBtn');
            btn.innerText = 'COPIED!';
            setTimeout(() => btn.innerText = 'COPY TO CLIPBOARD', 2000);
        }
    <\/script>
</body>
</html>`;
}

// ============================================
// MAIN HANDLER
// ============================================
export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        const path = url.pathname;

        if (request.method === 'OPTIONS') {
            return new Response(null, { headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': '*' } });
        }

        // Config: key is optional query param
        const apikey = url.searchParams.get('key') || url.searchParams.get('apikey') || '';
        const hasPremiumize = apikey.trim() !== '';

        // ROOT: Configurator UI
        if (path === '/' || path === '') {
            return new Response(getUI(url.origin), {
                headers: { 'Content-Type': 'text/html;charset=UTF-8' }
            });
        }

        // MANIFEST
        if (path.endsWith('manifest.json')) {
            const manifest = {
                id: hasPremiumize ? 'org.extto.pm.bridge.cf' : 'org.extto.magnet.bridge.cf',
                version: '5.0.0',
                name: hasPremiumize ? 'ExtTO Bridge ⚡ Premiumize' : 'ExtTO Bridge 🧲 Magnet',
                description: hasPremiumize
                    ? 'ExtTO scraper with Premiumize DirectDL instant streaming.'
                    : 'ExtTO scraper with magnet link fallback.',
                resources: ['stream', 'catalog'],
                types: ['movie', 'series'],
                idPrefixes: ['tt'],
                catalogs: [{
                    type: 'series',
                    id: 'extto-tv-latest',
                    name: 'ExtTO - Latest TV',
                    extra: [{ name: 'skip', isRequired: false }]
                }],
                behaviorHints: { configurable: true, configurationRequired: false }
            };
            return new Response(JSON.stringify(manifest), { headers: corsHeaders() });
        }

        // CATALOG
        if (path.includes('/catalog/')) {
            const parts = path.split('/');
            const type = parts[2];
            const id = parts[3].replace('.json', '');
            const skip = parseInt(url.searchParams.get('skip') || '0');
            if (type === 'series' && id === 'extto-tv-latest') {
                const metas = await fetchCatalogItems(skip);
                return Response.json({ metas }, { headers: corsHeaders() });
            }
            return Response.json({ metas: [] }, { headers: corsHeaders() });
        }

        // STREAMS
        if (path.includes('/stream/')) {
            try {
                const parts = path.split('/');
                const streamIdx = parts.indexOf('stream');
                const type = parts[streamIdx + 1];
                let id = parts[streamIdx + 2];
                if (id.endsWith('.json')) id = id.slice(0, -5);
                id = decodeURIComponent(id);

                const imdbId = id.split(':')[0];
                const [, seasonStr, episodeStr] = id.split(':');
                const season = seasonStr ? parseInt(seasonStr) : null;
                const episode = episodeStr ? parseInt(episodeStr) : null;

                console.log(`\n🎬 Request: ${type} - ${imdbId} | Mode: ${hasPremiumize ? 'Premiumize' : 'Magnet'}`);

                const mediaDetails = await getTMDBDetails(imdbId);
                if (!mediaDetails) throw new Error('Media not found');

                console.log(`📺 ${mediaDetails.title} (${mediaDetails.year})`);

                // Build search query
                let searchQuery = mediaDetails.title;
                if (type === 'series' && season && episode) {
                    searchQuery += ` S${season.toString().padStart(2, '0')}E${episode.toString().padStart(2, '0')}`;
                } else {
                    searchQuery += ` ${mediaDetails.year}`;
                }

                // Scrape ExtTO
                const searchUrl = `${EXTTO_BASE}/browse/?q=${encodeURIComponent(searchQuery)}&sort=a%3Adesc&hitsPerPage=30`;
                const res = await fetch(searchUrl, { headers: { 'User-Agent': USER_AGENT } });
                const html = await res.text();
                const torrents = extractTorrentData(html);

                if (torrents.length === 0) {
                    return Response.json({ streams: [] }, { headers: corsHeaders() });
                }

                const streams = [];

                if (hasPremiumize) {
                    // ── PREMIUMIZE DIRECTDL PATH ──
                    const premiumize = new Premiumize(apikey);
                    const hashes = torrents.map(t => t.infoHash).filter(Boolean);
                    const cacheResults = await premiumize.checkCacheStatuses(hashes);
                    const cachedTorrents = torrents.filter(t => t.infoHash && cacheResults[t.infoHash]?.cached);

                    console.log(`✅ ${cachedTorrents.length}/${torrents.length} cached on Premiumize`);

                    for (const torrent of cachedTorrents.slice(0, 15)) {
                        try {
                            const files = await premiumize.getFileList(torrent.magnetLink);
                            if (!files.length) continue;

                            let selectedFile;
                            if (type === 'movie') {
                                selectedFile = FileSelector.findBestMovieFile(files);
                            } else {
                                selectedFile = FileSelector.findEpisodeFile(files, season, episode);
                            }
                            if (!selectedFile) continue;

                            const metadata = FileSelector.extractMetadata(selectedFile.path);
                            const fileSize = formatFileSize(selectedFile.size);
                            const techSpecs = [metadata.codec, metadata.audio].filter(Boolean).join(' • ');

                            const streamName = [
                                metadata.quality,
                                metadata.hdr.length ? metadata.hdr.join('+') : null,
                                fileSize,
                                '⚡ Cached'
                            ].filter(Boolean).join(' | ');

                            const titleLines = [
                                `🎬 ${mediaDetails.title}${mediaDetails.year ? ` (${mediaDetails.year})` : ''}`,
                                ``,
                                `📺 Quality: ${metadata.quality}${metadata.hdr.length ? ` ${metadata.hdr.join('+')}` : ''}`,
                                techSpecs ? `🔧 ${techSpecs}` : null,
                                `💾 Size: ${fileSize}`,
                                ``,
                                `📁 File: ${selectedFile.path.split('/').pop()}`,
                                `🌱 Source: ExtTO`,
                                ``,
                                `⚡ Cached on Premiumize — instant playback!`
                            ].filter(Boolean);

                            streams.push({
                                name: streamName,
                                title: titleLines.join('\n'),
                                url: selectedFile.link,
                                behaviorHints: {
                                    filename: selectedFile.path.split('/').pop(),
                                    bingeGroup: `extto-${torrent.infoHash}`
                                }
                            });

                        } catch (e) {
                            console.error('❌ Error processing torrent:', e);
                        }
                    }
                } else {
                    // ── MAGNET FALLBACK PATH ──
                    console.log('🧲 No PM key — serving magnet links');

                    for (const torrent of torrents.slice(0, 25)) {
                        const quality = FileSelector.extractQuality(torrent.title);
                        const seedIcon = torrent.seeds > 50 ? '🔥' : torrent.seeds > 20 ? '⚡' : '🌱';
                        const streamName = `${seedIcon} ${quality || 'SD'} | ${torrent.size} | 👥 ${torrent.seeds} | ExtTO`;
                        const titleLines = [
                            torrent.title,
                            ``,
                            `📺 Quality: ${quality || 'Unknown'}`,
                            `💾 Size: ${torrent.size}`,
                            `👥 Seeds: ${torrent.seeds}`,
                            `🌱 Source: ExtTO`,
                            `🧲 Magnet Link`
                        ].join('\n');

                        streams.push({
                            infoHash: torrent.infoHash,
                            fileIdx: 0,
                            name: streamName,
                            title: titleLines
                        });
                    }
                }

                // Sort: PM streams by quality, magnet streams already done
                streams.sort((a, b) => {
                    const qualityOrder = { '4K': 4, '1080p': 3, '720p': 2, '480p': 1, 'SD': 0 };
                    const getQ = name => {
                        for (const [k, v] of Object.entries(qualityOrder)) if (name.includes(k)) return v;
                        return 0;
                    };
                    return getQ(b.name) - getQ(a.name);
                });

                console.log(`🎉 Returning ${streams.length} streams (${hasPremiumize ? 'Premiumize' : 'Magnet'})`);
                return Response.json({ streams }, { headers: corsHeaders() });

            } catch (e) {
                console.error('❌ Stream error:', e);
                return Response.json({ streams: [], error: e.message }, { headers: corsHeaders() });
            }
        }

        return new Response('Not Found', { status: 404 });
    }
};
