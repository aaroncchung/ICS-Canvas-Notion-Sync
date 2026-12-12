import { createHash } from "node:crypto";
import { z } from "zod";
import { calendarDate, DATE_ONLY } from "../calendar-date.ts";
import type { AssignmentRecord, CourseRecord } from "../types.ts";
import { accessToken, googleRequest, type CalendarConfig } from "./auth.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function deadline(due: string, timeZone: string, now: Date) {
  if (DATE_ONLY.test(due)) {
    // Let Google apply the zone's offset on the due date (which may be across a DST change).
    const dateTime = `${due}T23:59:00`;
    const time = now.toLocaleTimeString("en-GB", { timeZone, hourCycle: "h23" });
    if (dateTime <= `${calendarDate(now.getTime(), timeZone)}T${time}`) return;
    return { dateTime, timeZone };
  }
  const instant = new Date(due);
  if (!Number.isFinite(instant.getTime()))
    throw new Error("Invalid Notion deadline for Google Calendar");
  if (instant <= now) return;
  return { dateTime: instant.toISOString() };
}

function eventFor(
  row: AssignmentRecord,
  courses: Map<string, string>,
  timeZone: string,
  now: Date,
) {
  const due = row.overrideDueDate ?? row.effectiveDueDate ?? row.canvasDueDate;
  if (!due || row.removed || row.canvasState === "Removed" || row.personalStatus === "Done") return;
  const start = deadline(due, timeZone, now);
  if (!start) return;
  const course = row.coursePageIds
    .map((id) => courses.get(id))
    .filter(Boolean)
    .join(", ");
  return {
    status: "confirmed",
    summary: course ? `[${course}] ${row.title}` : row.title,
    description: row.canvasUrl ?? "",
    start,
    end: start,
    transparency: "transparent",
    reminders: {
      useDefault: false,
      overrides: [
        { method: "popup", minutes: 1440 },
        { method: "popup", minutes: 120 },
      ],
    },
  };
}

const eventPage = z.object({
  nextPageToken: z.string().optional(),
  items: z.array(
    z.object({
      id: z.string(),
      etag: z.string().optional(),
      status: z.string().optional(),
      extendedProperties: z
        .object({ private: z.record(z.string(), z.string()).optional() })
        .optional(),
    }),
  ),
});

export async function syncCalendar(
  config: CalendarConfig,
  rows: AssignmentRecord[],
  courses: CourseRecord[],
  timeZone: string,
  now: Date,
) {
  const titles = new Map(courses.map((course) => [course.pageId, course.title]));
  const grouped = new Map<string, AssignmentRecord | null>();
  for (const row of rows) grouped.set(row.uid, grouped.has(row.uid) ? null : row);
  const authorization = `Bearer ${await accessToken(config)}`;
  const base = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(config.calendarId)}/events`;
  const params = new URLSearchParams({
    privateExtendedProperty: `canvasNotionSource=${config.owner}`,
    fields: "nextPageToken,items(id,etag,status,extendedProperties)",
    showDeleted: "true",
    maxResults: "2500",
  });
  const existing = new Map<string, z.infer<typeof eventPage>["items"][number]>();
  // Finish every page before writing. Never trust the server-side filter alone for deletions.
  while (true) {
    const response = await googleRequest(
      `${base}?${params}`,
      { headers: { authorization } },
      "list",
    );
    if (!response.ok) throw new Error(`Google Calendar list failed (HTTP ${response.status})`);
    const page = eventPage.safeParse(await response.json().catch(() => null));
    if (!page.success) throw new Error("Invalid Google Calendar list response");
    for (const event of page.data.items) {
      if (
        event.extendedProperties?.private?.canvasNotionSource === config.owner &&
        /^ics[0-9a-f]{64}$/.test(event.id)
      )
        existing.set(event.id, event);
    }
    if (!page.data.nextPageToken) break;
    params.set("pageToken", page.data.nextPageToken);
  }

  async function write(method: "POST" | "PATCH" | "DELETE", id: string, body?: object) {
    const event = existing.get(id);
    if (event && !event.etag) throw new Error("Missing Google Calendar event version");
    const response = await googleRequest(
      method === "POST" ? base : `${base}/${id}`,
      {
        method,
        headers: {
          authorization,
          "Content-Type": "application/json",
          ...(event?.etag ? { "If-Match": event.etag } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      method,
    );
    if (!response.ok) throw new Error(`Google Calendar ${method} failed (HTTP ${response.status})`);
    await response.body?.cancel();
  }

  const counts = { created: 0, updated: 0, deleted: 0, unchanged: 0 };
  for (const [uid, row] of grouped) {
    const id = "ics" + hash(`${config.owner}:${uid}`);
    const previous = existing.get(id);
    if (!row) {
      existing.delete(id); // Ambiguous Notion UID. Preserve the current event.
      continue;
    }
    const event = eventFor(row, titles, timeZone, now);
    if (!event) continue;
    const digest = hash(JSON.stringify(event));
    if (
      previous &&
      previous.status !== "cancelled" &&
      previous.extendedProperties?.private?.canvasNotionHash === digest
    ) {
      counts.unchanged++;
    } else {
      const body = {
        ...event,
        extendedProperties: {
          private: { canvasNotionSource: config.owner, canvasNotionHash: digest },
        },
      };
      if (previous) {
        // A reopened assignment may still have a cancelled event reserving its ID.
        await write("PATCH", id, body);
        counts.updated++;
      } else {
        await write("POST", id, { id, ...body });
        counts.created++;
      }
    }
    existing.delete(id);
  }
  // Never prune if an earlier upsert failed.
  for (const [id, event] of existing) {
    if (event.status === "cancelled") continue;
    await write("DELETE", id);
    counts.deleted++;
  }
  return counts;
}
