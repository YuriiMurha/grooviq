function moduleName(source) {
  if (source?.type === "Literal") return source.value;
  if (source?.type === "TemplateLiteral" && source.expressions.length === 0) {
    return source.quasis[0].value.cooked;
  }
}

export default {
  meta: {
    type: "problem",
    schema: [],
    messages: { raw: "Route app events through src/api/ipc.ts. Import other Tauri APIs from their own subpaths." },
  },
  create(context) {
    function check(node, source = node.source) {
      const name = moduleName(source);
      // The package root re-exports `event`. Local relays are checked at their
      // own imports or re-exports by the same src-wide lint rule.
      if (name === "@tauri-apps/api/event" || name === "@tauri-apps/api") {
        context.report({ node, messageId: "raw" });
      }
    }

    function checkDeclaration(node) {
      if (node.importKind === "type" || node.exportKind === "type") return;
      if (node.specifiers?.length && node.specifiers.every(
        (specifier) => specifier.importKind === "type" || specifier.exportKind === "type",
      )) return;
      check(node);
    }

    return {
      ImportDeclaration: checkDeclaration,
      ExportNamedDeclaration: checkDeclaration,
      ExportAllDeclaration: checkDeclaration,
      ImportExpression: check,
      TSImportEqualsDeclaration(node) {
        if (node.importKind !== "type" && node.moduleReference.type === "TSExternalModuleReference") {
          check(node, node.moduleReference.expression);
        }
      },
      CallExpression(node) {
        if (node.callee.type !== "Identifier" || node.callee.name !== "require") return;
        for (let scope = context.sourceCode.getScope(node); scope; scope = scope.upper) {
          if (scope.set.get("require")?.defs.length) return;
        }
        check(node, node.arguments[0]);
      },
    };
  },
};
