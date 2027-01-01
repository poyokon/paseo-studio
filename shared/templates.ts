import { z } from "zod";

export const botKindSchema = z.enum(["orchestrator", "specialist"]);
export type BotKind = z.infer<typeof botKindSchema>;

export const roleTemplateSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  kind: botKindSchema,
  description: z.string().min(1),
  defaultProvider: z.string().min(1),
  defaultModel: z.string().min(1),
  defaultThinkingOptionId: z.enum(["low", "medium", "high", "xhigh"]),
  defaultAllowedTools: z.array(z.string()),
  defaultReadOnly: z.boolean(),
});
export type RoleTemplate = z.infer<typeof roleTemplateSchema>;

/**
 * Shared role templates are read-only blueprints. Instantiating a template inside a Space
 * always creates a strictly isolated BotIdentity bound to that Space.
 */
export const BUILTIN_ROLE_TEMPLATES: readonly RoleTemplate[] = [
  {
    id: "orchestrator",
    title: "Project Orchestrator",
    kind: "orchestrator",
    description:
      "Persistent project coordinator that drives Milestones, delegates Issues, and prepares Four-Layer Decision Briefs.",
    defaultProvider: "antigravity",
    defaultModel: "gemini-4-neon",
    defaultThinkingOptionId: "high",
    defaultAllowedTools: ["memory.read", "memory.write", "delegation.dispatch", "brief.prepare"],
    defaultReadOnly: false,
  },
  {
    id: "architect",
    title: "Architecture Reviewer",
    kind: "specialist",
    description:
      "Read-only design & contract specialist for Plan & Design cross-checks and revision reviews.",
    defaultProvider: "codex",
    defaultModel: "gpt-6.3-astra",
    defaultThinkingOptionId: "high",
    defaultAllowedTools: ["memory.read", "repo.read", "brief.review"],
    defaultReadOnly: true,
  },
  {
    id: "exploratory-qa",
    title: "Exploratory QA Specialist",
    kind: "specialist",
    description:
      "Independent verification agent that inspects diffs, exercises previews, and reports reproducible failures.",
    defaultProvider: "antigravity",
    defaultModel: "gemini-4-neon",
    defaultThinkingOptionId: "high",
    defaultAllowedTools: ["repo.read", "preview.inspect", "browser.explore"],
    defaultReadOnly: true,
  },
  {
    id: "operations",
    title: "Operations Specialist",
    kind: "specialist",
    description:
      "Read-first monitoring, deployment verification, and observability triage specialist.",
    defaultProvider: "codex",
    defaultModel: "gpt-6.3-astra",
    defaultThinkingOptionId: "medium",
    defaultAllowedTools: ["memory.read", "observability.read", "routine.inspect"],
    defaultReadOnly: true,
  },
];

export function findRoleTemplate(templateId: string): RoleTemplate | undefined {
  return BUILTIN_ROLE_TEMPLATES.find((tpl) => tpl.id === templateId);
}
