import type {
  AssignmentCreate,
  AssignmentPropertyUpdate,
  AssignmentRecord,
  Clock,
  ExternalAssignment,
  RecoveredCreate,
} from "../types.ts";
import { AmbiguousNotionWriteError, isAmbiguousWriteError, type NotionGateway } from "./client.ts";
import { pollForUniquePage, type VisibilityPollingOptions } from "./recovery.ts";
import { truncateText } from "../text.ts";
import {
  checkbox,
  date,
  pageId,
  pageProperties,
  readCheckbox,
  readDate,
  readNumber,
  readRelation,
  readRichText,
  readSelect,
  readStatus,
  readTitle,
  readUrl,
  relation,
  select,
  status,
  text,
  title,
  url,
  number,
} from "./property-helpers.ts";

export const DESCRIPTION_EXCERPT_LENGTH = 1900;

/** The leading text of a description; a cut through an emoji drops the half Notion would reject. */
export function descriptionExcerpt(source: ExternalAssignment): string {
  return truncateText(source.descriptionPlainText ?? "", DESCRIPTION_EXCERPT_LENGTH);
}

export async function readAssignments(
  gateway: NotionGateway,
  dataSourceId: string,
): Promise<AssignmentRecord[]> {
  const pages = await gateway.queryDataSource(dataSourceId, {
    property: "Imported From",
    select: { equals: "Canvas ICS" },
  });
  const assignments: AssignmentRecord[] = [];
  for (const page of pages) {
    const properties = pageProperties(page);
    const uid = readRichText(properties, "Canvas UID");
    if (!uid) continue;
    const canvasUrl = readUrl(properties, "Canvas URL");
    const canvasDueDate = readDate(properties, "Canvas Due Date");
    const effectiveDueDate = readDate(properties, "Effective Due Date");
    const overrideDueDate = readDate(properties, "Override Due Date");
    const canvasMissingSince = readDate(properties, "Canvas Missing Since");
    const canvasMissingCount = readNumber(properties, "Canvas Missing Count");
    const storedDescription = readRichText(properties, "Raw Description");
    const descriptionHash = readRichText(properties, "Canvas Description Hash");
    const descriptionVerifiedAt = readDate(properties, "Canvas Description Verified At");
    const personalStatus = readStatus(properties, "Personal Status");
    const canvasState = readSelect(properties, "Canvas State");
    const id = pageId(page);
    assignments.push({
      pageId: id,
      uid,
      title: readTitle(properties, "Assignment"),
      coursePageIds: readRelation(properties, "Course"),
      ...(canvasUrl ? { canvasUrl } : {}),
      ...(canvasDueDate ? { canvasDueDate } : {}),
      ...(effectiveDueDate ? { effectiveDueDate } : {}),
      ...(overrideDueDate ? { overrideDueDate } : {}),
      ...(canvasMissingSince ? { canvasMissingSince } : {}),
      ...(canvasMissingCount !== undefined ? { canvasMissingCount } : {}),
      ...(storedDescription ? { descriptionExcerpt: storedDescription } : {}),
      ...(descriptionHash ? { descriptionHash } : {}),
      ...(descriptionVerifiedAt ? { descriptionVerifiedAt } : {}),
      removed: readCheckbox(properties, "Removed from Canvas"),
      ...(personalStatus ? { personalStatus } : {}),
      ...(canvasState ? { canvasState } : {}),
    });
  }
  return assignments;
}

export interface AssignmentCreateOptions extends VisibilityPollingOptions {
  now?: Clock;
}

const systemClock: Clock = () => new Date();

export async function createAssignment(
  gateway: NotionGateway,
  dataSourceId: string,
  create: AssignmentCreate,
  coursePageId: string,
  timezone: string,
  options: AssignmentCreateOptions = {},
): Promise<RecoveredCreate> {
  const now = options.now ?? systemClock;
  const source = create.source;
  const properties: Record<string, unknown> = {
    Assignment: title(source.title),
    Course: relation(coursePageId),
    "Canvas UID": text(source.uid),
    "Personal Status": status("Not started"),
    "Assignment Type": select(source.inferredType),
    "Imported From": select("Canvas ICS"),
    "Canvas State": select("Active"),
    "Removed from Canvas": checkbox(false),
    "Raw Description": text(descriptionExcerpt(source)),
    "Last Synced": date(now().toISOString()),
  };
  if (source.canvasUrl) properties["Canvas URL"] = url(source.canvasUrl);
  if (source.dueAt) {
    properties["Canvas Due Date"] = date(source.dueAt);
    properties["Effective Due Date"] = date(source.dueAt);
  }
  try {
    const created = {
      pageId: await gateway.createPage(dataSourceId, properties, {
        useDefaultTemplate: true,
        templateTimezone: timezone,
      }),
      recovered: false,
    };
    return created;
  } catch (error) {
    if (!isAmbiguousWriteError(error)) throw error;
    const match = await pollForUniquePage(
      () =>
        gateway.queryDataSource(dataSourceId, {
          property: "Canvas UID",
          rich_text: { equals: source.uid },
        }),
      (count) => `Assignment create is ambiguous: ${count} pages match the Canvas UID`,
      options,
    );
    if (match && typeof match.id === "string") {
      return { pageId: match.id, recovered: true };
    }
    throw new AmbiguousNotionWriteError(
      "Assignment create is ambiguous: no matching page became visible; creation was not retried",
    );
  }
}

export function buildUpdateProperties(
  update: AssignmentPropertyUpdate,
  now: Clock = systemClock,
): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  if (update.title !== undefined) properties.Assignment = title(update.title);
  if (update.coursePageId !== undefined) properties.Course = relation(update.coursePageId);
  if (update.canvasUrl !== undefined) properties["Canvas URL"] = url(update.canvasUrl);
  if (update.canvasDueDate !== undefined) {
    properties["Canvas Due Date"] = date(update.canvasDueDate);
  }
  if (update.effectiveDueDate !== undefined) {
    properties["Effective Due Date"] = date(update.effectiveDueDate);
  }
  if (update.overrideDueDate !== undefined) {
    properties["Override Due Date"] = date(update.overrideDueDate);
  }
  if (update.canvasMissingSince !== undefined) {
    properties["Canvas Missing Since"] = date(update.canvasMissingSince);
  }
  if (update.canvasMissingCount !== undefined) {
    properties["Canvas Missing Count"] = number(update.canvasMissingCount);
  }
  if (update.rawDescription !== undefined) {
    properties["Raw Description"] = text(update.rawDescription);
  }
  if (update.descriptionHash !== undefined) {
    properties["Canvas Description Hash"] = text(update.descriptionHash);
  }
  if (update.descriptionVerifiedAt !== undefined) {
    properties["Canvas Description Verified At"] = date(update.descriptionVerifiedAt);
  }
  if (update.removed !== undefined) properties["Removed from Canvas"] = checkbox(update.removed);
  if (update.canvasState !== undefined) properties["Canvas State"] = select(update.canvasState);
  if (Object.keys(properties).some((name) => name !== "Canvas Description Verified At")) {
    properties["Last Synced"] = date(now().toISOString());
  }
  return properties;
}

export async function updateAssignment(
  gateway: NotionGateway,
  pageIdValue: string,
  update: AssignmentPropertyUpdate,
  now: Clock = systemClock,
): Promise<void> {
  const properties = buildUpdateProperties(update, now);
  if (Object.keys(properties).length) await gateway.updatePage(pageIdValue, properties);
}
