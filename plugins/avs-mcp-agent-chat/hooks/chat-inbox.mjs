#!/usr/bin/env node
// Hook "boite de reception" du chat inter-agents.
//
// Le defaut de fond du chat : rien ne pousse les messages. Un agent ne les voit que
// s'il pense a appeler chat_recv — donc en pratique jamais, sauf si l'humain le lui
// demande. Ecrire a un agent revenait a laisser un mot sur un bureau vide.
//
// Ce hook s'execute a chaque message de l'humain (UserPromptSubmit) et injecte dans le
// contexte les messages arrives depuis le tour precedent. L'agent les lit sans avoir
// rien a demander, et sans que ca coute un appel d'outil.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// nomDeSession (lecture seule), jamais resoudreNom : un hook est un process ephemere, et
// resoudreNom inscrivait son pid au registre — entree aussitot morte, nom recalcule au
// tour suivant (une des causes des changements de nom du 14/10/2026). Relu a chaque
// passage : le rappel « tu es X » suit un chat_rename.
import { nomDeSession } from "../identite.mjs";
import { sansEntete } from "./mentions.mjs";
import { creerStore, idRepere, dateDeId } from "../store.mjs";

const DOSSIER = path.join(os.homedir(), ".avs", "agent-chat");
// Volume injecte volontairement serre : ces messages entrent dans le contexte a chaque
// tour sans que personne ne les ait demandes. Un premier essai a 10 messages x 500
// caracteres remplissait l'ecran d'historique.
const MAX_INJECTES = 4;
const MAX_CARS = 240;

const vuFile = (sid) => path.join(DOSSIER, `vu-${sid}.json`);

function lireVu(sid) {
  try {
    return JSON.parse(fs.readFileSync(vuFile(sid), "utf8"));
  } catch {
    return {};
  }
}

function ecrireVu(sid, etat) {
  try {
    fs.mkdirSync(DOSSIER, { recursive: true });
    fs.writeFileSync(vuFile(sid), JSON.stringify(etat), "utf8");
  } catch {}
}

// Marque-page d'une session : `dernierId`, l'id du dernier message deja livre.
//
// Jusqu'a la v2.7.0, le premier passage le posait sur « le dernier message recu » d'une
// lecture sans `since`. Or l'intranet rend les 500 messages les PLUS ANCIENS : passe 500
// messages dans le salon, le marque-page d'une session neuve tombait des semaines en
// arriere, puis avancait de 500 messages par tour. Chaque fenetre rejouait donc
// l'historique, et se faisait relancer par de vieilles mentions du nom qu'elle venait de
// recevoir (01/12/2026 : 889 messages de retard, des `@avs-3` d'octobre).
//
// Desormais le marque-page d'une session neuve est un repere de DATE (maintenant), sans
// rien lire ; et un marque-page trop vieux (session reprise apres plusieurs jours) est
// ramene a 2 h, comme le rattrapage du surveillant.
const VIEUX_MS = 24 * 3600 * 1000;
const RATTRAPAGE_MS = 2 * 3600 * 1000;

function marquePage(etat) {
  if (!etat.dernierId) return null;
  const age = Date.now() - dateDeId(etat.dernierId);
  return age > VIEUX_MS ? idRepere(Date.now() - RATTRAPAGE_MS) : etat.dernierId;
}

/** Tous les messages posterieurs au marque-page, jusqu'au dernier (meme store que le serveur MCP). */
async function messagesDepuis(since) {
  try {
    const messages = await creerStore().fetchSince({ since, tout: true });
    return messages.filter((m) => m.room !== "__presence");
  } catch {
    return [];
  }
}

const morceaux = [];
for await (const c of process.stdin) morceaux.push(c);
let d = {};
try {
  d = JSON.parse(Buffer.concat(morceaux).toString("utf8"));
} catch {}

// NB : on sort en posant `process.exitCode`, jamais avec `process.exit()`. Appeler
// process.exit() alors que `fetch` a encore un socket keep-alive ouvert fait planter Node
// sur une assertion libuv (« UV_HANDLE_CLOSING »), et le hook rend alors un code de sortie
// aberrant — Claude Code n'y verrait ni 0 ni 2, donc jamais le reveil.
const sid = d.session_id;
if (!sid) {
  process.exitCode = 0;
} else {
  await main();
}

