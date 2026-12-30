import { createRequire } from 'node:module';
import Parser from 'web-tree-sitter';
import type { CodeLanguage } from './file-filter.js';

const require = createRequire(import.meta.url);

const GRAMMAR_BY_LANGUAGE: Partial<Record<CodeLanguage, string>> = {
  typescript: 'tree-sitter-typescript.wasm',
  tsx: 'tree-sitter-tsx.wasm',
  javascript: 'tree-sitter-javascript.wasm',
  jsx: 'tree-sitter-javascript.wasm',
  python: 'tree-sitter-python.wasm',
};

export type SymbolKind =
  | 'function'
  | 'class'
  | 'method'
  | 'interface'
  | 'type'
  | 'enum'
  | 'variable'
  | 'module';

export interface CodeDeclaration {
  name: string;
  qualifiedName: string;
  kind: Exclude<SymbolKind, 'module'>;
  startLine: number;
  endLine: number;
  /** Enclosing class name for methods. */
  container?: string;
}

export interface CodeImportDef {
  specifier: string;
  importedNames: string[] | null;
  isTypeOnly: boolean;
  line: number;
}

export interface CodeAnalysis {
  declarations: CodeDeclaration[];
  imports: CodeImportDef[];
  /** False when the language has no grammar or parsing failed (caller should fall back to line windows). */
  usable: boolean;
}

type SyntaxNode = Parser.SyntaxNode;
type SyntaxTree = Parser.Tree;

let initialized: Promise<void> | null = null;
const languages = new Map<CodeLanguage, Parser.Language>();
const parsers = new Map<CodeLanguage, Parser>();

function initTreeSitter(): Promise<void> {
  initialized ??= Parser.init();
  return initialized;
}

function grammarPath(fileName: string): string {
  return require.resolve(`tree-sitter-wasms/out/${fileName}`);
}

async function getParser(language: CodeLanguage): Promise<Parser | null> {
  const grammar = GRAMMAR_BY_LANGUAGE[language];
  if (!grammar) return null;
  const existing = parsers.get(language);
  if (existing) return existing;

  await initTreeSitter();
  let lang = languages.get(language);
  if (!lang) {
    lang = await Parser.Language.load(grammarPath(grammar));
    languages.set(language, lang);
  }
  const parser = new Parser();
  parser.setLanguage(lang);
  parsers.set(language, parser);
  return parser;
}

function lineRange(node: SyntaxNode): { startLine: number; endLine: number } {
  const startLine = node.startPosition.row + 1;
  const rawEnd = node.endPosition.row + 1;
  const endLine = node.endPosition.column === 0 && node.endPosition.row > node.startPosition.row ? rawEnd - 1 : rawEnd;
  return { startLine, endLine: Math.max(startLine, endLine) };
}

function unquote(text: string): string {
  const trimmed = text.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('`') && trimmed.endsWith('`'))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function isTsLike(language: CodeLanguage): boolean {
  return language === 'typescript' || language === 'tsx' || language === 'javascript' || language === 'jsx';
}

function collectTsDeclarations(root: SyntaxNode, out: CodeDeclaration[]): void {
  for (const child of root.namedChildren) {
    let node: SyntaxNode | null = child;
    if (child.type === 'export_statement') {
      const declaration = child.childForFieldName('declaration');
      if (declaration) node = declaration;
      else continue;
    }
    if (!node) continue;
    collectTsDeclarationNode(node, out);
  }
}

function identifierName(node: SyntaxNode | null): string | null {
  if (!node) return null;
  if (node.type === 'identifier' || node.type === 'property_identifier' || node.type === 'type_identifier') {
    return node.text;
  }
  const nameNode = node.childForFieldName('name');
  return nameNode ? nameNode.text : null;
}

function collectTsDeclarationNode(node: SyntaxNode, out: CodeDeclaration[]): void {
  switch (node.type) {
    case 'function_declaration':
    case 'generator_function_declaration': {
      const name = identifierName(node) ?? 'default';
      out.push({ name, qualifiedName: name, kind: 'function', ...lineRange(node) });
      return;
    }
    case 'class_declaration':
    case 'abstract_class_declaration': {
      const name = identifierName(node) ?? 'default';
      out.push({ name, qualifiedName: name, kind: 'class', ...lineRange(node) });
      const body = node.childForFieldName('body');
      if (!body) return;
      for (const member of body.namedChildren) {
        if (member.type === 'method_definition') {
          const methodName = identifierName(member) ?? 'method';
          out.push({
            name: methodName,
            qualifiedName: `${name}.${methodName}`,
            kind: 'method',
            container: name,
            ...lineRange(member),
          });
        } else if (
          member.type === 'public_field_definition' ||
          member.type === 'field_definition'
        ) {
          const value = member.childForFieldName('value');
          if (value && (value.type === 'arrow_function' || value.type === 'function_expression')) {
            const fieldName = identifierName(member);
            if (fieldName) {
              out.push({
                name: fieldName,
                qualifiedName: `${name}.${fieldName}`,
                kind: 'method',
                container: name,
                ...lineRange(member),
              });
            }
          }
        }
      }
      return;
    }
    case 'interface_declaration': {
      const name = identifierName(node) ?? 'anonymous';
      out.push({ name, qualifiedName: name, kind: 'interface', ...lineRange(node) });
      return;
    }
    case 'type_alias_declaration': {
      const name = identifierName(node) ?? 'anonymous';
      out.push({ name, qualifiedName: name, kind: 'type', ...lineRange(node) });
      return;
    }
    case 'enum_declaration': {
      const name = identifierName(node) ?? 'anonymous';
      out.push({ name, qualifiedName: name, kind: 'enum', ...lineRange(node) });
      return;
    }
    case 'lexical_declaration':
    case 'variable_declaration': {
      for (const declarator of node.namedChildren) {
        if (declarator.type !== 'variable_declarator') continue;
        const value = declarator.childForFieldName('value');
        if (!value || (value.type !== 'arrow_function' && value.type !== 'function_expression')) {
          continue;
        }
        const name = identifierName(declarator);
        if (!name) continue;
        out.push({ name, qualifiedName: name, kind: 'function', ...lineRange(node) });
      }
      return;
    }
    default:
      return;
  }
}

