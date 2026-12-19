import type { CustomTool } from "../types.js";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** Base URL of the Mopidy HTTP frontend (JSON-RPC lives at /mopidy/rpc). */
const MOPIDY_URL = (process.env.MOPIDY_URL ?? "http://192.168.1.12:6680").replace(/\/$/, "");

// ---------------------------------------------------------------------------
// JSON-RPC client
// ---------------------------------------------------------------------------

let rpcId = 0;

async function rpc<T>(method: string, params?: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${MOPIDY_URL}/mopidy/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params: params ?? {} }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`mopidy HTTP ${res.status}: ${body || res.statusText}`);
  }
  const json = (await res.json()) as { result?: T; error?: { message?: string; data?: unknown } };
  if (json.error) {
    const detail = json.error.data ? ` (${JSON.stringify(json.error.data)})` : "";
    throw new Error(`mopidy ${method}: ${json.error.message ?? "error"}${detail}`);
  }
  return json.result as T;
}

function text(t: string) {
  return { content: [{ type: "text" as const, text: t }] };
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

// ---------------------------------------------------------------------------
// Mopidy models
// ---------------------------------------------------------------------------

interface Named {
  uri: string;
  name?: string;
}

interface Track extends Named {
  artists?: Named[];
  album?: Named & { artists?: Named[] };
  length?: number;
}

interface SearchResult {
  uri: string;
  tracks?: Track[];
  albums?: (Named & { artists?: Named[] })[];
  artists?: Named[];
}

interface TlTrack {
  tlid: number;
  track: Track;
}

interface Ref {
  uri: string;
  name?: string;
  type: string;
}

function duration(ms?: number): string {
  if (!ms) return "";
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function formatTrack(t: Track): string {
  const artists = (t.artists ?? []).map((a) => a.name).filter(Boolean).join(", ");
  const album = t.album?.name ? ` [${t.album.name}]` : "";
  const len = t.length ? ` (${duration(t.length)})` : "";
  return `${artists ? `${artists} – ` : ""}${t.name ?? t.uri}${album}${len}`;
}

// ---------------------------------------------------------------------------
// Search helpers
// ---------------------------------------------------------------------------
//
// Backend search support varies: mopidy-jellyfin matches `any` / `track_name`
// against track titles only and returns nothing for artist- or album-only
// queries. So artists are resolved from the browse tree (cached), and a free
// text query like "queen bohemian rhapsody" is split into artist + title.

interface SearchArgs {
  query?: string;
  artist?: string;
  title?: string;
  album?: string;
}

const norm = (s?: string) =>
  (s ?? "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

async function rawSearch(query: Record<string, string[]>): Promise<Track[]> {
  const results = await rpc<SearchResult[]>("core.library.search", { query });
  const seen = new Set<string>();
  const out: Track[] = [];
  for (const r of results ?? []) {
    for (const t of r.tracks ?? []) {
      if (!seen.has(t.uri)) {
        seen.add(t.uri);
        out.push(t);
      }
    }
  }
  return out;
}

/** Rank tracks so exact title/artist matches beat partial ones; stable otherwise. */
function rankTracks(tracks: Track[], title?: string, artist?: string): Track[] {
  const nt = norm(title);
  const na = norm(artist);
  const score = (t: Track): number => {
    const name = norm(t.name);
    const artists = (t.artists ?? []).map((x) => norm(x.name));
    let s = 0;
    if (nt) s += name === nt ? 4 : name.startsWith(nt) ? 2 : name.includes(nt) ? 1 : 0;
    if (na) s += artists.some((x) => x === na) ? 3 : artists.some((x) => x.includes(na) || na.includes(x)) ? 1 : 0;
    return s;
  };
  return tracks
    .map((t, i) => ({ t, i, s: score(t) }))
    .sort((x, y) => y.s - x.s || x.i - y.i)
    .map((x) => x.t);
}

function byArtist(tracks: Track[], artist: string): Track[] {
  const na = norm(artist);
  return tracks.filter((t) => (t.artists ?? []).some((x) => norm(x.name).includes(na) || (norm(x.name) && na.includes(norm(x.name)))));
}

// --- artist index (from library.browse) -------------------------------------

const ARTIST_TTL_MS = 10 * 60_000;
let artistCache: { at: number; artists: Ref[] } | undefined;

async function artistIndex(): Promise<Ref[]> {
  if (artistCache && Date.now() - artistCache.at < ARTIST_TTL_MS) return artistCache.artists;
  const byName = new Map<string, Ref>();
  const collect = (refs: Ref[]) => {
    for (const r of refs) if (r.type === "artist" && r.name && !byName.has(norm(r.name))) byName.set(norm(r.name), r);
  };
  const roots = await rpc<Ref[]>("core.library.browse", { uri: null });
  for (const root of roots ?? []) {
    if (root.uri.startsWith("file:")) continue; // filesystem tree has no artist refs
    const level1 = await rpc<Ref[]>("core.library.browse", { uri: root.uri }).catch((): Ref[] => []);
    collect(level1);
    for (const dir of level1.filter((r) => r.type === "directory")) {
      collect(await rpc<Ref[]>("core.library.browse", { uri: dir.uri }).catch((): Ref[] => []));
    }
  }
  artistCache = { at: Date.now(), artists: [...byName.values()] };
  return artistCache.artists;
}

async function findArtist(name: string): Promise<Ref | undefined> {
  const n = norm(name);
  if (!n) return undefined;
  const artists = await artistIndex();
  const strip = (s: string) => s.replace(/^the /, "");
  return (
    artists.find((a) => norm(a.name) === n) ??
    artists.find((a) => strip(norm(a.name)) === strip(n)) ??
    artists.find((a) => norm(a.name).startsWith(n)) ??
    artists.find((a) => norm(a.name).includes(n))
  );
}

/** Longest known artist name appearing as whole words at the start or end of `query`. */
async function splitArtist(query: string): Promise<{ artist: Ref; rest: string } | undefined> {
  const q = norm(query);
  let best: { artist: Ref; rest: string } | undefined;
  for (const a of await artistIndex()) {
    const n = norm(a.name);
    if (n.length < 2 || (best && n.length <= norm(best.artist.name).length)) continue;
    let rest: string | undefined;
    if (q === n) rest = "";
    else if (q.startsWith(`${n} `)) rest = q.slice(n.length + 1);
    else if (q.endsWith(` ${n}`)) rest = q.slice(0, -n.length - 1);
    if (rest !== undefined) best = { artist: a, rest: rest.replace(/^(by|from|van|-) | (by|from|van|-)$/g, "").trim() };
  }
  return best;
}

async function findAlbum(artist: Ref, album: string): Promise<Ref | undefined> {
  const n = norm(album);
  const albums = (await rpc<Ref[]>("core.library.browse", { uri: artist.uri })).filter((r) => r.type === "album");
  return albums.find((a) => norm(a.name) === n) ?? albums.find((a) => norm(a.name).includes(n));
}

type Resolved =
  | { kind: "track"; track: Track; alternatives: Track[] }
  | { kind: "artist"; artist: Ref }
  | { kind: "album"; album: Ref; artist: Ref }
  | { kind: "none" };

/** Turn search args into the best thing to play. */
async function resolve(a: SearchArgs): Promise<Resolved> {
  // Album (needs an artist for backends without album search).
  if (a.album && !a.title) {
    const artist = a.artist ? await findArtist(a.artist) : undefined;
    if (artist) {
      const album = await findAlbum(artist, a.album);
      if (album) return { kind: "album", album, artist };
    }
  }

  // Explicit title (+ optional artist).
  if (a.title) {
    let tracks = a.artist ? await rawSearch({ track_name: [a.title], artist: [a.artist] }) : [];
    if (!tracks.length) {
      tracks = await rawSearch({ track_name: [a.title] });
      if (a.artist && byArtist(tracks, a.artist).length) tracks = byArtist(tracks, a.artist);
    }
    if (tracks.length) {
      const ranked = rankTracks(tracks, a.title, a.artist);
      return { kind: "track", track: ranked[0], alternatives: ranked.slice(1, 5) };
    }
    return { kind: "none" };
  }

  // Artist only.
  if (a.artist && !a.query) {
    const artist = await findArtist(a.artist);
    return artist ? { kind: "artist", artist } : { kind: "none" };
  }

  // Free text.
  if (a.query) {
    const direct = await rawSearch({ any: [a.query] });
    // A title that equals the whole query wins over splitting off an artist
    // name (songs called "Free", "America", ...).
    const exact = direct.filter((t) => norm(t.name) === norm(a.query));
    if (exact.length) return { kind: "track", track: exact[0], alternatives: exact.slice(1, 5) };
    const split = await splitArtist(a.query);
    if (split && !split.rest) return { kind: "artist", artist: split.artist };
    if (split) {
      const artistName = split.artist.name ?? "";
      let tracks = byArtist(await rawSearch({ track_name: [split.rest] }), artistName);
      if (!tracks.length) tracks = byArtist(direct, artistName);
      if (tracks.length) {
        const ranked = rankTracks(tracks, split.rest, artistName);
        return { kind: "track", track: ranked[0], alternatives: ranked.slice(1, 5) };
      }
    }
    if (direct.length) {
      const ranked = rankTracks(direct, a.query, a.artist);
      return { kind: "track", track: ranked[0], alternatives: ranked.slice(1, 5) };
    }
    const artist = await findArtist(a.query);
    if (artist && norm(artist.name) === norm(a.query)) return { kind: "artist", artist };
  }
  return { kind: "none" };
}

async function findPlaylist(name: string): Promise<Ref | undefined> {
  const lists = await rpc<Ref[]>("core.playlists.as_list");
  const n = norm(name);
  return (
    lists.find((p) => norm(p.name) === n) ??
    lists.find((p) => norm(p.name).includes(n)) ??
    lists.find((p) => norm(p.name) && n.includes(norm(p.name)))
  );
}

/** Add URIs to the tracklist per mode and start playback when appropriate. */
async function enqueue(uris: string[], mode: string): Promise<TlTrack[]> {
  if (mode === "replace") {
    await rpc("core.tracklist.clear");
    const added = await rpc<TlTrack[]>("core.tracklist.add", { uris });
    if (added.length) {
      // With shuffle on, start on a random track rather than always the first.
      const random = added.length > 1 && (await rpc<boolean>("core.tracklist.get_random"));
      const first = random ? added[Math.floor(Math.random() * added.length)] : added[0];
      await rpc("core.playback.play", { tlid: first.tlid });
    }
    return added;
  }
  if (mode === "next") {
    const index = await rpc<number | null>("core.tracklist.index");
    const at_position = index === null ? undefined : index + 1;
    const added = await rpc<TlTrack[]>("core.tracklist.add", { uris, ...(at_position !== undefined && { at_position }) });
    await startIfIdle(added);
    return added;
  }
  // queue: append to the end
  const added = await rpc<TlTrack[]>("core.tracklist.add", { uris });
  await startIfIdle(added);
  return added;
}

async function startIfIdle(added: TlTrack[]): Promise<void> {
  const state = await rpc<string>("core.playback.get_state");
  if (state === "stopped" && added.length) await rpc("core.playback.play", { tlid: added[0].tlid });
}

// ---------------------------------------------------------------------------
// Tool: search
// ---------------------------------------------------------------------------

const searchTool: CustomTool = {
  definition: {
    name: "mopidy__search",
    description:
      "Searches the Mopidy music library (Jellyfin + local files). Returns tracks, or for an artist their albums, " +
      "with URIs that can be passed to mopidy__play. Prefer `title` (+ `artist`) for songs; `query` is free text " +
      "(e.g. \"queen bohemian rhapsody\"). Note: the Jellyfin backend matches track titles, not lyrics or genres.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Free text: a song title, an artist, or 'artist title'" },
        artist: { type: "string", description: "Artist name (alone: lists that artist's albums)" },
        title: { type: "string", description: "Track title" },
        limit: { type: "number", description: "Max tracks to list (default 15)" },
      },
      required: [],
    },
  },
  handler: async (args) => {
    const a: SearchArgs = { query: str(args.query), artist: str(args.artist), title: str(args.title) };
    if (!a.query && !a.artist && !a.title) throw new Error("Give query, title and/or artist.");
    const limit = typeof args.limit === "number" && args.limit > 0 ? Math.floor(args.limit) : 15;
    const lines: string[] = [];

    // Artist matches → list albums.
    const artistName = a.title ? undefined : (a.artist ?? a.query);
    const artist = artistName ? await findArtist(artistName) : undefined;
    if (artist) {
      const albums = (await rpc<Ref[]>("core.library.browse", { uri: artist.uri })).filter((r) => r.type === "album");
      lines.push(
        `Artist: ${artist.name}  (${artist.uri})` +
          (albums.length ? `\nAlbums:\n${albums.map((al) => `  ${al.name ?? al.uri}  (${al.uri})`).join("\n")}` : ""),
      );
    }

    // Tracks.
    let tracks: Track[] = [];
    if (a.title) tracks = await rawSearch(a.artist ? { track_name: [a.title], artist: [a.artist] } : { track_name: [a.title] });
    if (a.title && !tracks.length) tracks = await rawSearch({ track_name: [a.title] });
    if (!a.title && a.query) {
      tracks = await rawSearch({ any: [a.query] });
      const split = await splitArtist(a.query);
      if (split?.rest) tracks = [...byArtist(await rawSearch({ track_name: [split.rest] }), split.artist.name ?? ""), ...tracks];
    }
    const seen = new Set<string>();
    tracks = rankTracks(tracks.filter((t) => !seen.has(t.uri) && seen.add(t.uri)), a.title ?? a.query, a.artist).slice(0, limit);
    if (tracks.length) lines.push(`Tracks:\n${tracks.map((t) => `  ${formatTrack(t)}  (${t.uri})`).join("\n")}`);

    return text(lines.length ? lines.join("\n\n") : "No matches.");
  },
};

