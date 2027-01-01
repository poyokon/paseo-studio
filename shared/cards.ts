import { z } from "zod";

const toneSchema = z.enum(["neutral", "info", "success", "warning", "danger"]);

export const richReplyCardSchema = z.object({
  title: z.string().min(1).optional(),
  status: z.string().min(1).optional(),
  tone: toneSchema.optional(),
  summary: z.string().optional(),
  metrics: z
    .array(
      z.object({
        label: z.string().min(1),
        value: z.union([z.string(), z.number()]),
        tone: toneSchema.optional(),
      }),
    )
    .optional(),
  sections: z.array(
    z.object({
      title: z.string().min(1),
      body: z.string().optional(),
      items: z.array(z.string()).optional(),
      collapsed: z.boolean().optional(),
    }),
  ),
  callouts: z
    .array(
      z.object({
        tone: z.enum(["info", "warning", "danger", "success"]).optional(),
        title: z.string().optional(),
        body: z.string().min(1),
      }),
    )
    .optional(),
  footer: z.string().optional(),
});
export type RichReplyCard = z.infer<typeof richReplyCardSchema>;

const choiceOptionSchema = z.object({
  key: z.string().min(1).optional(),
  label: z.string().min(1),
  description: z.string().optional(),
  recommended: z.boolean().optional(),
  value: z.string().optional(),
});

export const quickChoicesCardSchema = z.union([
  z.object({
    title: z.string().optional(),
    mode: z.enum(["single", "multi"]).optional(),
    allowOther: z.boolean().optional(),
    submitLabel: z.string().optional(),
    options: z.array(choiceOptionSchema).min(2),
  }),
  z.object({
    title: z.string().optional(),
    submitLabel: z.string().optional(),
    questions: z
      .array(
        z.object({
          id: z.string().optional(),
          title: z.string().min(1),
          mode: z.enum(["single", "multi"]).optional(),
          allowOther: z.boolean().optional(),
          options: z.array(choiceOptionSchema).min(2),
        }),
      )
      .min(1),
  }),
]);
export type QuickChoicesCard = z.infer<typeof quickChoicesCardSchema>;

export type ParsedCardResult<T> =
  | { ok: true; card: T }
  | { ok: false; rawFallback: string; error: string };

/**
 * Parses a structured reply or choices JSON block safely:
 * malformed payloads degrade cleanly to raw text instead of crashing UI rendering.
 */
export function parseRichReplyCard(rawJson: string): ParsedCardResult<RichReplyCard> {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    const validated = richReplyCardSchema.safeParse(parsed);
    if (!validated.success) {
      return { ok: false, rawFallback: rawJson, error: validated.error.message };
    }
    return { ok: true, card: validated.data };
  } catch (error) {
    return {
      ok: false,
      rawFallback: rawJson,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function parseQuickChoicesCard(rawJson: string): ParsedCardResult<QuickChoicesCard> {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    const validated = quickChoicesCardSchema.safeParse(parsed);
    if (!validated.success) {
      return { ok: false, rawFallback: rawJson, error: validated.error.message };
    }
    return { ok: true, card: validated.data };
  } catch (error) {
    return {
      ok: false,
      rawFallback: rawJson,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
