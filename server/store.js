// Per-project memory that outlives runs: the NeedInfo bugs on hold. A bug the agent decided is
// "needinfo" stays with the user (send the question to the tester, answer it, or release it);
// later runs of the same project do not give it to the agent again until new information arrives.
//   data/projects/<key>.json  { key, name, path, holds: { <bugId>: hold } }
//   hold = { summary, link, server, comment, question, runId, at, others, state, sent }
//     others: comments by other people when it was decided; state: "STATUS RESOLUTION" then;
//     sent: null | { at, after, result, attached } once the NeedInfo comment is on Bugzilla.
//   data/projects/<key>/  scratch plan.json for sending a NeedInfo outside any run.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const projectKey = repo => crypto.createHash("sha1").update(path.resolve(String(repo))).digest("hex").slice(0, 12);

export function createProjectStore(dataDir) {
  const dir = path.join(dataDir, "projects");
  fs.mkdirSync(dir, { recursive: true });
  const entries = new Map();
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const entry = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      if (entry.key && entry.path) entries.set(entry.key, { ...entry, holds: entry.holds || {} });
    } catch { /* not a project file */ }
  }
  const write = entry => fs.writeFileSync(path.join(dir, entry.key + ".json"), JSON.stringify(entry, null, 2));
  const holdsOf = repo => (entries.get(projectKey(repo)) || { holds: {} }).holds;

  return {
    find: key => entries.get(key) || null,
    all: () => [...entries.values()],
    holds: holdsOf,
    hold: (repo, bugId) => holdsOf(repo)[String(bugId)] || null,
    setHold(repo, bugId, hold, name) {
      const key = projectKey(repo);
      if (!entries.has(key)) entries.set(key, { key, name: name || path.basename(repo), path: repo, holds: {} });
      const entry = entries.get(key);
      entry.holds[String(bugId)] = hold;
      write(entry);
      return hold;
    },
    dropHold(repo, bugId) {
      const entry = entries.get(projectKey(repo));
      if (!entry || !entry.holds[String(bugId)]) return false;
      delete entry.holds[String(bugId)];
      write(entry);
      return true;
    },
    sendDir: repo => path.join(dir, projectKey(repo)),
  };
}