// ---------------------------------------------------------------------------
// Tool: play
// ---------------------------------------------------------------------------

const playTool: CustomTool = {
  definition: {
    name: "mopidy__play",
    description:
      "Plays music on Mopidy (the home speakers). For a song give `title` and, if known, `artist` — or free text " +
      "`query` like \"bohemian rhapsody queen\". `artist` alone plays all of that artist's tracks (consider " +
      "shuffle: true); `artist` + `album` plays an album. Or give a `playlist` name, or exact `uris` from " +
      "mopidy__search. With no arguments, resumes playback. " +
      "`mode`: next (default — play after the current track, keeping the queue; starts at once if nothing is playing), " +
      "replace (clear the queue and play now — use when asked to play something right away / instead), queue (append to the end).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Free text: song title, artist, or 'artist title'" },
        title: { type: "string", description: "Track title" },
        artist: { type: "string", description: "Artist name" },
        album: { type: "string", description: "Album name (with artist): plays the whole album" },
        playlist: { type: "string", description: "Name of a Mopidy playlist to play (see mopidy__list_playlists)" },
        uris: { type: "array", items: { type: "string" }, description: "Exact Mopidy URIs (track, album, artist, playlist)" },
        mode: { type: "string", enum: ["replace", "next", "queue"], description: "How to add to the queue (default next)" },
        shuffle: { type: "boolean", description: "Turn shuffle on or off" },
      },
      required: [],
    },
  },
  handler: async (args) => {
    const mode = str(args.mode) ?? "next";
    if (!["replace", "next", "queue"].includes(mode)) throw new Error(`Unknown mode "${mode}"`);

    const a: SearchArgs = { query: str(args.query), artist: str(args.artist), title: str(args.title), album: str(args.album) };
    const playlistName = str(args.playlist);
    let uris = Array.isArray(args.uris) ? args.uris.filter((u): u is string => typeof u === "string" && !!u) : [];
    let label = "";
    let alsoFound: Track[] = [];

    if (!uris.length && playlistName) {
      const pl = await findPlaylist(playlistName);
      if (!pl) throw new Error(`No playlist matching "${playlistName}". Use mopidy__list_playlists.`);
      const items = await rpc<Ref[]>("core.playlists.get_items", { uri: pl.uri });
      uris = (items ?? []).map((r) => r.uri);
      if (!uris.length) throw new Error(`Playlist "${pl.name}" is empty.`);
      label = `playlist "${pl.name}" (${uris.length} tracks)`;
    } else if (!uris.length && (a.query || a.artist || a.title || a.album)) {
      const r = await resolve(a);
      if (r.kind === "none") return text("No matching music found. Try mopidy__search with other terms.");
      if (r.kind === "track") {
        uris = [r.track.uri];
        label = formatTrack(r.track);
        alsoFound = r.alternatives;
      } else if (r.kind === "artist") {
        uris = [r.artist.uri];
        label = `all tracks by ${r.artist.name}`;
      } else {
        uris = [r.album.uri];
        label = `album "${r.album.name}" by ${r.artist.name}`;
      }
    }

    if (typeof args.shuffle === "boolean") await rpc("core.tracklist.set_random", { value: args.shuffle });

    if (!uris.length) {
      // Nothing to add: resume / start whatever is queued.
      const state = await rpc<string>("core.playback.get_state");
      if (state === "paused") await rpc("core.playback.resume");
      else if (state === "stopped") await rpc("core.playback.play");
      const current = await rpc<Track | null>("core.playback.get_current_track");
      return text(current ? `Playing: ${formatTrack(current)}` : "Queue is empty — nothing to play.");
    }

    const added = await enqueue(uris, mode);
    if (!added.length) throw new Error(`Mopidy could not add ${uris.join(", ")}`);
    const count = added.length > 1 && !label.includes("tracks)") ? ` (${added.length} tracks)` : "";
    const what = (label || (added.length === 1 ? formatTrack(added[0].track) : "tracks")) + count;
    const verb = mode === "replace" ? "Now playing" : mode === "next" ? "Playing next" : "Queued";
    const alt = alsoFound.length ? `\nOther matches:\n${alsoFound.map((t) => `  ${formatTrack(t)}  (${t.uri})`).join("\n")}` : "";
    return text(`${verb}: ${what}${alt}`);
  },
};