function collectTsImports(root: SyntaxNode, out: CodeImportDef[]): void {
  for (const child of root.namedChildren) {
    if (child.type === 'import_statement') {
      const source = child.childForFieldName('source');
      if (!source) continue;
      const specifier = unquote(source.text);
      const names = new Set<string>();
      for (const spec of child.descendantsOfType('import_specifier')) {
        names.add(identifierName(spec) ?? spec.text);
      }
      for (const _ns of child.descendantsOfType('namespace_import')) {
        names.add('*');
      }
      const clause = child.namedChildren.find((n) => n.type === 'import_clause');
      if (clause) {
        for (const part of clause.namedChildren) {
          if (part.type === 'identifier') names.add('default');
        }
      }
      out.push({
        specifier,
        importedNames: names.size > 0 ? [...names] : null,
        isTypeOnly: /^import\s+type\b/.test(child.text),
        line: child.startPosition.row + 1,
      });
    } else if (child.type === 'export_statement') {
      const source = child.childForFieldName('source');
      if (!source) continue;
      const names = new Set<string>();
      for (const spec of child.descendantsOfType('export_specifier')) {
        names.add(identifierName(spec) ?? spec.text);
      }
      if (child.text.includes('*')) names.add('*');
      out.push({
        specifier: unquote(source.text),
        importedNames: names.size > 0 ? [...names] : null,
        isTypeOnly: /^export\s+type\b/.test(child.text),
        line: child.startPosition.row + 1,
      });
    }
  }
}

function collectPythonDeclarations(root: SyntaxNode, out: CodeDeclaration[]): void {
  for (const child of root.namedChildren) {
    let node = child;
    const rangeNode = child;
    if (child.type === 'decorated_definition') {
      const definition = child.childForFieldName('definition');
      if (!definition) continue;
      node = definition;
    }
    if (node.type === 'function_definition') {
      const name = identifierName(node);
      if (!name) continue;
      out.push({ name, qualifiedName: name, kind: 'function', ...lineRange(rangeNode) });
    } else if (node.type === 'class_definition') {
      const name = identifierName(node);
      if (!name) continue;
      out.push({ name, qualifiedName: name, kind: 'class', ...lineRange(rangeNode) });
      const body = node.childForFieldName('body');
      if (!body) continue;
      for (const member of body.namedChildren) {
        let memberNode = member;
        const memberRange = member;
        if (member.type === 'decorated_definition') {
          const definition = member.childForFieldName('definition');
          if (!definition) continue;
          memberNode = definition;
        }
        if (memberNode.type !== 'function_definition') continue;
        const methodName = identifierName(memberNode);
        if (!methodName) continue;
        out.push({
          name: methodName,
          qualifiedName: `${name}.${methodName}`,
          kind: 'method',
          container: name,
          ...lineRange(memberRange),
        });
      }
    }
  }
}

function collectPythonImports(root: SyntaxNode, out: CodeImportDef[]): void {
  for (const child of root.namedChildren) {
    if (child.type === 'import_statement') {
      for (const item of child.namedChildren) {
        const specifier = item.type === 'aliased_import'
          ? (item.childForFieldName('name')?.text ?? item.text.split(/\s+as\s+/)[0]?.trim() ?? '')
          : item.text;
        if (!specifier) continue;
        out.push({
          specifier,
          importedNames: null,
          isTypeOnly: false,
          line: child.startPosition.row + 1,
        });
      }
    } else if (child.type === 'import_from_statement') {
      const moduleNode = child.childForFieldName('module_name');
      const specifier = moduleNode?.text ?? '';
      if (!specifier) continue;
      const names: string[] = [];
      const rest = child.text.replace(/^from\s+\S+\s+import\s+/, '');
      for (const rawPart of rest.replace(/[()]/g, '').split(',')) {
        const part = rawPart.trim();
        if (!part) continue;
        const name = part.split(/\s+as\s+/)[0]?.trim();
        if (name) names.push(name);
      }
      out.push({
        specifier,
        importedNames: names.length > 0 ? names : null,
        isTypeOnly: false,
        line: child.startPosition.row + 1,
      });
    }
  }
}

function analyzeTree(language: CodeLanguage, tree: SyntaxTree): CodeAnalysis {
  const root = tree.rootNode;
  const declarations: CodeDeclaration[] = [];
  const imports: CodeImportDef[] = [];
  if (isTsLike(language)) {
    collectTsDeclarations(root, declarations);
    collectTsImports(root, imports);
  } else if (language === 'python') {
    collectPythonDeclarations(root, declarations);
    collectPythonImports(root, imports);
  }
  return { declarations, imports, usable: true };
}

export async function analyzeCode(language: CodeLanguage, code: string): Promise<CodeAnalysis> {
  if (!GRAMMAR_BY_LANGUAGE[language]) {
    return { declarations: [], imports: [], usable: false };
  }
  try {
    const parser = await getParser(language);
    if (!parser) return { declarations: [], imports: [], usable: false };
    const tree = parser.parse(code);
    if (!tree) return { declarations: [], imports: [], usable: false };
    return analyzeTree(language, tree);
  } catch {
    return { declarations: [], imports: [], usable: false };
  }
}
