"use strict";
// Smoke-Test fuer den Tool-Provider: baut die Tool-Liste mit einem
// gefaelschten Controller und prueft, dass alle erwarteten Tools da sind und
// ihre Beschreibungen die kritischen Hinweise tragen.
//
// Warum: die Tool-Texte sind die Schnittstelle zum LLM. Ein fehlendes Tool
// oder ein verlorener Hinweis (z.B. "resolution blank = guenstigste") faellt
// im Betrieb erst auf, wenn das LLM daneben liegt.
//
// Aufruf: npm run build && node scripts/check-tools-smoke.js
const fs = require("fs");
const os = require("os");
const path = require("path");

const outDir = path.join(__dirname, "..");

// Eigener Cache-Ordner VOR dem ersten require: toolsProvider zieht
// directiveStore/libraryStore herein, und deren loadPersisted() macht
// Datei-I/O (inkl. dropLegacyActiveState, das schreiben kann). Ohne diese
// Isolation wuerde der Test die echte Nutzerablage (~/.cache/image-gen)
// anfassen — die anderen Test-Skripte machen es genauso.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "image-gen-tools-smoke-"));
const cleanup = () => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    // Temp-Reste sind kein Testfehler
  }
};
process.env.IMAGE_GEN_CACHE_DIR = path.join(tmpRoot, "cache");

const built = path.join(outDir, "toolsProvider.js");
if (!fs.existsSync(built)) {
  console.error("toolsProvider.js fehlt — erst `npm run build` ausfuehren.");
  process.exit(1);
}
const { toolsProvider } = require(built);

let failures = 0;
function check(name, cond, detail = "") {
  if (cond) {
    console.log(`ok - ${name}`);
  } else {
    failures++;
    console.error(`FAIL - ${name}${detail ? ` (${detail})` : ""}`);
  }
}

// Fake-Controller: liefert die Schema-Defaults (spiegelt src/config.ts).
const defaults = {
  hfApiToken: "",
  defaultModel: "black-forest-labs/FLUX.1-dev",
  defaultEditModel: "black-forest-labs/FLUX.2-dev",
  pollinationsApiKey: "",
  outputDirectory: "~/images",
  rateLimitCooldown: 5000,
  rateLimitDailyCap: 75,
  enableInclinationPrompts: true,
  enableVideo: true,
  enableBallerinaLorebook: true,
};
const ctl = {
  getPluginConfig: () => ({
    get: (key) => defaults[key],
  }),
};

