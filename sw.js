// The Buff Squad service worker (copied into dist/sw.js by scripts/build_sw.mjs). It makes the game and the
// soundtrack work offline once they have been downloaded, and it keeps the build it downloaded until the player
// asks for the latest one:
//
//   - the worker PINS a build: the site's asset-manifest.json (every file with the first 12 hex digits of its MD5),
//     stored in its own cache when the worker is first installed. Every file of the site is served from the cache
//     under `<url>?v=<md5>` by that manifest, so the game is the pinned build, all of it, for as long as the player
//     keeps it: a deploy changes nothing on their phone.
//   - this file does not change from one deploy to the next (the manifest is not in it), so a deploy does not
//     install a new worker either. One whose code changed installs as usual and keeps the pinned build: new code,
//     the same game. So a new worker must still answer every message an older build's page sends it.
//   - the page asks for the latest build ("update", src/offline.ts updateToLatest, from the menu's update button):
//     the worker fetches the latest manifest, deletes every stored file, the game's and the soundtrack's (but not
//     the genres the listener downloaded on the soundtrack page, which are in a cache of their own), pins the new
//     manifest and stores its code, and the page reloads into it.
//   - music is on other origins (the buffsquad-music-<genre> Pages sites) and the game asks for it as
//     `<url>?v=<sha256>` (src/render/musicLibrary.ts), so the URL is already its version: cache first, and
//     when a track's version changes the entry for the old one is dropped.
//   - this worker downloads nothing in the background itself. A page loads what it plays, and the worker keeps
//     a copy; the downloads that fill the rest of the cache in advance are made by the page, and only on an
//     unmetered connection (src/offline.ts).
const ASSETS = "bs-assets-v1";
const MUSIC = "bs-music-v1";
/** The genres the listener downloaded on the soundtrack page (src/music/genreDownload.ts): the page fills it, and only the page empties it. */
const SAVED = "bs-saved-v1";
/** The pinned build: one entry, the asset-manifest.json it was pinned from (src/offline.ts reads it too). */
const BUILD = "bs-build-v1";
const scope = new URL(self.registration.scope);
const MANIFEST_URL = new URL("asset-manifest.json", scope).href;
/** Files of the site that are never stored: the worker itself, and what says which build is the latest. */
const PASS = /^(sw\.js|asset-manifest\.json|version\.json)$/;

/** A URL's path under the scope ("assets/index-1a2b.js"), or null outside it. */
function relOf(url) {
  if (!url.pathname.startsWith(scope.pathname)) return null;
  try {
    return decodeURIComponent(url.pathname.slice(scope.pathname.length));
  } catch {
    return null;
  }
}
const urlOf = (rel) => new URL(rel.split("/").map(encodeURIComponent).join("/"), scope).href;
const keyOf = (m, rel) => `${urlOf(rel)}?v=${m.files[rel]}`;

/**
 * Fetch a file of this site past the browser's own cache (Pages keeps it for ten minutes), so what is stored is what
 * is deployed. It is asked for by its version too: the host ignores that, but Cloudflare, in front of buffsquad.uk,
 * keeps pictures and sounds for ten minutes by their whole URL, and would hand out the ones from before a deploy.
 */
async function download(m, rel, signal) {
  const res = await fetch(keyOf(m, rel), { cache: "no-cache", signal });
  if (res.status !== 200) throw new Error(`${rel}: ${res.status}`);
  // GitHub Pages sends trafgals.github.io/buffsquad/ on to the site's own domain once it has one (buffsquad.uk). A
  // browser refuses a page load answered with a response that was redirected, so a phone that has the game from the
  // old address would not open it again after an update: what is kept is the same file without the redirect on it.
  return res.redirected ? new Response(res.body, { headers: plain(res.headers) }) : res;
}

/** The latest build's manifest, from the site itself. */
async function latest() {
  const res = await fetch(MANIFEST_URL, { cache: "no-store" });
  if (res.status !== 200) throw new Error(`asset-manifest.json: ${res.status}`);
  return res.json();
}

async function pin(m) {
  await (await caches.open(BUILD)).put(MANIFEST_URL, new Response(JSON.stringify(m), { headers: { "content-type": "application/json" } }));
}

