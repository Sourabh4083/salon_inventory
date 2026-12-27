import { prisma } from "@/lib/db";
import { AppError } from "@/lib/errors";
import type { SessionUser } from "@/lib/auth/session";
import { can } from "@/lib/permissions";
import { recordAudit } from "@/lib/services/audit";
import { getSettings } from "@/lib/services/settings";
import { loadSendConfig } from "@/lib/whatsapp-config";
import { checkTemplateText, toMetaBody } from "@/lib/template-text";
import { createTemplate, deleteTemplate, MetaError, templateStates, uploadTemplateSample, type TemplateState } from "@/lib/whatsapp-api";

/**
 * Message templates (Settings > WhatsApp settings). The owner writes one, Meta reviews it, and once
 * approved it can be sent to people who have not written in the last 24 hours, one by one from the
 * chat or in bulk.
 */

export const TEMPLATE_CATEGORIES = ["MARKETING", "UTILITY"] as const;
export type TemplateCategory = (typeof TEMPLATE_CATEGORIES)[number];
export const TEMPLATE_LANGUAGES = ["en", "hi"] as const;
export const TEMPLATE_PHOTO_MAX = 4 * 1024 * 1024;
const PHOTO_TYPES = new Set(["image/jpeg", "image/png"]);

export type TemplateRowDTO = {
  name: string;
  language: string;
  title: string;
  category: string;
  text: string;
  /** Made in this app: can be copied and deleted here. */
  own: boolean;
  /** Id for the photo route; null without a photo. */
  photoOf: string | null;
  status: "WAITING" | "APPROVED" | "REJECTED" | "PAUSED" | "GONE" | "UNKNOWN";
  detail: string | null;
};

function assertOwner(actor: SessionUser) {
  if (!can(actor.role, "settings.manage")) throw new AppError("Only the owner can change message templates.", "FORBIDDEN");
}

const REJECTED: Record<string, string> = {
  INVALID_FORMAT: "Meta did not accept the wording or where the blank is.",
  PROMOTIONAL: "Meta sees it as an offer. Make it again as an offer or event.",
  INCORRECT_CATEGORY: "Meta wants the other type. Make it again with the other type.",
  TAG_CONTENT_MISMATCH: "The wording does not fit the type or the language you picked.",
  ABUSIVE_CONTENT: "Meta flagged the wording.",
  SCAM: "Meta flagged the wording.",
};

function standing(s: TemplateState): Pick<TemplateRowDTO, "status" | "detail"> {
  switch (s.status) {
    case "APPROVED":
      return { status: "APPROVED", detail: null };
    case "PENDING":
    case "IN_APPEAL":
      return { status: "WAITING", detail: null };
    case "REJECTED":
      return { status: "REJECTED", detail: s.rejectedReason ? (REJECTED[s.rejectedReason] ?? s.rejectedReason) : "Meta gave no reason." };
    case "PAUSED":
      return { status: "PAUSED", detail: "Meta paused it because people reported or blocked it. It may come back by itself." };
    case "PENDING_DELETION":
    case "DELETED":
      return { status: "GONE", detail: "Deleted in Meta." };
    default:
      return { status: "PAUSED", detail: `Meta has turned it off (${s.status.toLowerCase().replace(/_/g, " ")}).` };
  }
}

/** The app's templates (newest first), then the ones made in Meta's own website. */
export async function listTemplateRows(): Promise<{ connected: boolean; rows: TemplateRowDTO[]; error: string | null }> {
  const [config, own] = await Promise.all([
    loadSendConfig(),
    prisma.whatsappTemplate.findMany({ orderBy: { createdAt: "desc" }, select: { name: true, language: true, title: true, category: true, text: true, photoMime: true } }),
  ]);
  let states: TemplateState[] | null = null;
  let error: string | null = null;
  if (config) {
    try {
      states = await templateStates();
    } catch (err) {
      // Settings must still open when Meta cannot be reached.
      error = err instanceof AppError ? err.message : "Could not ask Meta about the templates.";
    }
  }
  const rows = own.map((t): TemplateRowDTO => {
    const s = states?.find((x) => x.name === t.name);
    return {
      name: t.name,
      language: t.language,
      title: t.title,
      category: s?.category ?? t.category,
      text: t.text,
      own: true,
      photoOf: t.photoMime ? t.name : null,
      ...(s ? standing(s) : states ? { status: "GONE" as const, detail: "Meta does not have this template (any more)." } : { status: "UNKNOWN" as const, detail: null }),
    };
  });
  const names = new Set(own.map((t) => t.name));
  for (const s of states ?? []) {
    if (names.has(s.name)) continue;
    rows.push({ name: s.name, language: s.language, title: s.name.replace(/_/g, " "), category: s.category, text: s.text, own: false, photoOf: null, ...standing(s) });
  }
  return { connected: config !== null, rows, error };
}

