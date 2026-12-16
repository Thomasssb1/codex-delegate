export function createPrompt(instructions: string, task: string, blind = false): string {
  const scope = blind
    ? "Blind testing. Use only the supplied contract. This checkout intentionally contains no implementation. " +
      "Create only the requested new test files. Do not search for source, implement the behavior or run the tests. " +
      "Flag unspecified behavior instead of assuming it."
    : "";
  return [instructions, scope, `Task:\n${task}`, "Work only in the current checkout. Do not commit or modify .git."]
    .filter(Boolean).join("\n\n");
}