/** The pinned build's manifest, read once a start of the worker. With none pinned (a first install, or a cache the browser cleared), the latest is pinned. */
let pinned = null;
function manifest() {
  pinned ??= (async () => {
    const hit = await (await caches.open(BUILD)).match(MANIFEST_URL);
    if (hit) return hit.json();
    const m = await latest();
    await pin(m);
    return m;
  })().catch((e) => {
    pinned = null; // offline, say: try again on the next request
    throw e;
  });
  return pinned;
}

/** Store a build's code and pages, what it takes to start; whatever is already stored under the same MD5 stays. */
async function storeCore(m) {
  const cache = await caches.open(ASSETS);
  const todo = [];
  for (const rel of m.core) if (!(await cache.match(keyOf(m, rel)))) todo.push(rel);
  let next = 0;
  const lane = async () => {
    while (next < todo.length) {
      const rel = todo[next++];
      await cache.put(keyOf(m, rel), await download(m, rel));
    }
  };
  await Promise.all([lane(), lane(), lane(), lane()]);
}

self.addEventListener("install", (event) => {
  // the pinned build stays pinned: a new worker is new code, not a new game
  // and it takes over at once: a genre downloaded now has to play from this worker, not after every page is closed
  event.waitUntil(
    manifest()
      .then(storeCore)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      // the origin is shared with the other Pages projects: only this app's own (bs-) caches are touched
      for (const name of await caches.keys()) if (name.startsWith("bs-") && name !== ASSETS && name !== MUSIC && name !== SAVED && name !== BUILD) await caches.delete(name);
      // what a worker before the pin kept of an earlier build goes
      const m = await manifest().catch(() => null);
      if (m) {
        const keep = new Set(Object.keys(m.files).map((rel) => keyOf(m, rel)));
        const cache = await caches.open(ASSETS);
        for (const req of await cache.keys()) if (!keep.has(req.url)) await cache.delete(req);
      }
      await self.clients.claim();
    })(),
  );
});

/**
 * The player asked for the latest build. Nothing goes until its manifest is in hand (offline, the pinned build
 * stays); then every stored file goes, the game's and the soundtrack's (a downloaded genre stays), the new build is pinned and its code is
 * stored. The page hears "started" at once (so it can tell a worker that answers from one that does not), then
 * "done", or "failed" with the reason.
 */
async function update(port) {
  port.postMessage({ type: "started" });
  try {
    const m = await latest();
    await caches.delete(ASSETS);
    await caches.delete(MUSIC);
    await pin(m);
    pinned = Promise.resolve(m);
    await storeCore(m);
    port.postMessage({ type: "done" });
  } catch (e) {
    port.postMessage({ type: "failed", error: String((e && e.message) || e) });
  }
}

self.addEventListener("message", (event) => {
  const port = event.ports && event.ports[0];
  if (port && event.data && event.data.type === "update") event.waitUntil(update(port));
});

/** A file of this site that the manifest knows: cached under its MD5, else fetched once and kept. */
async function fromAssets(event, m, rel, signal) {
  const cache = await caches.open(ASSETS);
  const key = keyOf(m, rel);
  const hit = await cache.match(key);
  if (hit) return hit;
  const res = await download(m, rel, signal);
  // a failed write (a full disk) must not fail the page; the write is kept alive until it is done
  event.waitUntil(cache.put(key, res.clone()).catch(() => {}));
  return res;
}

/** A site file fetched and stored whole (the fill of a cold Range request); resolves when it is stored. */
async function fillAsset(m, rel, signal) {
  const res = await download(m, rel, signal);
  await (await caches.open(ASSETS)).put(keyOf(m, rel), res);
}

/** A stored response's headers for a body this worker builds: it holds the decoded bytes, so no Content-Encoding. */
function plain(headers) {
  const h = new Headers(headers);
  h.delete("Content-Encoding");
  return h;
}

/** The part of a stored response a Range request asks for, as a 206 (a media element seeking, offline). */
async function slice(hit, range) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(range);
  const bytes = await hit.arrayBuffer();
  if (!m || (m[1] === "" && m[2] === "")) {
    const whole = plain(hit.headers);
    whole.set("Content-Length", String(bytes.byteLength));
    return new Response(bytes, { headers: whole });
  }
  const size = bytes.byteLength;
  const start = m[1] === "" ? Math.max(0, size - Number(m[2])) : Number(m[1]);
  const end = m[1] === "" || m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (start >= size || start > end) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  const headers = plain(hit.headers);
  headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
  headers.set("Content-Length", String(end - start + 1));
  return new Response(bytes.slice(start, end + 1), { status: 206, headers });
}