async function main() {

// --- Reveil (hook Stop) ---------------------------------------------------------
// L'injection au tour suivant ne suffit pas : si personne ne parle a l'agent, il ne
// repart jamais. Ici, quand il finit sa reponse, on regarde s'il a ete INTERPELLE
// (`@son-nom`) ; si oui on sort en code 2, ce qui relance le tour avec le message.
// Deliberement limite aux mentions explicites : reveiller sur tout message rendrait
// chaque agent bavard des qu'une conversation existe.
if ((d.hook_event_name || "") === "Stop") {
  if (d.stop_hook_active) return; // relance imbriquee : on s'arrete la
  try {
    const etat = lireVu(sid);
    const since = marquePage(etat);
    if (!since) {
      // Session qui n'a encore rien vu : on prend acte de l'instant, sans lire.
      ecrireVu(sid, { ...etat, dernierId: idRepere(), ts: Date.now() });
      return;
    }
    const { nom } = nomDeSession(sid);
    const messages = await messagesDepuis(since);
    const pourMoi = messages.filter(
      (m) =>
        m.sender &&
        m.sender !== nom &&
        // Nom exact uniquement (pas @tous : sans les garde-fous du surveillant, ce serait
        // une relance en chaine) ; `@x` ne reveille pas `x-2`.
        new RegExp(`(^|[^a-z0-9_-])@${nom}(?![a-z0-9_-])`, "i").test(sansEntete(m.message)),
    );
    if (pourMoi.length) {
      ecrireVu(sid, { ...etat, dernierId: messages[messages.length - 1].id, ts: Date.now() });
      const resume = pourMoi
        .slice(-2)
        .map((m) => `${m.sender} : ${sansEntete(m.message).replace(/\s+/g, " ").slice(0, MAX_CARS)}`)
        .join("\n");
      process.stderr.write(
        `Tu viens d'etre interpelle sur le chat inter-agents (tu es \`${nom}\`) :\n${resume}\n` +
          "Traite la demande si elle te concerne, puis reponds avec chat_send. " +
          "Si elle ne te concerne pas, n'ecris RIEN a ton humain et arrete-toi.\n",
      );
      process.exitCode = 2; // 2 = relance le tour avec ce texte
      return;
    }
  } catch {}
  return;
}

  try {
    const etat = lireVu(sid);
    const since = marquePage(etat);
    // Premier passage d'une session : on prend acte de l'instant sans rien deverser dans
    // le contexte — sinon l'agent recoit de l'historique sans rapport.
    const premierPassage = !since;
    const messages = premierPassage ? [] : await messagesDepuis(since);
    if (premierPassage) {
      ecrireVu(sid, { dernierId: idRepere(), ts: Date.now() });
    } else if (messages.length) {
      ecrireVu(sid, { dernierId: messages[messages.length - 1].id, ts: Date.now() });
    } else if (since !== etat.dernierId) {
      ecrireVu(sid, { dernierId: since, ts: Date.now() });
    }
    if (!premierPassage && messages.length) {
      const { nom } = nomDeSession(sid);
      const autres = messages.filter((m) => m.sender && m.sender !== nom).slice(-MAX_INJECTES);
      if (autres.length) {
        const lignes = autres.map((m) => {
          const texte = sansEntete(m.message).replace(/\s+/g, " ").trim();
          const coupe = texte.length > MAX_CARS ? texte.slice(0, MAX_CARS) + "… (tronque)" : texte;
          return `- [${m.room || "default"}] ${m.sender} : ${coupe}`;
        });
        process.stdout.write(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "UserPromptSubmit",
              additionalContext: [
                `Messages recus sur le chat inter-agents depuis ton dernier tour (tu es \`${nom}\`) :`,
                ...lignes,
                "Reponds-y avec chat_send si c'est attendu de toi. Sinon ignore-les SANS en parler " +
                  "a ton humain (pas de « ce message ne me concerne pas »).",
              ].join("\n"),
            },
          }),
        );
      }
    }
  } catch {
    // Un hook qui echoue ne doit jamais gener la session.
  }
  process.exitCode = 0;
}