(async () => {
  const tools = await toolsProvider(ctl);
  const byName = new Map(tools.map((t) => [t.name, t]));

  const expected = [
    "generate_image",
    "image_edit",
    "compose_images",
    "generate_video",
    "list_image_directory",
    "list_models",
    "list_loras",
    "inclination_prompt_list",
    "inclination_prompt_manage",
    "inclination_prompt_library",
  ];
  for (const name of expected) {
    check(`Tool vorhanden: ${name}`, byName.has(name));
  }
  check("keine Altnamen mehr im Tool-Set",
    !byName.has("multi_image_edit") && !byName.has("list_output_images"));

  const video = byName.get("generate_video");
  const videoText = JSON.stringify(video?.description ?? "");
  check("generate_video nennt die Aufloesungs-Default-Regel",
    videoText.includes("cheapest") || videoText.includes("guenstigste"),
    videoText.slice(0, 120));
  check("generate_video nennt Backend und Task der Video-Liste",
    videoText.includes("backend='hf'") && videoText.includes("list_models source='video'"),
    videoText.slice(0, 120));

  const models = byName.get("list_models");
  const modelsText = JSON.stringify(models?.description ?? "");
  check("list_models erklaert video_task", modelsText.includes("video_task"));
  check("list_models erklaert die Preisstaffel", modelsText.includes("pollen/s"));

  // Kuratierung: bewusst genau 5 Modelle pro Provider, jede Zeile mit
  // Begruendung (curation_note) — Gegenpol zur Live-Liste.
  const curatedCtx = { status: () => {}, warn: () => {}, signal: { aborted: false }, callId: "curated-probe" };
  const hfCurated = JSON.parse(await models.implementation(
    { source: "curated", provider: "", limit: 20, include_loras: false, include_catalog: false, filter: "" }, curatedCtx));
  check("HF-Kuratliste: 5 Modelle, alle mit curation_note",
    hfCurated.models.length === 5 && hfCurated.models.every((m) => typeof m.curation_note === "string" && m.curation_note.length > 20),
    JSON.stringify(hfCurated.models.map((m) => m.id)));
  const polliCurated = JSON.parse(await models.implementation(
    { source: "pollinations", provider: "", limit: 20, include_loras: false, include_catalog: false, filter: "" }, curatedCtx));
  check("Pollinations-Kuratliste: 5 Modelle, alle mit curation_note",
    polliCurated.models.length === 5 && polliCurated.models.every((m) => typeof m.curation_note === "string" && m.curation_note.length > 20),
    JSON.stringify(polliCurated.models.map((m) => m.id)));
  // Die konfigurierten Defaults muessen in ihrer Kuratliste stehen. Ein
  // Herauswerfen wuerde default_not_in_list ausloesen und das LLM mit einer
  // falschen Fehlkonfigurations-Warnung verwirren (heute nur live geprueft).
  const hfIds = hfCurated.models.map((m) => m.id);
  const polliIds = polliCurated.models.map((m) => m.id);
  check("HF-Kuratliste enthaelt beide konfigurierten Defaults",
    hfIds.includes(defaults.defaultModel) && hfIds.includes(defaults.defaultEditModel) &&
      hfCurated.models.find((m) => m.id === defaults.defaultModel)?.is_default === true,
    JSON.stringify(hfIds));
  check("Pollinations-Kuratliste enthaelt T2I- und Edit-Default",
    polliIds.includes("black-forest-labs/flux.1-schnell") &&
      polliIds.includes("x-ai/grok-imagine-image-2.0") &&
      polliCurated.models.find((m) => m.id === "black-forest-labs/flux.1-schnell")?.is_default === true,
    JSON.stringify(polliIds));
  check("Kuratlisten melden keine fehlenden Defaults",
    !hfCurated.default_not_in_list && !polliCurated.default_not_in_list,
    JSON.stringify([hfCurated.default_not_in_list, polliCurated.default_not_in_list]));

  const edit = byName.get("image_edit");
  const editText = JSON.stringify(edit?.description ?? "");
  check("image_edit nennt den aktuellen Edit-Default",
    editText.includes("grok-imagine-image-2.0"));

  // Functionale Bindung des Manage-Tools: es veraendert den Stack und muss
  // deshalb an den Working Dir SEINER Session binden (nicht an den Broker,
  // nicht an den (none)-Bucket). Ein manage_call ohne Bindung schrieb frueher
  // in den Stack des zuletzt gesehenen Chats — Cross-Bucket-Bug.
  const manageDir = path.join(tmpRoot, "manage-project");
  fs.mkdirSync(manageDir, { recursive: true });
  const ctlManage = {
    getWorkingDirectory: () => manageDir,
    getPluginConfig: () => ({ get: (k) => defaults[k] }),
  };
  const manageTools = await toolsProvider(ctlManage);
  const manage = manageTools.find((t) => t.name === "inclination_prompt_manage");
  const callCtx = { status: () => {}, warn: () => {}, signal: { aborted: false }, callId: "bind-probe" };
  const created = JSON.parse(await manage.implementation(
    { store: "profile", action: "create", name: "scope-probe", description: "probe", prompt: "probe mood" },
    callCtx
  ));
  check("manage.create ohne tool_error", !created.tool_error, JSON.stringify(created));
  await manage.implementation(
    { store: "profile", action: "activate", name: "scope-probe" },
    callCtx
  );
  const manageStack = path.join(manageDir, ".image-gen-inclinations.json");
  check(
    "manage-Aktivierung landet im Working-Dir-Bucket",
    fs.existsSync(manageStack) && fs.readFileSync(manageStack, "utf-8").includes("scope-probe"),
    fs.existsSync(manageStack) ? fs.readFileSync(manageStack, "utf-8") : "keine Stack-Datei im Working Dir"
  );

  if (failures > 0) {
    cleanup();
    console.error(`\n${failures} Tool-Smoke-Check(s) fehlgeschlagen.`);
    process.exit(1);
  }
  console.log(`\nTool-Satz vollstaendig (${tools.length} tools).`);

  // Config-Schalter: enableVideo=false muss generate_video aus dem Set nehmen,
  // die Inclination-Tools aber nicht (sie haben einen eigenen Schalter).
  defaults.enableVideo = false;
  const withoutVideo = await toolsProvider(ctl);
  check(
    "enableVideo=false entfernt generate_video",
    !withoutVideo.some((t) => t.name === "generate_video")
  );
  check(
    "enableVideo=false laesst die Inclination-Tools stehen",
    withoutVideo.some((t) => t.name === "inclination_prompt_manage")
  );
  defaults.enableInclinationPrompts = false;
  const withoutInclinations = await toolsProvider(ctl);
  check(
    "enableInclinationPrompts=false entfernt die drei Inclination-Tools",
    !withoutInclinations.some((t) => t.name.startsWith("inclination_prompt_"))
  );
  check(
    "enableVideo=false laesst list_models (Browsing) stehen",
    withoutVideo.some((t) => t.name === "list_models")
  );

  // Abfrage UNBEDINGT ans Ende: die Schalter-Checks oben liefen frueher nach
  // der Fehler-Abfrage — ein FAIL dort beendete den Prozess mit Exit 0 und
  // test:tools meldete gruen, obwohl die Schalter-Logik defekt war.
  if (failures > 0) {
    cleanup();
    console.error(`\n${failures} Tool-Smoke-Check(s) fehlgeschlagen.`);
    process.exit(1);
  }
  cleanup();
  console.log("\nAll tool-smoke checks passed.");
})();
