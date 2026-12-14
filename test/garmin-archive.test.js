import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Encoder, Profile } from "@garmin/fitsdk";
import { monthRanges } from "../src/garmin-archive.js";
import { run } from "../src/garmin-cli.js";
import { publish } from "../src/publish.js";

const testDate = "2026-12-14";
const start = new Date(`${testDate}T10:00:00Z`);
const end = new Date(start.getTime() + 340_000);

function buildFit(outdoors) {
  const encoder = new Encoder();
  const msg = Profile.MesgNum;
  encoder.onMesg(msg.FILE_ID, { type: "activity", timeCreated: start });
  encoder.onMesg(msg.EVENT, { timestamp: start, event: "timer", eventType: "start" });
  const record = { distance: 0, heartRate: 141, cadence: 83, power: 248,
    stepLength: 1040, stanceTime: 260, verticalOscillation: 91, verticalRatio: 8.75 };
  const gps = outdoors ? { positionLat: 730_121_100, positionLong: 718_276_460 } : {};
  encoder.onMesg(msg.RECORD, { ...record, ...gps, timestamp: start });
  encoder.onMesg(msg.RECORD, { ...record, ...gps, timestamp: end, distance: 1010 });
  encoder.onMesg(msg.EVENT, { timestamp: end, event: "timer", eventType: "stopAll" });
  const totals = { startTime: start, timestamp: end, totalTimerTime: 300, totalElapsedTime: 340,
    totalDistance: 1010, avgHeartRate: 141, maxHeartRate: 148, avgPower: 248, avgCadence: 83 };
  encoder.onMesg(msg.LAP, totals);
  encoder.onMesg(msg.SESSION, { ...totals, sport: "running", subSport: outdoors ? "generic" : "treadmill" });
  return Buffer.from(encoder.close());
}

test("wellness history uses full calendar months up to the requested date", () => {
  assert.deepEqual([...monthRanges("2024-01-30", "2024-03-04")], [
    ["2024-01-01", "2024-01-31"], ["2024-02-01", "2024-02-29"], ["2024-03-01", "2024-03-04"],
  ]);
});

