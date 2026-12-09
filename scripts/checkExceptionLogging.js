// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const methods = new Set(['debug', 'info', 'warn', 'error', 'fatal', 'trace', 'log']);
const piiErrorKeys = new Set(['ATTR_LK_ERROR', 'ATTR_LK_ERRORS']);
const diagnosticProperties = new Set([
  'code',
  'errno',
  'label',
  'name',
  'recoverable',
  'requestId',
  'retryable',
  'retryAfterMs',
  'status',
  'statusCode',
  'timestamp',
  'type',
]);

export function checkSource(source, filename = 'source.ts') {
  const file = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
  const calls = [];

  function isExceptionType(type) {
    if (!type) return false;
    if (ts.isUnionTypeNode(type) || ts.isIntersectionTypeNode(type)) {
      return type.types.some(isExceptionType);
    }
    return (
      ts.isTypeReferenceNode(type) && /\b\w*(Error|Exception)$/.test(type.typeName.getText(file))
    );
  }

  const exceptionIn = (node, exceptions) => {
    if (ts.isIdentifier(node) && exceptions.has(node.text)) return node.text;
    if (ts.isPropertyAccessExpression(node)) return exceptionIn(node.expression, exceptions);
    if (ts.isPropertyAssignment(node)) return exceptionIn(node.initializer, exceptions);
    return ts.forEachChild(node, (child) => exceptionIn(child, exceptions));
  };
  const sensitiveExceptionIn = (node, sensitive) => {
    if (ts.isTypeOfExpression(node)) return undefined;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword)
      return undefined;
    if (ts.isConditionalExpression(node))
      return (
        sensitiveExceptionIn(node.whenTrue, sensitive) ||
        sensitiveExceptionIn(node.whenFalse, sensitive)
      );
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const property = ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression;
      if (
        (ts.isIdentifier(property) && ts.isPropertyAccessExpression(node)) ||
        ts.isStringLiteral(property)
      ) {
        if (diagnosticProperties.has(property.text)) return undefined;
      }
      return sensitiveExceptionIn(node.expression, sensitive);
    }
    if (ts.isPropertyAssignment(node)) return sensitiveExceptionIn(node.initializer, sensitive);
    if (ts.isIdentifier(node)) return sensitive.has(node.text) ? node.text : undefined;
    if (
      ts.isCallExpression(node) &&
      !['String', 'JSON.stringify'].includes(node.expression.getText(file)) &&
      !(ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'toString')
    )
      return undefined;
    return ts.forEachChild(node, (child) => sensitiveExceptionIn(child, sensitive));
  };

  function unsafeAttribute(node, sensitive, logObjects) {
    if (ts.isIdentifier(node) && logObjects.has(node.text)) return logObjects.get(node.text);
    if (ts.isParenthesizedExpression(node)) {
      return unsafeAttribute(node.expression, sensitive, logObjects);
    }
    if (ts.isConditionalExpression(node)) {
      return (
        unsafeAttribute(node.whenTrue, sensitive, logObjects) ||
        unsafeAttribute(node.whenFalse, sensitive, logObjects)
      );
    }
    if (!ts.isObjectLiteralExpression(node)) return sensitiveExceptionIn(node, sensitive);
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property)) {
        const exception = unsafeAttribute(property.expression, sensitive, logObjects);
        if (exception) return exception;
        continue;
      }
      if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property))
        continue;
      const name = property.name;
      if (ts.isComputedPropertyName(name) && piiErrorKeys.has(name.expression.getText(file)))
        continue;
      const key =
        ts.isComputedPropertyName(name) && ts.isStringLiteral(name.expression)
          ? name.expression.text
          : name.text;
      if (['error', 'err'].includes(key) || /(^|\.)pii(\.|$)/i.test(key)) continue;
      const value = ts.isPropertyAssignment(property) ? property.initializer : name;
      const exception = sensitiveExceptionIn(value, sensitive);
      if (exception) return exception;
    }
    return undefined;
  }

  function visit(node, inherited, inheritedSensitive, inheritedObjects) {
    let exceptions = inherited;
    let sensitive = inheritedSensitive;
    let logObjects = inheritedObjects;
    if (ts.isCatchClause(node) || ts.isFunctionLike(node) || ts.isBlock(node)) {
      exceptions = new Set(inherited);
      sensitive = new Set(inheritedSensitive);
      logObjects = new Map(inheritedObjects);
    }
    if (ts.isCatchClause(node)) {
      if (node.variableDeclaration && ts.isIdentifier(node.variableDeclaration.name)) {
        exceptions.add(node.variableDeclaration.name.text);
        sensitive.add(node.variableDeclaration.name.text);
        logObjects.delete(node.variableDeclaration.name.text);
      }
    }
    if (ts.isFunctionLike(node)) {
      const parent = node.parent;
      const rejection =
        ts.isCallExpression(parent) &&
        ts.isPropertyAccessExpression(parent.expression) &&
        (parent.expression.name.text === 'catch' ||
          (parent.expression.name.text === 'then' && parent.arguments[1] === node) ||
          (['on', 'once'].includes(parent.expression.name.text) &&
            parent.arguments[0]?.text === 'error'));
      for (const parameter of node.parameters) {
        if (!ts.isIdentifier(parameter.name)) continue;
        exceptions.delete(parameter.name.text);
        sensitive.delete(parameter.name.text);
        logObjects.delete(parameter.name.text);
        if (rejection || isExceptionType(parameter.type)) {
          exceptions.add(parameter.name.text);
          sensitive.add(parameter.name.text);
        }
      }
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer
    ) {
      const sourceException = exceptionIn(node.initializer, exceptions);
      const sourceSensitive = sensitiveExceptionIn(node.initializer, sensitive);
      for (const binding of node.name.elements) {
        if (!ts.isIdentifier(binding.name)) continue;
        const name = binding.name.text;
        const property = binding.propertyName ?? binding.name;
        exceptions.delete(name);
        sensitive.delete(name);
        logObjects.delete(name);
        if (sourceException) exceptions.add(name);
        if (sourceSensitive && (binding.dotDotDotToken || !diagnosticProperties.has(property.text)))
          sensitive.add(name);
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const producesException =
        (ts.isNewExpression(node.initializer) &&
          /(?:Error|Exception)$/.test(node.initializer.expression.getText(file))) ||
        (ts.isCallExpression(node.initializer) &&
          /(?:errorFromFrame|toError|asError)$/.test(node.initializer.expression.getText(file)));
      if (producesException || exceptionIn(node.initializer, exceptions))
        exceptions.add(node.name.text);
      else exceptions.delete(node.name.text);
      if (producesException || sensitiveExceptionIn(node.initializer, sensitive))
        sensitive.add(node.name.text);
      else sensitive.delete(node.name.text);
      const source = node.initializer;
      if (
        ts.isObjectLiteralExpression(source) ||
        (ts.isIdentifier(source) && logObjects.has(source.text))
      )
        logObjects.set(node.name.text, unsafeAttribute(source, sensitive, logObjects));
      else logObjects.delete(node.name.text);
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      methods.has(node.expression.name.text)
    ) {
      const target = node.expression.expression.getText(file);
      if (/log|console/i.test(target)) {
        const args = node.arguments;
        const first = args[0];
        const structured =
          !target.includes('console') &&
          first &&
          (ts.isObjectLiteralExpression(first) ||
            (ts.isIdentifier(first) && logObjects.has(first.text)));
        const messageArgs = structured ? args.slice(1) : args;
        const exception =
          (structured && unsafeAttribute(first, sensitive, logObjects)) ||
          messageArgs.map((arg) => exceptionIn(arg, exceptions)).find(Boolean);
        if (exception)
          calls.push({
            line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
            exception,
          });
      }
    }
    ts.forEachChild(node, (child) => visit(child, exceptions, sensitive, logObjects));
  }
  visit(file, new Set(), new Set(), new Map());
  return calls;
}

function files(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (['node_modules', 'dist', '.git'].includes(entry.name)) return [];
    return entry.isDirectory()
      ? files(path)
      : path.endsWith('.ts') && !path.endsWith('.test.ts')
        ? [path]
        : [];
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  for (const file of [...files(join(root, 'agents/src')), ...files(join(root, 'plugins'))]) {
    for (const { line, exception } of checkSource(readFileSync(file, 'utf8'), file)) {
      console.error(
        `${file}:${line}: exception '${exception}' in an unredacted log field; use { error } or an lk.pii field`,
      );
      process.exitCode = 1;
    }
  }
}
