// The TOML that `codex -c key=value` accepts, for fake-codex. Strict on purpose: when a value is not valid TOML, Codex
// silently uses the raw text instead, so a badly escaped string must fail to parse here as well.
// Measured on 0.174: TOML 1.1 escapes (\e, \xHH), newlines and trailing commas in inline tables, trailing comments.

const BARE_KEY = /[A-Za-z0-9_-]/;
const ESCAPES = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\' };

class Reader {
  constructor(text) {
    this.text = text;
    this.at = 0;
  }

  fail(why) {
    throw new SyntaxError(`invalid TOML at offset ${this.at}: ${why}`);
  }

  peek(token) {
    return this.text.startsWith(token, this.at);
  }

  take(token) {
    if (!this.peek(token)) return false;
    this.at += token.length;
    return true;
  }

  expect(token) {
    if (!this.take(token)) this.fail(`expected ${JSON.stringify(token)}`);
  }

  /** Skips blanks; inside arrays and tables, also newlines and comments. */
  space(multiline = false) {
    for (;;) {
      const char = this.text[this.at];
      if (char === ' ' || char === '\t' || (multiline && (char === '\n' || char === '\r'))) this.at += 1;
      else if (multiline && char === '#') while (this.at < this.text.length && this.text[this.at] !== '\n') this.at += 1;
      else return;
    }
  }

  value() {
    if (this.peek('"')) return this.basic();
    if (this.peek("'")) return this.literal();
    if (this.peek('[')) return this.array();
    if (this.peek('{')) return this.table();
    return this.scalar();
  }

  scalar() {
    const word = this.text.slice(this.at).match(/^[^\s,\]}#]+/)?.[0] ?? '';
    this.at += word.length;
    if (word === 'true') return true;
    if (word === 'false') return false;
    if (/^[+-]?(0|[1-9](_?\d)*)$/.test(word)) return Number(word.replaceAll('_', ''));
    if (/^[+-]?(0|[1-9](_?\d)*)(\.\d(_?\d)*)?([eE][+-]?\d(_?\d)*)?$/.test(word)) return Number(word.replaceAll('_', ''));
    return this.fail(`${JSON.stringify(word)} is not a value`);
  }

  basic() {
    const multiline = this.take('"""');
    if (multiline) this.take('\n');
    else this.expect('"');
    let out = '';
    for (;;) {
      if (this.at >= this.text.length) this.fail('unterminated string');
      if (multiline ? this.take('"""') : this.take('"')) return out;
      const code = this.text.codePointAt(this.at);
      const char = String.fromCodePoint(code);
      if (char === '\\') {
        out += this.escape();
        continue;
      }
      if (code === 0x7f || (code < 0x20 && char !== '\t' && !(multiline && (char === '\n' || char === '\r')))) {
        this.fail(`control character U+${code.toString(16).padStart(4, '0')} must be escaped`);
      }
      if (code >= 0xd800 && code <= 0xdfff) this.fail('lone surrogate');
      out += char;
      this.at += char.length;
    }
  }

  escape() {
    this.expect('\\');
    const kind = this.text[this.at];
    this.at += 1;
    if (kind in ESCAPES) return ESCAPES[kind];
    const digits = { x: 2, u: 4, U: 8 }[kind];
    if (digits === undefined) this.fail(`unknown escape \\${kind}`);
    const hex = this.text.slice(this.at, this.at + digits);
    const code = /^[0-9a-fA-F]+$/.test(hex) && hex.length === digits ? Number.parseInt(hex, 16) : Number.NaN;
    if (Number.isNaN(code) || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
      this.fail(`\\${kind}${hex} is not a Unicode character`);
    }
    this.at += digits;
    return String.fromCodePoint(code);
  }

  literal() {
    const quote = this.take("'''") ? "'''" : "'";
    if (quote === "'") this.expect("'");
    else this.take('\n');
    const end = this.text.indexOf(quote, this.at);
    if (end < 0) this.fail('unterminated string');
    const out = this.text.slice(this.at, end);
    if ((quote === "'" ? /[\x00-\x08\x0a-\x1f\x7f]/ : /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/).test(out)) this.fail('control character');
    this.at = end + quote.length;
    return out;
  }

  array() {
    this.expect('[');
    const out = [];
    for (;;) {
      this.space(true);
      if (this.take(']')) return out;
      out.push(this.value());
      this.space(true);
      if (this.take(']')) return out;
      this.expect(',');
    }
  }

  table() {
    this.expect('{');
    const out = {};
    for (;;) {
      this.space(true);
      if (this.take('}')) return out;
      const keys = [this.key()];
      this.space();
      while (this.take('.')) {
        this.space();
        keys.push(this.key());
        this.space();
      }
      this.expect('=');
      this.space();
      const value = this.value();
      let node = out;
      for (const key of keys.slice(0, -1)) node = node[key] ??= {};
      if (Object.hasOwn(node, keys.at(-1))) this.fail(`duplicate key ${keys.join('.')}`);
      node[keys.at(-1)] = value;
      this.space(true);
      if (this.take('}')) return out;
      this.expect(',');
    }
  }

  key() {
    if (this.peek('"')) return this.basic();
    if (this.peek("'")) return this.literal();
    const start = this.at;
    while (this.at < this.text.length && BARE_KEY.test(this.text[this.at])) this.at += 1;
    if (this.at === start) this.fail('expected a key');
    return this.text.slice(start, this.at);
  }
}

/** Parses one TOML value. Throws SyntaxError when `text` is not exactly one. */
export function parseTomlValue(text) {
  const reader = new Reader(text);
  reader.space();
  const value = reader.value();
  reader.space(true);
  if (reader.at !== text.length) reader.fail('unexpected text after the value');
  return value;
}

/**
 * Applies `-c key=value` overrides the way Codex 0.174 does: the key is split on every dot, with quotes kept as part of
 * the name, and a value that is not TOML becomes its raw text without the outer quotes. Returns {config, raw}; `raw`
 * lists the keys whose value did not parse, which for our own launch line is always a bug.
 */
export function applyOverrides(overrides) {
  const config = {};
  const raw = [];
  for (const override of overrides) {
    const cut = override.indexOf('=');
    if (cut < 0) throw new SyntaxError(`Invalid override (missing '='): ${override}`);
    const key = override.slice(0, cut).trim();
    if (key === '') throw new SyntaxError(`Empty key in override: ${override}`);
    const text = override.slice(cut + 1).trim();
    let value;
    try {
      value = parseTomlValue(text);
    } catch {
      value = text.replace(/^["']+|["']+$/g, '');
      raw.push(key);
    }
    const parts = key.split('.');
    let node = config;
    for (const part of parts.slice(0, -1)) {
      if (typeof node[part] !== 'object' || node[part] === null || Array.isArray(node[part])) node[part] = {};
      node = node[part];
    }
    node[parts.at(-1)] = value;
  }
  return { config, raw };
}