test("Garmin sync archives original FIT and wellness, including runs without a GPX", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "garmin-archive-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const out = path.join(temp, "out");
  const archive = path.join(out, "garmin");
  const runType = (hasPolyline) => ({ hasPolyline,
    activityType: { typeKey: hasPolyline ? "running" : "treadmill_running" },
    startTimeLocal: `${testDate} 15:00:00`, startTimeGMT: `${testDate} 10:00:00` });
  const outdoor = buildFit(true);
  const treadmill = buildFit(false);
  const datasets = new Map([
    ["/biometric-service/heartRateZones/v2", [{ sport: "RUNNING", zone2Floor: 132 }]],
    ["/usersummary-service/v2/dailysummaries", { data: [{ calendarDate: testDate, heartRate: { restingValue: 49 } }] }],
    ["/sleep-service/sleep/dailySleepSummariesByDate", [{ calendarDate: testDate, sleepTimeSeconds: 29_400 }]],
    [`/hrv-service/hrv/daily/2026-12-01/${testDate}`, { hrvSummaries: [{ calendarDate: testDate, lastNightAvg: 59 }] }],
    [`/metrics-service/metrics/maxmet/daily/2026-12-01/${testDate}`, [{ generic: { calendarDate: testDate, vo2MaxValue: 51 } }]],
    ["/wellness-service/wellness/bodyBattery/reports/daily", [{ date: testDate, charged: 50 }]],
  ]);
  const requests = [];
  const env = { GARMIN_API_KEY: "fake-key", GARMIN_PERSONAL_API_BASE_URL: "https://garmin.example" };
  const summary = await run(["--out", out, "--start-date", testDate], env, {
    now: start,
    fetchImpl: async (target) => {
      const url = new URL(target);
      const route = url.pathname;
      requests.push(route);
      if (route.startsWith("/personalapitoken-service")) return new Response("fake-token");
      if (route.startsWith("/activitylist-service")) {
        assert.equal(url.searchParams.get("startDate"), testDate);
        return Response.json([
          { activityId: 42, ...runType(true) }, { activityId: 41, ...runType(false) },
          { activityId: 40, ...runType(false) },
        ]);
      }
      if (route === "/download-service/files/activity/42") return new Response(outdoor);
      if (route === "/download-service/files/activity/41") return new Response(treadmill);
      if (route === "/activity-service/activity/40") {
        return Response.json({ summaryDTO: {
          distance: 800, duration: 250, averagePower: 220, strideLength: 99,
          groundContactTime: 270, verticalOscillation: 9.3, verticalRatio: 9.39,
        } });
      }
      if (route === "/activity-service/activity/41") {
        return Response.json({ summaryDTO: { distance: 1000, duration: 280 } });
      }
      if (route === "/activity-service/activity/41/workouts") return Response.json([{ workoutName: "Easy" }]);
      if (datasets.has(route)) {
        if (url.search) {
          assert.equal(url.searchParams.get("startDate"), "2026-12-01");
          assert.equal(url.searchParams.get("endDate"), testDate);
        }
        return Response.json(datasets.get(route));
      }
      return new Response(null, { status: 404 });
    },
  });
  assert.equal(summary.archived, 3);
  assert.equal(summary.written, 1);
  assert.equal(summary.withoutGpx, 2);
  assert.equal(summary.wellnessFiles, 6);
  assert.equal(summary.errors, 0);
  assert.ok([...datasets.keys()].every((route) => requests.includes(route)));
  assert.deepEqual((await readdir(out)).filter((name) => name.endsWith(".gpx")),
    [`${testDate}_100000_outdoor_running_garmin.gpx`]);
  assert.deepEqual(await readFile(path.join(archive, "activities", "41.fit")), treadmill);
  async function readJson(root, name) {
    return JSON.parse(await readFile(path.join(root, name), "utf8"));
  }
  const indoorMeta = await readJson(archive, "activities/41.json");
  assert.equal(indoorMeta.summary.distanceM, 1000);
  assert.equal(indoorMeta.summary.timerS, 300);
  assert.equal(indoorMeta.summary.avgCadence, 166);
  assert.equal(indoorMeta.summary.avgPowerW, 248);
  assert.equal(indoorMeta.summary.avgGroundContactTimeMs, 260);
  assert.equal(indoorMeta.summary.avgStepLengthMm, 1040);
  assert.equal(indoorMeta.summary.avgVerticalOscillationMm, 91);
  assert.equal(indoorMeta.summary.avgVerticalRatioPct, 8.75);
  assert.equal(indoorMeta.fit.laps[0].totalTimerTime, 300);
  assert.deepEqual(indoorMeta.fit.timerEvents.map((event) => event.eventType), ["start", "stopAll"]);
  assert.equal(indoorMeta.fit.decodeErrors, 0);
  const summaryOnly = await readJson(archive, "activities/40.json");
  assert.equal(summaryOnly.fit, null);
  assert.equal(summaryOnly.summary.avgStepLengthMm, 990);
  assert.equal(summaryOnly.summary.avgVerticalOscillationMm, 93);
  assert.equal(summaryOnly.summary.avgPowerW, 220);
  assert.deepEqual(await readJson(archive, "wellness/2026-12/hrv.json"), datasets.get(`/hrv-service/hrv/daily/2026-12-01/${testDate}`));

  const destination = path.join(temp, "destination");
  await mkdir(destination);
  await publish(out, destination, { includeGarminArchive: false });
  assert.equal((await readdir(destination)).length, 1);
  await publish(out, destination);
  assert.deepEqual(await readFile(path.join(destination, "garmin", "activities", "41.fit")), treadmill);

  // The next sync knows the distance but temporarily cannot download FIT or workout instructions.
  const partial = { ...indoorMeta, details: null, fit: null, workouts: null,
    summary: { distanceM: 1005, avgPowerW: null, timerS: null } };
  await writeFile(path.join(archive, "activities", "41.json"), JSON.stringify(partial));
  await publish(out, destination);
  const restored = await readJson(destination, "garmin/activities/41.json");
  assert.equal(restored.summary.distanceM, 1005);
  assert.equal(restored.summary.timerS, 300);
  assert.equal(restored.summary.avgPowerW, 248);
  assert.equal(restored.details.summaryDTO.distance, 1000);
  assert.deepEqual(restored.fit, indoorMeta.fit);
  assert.deepEqual(restored.workouts, [{ workoutName: "Easy" }]);
});
