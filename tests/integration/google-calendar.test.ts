import { generateKeyPairSync, verify } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildJobSummary, run } from "../../src/cli.ts";
import { loadConfig } from "../../src/config.ts";
import { syncCalendar } from "../../src/google/calendar.ts";
import type { AssignmentRecord } from "../../src/types.ts";
import { assignmentFeed, config, FakeGateway, FakeProvider } from "../helpers.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  CANVAS_ICS_URL: "https://example.edu/calendar.ics",
  NOTION_TOKEN: "test-notion-token",
  NOTION_ASSIGNMENTS_DATA_SOURCE_ID: "assignments",
  NOTION_COURSES_DATA_SOURCE_ID: "courses",
  NOTION_SYNC_LOG_DATA_SOURCE_ID: "log",
  GOOGLE_CALENDAR_ID: "canvas@group.calendar.google.com",
  GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
    type: "service_account",
    client_email: "calendar@example.test",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
  }),
};
const calendar = (await loadConfig([], env)).calendar!;
const now = new Date("2026-03-08T06:00:00Z");
const row: AssignmentRecord = {
  uid: "private-uid",
  title: "Lab",
  pageId: "page",
  coursePageIds: ["course"],
  removed: false,
  canvasDueDate: "2026-03-09T09:00:00-04:00",
  overrideDueDate: "2026-03-10T09:00:00-04:00",
  canvasUrl: "https://example.edu/assignments/1",
};
const sync = (rows: AssignmentRecord[]) =>
  syncCalendar(calendar, rows, [{ pageId: "course", title: "EE" }], "America/New_York", now);

function google(items: unknown[] = [], nextPageToken?: string) {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ access_token: "test-access" }))
    .mockResolvedValueOnce(Response.json({ items, nextPageToken }))
    .mockImplementation(() => Promise.resolve(new Response(null, { status: 204 })));
  vi.stubGlobal("fetch", request);
  return request;
}

async function created() {
  const request = google();
  await sync([row]);
  const body = request.mock.calls[2]![1]!.body as string;
  return { ...(JSON.parse(body) as { id: string; extendedProperties: object }), etag: '"v1"' };
}

afterEach(() => vi.unstubAllGlobals());

