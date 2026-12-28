import { readdirSync, readFileSync } from "node:fs";
import { parse } from "postcss";
import { expect, test } from "vitest";
import { themes } from "../preference";

const directory = new URL(".", import.meta.url);
const identities = readdirSync(directory).filter(file => file.endsWith(".css") && !["base.css", "layout.css"].includes(file));

for (const file of identities) {
  test(`${file} keeps its selectors inside the device identity scope`, () => {
    const id = file.slice(0, -4);
    expect(themes.some(theme => theme.id === id)).toBe(true);
    // Feel and mixer pan share controls with the editors, but have no identity tokens.
    const sheet = parse(readFileSync(new URL(file, directory), "utf8"));
    const rules = sheet.nodes.filter(node => node.type !== "comment");
    expect(rules).toHaveLength(1);
    const [scope] = rules;
    if (scope.type !== "rule") throw new Error("Expected a single device scope");
    expect(scope.selector).toBe(
      `:root[data-theme="${id}"] :where(.device-frame, .insert-editor, .drum-shaper, .gallery-reference[data-reference^="device."], .mx-send)`,
    );
    scope.walkRules(rule => {
      for (const selector of rule.selectors) {
        // Implicit descendants are safe. Explicit nesting may refine this element,
        // never select a sibling or turn the scope into a condition on an ancestor.
        expect(selector.replace(/^&/, ""), selector).not.toMatch(/[&+~]/);
      }
    });
  });
}
