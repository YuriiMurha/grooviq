const tauriGetters = new Map([
  ["@tauri-apps/api/window", "getCurrentWindow"],
  ["@tauri-apps/api/webview", "getCurrentWebview"],
  ["@tauri-apps/api/webviewWindow", "getCurrentWebviewWindow"],
]);
const eventMethods = new Set(["listen", "once", "emit", "emitTo"]);

function literalValue(source) {
  if (source?.type === "Literal") return source.value;
  if (source?.type === "TemplateLiteral" && source.expressions.length === 0) {
    return source.quasis[0].value.cooked;
  }
}

function memberName(node) {
  return node.computed ? literalValue(node.property) : node.property.name;
}

export default {
  meta: {
    type: "problem",
    schema: [],
    messages: { raw: "Route app events through src/api/ipc.ts. Import other Tauri APIs from their own subpaths." },
  },
  create(context) {
    function binding(identifier) {
      for (let scope = context.sourceCode.getScope(identifier); scope; scope = scope.upper) {
        const variable = scope.set.get(identifier.name);
        if (variable) return variable.defs[0];
      }
    }

    // Checks direct calls on the imported getter result, not arbitrary receiver aliases.
    function isCurrentTauriObject(node) {
      if (node.type !== "CallExpression") return false;
      const { callee } = node;
      if (callee.type === "Identifier") {
        const def = binding(callee);
        if (def?.node.type !== "ImportSpecifier") return false;
        const name = def.node.imported.name ?? literalValue(def.node.imported);
        return tauriGetters.get(literalValue(def.parent.source)) === name;
      }
      if (callee.type === "MemberExpression" && callee.object.type === "Identifier") {
        const def = binding(callee.object);
        const name = memberName(callee);
        return def?.node.type === "ImportNamespaceSpecifier" && typeof name === "string"
          && tauriGetters.get(literalValue(def.parent.source)) === name;
      }
      return false;
    }

    function check(node, source = node.source) {
      const name = literalValue(source);
      // The package root re-exports `event`. Local relays are checked at their
      // own imports or re-exports by the same src-wide lint rule.
      if (name === "@tauri-apps/api/event" || name === "@tauri-apps/api" || name === "@tauri-apps/api/index") {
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
        const { callee } = node;
        if (callee.type === "MemberExpression" && eventMethods.has(memberName(callee)) && isCurrentTauriObject(callee.object)) {
          context.report({ node, messageId: "raw" });
        } else if (callee.type === "Identifier" && callee.name === "require" && !binding(callee)) {
          check(node, node.arguments[0]);
        }
      },
    };
  },
};