describe("Google Calendar", () => {
  it("is opt-in and rejects partial or malformed credentials without quoting the input", async () => {
    const off = { ...env, GOOGLE_CALENDAR_ID: "", GOOGLE_SERVICE_ACCOUNT_JSON: "" };
    expect((await loadConfig([], off)).calendar).toBeUndefined();
    await expect(
      loadConfig([], { ...off, GOOGLE_CALENDAR_ID: env.GOOGLE_CALENDAR_ID }),
    ).rejects.toThrow("Set both");
    await expect(
      loadConfig([], { ...env, GOOGLE_SERVICE_ACCOUNT_JSON: "sensitive" }),
    ).rejects.toThrow(/^Invalid Google service account in GOOGLE_SERVICE_ACCOUNT_JSON$/);
  });

  it("signs a scoped JWT, uses the override instant and both reminders, then skips an unchanged event", async () => {
    const request = google();
    expect(await sync([row])).toMatchObject({ created: 1 });
    const [oauth, list, insert] = request.mock.calls;
    expect(oauth![0]).toBe("https://oauth2.googleapis.com/token");
    const [header, claims, signature] = (oauth![1]!.body as URLSearchParams)
      .get("assertion")!
      .split(".");
    expect(
      verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${claims}`),
        publicKey,
        Buffer.from(signature!, "base64url"),
      ),
    ).toBe(true);
    expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toMatchObject({
      iss: "calendar@example.test",
      aud: oauth![0],
      scope: "https://www.googleapis.com/auth/calendar.events",
    });
    expect(list![0]).toContain("privateExtendedProperty=canvasNotionSource%3D" + calendar.owner);
    expect(insert![0]).toBe(
      "https://www.googleapis.com/calendar/v3/calendars/canvas%40group.calendar.google.com/events",
    );
    expect(insert![1]).toMatchObject({
      method: "POST",
      headers: { authorization: "Bearer test-access" },
    });
    const body = insert![1]!.body as string;
    expect(body).not.toContain(row.uid);
    const event = JSON.parse(body) as object;
    expect(event).toMatchObject({
      id: expect.stringMatching(/^ics[0-9a-f]{64}$/) as string,
      summary: "[EE] Lab",
      description: row.canvasUrl,
      start: { dateTime: "2026-03-10T13:00:00.000Z" },
      end: { dateTime: "2026-03-10T13:00:00.000Z" },
      reminders: {
        useDefault: false,
        overrides: [
          { method: "popup", minutes: 1440 },
          { method: "popup", minutes: 120 },
        ],
      },
    });
    const again = google([event]);
    expect(await sync([row])).toMatchObject({ unchanged: 1 });
    expect(again).toHaveBeenCalledTimes(2);
  });

  it("pages before updating, restores a cancelled event and handles a date-only deadline in the Notion zone", async () => {
    const event = await created();
    const request = google([], "second");
    request.mockResolvedValueOnce(Response.json({ items: [{ ...event, status: "cancelled" }] }));
    expect(await sync([row])).toMatchObject({ updated: 1 });
    expect(request.mock.calls[2]![0]).toContain("pageToken=second");
    expect(request.mock.calls[3]![0]).toContain("/events/" + event.id);
    expect(request.mock.calls[3]![1]).toMatchObject({
      method: "PATCH",
      headers: { "If-Match": event.etag },
    });
    expect(JSON.parse(request.mock.calls[3]![1]!.body as string)).toMatchObject({
      status: "confirmed",
    });
    const update = google([event]);
    await sync([{ ...row, overrideDueDate: "2026-03-08" }]);
    expect(JSON.parse(update.mock.calls[2]![1]!.body as string)).toMatchObject({
      start: { dateTime: "2026-03-08T23:59:00", timeZone: "America/New_York" },
    });
  });

  it("deletes only its own stale events and protects duplicate Notion UIDs", async () => {
    const event = await created();
    for (const rows of [
      [],
      [{ ...row, personalStatus: "Done" }],
      [{ ...row, removed: true }],
      [{ ...row, overrideDueDate: now.toISOString() }],
    ]) {
      const request = google([
        event,
        { id: "personal", etag: "other", extendedProperties: event.extendedProperties },
        { id: "ics" + "a".repeat(64), etag: "unmarked" },
        {
          ...event,
          id: "ics" + "b".repeat(64),
          extendedProperties: { private: { canvasNotionSource: "other" } },
        },
      ]);
      expect(await sync(rows)).toMatchObject({ deleted: 1 });
      expect(request.mock.calls[2]![0]).toContain("/events/" + event.id);
      expect(request.mock.calls[2]![1]).toMatchObject({
        method: "DELETE",
        headers: { "If-Match": event.etag },
      });
    }
    const request = google([event]);
    await sync([row, { ...row, personalStatus: "Done" }]);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("aborts before pruning on a write failure and keeps provider error bodies private", async () => {
    const request = google([await created()]);
    request.mockResolvedValueOnce(new Response("sensitive", { status: 403 }));
    await expect(sync([{ ...row, uid: "different" }])).rejects.toThrow(
      /^Google Calendar POST failed \(HTTP 403\)$/,
    );
    expect(request).toHaveBeenCalledTimes(3);
  });
});

describe("Calendar step in run()", () => {
  const provider = new FakeProvider(assignmentFeed());
  function seeded() {
    const gateway = new FakeGateway();
    gateway.seedPage("assignments", "page", {
      "Canvas UID": { rich_text: [{ plain_text: row.uid }] },
      Assignment: { title: [{ plain_text: row.title }] },
      "Effective Due Date": { date: { start: row.overrideDueDate } },
      "Personal Status": { status: { name: "Not started" } },
    });
    return gateway;
  }

  it("uses Notion deadlines even when a feed omits the assignment", async () => {
    const request = google();
    const result = await run(config({ calendar }), { gateway: seeded(), provider, now: () => now });
    expect(result.calendar?.created).toBe(1);
    expect(JSON.parse(request.mock.calls[2]![1]!.body as string)).toMatchObject({
      summary: "Lab",
      start: { dateTime: "2026-03-10T13:00:00.000Z" },
    });
  });

  it("reads Personal Status again after reconciliation and reports confirmed deletes", async () => {
    const gateway = seeded();
    const query = gateway.queryDataSource.bind(gateway);
    let reads = 0;
    vi.spyOn(gateway, "queryDataSource").mockImplementation(async (id, filter) => {
      if (id === "assignments" && ++reads === 2) {
        await gateway.updatePage("page", { "Personal Status": { status: { name: "Done" } } });
      }
      return query(id, filter);
    });
    const request = google([await created()]);
    const app = config({ calendar });
    const result = await run(app, { gateway, provider, now: () => now });
    expect(request.mock.calls[2]![1]!.method).toBe("DELETE");
    expect(result.calendar?.deleted).toBe(1);
    expect(buildJobSummary(app, result)).toContain("1 deleted");
  });

  it("skips Google in read-only modes, with no settings, or when Notion fails", async () => {
    const request = google();
    for (const app of [
      config(),
      config({ calendar, mode: "dry-run" }),
      config({ calendar, mode: "validate" }),
    ]) {
      const result = await run(app, { gateway: seeded(), provider, now: () => now });
      expect(result.status).not.toBe("Failed");
    }
    const gateway = new FakeGateway();
    gateway.failOnAssignmentWrite = true;
    const result = await run(config({ calendar }), {
      gateway,
      provider: new FakeProvider(
        assignmentFeed({
          assignments: [{ uid: "new", title: "New", courseName: "EE", inferredType: "Other" }],
        }),
      ),
      now: () => now,
    });
    expect(result.execution?.failedOperation).toBeDefined();
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses to prune when a page vanishes during the run", async () => {
    const gateway = seeded();
    const query = gateway.queryDataSource.bind(gateway);
    let reads = 0;
    vi.spyOn(gateway, "queryDataSource").mockImplementation((id, filter) =>
      id === "assignments" && ++reads === 2 ? Promise.resolve([]) : query(id, filter),
    );
    const request = google();
    const result = await run(config({ calendar }), { gateway, provider, now: () => now });
    expect(result.status).toBe("Failed");
    expect(result.errors.join()).toContain("final Notion read was incomplete");
    expect(request).not.toHaveBeenCalled();
  });

  it("reports a Google failure without losing the successful Notion execution or logging credentials", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("private transport details")));
    const gateway = seeded();
    const result = await run(config({ calendar }), { gateway, provider, now: () => now });
    expect(result.status).toBe("Failed");
    expect(result.execution).toBeDefined();
    expect(result.errors.join()).toContain("Google Calendar authentication request failed");
    expect(JSON.stringify([result, gateway.writes])).not.toContain("private transport details");
    expect(gateway.writes.some((write) => write.id === "log")).toBe(true);
  });
});
