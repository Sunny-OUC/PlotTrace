'use strict';

// reader.js - JavaScript port of the static path reader (value() + Reader) of PlotTrace.
//
// read(file, text, load) -> { calls, deps, env, error }
//   calls: [[line, method, pattern], ...]   (the Python original stored (pattern, line, method))
//   deps:  [absolutePath, ...]              (one entry per resolved "from ... import")
//   env:   plain object of module-level string bindings (always includes __file__)
//   error: true when the source could not be parsed or read; calls/deps are then empty and env {}
//
// The parser is the bundled Lezer Python grammar (vendor/python.cjs); no code is executed.
// Semantics intentionally mirror the original Python value()/Reader (including its limits)
// so the same output patterns are inferred without a Python runtime.

const path = require('path');
const { parser } = require('./vendor/python.cjs');

const UNKNOWN = '*';
const MAX_LEN = 4096; // value length limit of the original reader
const MAX_ACTIVE = 10;
const MAX_SEEN = 512;
const LOOP_BUDGET = 64;

// method -> [positional path index, accepted keyword names]
const OUTPUT_RULES = new Map([
  ['savefig', [0, ['fname']]],
  ['to_csv', [0, ['path_or_buf']]],
  ['write_image', [0, ['file']]],
  ['imwrite', [0, ['filename']]],
]);

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function hasOwn(obj, key) {
  return obj != null && Object.prototype.hasOwnProperty.call(obj, key);
}

function copyEnv(src) {
  const out = Object.create(null);
  for (const key of Object.keys(src)) out[key] = src[key];
  return out;
}

