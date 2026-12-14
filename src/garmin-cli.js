import path from "node:path";
import { addDays, argValue, loadDotEnv, localIsoDate } from "./cli.js";
import { DEFAULT_BASE_URL, GarminPersonalApiClient } from "./garmin.js";
import { writeGpxFiles } from "./write.js";
import { archiveGarminActivity, archiveGarminWellness, GARMIN_ARCHIVE_DIR } from "./garmin-archive.js";

export async function run(argv = process.argv.slice(2), envVars = process.env, { fetchImpl, now } = {}) {
  await loadDotEnv(envVars);

  const outDir = path.resolve(argValue(argv, "--out", envVars.OUTPUT_DIR || "out"));
  const timeZone = argValue(argv, "--timezone", envVars.XIAOMI_TIMEZONE || "Asia/Yekaterinburg");
  const lookbackDays = Number(argValue(argv, "--lookback-days", envVars.GARMIN_LOOKBACK_DAYS || "60"));
  const today = localIsoDate(timeZone, now);

  if (!envVars.GARMIN_API_KEY) {
    console.log("Garmin is not configured (no GARMIN_API_KEY), skipping");
    return { written: 0, skipped: true };
  }
  const startDate = argValue(argv, "--start-date",
    envVars.GARMIN_START_DATE || addDays(today, -Math.max(1, lookbackDays)));
  const wellnessStartDate = argValue(argv, "--wellness-start-date",
    envVars.GARMIN_WELLNESS_START_DATE || startDate);
  for (const [name, date] of [["start-date", startDate], ["wellness-start-date", wellnessStartDate]]) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || addDays(date, 0) !== date || date > today) {
      throw new Error(`Invalid Garmin ${name}: expected a past or current date (YYYY-MM-DD)`);
    }
  }

  const client = new GarminPersonalApiClient({
    apiKey: envVars.GARMIN_API_KEY,
    baseUrl: envVars.GARMIN_PERSONAL_API_BASE_URL || DEFAULT_BASE_URL,
    fetchImpl,
  });
  await client.login();

  const activities = await client.fetchActivities({ startDate });
  const archiveDir = path.join(outDir, GARMIN_ARCHIVE_DIR);
  const files = [];
  let archived = 0;
  let errors = 0;
  for (const activity of activities) {
    try {
      const file = await archiveGarminActivity(client, archiveDir, activity);
      archived += 1;
      if (file) files.push(file);
    } catch (error) {
      console.warn(`Could not archive Garmin activity: ${error.message}`);
      errors += 1;
    }
  }

  await writeGpxFiles(outDir, files);
  const wellnessFiles = await archiveGarminWellness(client, archiveDir, wellnessStartDate, today);
  const summary = {
    startDate, fetched: activities.length, archived, written: files.length,
    withoutGpx: archived - files.length, wellnessFiles, errors, outDir,
  };
  console.log(JSON.stringify(summary, null, 2));
  return summary;
}

if (process.argv[1] && path.basename(process.argv[1]) === "garmin-cli.js") {
  run().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
