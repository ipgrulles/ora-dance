// Backend for "תחרות אורה לריקודים מוזרים" — no login needed.
// Stores dance videos (in 2MB chunks), entries and votes in Netlify Blobs.
import { getStore } from "@netlify/blobs";

const CH = 2 * 1024 * 1024;          // chunk size (must match the studio page)
const MAX_CHUNKS = 16;               // ~32MB max per video
// Only a SHA-256 fingerprint of the admin key is kept here, so the key itself stays secret.
const ADMIN_HASH = "4e85fc5efe0daffe624f0eb055c867f87e540c9aa9a31d09616ad3a401254ca9";
const isAdmin = async (k) => {
  if (!k) return false;
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(k)));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("") === ADMIN_HASH;
};

const ID = /^[a-z0-9]{8,32}$/;
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
const clean = (s, n) => String(s ?? "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, n);

export default async (req) => {
  const store = getStore({ name: "ora", consistency: "strong" });
  const url = new URL(req.url);
  const parts = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);
  const route = parts[0] || "";

  try {
    // ---- everything the page needs: dances + votes
    if (req.method === "GET" && route === "state") {
      const [e, b] = await Promise.all([store.list({ prefix: "e/" }), store.list({ prefix: "b/" })]);
      const entries = (await Promise.all(e.blobs.map((x) => store.get(x.key, { type: "json" })))).filter(Boolean)
        .map(({ device, ...pub }) => pub);
      const ballots = {};
      await Promise.all(b.blobs.map(async (x) => {
        const v = await store.get(x.key, { type: "json" });
        if (v) ballots[x.key.slice(2)] = { g: v.g || null, s: v.s || null, b: v.b || null };
      }));
      entries.sort((a, b) => b.at - a.at);
      return json({ entries, ballots });
    }

    // ---- upload one chunk of a video: POST /api/chunk?id=..&n=..
    if (req.method === "POST" && route === "chunk") {
      const id = url.searchParams.get("id") || "";
      const n = Number(url.searchParams.get("n"));
      if (!ID.test(id) || !Number.isInteger(n) || n < 0 || n >= MAX_CHUNKS) return json({ error: "bad chunk" }, 400);
      if (await store.get("e/" + id)) return json({ error: "exists" }, 409);
      const buf = await req.arrayBuffer();
      if (!buf.byteLength || buf.byteLength > CH) return json({ error: "bad size" }, 400);
      await store.set(`v/${id}/${n}`, buf);
      return json({ ok: true });
    }

    // ---- finish an upload: POST /api/entry {id,name,role,title,type,size,device}
    if (req.method === "POST" && route === "entry") {
      const d = await req.json();
      const id = String(d.id || "");
      const size = Number(d.size);
      if (!ID.test(id) || !Number.isFinite(size) || size <= 0 || size > CH * MAX_CHUNKS) return json({ error: "bad entry" }, 400);
      const chunks = Math.ceil(size / CH);
      for (let i = 0; i < chunks; i++) {
        const m = await store.getMetadata(`v/${id}/${i}`);
        if (!m) return json({ error: "missing chunk " + i }, 400);
      }
      const name = clean(d.name, 40);
      if (!name) return json({ error: "name" }, 400);
      const type = /^video\/(mp4|webm|quicktime)$/.test(String(d.type).split(";")[0]) ? String(d.type).split(";")[0] : "video/mp4";
      const entry = {
        id, name, role: clean(d.role, 20), title: clean(d.title, 60),
        type, size, chunks, at: Date.now(), device: clean(d.device, 40),
      };
      await store.setJSON("e/" + id, entry);
      const { device, ...pub } = entry;
      return json(pub);
    }

    // ---- vote: POST /api/vote {voter,g,s,b}
    if (req.method === "POST" && route === "vote") {
      const d = await req.json();
      const voter = String(d.voter || "");
      if (!ID.test(voter)) return json({ error: "bad voter" }, 400);
      const pick = (x) => (ID.test(String(x || "")) ? String(x) : null);
      await store.setJSON("b/" + voter, { g: pick(d.g), s: pick(d.s), b: pick(d.b), at: Date.now() });
      return json({ ok: true });
    }

    // ---- delete a dance: POST /api/delete {id,device,admin}
    if (req.method === "POST" && route === "delete") {
      const d = await req.json();
      const id = String(d.id || "");
      if (!ID.test(id)) return json({ error: "bad id" }, 400);
      const e = await store.get("e/" + id, { type: "json" });
      if (!e) return json({ ok: true });
      const ok = (await isAdmin(d.admin)) || (e.device && e.device === d.device);
      if (!ok) return json({ error: "forbidden" }, 403);
      await store.delete("e/" + id);
      for (let i = 0; i < (e.chunks || MAX_CHUNKS); i++) await store.delete(`v/${id}/${i}`);
      return json({ ok: true });
    }

    // ---- check admin key: GET /api/admin?key=..
    if (req.method === "GET" && route === "admin") {
      return json({ ok: await isAdmin(url.searchParams.get("key")) });
    }

    // ---- play a video (with Range support for iPhone): GET /api/video/<id>
    if ((req.method === "GET" || req.method === "HEAD") && route === "video") {
      const id = parts[1] || "";
      if (!ID.test(id)) return new Response("not found", { status: 404 });
      const e = await store.get("e/" + id, { type: "json" });
      if (!e) return new Response("not found", { status: 404 });
      const total = e.size;
      const base = { "content-type": e.type, "accept-ranges": "bytes", "cache-control": "public, max-age=31536000, immutable" };
      const range = req.headers.get("range");
      let start = 0, end = total - 1, status = 200;
      if (range) {
        const m = /bytes=(\d*)-(\d*)/.exec(range);
        if (!m) return new Response(null, { status: 416, headers: { "content-range": `bytes */${total}` } });
        if (m[1] === "") { start = Math.max(0, total - Number(m[2])); }
        else { start = Number(m[1]); if (m[2] !== "") end = Number(m[2]); }
        if (start >= total) return new Response(null, { status: 416, headers: { "content-range": `bytes */${total}` } });
        end = Math.min(end, total - 1, start + CH - 1); // at most one chunk's worth per answer
        status = 206;
      }
      const headers = { ...base, "content-length": String(end - start + 1) };
      if (status === 206) headers["content-range"] = `bytes ${start}-${end}/${total}`;
      if (req.method === "HEAD") return new Response(null, { status, headers });
      const first = Math.floor(start / CH), last = Math.floor(end / CH);
      let i = first;
      const body = new ReadableStream({
        async pull(ctrl) {
          if (i > last) { ctrl.close(); return; }
          const buf = new Uint8Array(await store.get(`v/${id}/${i}`, { type: "arrayBuffer" }));
          const from = i === first ? start - i * CH : 0;
          const to = i === last ? end - i * CH + 1 : buf.length;
          ctrl.enqueue(buf.subarray(from, to));
          i++;
        },
      });
      return new Response(body, { status, headers });
    }

    return json({ error: "not found" }, 404);
  } catch (err) {
    console.error(err);
    return json({ error: "server" }, 500);
  }
};

export const config = { path: "/api/*" };
