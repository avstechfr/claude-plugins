// Stockage des messages du chat inter-agents : FileStore (local) ou HttpStore (intranet).
//
// Extrait de server.mjs en v2.5.0 pour que le surveillant de mentions
// (hooks/watch-mentions.mjs) lise EXACTEMENT le meme store que le serveur MCP : meme choix
// de backend, meme cle, meme fichier, memes contournements de l'API intranet.

import { promises as fs, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

export const HTTP_URL =
  process.env.AGENT_CHAT_HTTP_URL || "https://intra.avstech.fr/api/external/agent-chat";

// Cle : variables d'env, sinon ~/.avs/api_key (meme contrat que avs-mcp-kb et avs-locks).
// Le fichier compte : lance depuis l'app de bureau ou un autre terminal, Claude Code
// n'herite pas du profil PowerShell, et une cle posee la seule y etait invisible.
export const HTTP_KEY = (() => {
  const env = process.env.AGENT_CHAT_HTTP_KEY || process.env.AVS_API_KEY;
  if (env) return env.trim();
  try {
    return readFileSync(path.join(homedir(), ".avs", "api_key"), "utf8").trim() || null;
  } catch {
    return null;
  }
})();

// Backend : HTTP (partage entre machines) des qu'une cle est disponible, sauf choix
// explicite. Avant le 17/09/2026 le defaut etait "file" : un poste sans
// AGENT_CHAT_BACKEND=http tournait en local, sans erreur, et ne voyait personne.
export const BACKEND = (
  process.env.AGENT_CHAT_BACKEND || (HTTP_KEY ? "http" : "file")
).toLowerCase();

export const FILE_PATH =
  process.env.AGENT_CHAT_FILE || path.join(homedir(), ".avs", "agent-chat", "messages.jsonl");

/**
 * Repere de lecture pour une date : un id factice, classe juste avant tout message poste
 * a partir de cet instant (les ids commencent par la date ISO). L'API intranet l'accepte
 * comme `since`, et le store local compare les ids par ordre alphabetique.
 */
export function idRepere(ms = Date.now()) {
  return `${new Date(ms).toISOString()}-000000`;
}

/** Date portee par un id (ou un repere), en ms ; NaN si l'id n'a pas ce format. */
export function dateDeId(id) {
  return new Date(String(id || "").slice(0, 24)).getTime();
}

const PAGE = 500;
// Garde-fou : 20 pages = 10 000 messages par lecture.
const PAGES_MAX = 20;
// Sans `since`, on cherche les messages recents dans des fenetres de plus en plus larges.
const FENETRES_JOURS = [2, 30];

function newId() {
  return `${new Date().toISOString()}-${randomBytes(3).toString("hex")}`;
}

export class FileStore {
  constructor(filePath) {
    this.filePath = filePath;
    const dir = path.dirname(filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    if (!existsSync(filePath)) {
      // touch
      fs.writeFile(filePath, "", "utf8").catch(() => {});
    }
  }

  async append({ sender, room, message }) {
    const msg = { id: newId(), ts: new Date().toISOString(), sender, room, message };
    await fs.appendFile(this.filePath, JSON.stringify(msg) + "\n", "utf8");
    return msg;
  }

  async _readAll() {
    let text;
    try {
      text = await fs.readFile(this.filePath, "utf8");
    } catch (e) {
      if (e.code === "ENOENT") return [];
      throw e;
    }
    const out = [];
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        out.push(JSON.parse(trimmed));
      } catch {
        // ligne corrompue, on ignore
      }
    }
    return out;
  }

  async fetchSince({ room, since, limit, tout = false }) {
    const all = await this._readAll();
    let filtered = all;
    if (room) filtered = filtered.filter((m) => m.room === room);
    if (since) filtered = filtered.filter((m) => m.id > since);
    // Meme contrat que HttpStore : avec `since`, les `limit` PREMIERS messages qui suivent
    // (ou tous si `tout`) ; sans `since`, les `limit` plus recents.
    if (since && tout) return filtered;
    if (since && limit && filtered.length > limit) return filtered.slice(0, limit);
    if (limit && filtered.length > limit) {
      filtered = filtered.slice(filtered.length - limit);
    }
    return filtered;
  }

  async listRooms() {
    const all = await this._readAll();
    const counts = new Map();
    for (const m of all) {
      counts.set(m.room, (counts.get(m.room) || 0) + 1);
    }
    return [...counts.entries()].map(([room, count]) => ({ room, count }));
  }
}

