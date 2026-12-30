export type TemplateVariables = Readonly<Record<string, string>>;

const PLACEHOLDER_PATTERN = /\{([a-zA-Z0-9_]+)\}/g;

/**
 * Minimal, non-evaluating `{placeholder}` renderer. Unknown placeholders are
 * left untouched so a malformed template is visible in the rendered output.
 */
export function renderTemplate(template: string, variables: TemplateVariables): string {
  return template.replace(PLACEHOLDER_PATTERN, (match, name: string) => {
    const value = variables[name];
    return value ?? match;
  });
}