function toPlainEnv(env) {
  const out = {};
  for (const key of Object.keys(env)) {
    Object.defineProperty(out, key, { value: env[key], enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function strLen(s) {
  return typeof s === 'string' ? Array.from(s).length : 0;
}

function allChildren(node) {
  const out = [];
  if (!node) return out;
  for (let c = node.firstChild; c; c = c.nextSibling) out.push(c);
  return out;
}

function rawChildren(node) {
  const out = [];
  if (!node) return out;
  for (let c = node.firstChild; c; c = c.nextSibling) {
    if (c.type.isError) continue;
    out.push(c);
  }
  return out;
}

function stripParens(node) {
  let cur = node;
  let guard = 0;
  while (cur && !cur.__synthetic && cur.type.name === 'ParenthesizedExpression' && guard < 1000) {
    const inner = [];
    for (let c = cur.firstChild; c; c = c.nextSibling) {
      const nm = c.type.name;
      if (c.type.isAnonymous || c.type.name === 'Comment' || nm === '(' || nm === ')') continue;
      inner.push(c);
    }
    if (inner.length !== 1) break;
    cur = inner[0];
    guard += 1;
  }
  return cur;
}

// MemberExpression children: object expression, "." token, PropertyName.
function memberParts(node) {
  let object = null;
  let prop = null;
  for (let c = node.firstChild; c; c = c.nextSibling) {
    const nm = c.type.name;
    if (c.type.isAnonymous || nm === 'Comment' || nm === '.') continue;
    if (nm === 'PropertyName') {
      if (!prop) prop = c;
    } else if (!object) {
      object = c;
    }
  }
  return { object, prop };
}

// ---------------------------------------------------------------------------
// Python literal values
// ---------------------------------------------------------------------------

function splitLiteral(raw) {
  let i = 0;
  while (i < raw.length && i < 4 && /[A-Za-z]/.test(raw[i])) i += 1;
  const prefix = raw.slice(0, i);
  if (!/^[rRbBuUfF]*$/.test(prefix)) return null;
  const quote = raw[i];
  if (quote !== '"' && quote !== "'") return null;
  const triple = raw.startsWith(quote + quote + quote, i);
  const qlen = triple ? 3 : 1;
  const openLen = i + qlen;
  if (raw.length < openLen + qlen) return null;
  return { prefix, quote, qlen, openLen, closeLen: qlen };
}

const SIMPLE_ESCAPES = {
  '\\': '\\', "'": "'", '"': '"', 'a': '\x07', 'b': '\b', 'f': '\f',
  'n': '\n', 'r': '\r', 't': '\t', 'v': '\v',
};

// Decode Python backslash escapes in a non-raw string body.
function decodeEscapes(s) {
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch !== '\\') { out += ch; continue; }
    if (i + 1 >= s.length) { out += '\\'; break; }
    const nx = s[i + 1];
    if (nx === '\n') { i += 1; continue; }
    if (nx === '\r') { i += (s[i + 2] === '\n') ? 2 : 1; continue; }
    if (hasOwn(SIMPLE_ESCAPES, nx)) { out += SIMPLE_ESCAPES[nx]; i += 1; continue; }
    if (nx >= '0' && nx <= '7') {
      let j = i + 1;
      let val = 0;
      let count = 0;
      while (j < s.length && count < 3 && s[j] >= '0' && s[j] <= '7') {
        val = val * 8 + (s.charCodeAt(j) - 48);
        j += 1;
        count += 1;
      }
      out += String.fromCharCode(val);
      i = j - 1;
      continue;
    }
    if (nx === 'x') {
      const h = s.slice(i + 2, i + 4);
      if (/^[0-9a-fA-F]{2}$/.test(h)) { out += String.fromCharCode(parseInt(h, 16)); i += 3; continue; }
      out += '\\x'; i += 1; continue;
    }
    if (nx === 'u') {
      const h = s.slice(i + 2, i + 6);
      if (/^[0-9a-fA-F]{4}$/.test(h)) { out += String.fromCharCode(parseInt(h, 16)); i += 5; continue; }
      out += '\\u'; i += 1; continue;
    }
    if (nx === 'U') {
      const h = s.slice(i + 2, i + 10);
      if (/^[0-9a-fA-F]{8}$/.test(h)) {
        const cp = parseInt(h, 16);
        if (cp <= 0x10FFFF) { out += String.fromCodePoint(cp); i += 9; continue; }
      }
      out += '\\U'; i += 1; continue;
    }
    // Unknown escapes (and \N{name}, which is not resolved here) keep the backslash.
    out += '\\' + nx;
    i += 1;
  }
  return out;
}

// Plain string literal (String node) -> JS string. Bytes literals are not str constants -> null.
function decodePlainString(raw) {
  const info = splitLiteral(raw);
  if (!info) return null;
  if (/[bf]/i.test(info.prefix)) return null;
  const body = raw.slice(info.openLen, raw.length - info.closeLen);
  if (/r/i.test(info.prefix)) return body;
  return decodeEscapes(body);
}

// Shortest round-trip float formatted like Python's str(float) (repr rules).
function pyFloatRepr(n) {
  if (Number.isNaN(n)) return 'nan';
  if (!Number.isFinite(n)) return n > 0 ? 'inf' : '-inf';
  if (n === 0) return Object.is(n, -0) ? '-0.0' : '0.0';
  const neg = n < 0;
  const abs = neg ? -n : n;
  const s = String(abs);
  let digits;
  let exp;
  const eIdx = s.indexOf('e');
  if (eIdx >= 0) {
    const mant = s.slice(0, eIdx);
    const e = parseInt(s.slice(eIdx + 1), 10);
    const dot = mant.indexOf('.');
    if (dot >= 0) {
      digits = mant.slice(0, dot) + mant.slice(dot + 1);
      exp = e + dot - 1;
    } else {
      digits = mant;
      exp = e;
    }
  } else {
    const dot = s.indexOf('.');
    if (dot >= 0) {
      const intPart = s.slice(0, dot);
      const frac = s.slice(dot + 1);
      const all = intPart + frac;
      let first = 0;
      while (first < all.length && all[first] === '0') first += 1;
      if (first === all.length) { digits = '0'; exp = 0; }
      else { digits = all.slice(first); exp = intPart.length - 1 - first; }
    } else {
      digits = s;
      exp = s.length - 1;
    }
  }
  digits = digits.replace(/0+$/, '');
  if (digits === '') { digits = '0'; exp = 0; }
  let out;
  if (exp < -4 || exp >= 16) {
    const mant = digits.length > 1 ? digits[0] + '.' + digits.slice(1) : digits;
    const ae = Math.abs(exp);
    out = mant + 'e' + (exp < 0 ? '-' : '+') + (ae < 10 ? '0' + ae : String(ae));
  } else if (exp >= 0) {
    if (digits.length <= exp + 1) out = digits + '0'.repeat(exp + 1 - digits.length) + '.0';
    else out = digits.slice(0, exp + 1) + '.' + digits.slice(exp + 1);
  } else {
    out = '0.' + '0'.repeat(-exp - 1) + digits;
  }
  return (neg ? '-' : '') + out;
}

// Number literal -> str(value) for int/float; complex and malformed -> UNKNOWN.
function numberValue(text) {
  let t = String(text).trim();
  if (/[jJ]$/.test(t)) return UNKNOWN;
  t = t.replace(/_/g, '');
  if (/^0[xX][0-9a-fA-F]+$/.test(t) || /^0[oO][0-7]+$/.test(t) || /^0[bB][01]+$/.test(t) || /^[0-9]+$/.test(t)) {
    try { return BigInt(t).toString(); } catch (err) { return UNKNOWN; }
  }
  if (/^(?:[0-9]+\.[0-9]*|\.[0-9]+|[0-9]+)(?:[eE][+-]?[0-9]+)?$/.test(t)) {
    const n = Number(t);
    if (Number.isNaN(n)) return UNKNOWN;
    return pyFloatRepr(n);
  }
  return UNKNOWN;
}

// ---------------------------------------------------------------------------
// Python os.path.join / os.path.dirname emulation (host platform rules)
// ---------------------------------------------------------------------------

const IS_WIN = process.platform === 'win32';

// ntpath.splitroot fallback logic from Python 3.13.
function splitRoot(p) {
  const normp = p.replace(/\//g, '\\');
  if (normp.slice(0, 1) === '\\') {
    if (normp.slice(1, 2) === '\\') {
      const start = normp.slice(0, 8).toUpperCase() === '\\\\?\\UNC\\' ? 8 : 2;
      const index = normp.indexOf('\\', start);
      if (index === -1) return [p, '', ''];
      const index2 = normp.indexOf('\\', index + 1);
      if (index2 === -1) return [p, '', ''];
      return [p.slice(0, index2), p.slice(index2, index2 + 1), p.slice(index2 + 1)];
    }
    return ['', p.slice(0, 1), p.slice(1)];
  }
  if (normp.slice(1, 2) === ':') {
    if (normp.slice(2, 3) === '\\') return [p.slice(0, 2), p.slice(2, 3), p.slice(3)];
    return [p.slice(0, 2), '', p.slice(2)];
  }
  return ['', '', p];
}

// Python os.path.join(*parts)
function pyJoin(parts) {
  if (!parts.length) return '';
  const list = parts.map((x) => (typeof x === 'string' ? x : String(x)));
  if (IS_WIN) {
    const sep = '\\';
    const seps = '\\/';
    const colonSeps = ':\\/';
    let split = splitRoot(list[0]);
    let drive = split[0];
    let root = split[1];
    let rest = split[2];
    for (let i = 1; i < list.length; i += 1) {
      const p = list[i];
      split = splitRoot(p);
      const pDrive = split[0];
      const pRoot = split[1];
      const pPath = split[2];
      if (pRoot) {
        if (pDrive || !drive) drive = pDrive;
        root = pRoot;
        rest = pPath;
        continue;
      } else if (pDrive && pDrive !== drive) {
        if (pDrive.toLowerCase() !== drive.toLowerCase()) {
          drive = pDrive;
          root = pRoot;
          rest = pPath;
          continue;
        }
        drive = pDrive;
      }
      if (rest && seps.indexOf(rest[rest.length - 1]) === -1) rest += sep;
      rest += pPath;
    }
    if (rest && !root && drive && colonSeps.indexOf(drive[drive.length - 1]) === -1) return drive + sep + rest;
    return drive + root + rest;
  }
  let cur = list[0];
  for (let i = 1; i < list.length; i += 1) {
    const b = list[i];
    if (b.startsWith('/') || !cur) cur = b;
    else if (cur.endsWith('/')) cur += b;
    else cur += '/' + b;
  }
  return cur;
}

// Python os.path.dirname(p)
function pyDirname(p) {
  const s = typeof p === 'string' ? p : String(p);
  if (IS_WIN) {
    const seps = '\\/';
    const split = splitRoot(s);
    const drive = split[0];
    const root = split[1];
    const rest = split[2];
    let i = rest.length;
    while (i > 0 && seps.indexOf(rest[i - 1]) === -1) i -= 1;
    const head = rest.slice(0, i).replace(/[\\/]+$/, '');
    return drive + root + head;
  }
  let i = s.lastIndexOf('/') + 1;
  let head = s.slice(0, i);
  if (head && head !== '/'.repeat(head.length)) head = head.replace(/\/+$/, '');
  return head;
}

// ---------------------------------------------------------------------------
// Reader (port of the original Python Reader)
// ---------------------------------------------------------------------------

const EMPTY_BINDINGS = Object.freeze(Object.create(null));
const SEQ_TYPES = new Set(['TupleExpression', 'ArrayExpression']);

class Reader {
  constructor(file, source, load) {
    this.file = String(file);
    this.source = source;
    this.load = load;
    const env = Object.create(null);
    env.__file__ = this.file;
    this.env = env;
    this.globals = env;
    this.calls = [];
    this.deps = [];
    this.functions = new Map();
    this.active = new Set();
    this.visited = new Set();
    this.seenByFn = new Map();
    this.seenCount = 0;
    this.loopBudget = LOOP_BUDGET;
    this.fnCache = new Map();
    // 1-based line numbers for node offsets (universal newlines).
    const starts = [0];
    for (let i = 0; i < source.length; i += 1) {
      const ch = source[i];
      if (ch === '\n') starts.push(i + 1);
      else if (ch === '\r') {
        if (source[i + 1] === '\n') i += 1;
        starts.push(i + 1);
      }
    }
    this.lineStarts = starts;
  }

  textOf(node) {
    return this.source.slice(node.from, node.to);
  }

  lineOf(offset) {
    const starts = this.lineStarts;
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }

  // ---- dispatch ----------------------------------------------------------

  visit(node) {
    if (!node || node.__synthetic) return;
    switch (node.type.name) {
      case 'Script': this.visitModule(node); return;
      case 'ImportStatement': this.visitImport(node); return;
      case 'FunctionDefinition': this.analyze(node, EMPTY_BINDINGS); return;
      case 'DecoratedStatement': this.visitDecorated(node); return;
      case 'ClassDefinition': this.visitClass(node, null); return;
      case 'ForStatement': this.visitFor(node); return;
      case 'AssignStatement': this.visitAssign(node); return;
      case 'CallExpression': this.visitCall(node); return;
      default: this.genericVisit(node);
    }
  }

  genericVisit(node) {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.type.isAnonymous) continue;
      this.visit(c);
    }
  }

  // ---- module ------------------------------------------------------------

  topStatements(script) {
    const out = [];
    for (const c of rawChildren(script)) {
      const nm = c.type.name;
      if (c.type.isAnonymous || nm === 'Comment') continue;
      if (nm === 'StatementGroup') {
        for (const g of rawChildren(c)) {
          const gn = g.type.name;
          if (g.type.isAnonymous || gn === 'Comment' || gn === ';') continue;
          out.push(g);
        }
      } else {
        out.push(c);
      }
    }
    return out;
  }

  visitModule(script) {
    const statements = this.topStatements(script);
    // Collect top-level functions first (including decorated ones, as Python ast does).
    this.functions = new Map();
    for (const stmt of statements) {
      let fn = null;
      if (stmt.type.name === 'FunctionDefinition') fn = stmt;
      else if (stmt.type.name === 'DecoratedStatement') {
        const inner = this.decoratedTarget(stmt);
        if (inner && inner.type.name === 'FunctionDefinition') fn = inner;
      }
      if (fn) this.functions.set(this.functionInfo(fn).name, fn);
    }
    this.globals = this.env;
    for (const stmt of statements) {
      const nm = stmt.type.name;
      if (nm === 'FunctionDefinition') continue;
      if (nm === 'DecoratedStatement') {
        const inner = this.decoratedTarget(stmt);
        if (inner && inner.type.name === 'FunctionDefinition') continue;
      }
      this.visit(stmt);
    }
    // Library entry points with no visible caller still get analyzed.
    for (const fn of this.functions.values()) {
      if (!this.visited.has(fn)) this.analyze(fn, EMPTY_BINDINGS);
    }
  }

  decoratedTarget(node) {
    for (const c of rawChildren(node)) {
      if (c.type.isAnonymous) continue;
      const nm = c.type.name;
      if (nm === 'FunctionDefinition' || nm === 'ClassDefinition') return c;
    }
    return null;
  }

  visitDecorated(node) {
    const decorators = [];
    let target = null;
    for (const c of rawChildren(node)) {
      if (c.type.isAnonymous) continue;
      const nm = c.type.name;
      if (nm === 'Decorator') {
        if (!target) decorators.push(c);
      } else if (nm === 'FunctionDefinition' || nm === 'ClassDefinition') {
        target = c;
        break;
      }
    }
    if (!target) { this.genericVisit(node); return; }
    if (target.type.name === 'FunctionDefinition') {
      // Python ast attaches decorators to the FunctionDef, and visit_FunctionDef never visits them.
      this.analyze(target, EMPTY_BINDINGS);
    } else {
      this.visitClass(target, decorators);
    }
  }

  visitClass(node, decorators) {
    const prev = this.env;
    this.env = copyEnv(prev);
    try {
      this.genericVisit(node);
      if (decorators) for (const d of decorators) this.visitDecorator(d);
    } finally {
      this.env = prev;
    }
  }

  // Python ast treats @deco(...) as a CallExpression; Lezer keeps At/callee/ArgList flat.
  visitDecorator(node) {
    const parts = [];
    let argList = null;
    for (const c of allChildren(node)) {
      const nm = c.type.name;
      if (nm === 'At' || nm === '.' || nm === 'Comment') continue;
      if (nm === 'ArgList') { argList = c; break; }
      if (nm === 'VariableName') parts.push(c);
    }
    if (!argList || parts.length === 0) { this.genericVisit(node); return; }
    this.handleCall({
      dotted: parts.map((p) => this.textOf(p)).join('.'),
      name: parts.length === 1 ? this.textOf(parts[0]) : null,
      method: parts.length >= 2 ? this.textOf(parts[parts.length - 1]) : '',
      attrObject: null,
      argList,
      lineNode: node,
      genericTarget: null,
    });
  }

  // ---- imports -----------------------------------------------------------

  visitImport(node) {
    const kids = rawChildren(node).filter((c) => !c.type.isAnonymous && c.type.name !== 'Comment');
    if (!kids.length) return;
    if (kids[0].type.name !== 'from') {
      // Plain "import ..." is ast.Import, which Reader does not handle: generic visit has no effect.
      if (kids[0].type.name === 'import') return;
      this.genericVisit(node);
      return;
    }
    let i = 1;
    let level = 0;
    const moduleParts = [];
    while (i < kids.length) {
      const nm = kids[i].type.name;
      if (nm === '.') {
        if (moduleParts.length === 0) level += 1;
        i += 1;
        continue;
      }
      if (nm === 'import') break;
      if (nm === 'VariableName') { moduleParts.push(this.textOf(kids[i])); i += 1; continue; }
      i += 1;
    }
    if (i < kids.length && kids[i].type.name === 'import') i += 1;
    const aliases = [];
    while (i < kids.length) {
      const c = kids[i];
      const nm = c.type.name;
      if (nm === '(' || nm === ')' || nm === ',' || nm === 'Comment') { i += 1; continue; }
      if (nm === 'VariableName' || nm === '*') {
        const name = this.textOf(c);
        i += 1;
        let asname = null;
        if (i < kids.length && kids[i].type.name === 'as') {
          i += 1;
          if (i < kids.length && kids[i].type.name === 'VariableName') { asname = this.textOf(kids[i]); i += 1; }
        }
        aliases.push({ name, asname });
        continue;
      }
      i += 1;
    }
    // ast.ImportFrom with module None (from . import x) or level > 1 is ignored by Reader.
    if (!moduleParts.length || level > 1) return;
    const other = path.join(path.dirname(this.file), ...moduleParts) + '.py';
    this.deps.push(other);
    let imported = null;
    if (typeof this.load === 'function') imported = this.load(other);
    const values = imported && imported.env && typeof imported.env === 'object' ? imported.env : null;
    for (const alias of aliases) {
      let val = UNKNOWN;
      if (values && hasOwn(values, alias.name) && typeof values[alias.name] === 'string') val = values[alias.name];
      this.env[alias.asname || alias.name] = val;
    }
  }

  // ---- functions ---------------------------------------------------------

  functionInfo(fn) {
    let info = this.fnCache.get(fn);
    if (info) return info;
    let name = '';
    let paramList = null;
    let bodyNode = null;
    for (const c of rawChildren(fn)) {
      if (c.type.isAnonymous) continue;
      const nm = c.type.name;
      if (!name && nm === 'VariableName') name = this.textOf(c);
      else if (!paramList && nm === 'ParamList') paramList = c;
      else if (!bodyNode && nm === 'Body') bodyNode = c;
    }
    const params = this.parseParamList(paramList);
    const body = [];
    if (bodyNode) {
      for (const c of rawChildren(bodyNode)) {
        if (c.type.isAnonymous || c.type.name === 'Comment') continue;
        if (c.type.name === ':' || c.type.name === ';') continue;
        body.push(c);
      }
    }
    info = { name, params, body };
    this.fnCache.set(fn, info);
    return info;
  }

  // ParamList -> { positional: [{name, default}], kwonly: [{name, default}], vararg, kwarg }
  parseParamList(paramList) {
    const params = { positional: [], kwonly: [], vararg: null, kwarg: null };
    if (!paramList) return params;
    const kids = allChildren(paramList).filter((c) => c.type.name !== 'Comment');
    let section = 'pos';
    let i = 0;
    while (i < kids.length) {
      const c = kids[i];
      const nm = c.type.name;
      const txt = this.textOf(c);
      if (c.type.isAnonymous || nm === '(' || nm === ')' || nm === ',' || nm === 'Comment') { i += 1; continue; }
      if (nm === '/' || txt === '/') { i += 1; continue; } // posonly marker; source order already preserved
      if (nm === '*') {
        const next = kids[i + 1];
        if (next && next.type.name === 'VariableName') { params.vararg = this.textOf(next); i += 2; }
        else i += 1;
        section = 'kwonly';
        continue;
      }
      if (nm === '**') {
        const next = kids[i + 1];
        if (next && next.type.name === 'VariableName') { params.kwarg = this.textOf(next); i += 2; }
        else i += 1;
        continue;
      }
      if (nm === 'VariableName') {
        const name = txt;
        i += 1;
        if (i < kids.length && kids[i].type.name === 'TypeDef') i += 1; // annotation (not evaluated)
        let def = null;
        if (i < kids.length && kids[i].type.name === 'AssignOp' && this.textOf(kids[i]) === '=') {
          def = kids[i + 1] || null;
          i += 2;
        }
        const entry = { name, default: def };
        if (section === 'kwonly') params.kwonly.push(entry);
        else params.positional.push(entry);
        continue;
      }
      i += 1;
    }
    return params;
  }

  analyze(fn, bindings) {
    const info = this.functionInfo(fn);
    if (this.active.has(fn)) return;
    let keys = this.seenByFn.get(fn);
    if (!keys) { keys = new Set(); this.seenByFn.set(fn, keys); }
    let key = '[]';
    if (bindings !== EMPTY_BINDINGS) {
      const names = Object.keys(bindings).sort();
      if (names.length) key = JSON.stringify(names.map((k) => [k, bindings[k]]));
    }
    if (keys.has(key) || this.active.size >= MAX_ACTIVE) return;
    if (this.seenCount >= MAX_SEEN && this.visited.has(fn)) return;
    keys.add(key);
    this.seenCount += 1;
    this.visited.add(fn);
    this.active.add(fn);
    const prev = this.env;
    const outer = this.functions.get(info.name) === fn ? this.globals : prev;
    const env = copyEnv(outer);
    const formals = info.params.positional.concat(info.params.kwonly);
    for (const arg of formals) {
      if (hasOwn(bindings, arg.name)) env[arg.name] = bindings[arg.name];
      else env[arg.name] = arg.default ? this.value(arg.default, outer) : UNKNOWN;
    }
    this.env = env;
    try {
      for (const stmt of info.body) this.visit(stmt);
    } finally {
      this.env = prev;
      this.active.delete(fn);
    }
  }

  // ---- loops -------------------------------------------------------------

  // Expressions inside TupleExpression / ArrayExpression, in source order (starred wrapped).
  seqElts(node) {
    const out = [];
    const kids = allChildren(node);
    for (let i = 0; i < kids.length; i += 1) {
      const c = kids[i];
      const nm = c.type.name;
      if (c.type.isAnonymous || nm === 'Comment' || nm === '(' || nm === ')' || nm === '[' || nm === ']' || nm === ',') continue;
      if (nm === '*') {
        let j = i + 1;
        while (j < kids.length && kids[j].type.name === ',') j += 1;
        if (j < kids.length) {
          out.push({ __synthetic: 'star', inner: kids[j], type: { name: 'Starred' } });
          i = j;
        }
        continue;
      }
      out.push(c);
    }
    return out;
  }

  visitFor(node) {
    const kids = rawChildren(node);
    // "async for" is ast.AsyncFor, which Reader does not special-case (generic visit only).
    if (kids.some((c) => c.type.name === 'async')) { this.genericVisit(node); return; }
    let forIdx = -1;
    let inIdx = -1;
    let bodyIdx = -1;
    for (let k = 0; k < kids.length; k += 1) {
      const nm = kids[k].type.name;
      if (nm === 'for' && forIdx === -1) forIdx = k;
      else if (nm === 'in' && forIdx !== -1 && inIdx === -1) inIdx = k;
      else if (nm === 'Body' && inIdx !== -1 && bodyIdx === -1) bodyIdx = k;
    }
    if (forIdx === -1 || inIdx === -1 || bodyIdx === -1) { this.genericVisit(node); return; }
    // Target region: between "for" and "in".
    const targetRaw = kids.slice(forIdx + 1, inIdx);
    const itemNodes = [];
    let hasComma = false;
    for (let k = 0; k < targetRaw.length; k += 1) {
      const c = targetRaw[k];
      const nm = c.type.name;
      if (nm === ',') { hasComma = true; continue; }
      if (nm === '*') {
        let j = k + 1;
        while (j < targetRaw.length && targetRaw[j].type.name === ',') j += 1;
        if (j < targetRaw.length) {
          itemNodes.push({ __synthetic: 'star', inner: targetRaw[j], type: { name: 'Starred' } });
          k = j;
        }
        continue;
      }
      if (c.type.isAnonymous || nm === 'Comment') continue;
      itemNodes.push(stripParens(c));
    }
    let target = null;
    let targetIsSeq = false;
    if (itemNodes.length === 1 && !hasComma && !itemNodes[0].__synthetic) {
      target = itemNodes[0];
      if (SEQ_TYPES.has(target.type.name)) {
        target = { __synthetic: 'seq', elts: this.seqElts(target) };
        targetIsSeq = true;
      }
    } else if (itemNodes.length >= 1) {
      target = { __synthetic: 'seq', elts: itemNodes };
      targetIsSeq = true;
    }
    // Iter expression: first significant node between "in" and the first Body.
    let iter = null;
    for (let k = inIdx + 1; k < bodyIdx; k += 1) {
      const c = kids[k];
      if (c.type.isAnonymous || c.type.name === 'Comment') continue;
      iter = stripParens(c);
      break;
    }
    const bodies = [];
    for (let k = bodyIdx; k < kids.length; k += 1) {
      if (kids[k].type.name === 'Body') bodies.push(kids[k]);
    }
    const body = bodies[0];
    const orelse = bodies[1] || null;
    const rows = (iter && !iter.__synthetic && SEQ_TYPES.has(iter.type.name)) ? this.seqElts(iter) : [];
    const expand = rows.length > 0 && rows.length <= this.loopBudget;
    if (expand) this.loopBudget -= rows.length;
    if (iter) this.visit(iter);
    const targets = targetIsSeq ? target.elts : [target];
    const loopRows = expand ? rows : [null];
    for (const row of loopRows) {
      const rowIsSeq = !!(row && !row.__synthetic && SEQ_TYPES.has(row.type.name));
      const parts = (targetIsSeq && rowIsSeq) ? this.seqElts(row) : [row];
      for (let idx = 0; idx < targets.length; idx += 1) {
        const t = targets[idx];
        if (t && !t.__synthetic && t.type.name === 'VariableName') {
          const name = this.textOf(t);
          this.env[name] = idx < parts.length ? this.value(parts[idx], this.env) : UNKNOWN;
        }
      }
      for (const c of rawChildren(body)) {
        if (c.type.isAnonymous || c.type.name === 'Comment') continue;
        this.visit(c);
      }
    }
    if (orelse) {
      for (const c of rawChildren(orelse)) {
        if (c.type.isAnonymous || c.type.name === 'Comment') continue;
        this.visit(c);
      }
    }
  }

  // ---- assignments -------------------------------------------------------

  visitAssign(node) {
    // Python ast generic_visit(n) runs before the assignment; targets precede values in source.
    this.genericVisit(node);
    const kids = rawChildren(node);
    let cur = { exprs: [], hasComma: false, hasStar: false };
    const segments = [cur];
    for (const c of kids) {
      const nm = c.type.name;
      if (nm === 'AssignOp' && this.textOf(c) === '=') {
        cur = { exprs: [], hasComma: false, hasStar: false };
        segments.push(cur);
        continue;
      }
      if (nm === 'TypeDef') continue; // annotation (still visited by genericVisit above)
      if (nm === ',') { cur.hasComma = true; continue; }
      if (nm === '*') { cur.hasStar = true; continue; }
      if (c.type.isAnonymous || nm === 'Comment') continue;
      cur.exprs.push(c);
    }
    const targetOf = (seg) => {
      if (!seg.hasComma && !seg.hasStar && seg.exprs.length === 1) return stripParens(seg.exprs[0]);
      if (seg.exprs.length === 0) return null;
      return { __synthetic: 'seq', elts: seg.exprs };
    };
    const valueOf = (seg) => {
      if (!seg.hasComma && !seg.hasStar && seg.exprs.length === 1) return seg.exprs[0];
      return null; // tuple display (or annotation-only) is not a value() constant
    };
    let targetNodes;
    let valueNode = null;
    if (segments.length > 1) {
      targetNodes = segments.slice(0, -1).map(targetOf);
      valueNode = valueOf(segments[segments.length - 1]);
    } else {
      // AnnAssignStatement equivalent from Lezer: "x: T" (no "=") assigns UNKNOWN, like ast.AnnAssign value=None.
      targetNodes = [targetOf(segments[0])];
      valueNode = null;
    }
    for (const t of targetNodes) {
      if (t && !t.__synthetic && t.type.name === 'VariableName') {
        const s = this.value(valueNode, this.env);
        const name = this.textOf(t);
        this.env[name] = strLen(s) <= MAX_LEN ? s : UNKNOWN;
      }
    }
  }

  // ---- calls -------------------------------------------------------------

  parseArgList(argList) {
    const args = [];
    const keywords = [];
    if (!argList) return { args, keywords };
    const kids = rawChildren(argList).filter((c) => !c.type.isAnonymous && c.type.name !== 'Comment');
    let i = 0;
    while (i < kids.length) {
      const c = kids[i];
      const nm = c.type.name;
      if (nm === '(' || nm === ')' || nm === ',' || nm === ':' || c.type.isAnonymous || nm === 'Comment') { i += 1; continue; }
      if (nm === '*') {
        const expr = kids[i + 1] || null;
        args.push({ node: expr, star: true });
        i += 2;
        continue;
      }
      if (nm === '**') {
        const expr = kids[i + 1] || null;
        keywords.push({ name: null, node: expr });
        i += 2;
        continue;
      }
      // Unparenthesized generator argument: f(x for x in y ...) is flat in the Lezer ArgList.
      let genEnd = -1;
      for (let j = i + 1; j < kids.length; j += 1) {
        const jn = kids[j].type.name;
        if (jn === ',' || jn === ')') { genEnd = j; break; }
        if (jn === 'for') { genEnd = -2; break; }
      }
      if (genEnd === -2) {
        let end = i + 1;
        while (end < kids.length && kids[end].type.name !== ',' && kids[end].type.name !== ')') end += 1;
        const lastNode = kids[end - 1] || c;
        args.push({ node: { __synthetic: 'generator', type: { name: 'GeneratorExp' }, from: c.from, to: lastNode.to }, star: false });
        i = end;
        continue;
      }
      if (nm === 'VariableName' && kids[i + 1] && kids[i + 1].type.name === 'AssignOp' && this.textOf(kids[i + 1]) === '=') {
        const expr = kids[i + 2] || null;
        keywords.push({ name: this.textOf(c), node: expr });
        i += 3;
        continue;
      }
      args.push({ node: c, star: false });
      i += 1;
    }
    return { args, keywords };
  }

  valueEntry(entry, env) {
    if (!entry) return UNKNOWN;
    if (entry.star) return UNKNOWN; // ast.Starred is not handled by value()
    return this.value(entry.node, env);
  }

  visitCall(node) {
    let callee = null;
    let argList = null;
    for (const c of rawChildren(node)) {
      if (c.type.isAnonymous || c.type.name === 'Comment') continue;
      if (c.type.name === 'ArgList') { argList = c; break; }
      if (!callee) callee = c;
    }
    const stripped = stripParens(callee);
    let name = null;
    let method = '';
    let attrObject = null;
    let dotted = null;
    if (stripped && !stripped.__synthetic) {
      const sn = stripped.type.name;
      if (sn === 'VariableName') {
        name = this.textOf(stripped);
        dotted = name;
      } else if (sn === 'MemberExpression') {
        const parts = memberParts(stripped);
        method = parts.prop ? this.textOf(parts.prop) : '';
        attrObject = parts.object;
        dotted = this.dottedName(stripped);
      } else {
        dotted = this.dottedName(stripped);
      }
    }
    this.handleCall({
      dotted,
      name,
      method,
      attrObject,
      argList,
      lineNode: node,
      genericTarget: node,
    });
  }

  handleCall(info) {
    const { dotted, name, method: methodIn, attrObject, argList, lineNode, genericTarget } = info;
    let method = methodIn || '';
    const parsed = this.parseArgList(argList);
    const args = parsed.args;
    const keywords = parsed.keywords;
    // Calls to functions defined in this module are analyzed with per-call bindings.
    if (name && this.functions.has(name)) {
      const fn = this.functions.get(name);
      const formals = this.functionInfo(fn).params.positional;
      const bindings = Object.create(null);
      const count = Math.min(formals.length, args.length);
      for (let i = 0; i < count; i += 1) bindings[formals[i].name] = this.valueEntry(args[i], this.env);
      for (const kw of keywords) {
        if (kw.name !== null) bindings[kw.name] = this.value(kw.node, this.env);
      }
      this.analyze(fn, bindings);
    }
    const kwMap = new Map();
    for (const kw of keywords) if (kw.name !== null) kwMap.set(kw.name, kw.node);
    let argEntry = null;
    const rule = OUTPUT_RULES.get(method);
    if (rule) {
      const position = rule[0];
      if (args.length > position) {
        argEntry = args[position];
      } else {
        for (const k of rule[1]) {
          if (kwMap.has(k)) { argEntry = { node: kwMap.get(k), star: false }; break; }
        }
      }
    } else if (name === 'open' || method === 'open') {
      const modeIdx = name ? 1 : 0;
      let modeEntry = null;
      if (args.length > modeIdx) modeEntry = args[modeIdx];
      else if (kwMap.has('mode')) modeEntry = { node: kwMap.get('mode'), star: false };
      const mode = modeEntry ? this.valueEntry(modeEntry, this.env) : UNKNOWN;
      if (mode && (mode[0] === 'w' || mode[0] === 'a' || mode[0] === 'x')) {
        method = 'open';
        if (name) {
          if (args.length > 0) argEntry = args[0];
          else if (kwMap.has('file')) argEntry = { node: kwMap.get('file'), star: false };
        } else if (attrObject) {
          argEntry = { node: attrObject, star: false };
        }
      }
    }
    if (argEntry) {
      const s = this.valueEntry(argEntry, this.env);
      if (s && s !== UNKNOWN && strLen(s) <= MAX_LEN) {
        this.calls.push([this.lineOf(lineNode.from), method, s]);
      }
    }
    if (genericTarget) this.genericVisit(genericTarget);
    else if (argList) this.genericVisit(argList);
  }

  // ---- value() -----------------------------------------------------------

  dottedName(node) {
    const cur = stripParens(node);
    if (!cur || cur.__synthetic) return null;
    const nm = cur.type.name;
    if (nm === 'VariableName') return this.textOf(cur);
    if (nm === 'MemberExpression') {
      const parts = memberParts(cur);
      if (!parts.prop || !parts.object) return null;
      const base = this.dottedName(parts.object);
      if (!base) return null;
      return base + '.' + this.textOf(parts.prop);
    }
    return null;
  }

  // Decoded literal part of an f-string body: doubled braces unescaped, then escapes.
  decodeFormatLiteral(seg, isRaw) {
    let out = '';
    for (let i = 0; i < seg.length; i += 1) {
      const ch = seg[i];
      if ((ch === '{' || ch === '}') && seg[i + 1] === ch) { out += ch; i += 1; }
      else out += ch;
    }
    return isRaw ? out : decodeEscapes(out);
  }

  evalReplacement(rep, env) {
    let openEnd = rep.from + 1;
    let selfDocEnd = null;
    let prefixEnd = null;
    let hasSpec = false;
    let expr = null;
    for (const c of allChildren(rep)) {
      const nm = c.type.name;
      if (nm === '{') { openEnd = c.to; continue; }
      if (nm === '}') { if (prefixEnd === null) prefixEnd = c.from; continue; }
      if (nm === 'FormatSpec') { hasSpec = true; if (prefixEnd === null) prefixEnd = c.from; continue; }
      if (nm === 'FormatConversion') { if (prefixEnd === null) prefixEnd = c.from; continue; }
      if (nm === 'FormatSelfDoc') { selfDocEnd = c.to; continue; }
      if (!expr) expr = c;
    }
    let prefix = '';
    if (selfDocEnd !== null) {
      // Debug forms keep the source text from the opening brace through the '=' and any
      // whitespace before conversion/format-spec/close (e.g. f"{x = }" -> "x = ").
      const end = prefixEnd !== null && prefixEnd >= selfDocEnd ? prefixEnd : selfDocEnd;
      prefix = this.source.slice(openEnd, end);
    }
    const val = hasSpec ? UNKNOWN : (expr ? this.value(expr, env) : UNKNOWN);
    return prefix + val;
  }

  evalFormatString(node, env) {
    const raw = this.textOf(node);
    const info = splitLiteral(raw);
    if (!info) return UNKNOWN;
    const isRaw = /r/i.test(info.prefix);
    const contentStart = info.openLen;
    const contentEnd = raw.length - info.closeLen;
    const reps = [];
    for (const c of rawChildren(node)) if (c.type.name === 'FormatReplacement') reps.push(c);
    let out = '';
    let cursor = contentStart;
    for (const rep of reps) {
      const rs = rep.from - node.from;
      const re = rep.to - node.from;
      if (rs > cursor) out += this.decodeFormatLiteral(raw.slice(cursor, Math.min(rs, contentEnd)), isRaw);
      out += this.evalReplacement(rep, env);
      if (re > cursor) cursor = re;
    }
    if (cursor < contentEnd) out += this.decodeFormatLiteral(raw.slice(cursor, contentEnd), isRaw);
    return out;
  }

  evalContinuedString(node, env) {
    let out = '';
    let anyBytes = false;
    for (const c of rawChildren(node)) {
      const nm = c.type.name;
      if (nm === 'FormatString') out += this.evalFormatString(c, env);
      else if (nm === 'String') {
        const v = decodePlainString(this.textOf(c));
        if (v === null) anyBytes = true;
        else out += v;
      } else if (nm === 'ContinuedString') {
        out += this.evalContinuedString(c, env);
      }
    }
    return anyBytes ? UNKNOWN : out;
  }

  value(node, env) {
    if (!node) return UNKNOWN;
    if (node.__synthetic) return UNKNOWN;
    const t = node.type.name;
    switch (t) {
      case 'String': {
        const v = decodePlainString(this.textOf(node));
        return v === null ? UNKNOWN : v;
      }
      case 'ContinuedString':
        return this.evalContinuedString(node, env);
      case 'FormatString':
        return this.evalFormatString(node, env);
      case 'Number':
        return numberValue(this.textOf(node));
      case 'Boolean':
        return this.textOf(node) === 'False' ? 'False' : 'True';
      case 'VariableName': {
        const key = this.textOf(node);
        return hasOwn(env, key) && typeof env[key] === 'string' ? env[key] : UNKNOWN;
      }
      case 'BinaryExpression': {
        const kids = rawChildren(node).filter((c) => !c.type.isAnonymous && c.type.name !== 'Comment');
        if (kids.length !== 3) return UNKNOWN;
        const left = kids[0];
        const op = this.textOf(kids[1]);
        const right = kids[2];
        if (op !== '/' && op !== '+') return UNKNOWN;
        const a = this.value(left, env);
        const b = this.value(right, env);
        return op === '/' ? pyJoin([a, b]) : a + b;
      }
      case 'MemberExpression': {
        const parts = memberParts(node);
        if (parts.prop && this.textOf(parts.prop) === 'parent') {
          const a = this.value(parts.object, env);
          return a.indexOf('*') !== -1 ? UNKNOWN : pyDirname(a);
        }
        return UNKNOWN;
      }
      case 'CallExpression': {
        let callee = null;
        let argList = null;
        for (const c of rawChildren(node)) {
          if (c.type.isAnonymous || c.type.name === 'Comment') continue;
          if (c.type.name === 'ArgList') { argList = c; break; }
          if (!callee) callee = c;
        }
        const parsed = this.parseArgList(argList);
        const dotted = this.dottedName(callee);
        if ((dotted === 'Path' || dotted === 'pathlib.Path' || dotted === 'str') && parsed.args.length > 0) {
          return this.valueEntry(parsed.args[0], env);
        }
        if (dotted === 'os.path.join' && parsed.args.length > 0) {
          return pyJoin(parsed.args.map((e) => this.valueEntry(e, env)));
        }
        const stripped = stripParens(callee);
        if (stripped && !stripped.__synthetic && stripped.type.name === 'MemberExpression') {
          const parts = memberParts(stripped);
          const pn = parts.prop ? this.textOf(parts.prop) : '';
          if (pn === 'resolve' || pn === 'absolute') return this.value(parts.object, env);
        }
        return UNKNOWN;
      }
      case 'ParenthesizedExpression': {
        const inner = [];
        for (const c of rawChildren(node)) {
          const nm = c.type.name;
          if (c.type.isAnonymous || nm === 'Comment' || nm === '(' || nm === ')') continue;
          inner.push(c);
        }
        if (inner.length === 1) return this.value(inner[0], env);
        return UNKNOWN;
      }
      default:
        return UNKNOWN;
    }
  }
}

// ---------------------------------------------------------------------------
// public API
// ---------------------------------------------------------------------------

// A literal must really end with its closing quote; Lezer tolerates an unterminated
// single-line string without an error node, while Python rejects it as a SyntaxError.
function literalIsClosed(raw) {
  const info = splitLiteral(raw);
  if (!info) return false;
  if (raw.length < info.openLen + info.closeLen) return false;
  return raw.slice(raw.length - info.closeLen) === info.quote.repeat(info.qlen);
}

function read(file, text, load) {
  try {
    let source = typeof text === 'string' ? text : String(text == null ? '' : text);
    // The reference implementation reads through Python's universal-newline tokenizer.
    source = source.replace(/\r\n?/g, '\n');
    const tree = parser.parse(source);
    let hasError = false;
    tree.iterate({
      enter(node) {
        if (hasError) return;
        if (node.type.isError) { hasError = true; return; }
        const nm = node.name;
        if (nm === 'String' || nm === 'FormatString') {
          if (!literalIsClosed(source.slice(node.from, node.to))) hasError = true;
        }
      },
    });
    if (hasError) return { calls: [], deps: [], env: {}, error: true };
    const reader = new Reader(file, source, load);
    reader.visitModule(tree.topNode);
    return { calls: reader.calls, deps: reader.deps, env: toPlainEnv(reader.env), error: false };
  } catch (err) {
    return { calls: [], deps: [], env: {}, error: true };
  }
}

module.exports = { read };
