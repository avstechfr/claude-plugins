// HttpStore face a une API qui se comporte comme l'intranet : `limit` rend les messages
// les PLUS ANCIENS apres `since`, sans `order` ni `offset`. Regression du 01/12/2026 : passe
// 500 messages dans le salon, « les derniers messages » dataient de plusieurs semaines.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { HttpStore, idRepere, dateDeId } from "../store.mjs";

const HEURE = 3600 * 1000;

/** Faux intranet : `messages` tries par id, GET ?since=&limit= rend les plus anciens. */
async function fauxIntranet(messages) {
  const appels = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    const since = u.searchParams.get("since");
    const limit = Number(u.searchParams.get("limit") || 50);
    appels.push({ since, limit });
    const suite = since ? messages.filter((m) => m.id > since) : messages;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ room: "default", messages: suite.slice(0, limit) }));
  });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  return {
    store: new HttpStore(`http://127.0.0.1:${srv.address().port}`, "cle-de-test"),
    appels,
    fin: () => new Promise((ok) => srv.close(ok)),
  };
}

/** `n` messages regulierement espaces, le dernier date de `finMs`. */
function salon(n, debutMs, finMs) {
  const pas = (finMs - debutMs) / Math.max(n - 1, 1);
  return Array.from({ length: n }, (_, i) => {
    const ts = new Date(debutMs + i * pas).toISOString();
    return { id: `${ts}-${String(i).padStart(6, "0")}`, ts, sender: "x", room: "default", message: `m${i}` };
  });
}

test("idRepere : classe avant les messages de l'instant, relu par dateDeId", () => {
  const t = Date.parse("2026-12-01T09:00:00.000Z");
  assert.equal(idRepere(t), "2026-12-01T09:00:00.000Z-000000");
  assert.ok(idRepere(t) < "2026-12-01T09:00:00.000Z-a1b2c3");
  assert.equal(dateDeId(idRepere(t)), t);
  assert.ok(Number.isNaN(dateDeId("pas-un-id")));
});

test("sans since : les plus RECENTS, meme avec des milliers de messages", async () => {
  const maintenant = Date.now();
  const messages = salon(3000, maintenant - 60 * 24 * HEURE, maintenant - 1000);
  const { store, fin } = await fauxIntranet(messages);
  try {
    const recus = await store.fetchSince({ limit: 50 });
    assert.equal(recus.length, 50);
    assert.equal(recus.at(-1).id, messages.at(-1).id);
    assert.equal(recus[0].id, messages.at(-50).id);
  } finally {
    await fin();
  }
});

test("sans since : salon calme, on elargit jusqu'a retrouver les derniers", async () => {
  const maintenant = Date.now();
  // 1200 messages, tous vieux de 40 a 100 jours : rien dans les fenetres recentes.
  const messages = salon(1200, maintenant - 100 * 24 * HEURE, maintenant - 40 * 24 * HEURE);
  const { store, fin } = await fauxIntranet(messages);
  try {
    const recus = await store.fetchSince({ limit: 20 });
    assert.equal(recus.length, 20);
    assert.equal(recus.at(-1).id, messages.at(-1).id);
  } finally {
    await fin();
  }
});

test("avec since : pas a pas par defaut, tout jusqu'au dernier avec `tout`", async () => {
  const maintenant = Date.now();
  const messages = salon(1300, maintenant - 24 * HEURE, maintenant - 1000);
  const { store, fin } = await fauxIntranet(messages);
  try {
    const since = messages[99].id;
    const pas = await store.fetchSince({ since, limit: 50 });
    assert.deepEqual(pas.map((m) => m.id), messages.slice(100, 150).map((m) => m.id));
    const tout = await store.fetchSince({ since, tout: true });
    assert.equal(tout.length, 1200);
    assert.equal(tout.at(-1).id, messages.at(-1).id);
  } finally {
    await fin();
  }
});
