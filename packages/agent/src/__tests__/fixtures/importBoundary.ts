import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

/** Includes nested production modules and all literal ES import forms. */
export function productionImports(root: string): string[] {
  const findings: string[] = [];

  for (const entry of fs.readdirSync(root, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile() || !/\.[cm]?[jt]s$/.test(entry.name)) continue;
    const filename = path.join(entry.parentPath, entry.name);
    if (filename.split(path.sep).includes("__tests__")) continue;
    const source = ts.createSourceFile(
      filename,
      fs.readFileSync(filename, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const visit = (node: ts.Node): void => {
      const specifier =
        ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
          ? node.moduleSpecifier
          : ts.isCallExpression(node) &&
              node.expression.kind === ts.SyntaxKind.ImportKeyword
            ? node.arguments[0]
            : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)
              ? node.argument.literal
              : undefined;
      if (specifier && ts.isStringLiteralLike(specifier))
        findings.push(specifier.text);
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return findings;
}