// ---------------------------------------------------------------------------
// Tool: now_playing
// ---------------------------------------------------------------------------

const nowPlayingTool: CustomTool = {
  definition: {
    name: "mopidy__now_playing",
    description: "Shows what Mopidy is playing: state, current track and position, volume, and the next few queued tracks.",
    inputSchema: {
      type: "object",
      properties: {
        upcoming: { type: "number", description: "How many upcoming tracks to list (default 5)" },
      },
      required: [],
    },
  },
  handler: async (args) => {
    const upcoming = typeof args.upcoming === "number" && args.upcoming >= 0 ? Math.floor(args.upcoming) : 5;
    const [state, current, position, volume, index, random, repeat] = await Promise.all([
      rpc<string>("core.playback.get_state"),
      rpc<Track | null>("core.playback.get_current_track"),
      rpc<number | null>("core.playback.get_time_position"),
      rpc<number | null>("core.mixer.get_volume"),
      rpc<number | null>("core.tracklist.index"),
      rpc<boolean>("core.tracklist.get_random"),
      rpc<boolean>("core.tracklist.get_repeat"),
    ]);
    const lines = [`State: ${state}`];
    if (current) {
      const pos = position ? `${duration(position)}${current.length ? ` / ${duration(current.length)}` : ""}` : "";
      lines.push(`Track: ${formatTrack(current)}${pos ? `  @ ${pos}` : ""}`);
    }
    lines.push(`Volume: ${volume ?? "?"}  shuffle=${random ? "on" : "off"}  repeat=${repeat ? "on" : "off"}`);
    if (upcoming > 0) {
      const start = index === null ? 0 : index + 1;
      const next = await rpc<TlTrack[]>("core.tracklist.slice", { start, end: start + upcoming });
      if (next.length) lines.push(`Up next:\n${next.map((t, i) => `  ${i + 1}. ${formatTrack(t.track)}`).join("\n")}`);
    }
    return text(lines.join("\n"));
  },
};

