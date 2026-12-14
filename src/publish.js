// Copies tracks and Garmin archives from the output dir into the workout repo checkout.
// When the same run was recorded by Garmin and Xiaomi, the Garmin file wins:
// the Xiaomi copy is not written, and an already published one is removed.
import { copyFile, mkdir, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { GARMIN_ARCHIVE_DIR, writeArchiveFile } from "./garmin-archive.js";

export const DUPLICATE_WINDOW_MS = 3 * 60 * 1000;

export function gpxStartMs(xml) {
  const time = String(xml).match(/<time>([^<]+)<\/time>/)?.[1];
  const ms = time ? Date.parse(time) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

export function isGarminFile(name) {
  return name.endsWith("_garmin.gpx");
}

// files: [{ name, start, inRepo, inOut }] → which names to copy from out and which to delete from the repo
export function planPublish(files, windowMs = DUPLICATE_WINDOW_MS) {
  const garminStarts = files.filter((f) => isGarminFile(f.name) && f.start != null).map((f) => f.start);
  const shadowed = (file) =>
    !isGarminFile(file.name) &&
    file.start != null &&
    garminStarts.some((start) => Math.abs(start - file.start) <= windowMs);

  const copy = [];
  const remove = [];
  for (const file of files) {
    if (shadowed(file)) {
      if (file.inRepo) {
        remove.push(file.name);
      }
    } else if (file.inOut) {
      copy.push(file.name);
    }
  }
  return { copy: copy.sort(), remove: remove.sort() };
}

async function listGpx(dir) {
  try {
    return (await readdir(dir)).filter((name) => name.endsWith(".gpx"));
  } catch (error) {
    if (error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

async function* archiveFiles(root, dir = "") {
  let entries;
  try {
    entries = await readdir(path.join(root, dir), { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const name = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* archiveFiles(root, name);
    } else if (entry.isFile() && /\.(fit|json)$/.test(entry.name)) {
      yield name;
    }
  }
}

async function publishGarminArchive(outDir, repoDir) {
  const sourceRoot = path.join(outDir, GARMIN_ARCHIVE_DIR);
  const destinationRoot = path.join(repoDir, GARMIN_ARCHIVE_DIR);
  let copied = 0;
  for await (const name of archiveFiles(sourceRoot)) {
    const source = path.join(sourceRoot, name);
    const destination = path.join(destinationRoot, name);
    if (path.dirname(name) === "activities" && name.endsWith(".json")) {
      const current = JSON.parse(await readFile(source, "utf8"));
      const previous = await readFile(destination, "utf8").then(JSON.parse, (error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      // A temporary endpoint failure may leave an otherwise useful activity partial.
      if (previous) {
        current.fit ??= previous.fit;
        current.details ??= previous.details;
        current.workouts ??= previous.workouts;
        for (const [key, value] of Object.entries(previous.summary ?? {})) {
          current.summary[key] ??= value;
        }
      }
      await writeArchiveFile(destination, current);
    } else {
      await mkdir(path.dirname(destination), { recursive: true });
      await copyFile(source, destination);
    }
    copied += 1;
  }
  return copied;
}

export async function publish(outDir, repoDir, { includeGarminArchive = true } = {}) {
  const byName = new Map();
  for (const [dir, flag] of [[repoDir, "inRepo"], [outDir, "inOut"]]) {
    for (const name of await listGpx(dir)) {
      const entry = byName.get(name) ?? { name, start: null, inRepo: false, inOut: false };
      entry[flag] = true;
      // Read the start once, preferring the fresh copy from out/.
      if (entry.start == null || flag === "inOut") {
        entry.start = gpxStartMs(await readFile(path.join(dir, name), "utf8"));
      }
      byName.set(name, entry);
    }
  }

  const plan = planPublish([...byName.values()]);
  for (const name of plan.copy) {
    await copyFile(path.join(outDir, name), path.join(repoDir, name));
  }
  for (const name of plan.remove) {
    console.log(`Removing Xiaomi duplicate of a Garmin workout: ${name}`);
    await rm(path.join(repoDir, name));
  }
  const garminFiles = includeGarminArchive ? await publishGarminArchive(outDir, repoDir) : 0;
  console.log(JSON.stringify({ copied: plan.copy.length, removedDuplicates: plan.remove.length, garminFiles }));
  return plan;
}

if (process.argv[1] && path.basename(process.argv[1]) === "publish.js") {
  const args = process.argv.slice(2);
  const [outDir = "out", repoDir = "workout-repo"] = args.filter((arg) => arg !== "--gpx-only");
  publish(path.resolve(outDir), path.resolve(repoDir), { includeGarminArchive: !args.includes("--gpx-only") }).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
