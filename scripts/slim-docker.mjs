/**
 * Docker-Images schlank halten: löscht in einem node_modules-Ordner, was zur Laufzeit nie geladen wird.
 *   node scripts/slim-docker.mjs web    <ordner>   → Next-Standalone (.next/standalone)
 *   node scripts/slim-docker.mjs worker <ordner>   → Worker/Setup (Produktions-Abhängigkeiten)
 * Grundlage sind die Ausschlüsse aus trace-excludes.json (Prisma-Engines für fremde Datenbanken usw.).
 * Der Worker behält die Prisma-CLI (für `prisma migrate deploy`).
 */
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const [mode, root] = process.argv.slice(2);
if (!["web", "worker"].includes(mode) || !root) {
  console.error("Aufruf: node scripts/slim-docker.mjs web|worker <ordner>");
  process.exit(1);
}

const patterns = JSON.parse(readFileSync(new URL("../trace-excludes.json", import.meta.url), "utf8")).filter(
  // Prisma-CLI braucht der Worker für Migrationen
  (p) => mode === "web" || !/^node_modules\/(prisma|@prisma\/engines)\//.test(p),
);
// sharp lädt auf Alpine ohnehin nicht (Next liefert dann das Originalbild) – der Worker braucht es gar nicht
patterns.push("node_modules/sharp/**", "node_modules/@img/**", "node_modules/**/*.map");
if (mode === "worker") {
  patterns.push(
    "node_modules/@next/swc-*/**", // Compiler – nur zum Bauen
    "node_modules/@phosphor-icons/**", // Symbole der Web-Oberfläche
    "node_modules/@dnd-kit/**",
    "node_modules/@anthropic-ai/**", // KI läuft nur in der Web-App
  );
}

const toRe = (g) =>
  new RegExp("^" + g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*") + "$");
const res = patterns.map(toRe);

let files = 0;
let bytes = 0;
function walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    const rel = relative(root, full).split("\\").join("/");
    if (e.isDirectory()) walk(full);
    else if (res.some((r) => r.test(rel))) {
      bytes += statSync(full).size;
      rmSync(full);
      files++;
    }
  }
}
walk(join(root, "node_modules"));
console.log(`[slim-docker] ${mode}: ${files} Dateien, ${(bytes / 1048576).toFixed(1)} MB entfernt`);
