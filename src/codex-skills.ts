import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const bundledSkills = fileURLToPath(new URL("../skills/", import.meta.url));

export type CodexSkillInstallation = {
  installed: readonly string[];
  skillsDirectory: string;
};

export function installCodexSkills(options: { codexHome?: string; force?: boolean } = {}): CodexSkillInstallation {
  const codexHome = options.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const skillsDirectory = join(codexHome, "skills");
  const skillNames = readdirSync(bundledSkills, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(bundledSkills, entry.name, "SKILL.md")))
    .map((entry) => entry.name)
    .sort();
  const existing = skillNames.filter((name) => existsSync(join(skillsDirectory, name)));

  if (existing.length > 0 && options.force !== true) {
    throw new Error(`Codex skills already installed: ${existing.join(", ")}. Re-run with --force to update them.`);
  }

  mkdirSync(skillsDirectory, { recursive: true });

  for (const name of skillNames) {
    cpSync(join(bundledSkills, name), join(skillsDirectory, name), {
      force: true,
      recursive: true,
    });
  }

  return { installed: skillNames, skillsDirectory };
}