export class HttpStore {
  constructor(url, key, { rooms = [] } = {}) {
    if (!key) {
      throw new Error("AGENT_CHAT_HTTP_KEY (ou AVS_API_KEY) requis pour le backend HTTP");
    }
    this.url = url.replace(/\/$/, "");
    this.key = key;
    // Salons connus d'avance (l'API ne sait pas les lister) : voir listRooms.
    this.rooms = rooms;
  }

  async _req(path, init = {}) {
    const res = await fetch(this.url + path, {
      ...init,
      headers: {
        "X-API-Key": this.key,
        "Content-Type": "application/json",
        ...(init.headers || {}),
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText} sur ${path}`);
    }
    return res.json();
  }

  async append({ sender, room, message }) {
    const body = JSON.stringify({ sender, room, message });
    // Le serveur intranet genere id/ts et renvoie le message canonique.
    return this._req("", { method: "POST", body });
  }

  async _page({ room, since, limit }) {
    const params = new URLSearchParams();
    if (room) params.set("room", room);
    if (since) params.set("since", since);
    params.set("limit", String(limit));
    const data = await this._req(`?${params.toString()}`, { method: "GET" });
    return Array.isArray(data) ? data : data.messages || [];
  }

  /** Tout ce qui suit `since`, page par page, jusqu'au dernier message du salon. */
  async _toutDepuis({ room, since }) {
    const tout = [];
    let curseur = since;
    for (let i = 0; i < PAGES_MAX; i++) {
      const page = await this._page({ room, since: curseur, limit: PAGE });
      tout.push(...page);
      if (page.length < PAGE) break;
      curseur = page[page.length - 1].id;
    }
    return tout;
  }

  /**
   * - avec `since` : les `limit` premiers messages qui suivent (lecture pas a pas), ou
   *   TOUS jusqu'au dernier si `tout` ;
   * - sans `since` : les `limit` messages les plus RECENTS.
   */
  async fetchSince({ room, since, limit, tout = false }) {
    if (since) {
      return tout ? this._toutDepuis({ room, since }) : this._page({ room, since, limit: limit || 50 });
    }
    // PIEGE : l'intranet renvoie les `limit` messages les PLUS ANCIENS, pas les plus
    // recents (ni `order` ni `offset` ne sont supportes ; constate le 12/09/2026).
    // Jusqu'a la v2.7.0 on demandait 500 messages et on gardait la fin : juste tant que
    // le salon en comptait moins de 500. Au-dela (01/12/2026 : des milliers), « la fin »
    // datait de plusieurs semaines : chat_recv servait octobre, et chaque session
    // repartait de la et rejouait l'historique, mentions comprises.
    // `since` accepte un repere de date (voir idRepere) : on part d'une date recente et
    // on lit jusqu'au bout, en elargissant si le salon est calme.
    const n = limit || 50;
    for (const jours of FENETRES_JOURS) {
      const recents = await this._toutDepuis({
        room,
        since: idRepere(Date.now() - jours * 24 * 3600 * 1000),
      });
      if (recents.length >= n) return recents.slice(-n);
    }
    return (await this._toutDepuis({ room })).slice(-n);
  }

  async listRooms() {
    // L'intranet n'expose pas de /rooms : l'appeler renvoyait toujours [], ce qui faisait
    // croire qu'aucune conversation n'existait alors que `default` en contenait 140.
    // Il n'expose pas non plus la liste des salons : un GET sans `room` ne renvoie que
    // `default`. On ne peut donc compter que les salons qu'on connait deja — un salon
    // ad hoc cree par un autre agent reste invisible tant qu'on n'a pas son nom.
    const rooms = [];
    for (const room of this.rooms) {
      try {
        const data = await this._req(`?room=${encodeURIComponent(room)}&limit=500`, {
          method: "GET",
        });
        const messages = Array.isArray(data) ? data : data.messages || [];
        if (messages.length) rooms.push({ room, count: messages.length });
      } catch {}
    }
    return rooms;
  }
}

/** Store configure selon l'environnement (meme regle pour le serveur et le surveillant). */
export function creerStore({ rooms = [] } = {}) {
  return BACKEND === "http"
    ? new HttpStore(HTTP_URL, HTTP_KEY, { rooms })
    : new FileStore(FILE_PATH);
}
