import { describe, expect, it } from "vitest";
import { BUILTIN_ROLE_TEMPLATES } from "../shared/templates";
import { decisionVerdictSchema, pipelineProfileSchema } from "../shared/studio";
import { messages, studioCopy } from "./language";

describe("Studio app language", () => {
  it("follows regional English tags and uses Simplified Chinese otherwise", () => {
    for (const locale of ["en", "en-US", "EN_gb", "en-SG"]) {
      expect(studioCopy(locale).control_tower).toBe("Control Tower");
    }
    for (const locale of ["zh", "zh-Hans", "zh-TW", "fr", "english", "", null, undefined]) {
      expect(studioCopy(locale).control_tower).toBe("控制台");
    }
  });

  it("provides matching, nonempty translations for both languages", () => {
    const { en, zh } = messages.resources;
    expect(Object.keys(zh!).sort()).toEqual(Object.keys(en).sort());
    for (const catalog of [en, zh!]) {
      for (const text of Object.values(catalog)) expect(String(text).trim()).not.toBe("");
    }
  });

  it("keeps each client's locale independent and maps display labels only", () => {
    const chinese = studioCopy("zh-CN");
    const english = studioCopy("en");
    expect(english.freeze).toBe("Freeze Project Revision");
    expect(chinese.freeze).toBe("冻结项目版本");
    expect(chinese.sidebar).toBe("工作室");
    expect(chinese.label("awaiting_decision")).toBe("等待决策");
    for (const id of [
      ...decisionVerdictSchema.options,
      ...pipelineProfileSchema.options,
      ...BUILTIN_ROLE_TEMPLATES.map((role) => role.id),
    ]) {
      expect(chinese.label(id)).toMatch(/[\u4e00-\u9fff]/);
      expect(english.label(id)).not.toEqual(id);
    }
    expect(chinese.label("unknown-value")).toBe("unknown-value");
    expect(chinese.label("constructor")).toBe("constructor");
  });

  it("explains known errors without losing diagnostic details", () => {
    const error = new Error("RPC: SPACE_PAUSED:sample");
    expect(studioCopy("en").error(error)).toBe(error.message);
    expect(studioCopy(null).error(error)).toContain("空间已暂停");
    expect(studioCopy("zh").error(error)).toContain(error.message);
    expect(studioCopy("zh").error("UNEXPECTED:42")).toContain("UNEXPECTED:42");
  });
});