// ---------------------------------------------------------------------------
// Tool: control
// ---------------------------------------------------------------------------

const controlTool: CustomTool = {
  definition: {
    name: "mopidy__control",
    description:
      "Controls Mopidy playback: pause, resume, stop, next, previous, clear the queue, and/or set the volume (0-100) " +
      "or change it relatively (volume_change, e.g. -10).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["pause", "resume", "stop", "next", "previous", "clear"] },
        volume: { type: "number", description: "Absolute volume 0-100" },
        volume_change: { type: "number", description: "Relative volume change, e.g. 10 or -10" },
      },
      required: [],
    },
  },
  handler: async (args) => {
    const action = str(args.action);
    const done: string[] = [];
    if (action) {
      const methods: Record<string, string> = {
        pause: "core.playback.pause",
        resume: "core.playback.resume",
        stop: "core.playback.stop",
        next: "core.playback.next",
        previous: "core.playback.previous",
        clear: "core.tracklist.clear",
      };
      const method = methods[action];
      if (!method) throw new Error(`Unknown action "${action}"`);
      if (action === "resume" && (await rpc<string>("core.playback.get_state")) === "stopped") await rpc("core.playback.play");
      else await rpc(method);
      done.push(action);
    }
    let volume: number | undefined;
    if (typeof args.volume === "number") volume = args.volume;
    else if (typeof args.volume_change === "number") {
      const cur = (await rpc<number | null>("core.mixer.get_volume")) ?? 0;
      volume = cur + args.volume_change;
    }
    if (volume !== undefined) {
      volume = Math.max(0, Math.min(100, Math.round(volume)));
      await rpc("core.mixer.set_volume", { volume });
      done.push(`volume=${volume}`);
    }
    if (!done.length) throw new Error("Give an action and/or volume / volume_change.");
    const current = await rpc<Track | null>("core.playback.get_current_track");
    const state = await rpc<string>("core.playback.get_state");
    return text(`Done: ${done.join(", ")}. State: ${state}${current ? ` — ${formatTrack(current)}` : ""}`);
  },
};

// ---------------------------------------------------------------------------
// Tool: list_playlists
// ---------------------------------------------------------------------------

const listPlaylistsTool: CustomTool = {
  definition: {
    name: "mopidy__list_playlists",
    description: "Lists Mopidy playlists (local m3u + Jellyfin). Play one with mopidy__play { playlist: <name> }.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  handler: async () => {
    const lists = await rpc<Ref[]>("core.playlists.as_list");
    if (!lists.length) return text("No playlists.");
    return text(`Playlists (${lists.length}):\n${lists.map((p) => `  ${p.name ?? p.uri}  (${p.uri})`).join("\n")}`);
  },
};

export const mopidyTools: CustomTool[] = [searchTool, playTool, nowPlayingTool, controlTool, listPlaylistsTool];