/** The same rule the page uses (src/offline.ts) for a download nobody asked for: wifi or ethernet, no Data Saver. Unknown is metered. */
function unmetered() {
  const c = self.navigator && self.navigator.connection;
  return !!c && c.saveData !== true && (c.type === "wifi" || c.type === "ethernet");
}

const filling = new Set();
/**
 * A Range request for a file that is not stored: the network answers it, and, on an unmetered link only, the
 * whole file is fetched once more in the background so it is kept (a media element seeking only ever asks for ranges).
 */
async function rangedOrNetwork(event, request, cacheName, key, fill) {
  const hit = await ranged(cacheName, key, request.headers.get("range"));
  if (hit) return hit;
  // one fill per file, until it is stored: a media element asks for several ranges of the same track
  if (unmetered() && !filling.has(key)) {
    filling.add(key);
    // and it stops the moment the link is no longer unmetered, as the page's own downloads do
    const stop = new AbortController();
    const c = self.navigator.connection;
    const check = () => {
      if (!unmetered()) stop.abort();
    };
    if (c.addEventListener) c.addEventListener("change", check);
    event.waitUntil(
      fill(stop.signal)
        .catch(() => {})
        .finally(() => {
          if (c.removeEventListener) c.removeEventListener("change", check);
          filling.delete(key);
        }),
    );
  }
  return fetch(request);
}

/** A track's stored copy: the listener's own download, or the one kept when it was played. */
async function storedTrack(url) {
  return (await (await caches.open(SAVED)).match(url)) || (await caches.open(MUSIC)).match(url);
}

/** A Range request: answered from the stored copy when there is one, else left to the network (null). */
async function ranged(cacheName, key, range) {
  const hit = await (cacheName === MUSIC ? storedTrack(key) : (await caches.open(cacheName)).match(key));
  return hit ? slice(hit, range) : null;
}

// the music sites are on trafgals.github.io, under their own paths: the game's own origin when it is played there,
// another one when it is played at buffsquad.uk
const isMusic = (url) => url.hostname.endsWith(".github.io") && /^\/buffsquad-music-[^/]+\//.test(url.pathname) && url.searchParams.has("v");

/** Keep a track under its versioned URL and drop the stored copies of its earlier versions; resolves when that is done. */
async function storeMusic(url, res) {
  const cache = await caches.open(MUSIC);
  await cache.put(url, res);
  const now = new URL(url);
  for (const old of await cache.keys()) {
    const u = new URL(old.url);
    if (u.origin === now.origin && u.pathname === now.pathname && u.search !== now.search) await cache.delete(old);
  }
}

/** A track, by its versioned URL. */
async function fromMusic(event, request) {
  const hit = await storedTrack(request.url);
  if (hit) return hit;
  const res = await fetch(request);
  // the write and the clean-up outlive the response: the worker is kept running until they are done
  if (res.status === 200) event.waitUntil(storeMusic(request.url, res.clone()).catch(() => {}));
  return res;
}

/** A track fetched and stored whole (the fill of a cold Range request); resolves when it is stored. */
async function fillMusic(url, signal) {
  const res = await fetch(url, { signal });
  if (res.status === 200) await storeMusic(url, res);
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  const range = request.headers.get("range");
  // music first: on trafgals.github.io its sites share this origin, so the same-origin test below would swallow it
  if (isMusic(url)) {
    event.respondWith(range ? rangedOrNetwork(event, request, MUSIC, request.url, (signal) => fillMusic(request.url, signal)) : fromMusic(event, request));
  } else if (url.origin === self.location.origin) {
    let rel = relOf(url);
    if (rel === null || PASS.test(rel)) return;
    if (request.mode === "navigate" && (rel === "" || rel.endsWith("/"))) rel += "index.html";
    event.respondWith(
      (async () => {
        const m = await manifest().catch(() => null);
        // Pages serves music.html at music too
        if (m && request.mode === "navigate" && !m.files[rel] && m.files[`${rel}.html`]) rel += ".html";
        // a file the pinned build does not have (a share page, say) is the network's
        if (!m || !m.files[rel]) return fetch(request);
        // a download that the page abandons (it went off the unmetered link) is abandoned here too
        return range ? rangedOrNetwork(event, request, ASSETS, keyOf(m, rel), (signal) => fillAsset(m, rel, signal)) : fromAssets(event, m, rel, request.signal);
      })(),
    );
  }
});