export type NewTemplateInput = { title: string; category: TemplateCategory; language: string; text: string; photo: { bytes: Uint8Array; mime: string } | null };

function templateName(title: string, now: Date): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
  // The time keeps it unique: Meta may refuse the name of a template that was deleted.
  return `${slug || "message"}_${now.getTime().toString(36)}`;
}

/** Sends a new template to Meta for approval. */
export async function addTemplate(input: NewTemplateInput, actor: SessionUser, now = new Date()): Promise<{ name: string }> {
  assertOwner(actor);
  const { businessName } = await getSettings();
  const title = input.title.trim();
  if (!title) throw new AppError("Give the template a title.", "VALIDATION");
  const text = input.text.trim().replaceAll("{shop}", businessName);
  const problem = checkTemplateText(text);
  if (problem) throw new AppError(problem, "VALIDATION");
  let photoHandle: string | null = null;
  if (input.photo) {
    if (!PHOTO_TYPES.has(input.photo.mime)) throw new AppError("Only JPG or PNG photos can be used.", "VALIDATION");
    if (input.photo.bytes.byteLength > TEMPLATE_PHOTO_MAX) throw new AppError("The photo is bigger than 4 MB.", "VALIDATION");
    const appId = process.env.META_APP_ID?.trim();
    if (!appId) throw new AppError("Photos need the Meta app id (META_APP_ID) on the server. A template without a photo works.", "VALIDATION");
    photoHandle = await uploadTemplateSample(appId, input.photo.bytes, input.photo.mime === "image/png" ? "photo.png" : "photo.jpg", input.photo.mime);
  }
  const name = templateName(title, now);
  // Saved first: the photo must not be lost if Meta accepts it but the answer never arrives.
  await prisma.whatsappTemplate.create({
    data: { name, language: input.language, title, category: input.category, text, photo: input.photo ? new Uint8Array(input.photo.bytes) : null, photoMime: input.photo?.mime ?? null, createdAt: now },
  });
  const { body, blanks } = toMetaBody(text);
  try {
    await createTemplate({ name, language: input.language, category: input.category, body, examples: blanks ? ["Priya"] : [], photoHandle, stopButton: input.category === "MARKETING" });
  } catch (err) {
    if (!(err instanceof MetaError) || err.certain) await prisma.whatsappTemplate.delete({ where: { name } });
    throw err;
  }
  await recordAudit(prisma, { action: "WHATSAPP_TEMPLATE_CREATED", entityType: "WhatsappTemplate", entityId: name, summary: `Message template "${title}" sent to Meta for approval`, actorId: actor.id });
  return { name };
}

export async function removeTemplate(name: string, actor: SessionUser): Promise<void> {
  assertOwner(actor);
  const t = await prisma.whatsappTemplate.findUnique({ where: { name }, select: { title: true } });
  if (!t) throw new AppError("Template not found.", "NOT_FOUND");
  if (await prisma.broadcast.count({ where: { templateName: name, status: { in: ["SENDING", "PAUSED"] } } })) {
    throw new AppError("A bulk message with this template is not finished yet. Finish or stop it first.", "CONFLICT");
  }
  // One that Meta no longer has is only removed here.
  if ((await templateStates()).some((s) => s.name === name)) await deleteTemplate(name);
  await prisma.whatsappTemplate.delete({ where: { name } });
  await recordAudit(prisma, { action: "WHATSAPP_TEMPLATE_DELETED", entityType: "WhatsappTemplate", entityId: name, summary: `Deleted message template "${t.title}"`, actorId: actor.id });
}

export async function templatePhoto(name: string): Promise<{ bytes: Uint8Array; mime: string } | null> {
  const t = await prisma.whatsappTemplate.findUnique({ where: { name }, select: { photo: true, photoMime: true } });
  return t?.photo && t.photoMime ? { bytes: t.photo, mime: t.photoMime } : null;
}
