import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const ts = require(path.join(rootDir, 'app', 'node_modules', 'typescript'));

const ALLOWED_ATTRS = new Set([
  'title',
  'placeholder',
  'aria-label',
  'aria-description',
  'alt',
  'label',
  'description',
  'emptyText',
]);

const ZH_JARGON_TERMS = [
  '离线确定性',
  '对比蒸馏卡',
  '下游结果',
  '请求审计',
  '评估留出',
  '壳层',
  '私服',
];

const INTERNAL_FILE_TERMS = [
  'server.json',
  'active-snapshot.json',
  'config.json',
  'manifest.json',
  'model3.json',
  'motion3.json',
  'live2dcubismcore',
];

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const RULES = [
  ['backtick', /`/g],
  ['zh_jargon', new RegExp(ZH_JARGON_TERMS.map(escapeRegex).join('|'), 'g')],
  ['en_jargon', /(?<![A-Za-z0-9_-])(?:OTA|PAC|MD3|SHA-256|SHA256|UUID)(?![A-Za-z0-9_-])/g],
  ['internal_file', new RegExp(INTERNAL_FILE_TERMS.map(escapeRegex).join('|'), 'g')],
  [
    'backend_enum',
    /(?<![A-Za-z0-9_-])(?:systemLive2ds|costume2ds|character2ds|assets_http|web_auth|ParamMouthOpenY|webm_alpha|mov_alpha)(?![A-Za-z0-9_-])/g,
  ],
  ['win_drive_path', /[A-Za-z]:\\\\/g],
];

function extractTexts(expr, preserveDynamicHole = false) {
  if (!expr) return preserveDynamicHole ? [' '] : [];
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return [expr.text];
  }
  if (ts.isTemplateExpression(expr)) {
    const parts = [expr.head.text];
    for (const span of expr.templateSpans) parts.push(' ', span.literal.text);
    return [parts.join('')];
  }
  if (ts.isParenthesizedExpression(expr)) {
    return extractTexts(expr.expression, preserveDynamicHole);
  }
  if (ts.isConditionalExpression(expr)) {
    return [...extractTexts(expr.whenTrue, false), ...extractTexts(expr.whenFalse, false)];
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const l = extractTexts(expr.left, true);
    const r = extractTexts(expr.right, true);
    const out = [];
    for (const a of l.slice(0, 8)) for (const b of r.slice(0, 8)) out.push(a + b);
    return out;
  }
  return preserveDynamicHole ? [' '] : [];
}

function isNoticeCall(node) {
  if (ts.isIdentifier(node.expression)) {
    const name = node.expression.text;
    return name === 'alert' || name === 'confirm' || /^set.*(?:Notice|Message|Tip|Hint)$/.test(name);
  }
  if (ts.isPropertyAccessExpression(node.expression)) {
    const name = node.expression.name.text;
    return /^set.*(?:Notice|Message|Tip|Hint)$/.test(name);
  }
  return false;
}

export function scanSource(source, filename = '<memory>.tsx') {
  const sf = ts.createSourceFile(
    filename,
    source,
    ts.ScriptTarget.Latest,
    true,
    filename.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.TSX,
  );
  const lines = source.split(/\r?\n/);
  const violations = [];
  const seen = new Set();

  function record(node, candidates) {
    if (!candidates.length) return;
    const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    for (let i = Math.max(1, startLine); i <= Math.min(lines.length, endLine); i++) {
      if (lines[i - 1].includes('// ui-copy: ok') || lines[i - 1].includes('{/* ui-copy: ok */}')) return;
    }

    for (const raw of candidates) {
      if (!raw.trim()) continue;
      for (const [rule, pattern] of RULES) {
        pattern.lastIndex = 0;
        let match;
        while ((match = pattern.exec(raw)) !== null) {
          const key = `${startLine}|${rule}|${match[0]}`;
          if (seen.has(key)) continue;
          seen.add(key);
          violations.push({
            file: filename,
            line: startLine,
            rule,
            token: match[0],
            excerpt: raw.trim().replace(/\s+/g, ' ').slice(0, 80),
          });
        }
      }
    }
  }

  function visit(node) {
    if (ts.isJsxText(node)) record(node, [node.getText(sf)]);
    else if (ts.isJsxExpression(node) && node.expression && ts.isJsxElement(node.parent)) {
      record(node, extractTexts(node.expression));
    } else if (ts.isJsxAttribute(node) && node.initializer) {
      const attrName = node.name.getText(sf);
      if (ALLOWED_ATTRS.has(attrName)) {
        if (ts.isStringLiteral(node.initializer)) record(node, [node.initializer.text]);
        else if (ts.isJsxExpression(node.initializer) && node.initializer.expression) {
          record(node, extractTexts(node.initializer.expression));
        }
      }
    } else if (ts.isCallExpression(node) && isNoticeCall(node) && node.arguments.length > 0) {
      record(node, extractTexts(node.arguments[0]));
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return violations;
}

function collectFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full));
    else if (entry.isFile() && /\.(?:tsx|jsx|ts|js)$/i.test(entry.name) && !/\.test\./i.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const srcDir = path.join(rootDir, 'app', 'src');
const files = collectFiles(srcDir);
const allViolations = [];
for (const fp of files) {
  const src = fs.readFileSync(fp, 'utf-8');
  allViolations.push(...scanSource(src, path.relative(rootDir, fp).replace(/\\/g, '/')));
}

if (allViolations.length > 0) {
  for (const v of allViolations) {
    console.error(`[UI_COPY] ${v.file}:${v.line} [${v.rule}] "${v.token}" -> ${v.excerpt}`);
  }
  console.error(`UI copy check FAILED (${allViolations.length} violations in ${files.length} files).`);
  process.exit(1);
}
console.log(`UI copy check PASSED (${files.length} files scanned, 0 violations).`);
