import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Decoder, Stream } from "@garmin/fitsdk";
import { addDays } from "./cli.js";
import { fitToGpx, garminActivityType, garminFileName } from "./garmin.js";

export const GARMIN_ARCHIVE_DIR = "garmin";

export async function writeArchiveFile(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, Buffer.isBuffer(value) ? value : JSON.stringify(value, null, 2) + "\n");
    await rename(temporaryPath, filePath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

async function optionalGarmin(label, fetchValue) {
  try {
    return await fetchValue();
  } catch (error) {
    if (error.status !== 404) {
      console.warn(`Garmin ${label}: ${error.status ? `HTTP ${error.status}` : error.name}`);
    }
    return null;
  }
}

function numeric(...values) {
  return values.find((value) => Number.isFinite(value)) ?? null;
}

function centimetersToMillimeters(value) {
  return Number.isFinite(value) ? value * 10 : null;
}

function meanField(records, key) {
  const values = records.map((record) => record[key]).filter(Number.isFinite);
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

export function decodeActivityFit(bytes) {
  const decoder = new Decoder(Stream.fromBuffer(bytes));
  if (!decoder.isFIT()) {
    throw new Error("Not a FIT file");
  }
  const { messages, errors } = decoder.read();
  const including = (key) => messages[key] ?? [];
  const records = including("recordMesgs");
  const sessions = including("sessionMesgs");
  // A multisport activity can have a session per leg. Don't use one leg as the total.
  const session = sessions.length === 1 ? sessions[0] : {};
  return {
    sessions,
    laps: including("lapMesgs"),
    timerEvents: including("eventMesgs").filter((event) => event.event === "timer"),
    workouts: including("workoutMesgs"),
    workoutSteps: including("workoutStepMesgs"),
    dynamics: {
      avgPowerW: numeric(session.avgPower, meanField(records, "power")),
      avgStepLengthMm: numeric(session.avgStepLength, meanField(records, "stepLength")),
      avgGroundContactTimeMs: numeric(session.avgStanceTime, meanField(records, "stanceTime")),
      avgVerticalOscillationMm: numeric(session.avgVerticalOscillation, meanField(records, "verticalOscillation")),
      avgVerticalRatioPct: numeric(session.avgVerticalRatio, meanField(records, "verticalRatio")),
    },
    decodeErrors: errors.length,
  };
}

function activityMetrics(listItem, summary, fit) {
  const session = fit?.sessions.length === 1 ? fit.sessions[0] : {};
  const cadence = numeric(session.avgRunningCadence, session.avgCadence);
  const running = garminActivityType(listItem).split("_").includes("running") || session.sport === "running";
  return {
    distanceM: numeric(summary.distance, listItem.distance, session.totalDistance),
    elapsedS: numeric(summary.elapsedDuration, listItem.elapsedDuration, session.totalElapsedTime),
    timerS: numeric(session.totalTimerTime, summary.duration, listItem.duration),
    movingS: numeric(summary.movingDuration, listItem.movingDuration),
    avgHr: numeric(summary.averageHR, listItem.averageHR, session.avgHeartRate),
    maxHr: numeric(summary.maxHR, listItem.maxHR, session.maxHeartRate),
    ascentM: numeric(summary.elevationGain, listItem.elevationGain, session.totalAscent),
    avgCadence: numeric(summary.averageRunCadence, listItem.averageRunningCadenceInStepsPerMinute,
      cadence === null ? null : cadence * (running ? 2 : 1)),
    avgPowerW: numeric(summary.averagePower, listItem.avgPower, fit?.dynamics.avgPowerW),
    avgStepLengthMm: numeric(fit?.dynamics.avgStepLengthMm, centimetersToMillimeters(summary.strideLength)),
    avgGroundContactTimeMs: numeric(fit?.dynamics.avgGroundContactTimeMs, summary.groundContactTime),
    avgVerticalOscillationMm: numeric(fit?.dynamics.avgVerticalOscillationMm, centimetersToMillimeters(summary.verticalOscillation)),
    avgVerticalRatioPct: numeric(fit?.dynamics.avgVerticalRatioPct, summary.verticalRatio),
    aerobicTrainingEffect: numeric(summary.trainingEffect, listItem.aerobicTrainingEffect, session.totalTrainingEffect),
    anaerobicTrainingEffect: numeric(summary.anaerobicTrainingEffect, listItem.anaerobicTrainingEffect,
      session.totalAnaerobicTrainingEffect),
  };
}

export async function archiveGarminActivity(client, archiveDir, activity) {
  const id = String(activity.activityId);
  if (!/^\d+$/.test(id)) {
    throw new Error("Invalid Garmin activity ID");
  }
  const [details, bytes, workouts] = await Promise.all([
    optionalGarmin(`activity ${id}`, () => client.json(`/activity-service/activity/${id}`)),
    optionalGarmin(`FIT ${id}`, () => client.downloadFit(id)),
    optionalGarmin(`workout ${id}`, () => client.json(`/activity-service/activity/${id}/workouts`)),
  ]);
  const summary = details?.summaryDTO ?? {};
  const gpxFile = garminFileName(activity);
  let fit = null;
  let xml = null;
  if (bytes?.subarray(8, 12).toString("latin1") === ".FIT") {
    await writeArchiveFile(path.join(archiveDir, "activities", `${id}.fit`), bytes);
    fit = await optionalGarmin(`decode FIT ${id}`, () => decodeActivityFit(bytes));
    if (activity.hasPolyline !== false) {
      xml = await optionalGarmin(`convert GPX ${id}`, () => fitToGpx(bytes, activity));
    }
  }
  const activityType = garminActivityType(activity);
  const metadata = {
    id,
    activityType,
    startTimeLocal: summary.startTimeLocal ?? activity.startTimeLocal ?? null,
    startTimeGMT: summary.startTimeGMT ?? activity.startTimeGMT ?? null,
    gpxFile,
    summary: activityMetrics(activity, summary, fit),
    details,
    workouts,
    fit,
  };
  await writeArchiveFile(path.join(archiveDir, "activities", `${id}.json`), metadata);
  return xml ? { name: gpxFile, xml } : null;
}

// Full calendar months keep archive paths stable as the rolling window advances.
export function* monthRanges(startDate, endDate) {
  let month = `${startDate.slice(0, 7)}-01`;
  while (month <= endDate) {
    const next = new Date(`${month}T00:00:00Z`);
    next.setUTCMonth(next.getUTCMonth() + 1);
    const nextMonth = next.toISOString().slice(0, 10);
    const monthEnd = addDays(nextMonth, -1);
    yield [month, monthEnd < endDate ? monthEnd : endDate];
    month = nextMonth;
  }
}

export async function archiveGarminWellness(client, archiveDir, startDate, endDate) {
  const outDir = path.join(archiveDir, "wellness");
  let written = 0;
  const zones = await optionalGarmin("heart rate zones", () => client.json("/biometric-service/heartRateZones/v2"));
  if (zones !== null) {
    await writeArchiveFile(path.join(outDir, "heart-rate-zones.json"), zones);
    written += 1;
  }
  for (const [start, end] of monthRanges(startDate, endDate)) {
    const query = { startDate: start, endDate: end };
    const month = start.slice(0, 7);
    const datasets = [
      ["daily", "/usersummary-service/v2/dailysummaries", query],
      ["sleep", "/sleep-service/sleep/dailySleepSummariesByDate", query],
      ["hrv", `/hrv-service/hrv/daily/${start}/${end}`],
      ["vo2-max", `/metrics-service/metrics/maxmet/daily/${start}/${end}`],
      ["body-battery", "/wellness-service/wellness/bodyBattery/reports/daily", query],
    ];
    for (const [name, endpoint, params] of datasets) {
      const payload = await optionalGarmin(name, () => client.json(endpoint, params));
      if (payload !== null) {
        await writeArchiveFile(path.join(outDir, month, `${name}.json`), payload);
        written += 1;
      }
    }
  }
  return written;
}
