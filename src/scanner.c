#include "tokens.h"
#include "tree_sitter/alloc.h"
#include "tree_sitter/parser.h"

typedef uint8_t QuoteMask;

static QuoteMask quote_bit(int32_t delimiter) {
  return delimiter == '\'' ? 1 : 2;
}

static void advance(TSLexer *lexer) {
  lexer->advance(lexer, false);
}

static bool finish(TSLexer *lexer, unsigned symbol) {
  if (!lexer->eof(lexer)) advance(lexer);
  lexer->result_symbol = symbol;
  return true;
}

static bool emit_boundary(TSLexer *lexer, unsigned symbol) {
  lexer->mark_end(lexer);
  return finish(lexer, symbol);
}

static bool take(TSLexer *lexer, unsigned symbol) {
  advance(lexer);
  lexer->mark_end(lexer);
  lexer->result_symbol = symbol;
  return true;
}

static bool surrogate(int32_t c) {
  return c >= 0xD800 && c <= 0xDFFF;
}

static int32_t read_char(TSLexer *lexer) {
  const int32_t c = lexer->lookahead;
  advance(lexer);
  if (!surrogate(c)) return c;
  const int32_t low = lexer->lookahead;
  if (c > 0xDBFF || low < 0xDC00 || low > 0xDFFF) return -1;
  advance(lexer);
  return 0x10000 + ((c - 0xD800) << 10) + (low - 0xDC00);
}

static bool line_break(int32_t c) {
  return c == '\r' || c == '\n' || c == 0x2028 || c == 0x2029;
}

static bool data_space(int32_t c) {
  return c == ' ' || c == '\t' || line_break(c);
}

static bool layout(int32_t c) {
  return data_space(c) || c == '\v' || c == '\f';
}

static bool quote(int32_t c) {
  return c == '"' || c == '\'';
}

static bool boundary(int32_t c) {
  return quote(c) ||
    c == '<' ||
    c == '>' ||
    c == '(' ||
    c == ')' ||
    c == '{' ||
    c == '}' ||
    c == ',' ||
    c == '=' ||
    c == ';';
}

static bool octal(int32_t c) {
  return c >= '0' && c <= '7';
}

static bool hex(int32_t c) {
  return (c >= '0' && c <= '9') ||
    (c >= 'A' && c <= 'F') ||
    (c >= 'a' && c <= 'f');
}

static unsigned bare(int32_t c) {
  if (boundary(c) || layout(c)) return TOKEN_COUNT;
  if (c == -1) return INVALID_ENCODING;
  if (
    (c >= '0' && c <= '9') ||
    (c >= 'a' && c <= 'z') ||
    (c >= 'A' && c <= 'Z') ||
    c == '$' ||
    c == '-' ||
    c == '.' ||
    c == '/' ||
    c == ':' ||
    c == '_'
  )
    return WORD;
  return INVALID_BARE;
}

static unsigned data(int32_t c) {
  if (boundary(c)) return TOKEN_COUNT;
  if (c == -1) return INVALID_ENCODING;
  if (data_space(c)) return DATA_SPACE;
  return hex(c) ? HEX_DIGITS : INVALID_DATA;
}

static unsigned failure(int32_t c) {
  return c == -1 ? INVALID_ENCODING : TOKEN_COUNT;
}

static bool
end_run(TSLexer *lexer, unsigned (*classify)(int32_t), unsigned token) {
  bool odd = token == HEX_DIGITS;
  for (;;) {
    lexer->mark_end(lexer);
    if (lexer->eof(lexer)) break;
    const unsigned next = classify(read_char(lexer));
    if (next != token) {
      odd = odd && next != INVALID_ENCODING;
      break;
    }
    if (token == HEX_DIGITS) odd = !odd;
  }
  lexer->result_symbol = odd ? ODD_HEX_DIGITS : token;
  return true;
}

static bool
scan_run(TSLexer *lexer, const bool *valid, unsigned (*classify)(int32_t)) {
  const unsigned token = classify(read_char(lexer));
  return token != TOKEN_COUNT &&
    valid[token] &&
    end_run(lexer, classify, token);
}

static bool encoding_error(TSLexer *lexer) {
  return end_run(lexer, failure, INVALID_ENCODING);
}

static bool text_char(TSLexer *lexer, bool text, unsigned symbol) {
  const int32_t c = lexer->lookahead;
  if (c != -1 && !surrogate(c)) {
    advance(lexer);
    return true;
  }
  lexer->mark_end(lexer);
  if (read_char(lexer) != -1) return true;
  if (text) lexer->result_symbol = symbol;
  else encoding_error(lexer);
  return false;
}

static bool scan_comment(TSLexer *lexer, bool line) {
  const unsigned symbol = line ? LINE_TEXT : BLOCK_TEXT;
  bool text = false;
  while (!lexer->eof(lexer) && !(line && line_break(lexer->lookahead))) {
    if (!line && lexer->lookahead == '*') {
      lexer->mark_end(lexer);
      advance(lexer);
      if (lexer->lookahead == '/')
        return text ? finish(lexer, symbol) : take(lexer, BLOCK_END);
    } else if (!text_char(lexer, text, symbol)) {
      return true;
    }
    text = true;
  }
  return emit_boundary(lexer, text ? symbol : line ? LINE_END : BLOCK_EOF);
}

static bool scan_escape(TSLexer *lexer) {
  advance(lexer);
  lexer->mark_end(lexer);
  const int32_t c = lexer->lookahead;
  if (octal(c)) return finish(lexer, OCTAL_START);
  if (lexer->eof(lexer) || read_char(lexer) == -1) {
    lexer->result_symbol = BACKSLASH;
    return true;
  }
  lexer->mark_end(lexer);
  lexer->result_symbol = c == 'U' ? UNICODE_START : ESCAPE_SEQUENCE;
  return true;
}

static bool scan_digits(TSLexer *lexer, bool unicode) {
  unsigned remaining = unicode ? 4 : 3;
  do {
    advance(lexer);
  } while (
    --remaining && (unicode ? hex(lexer->lookahead) : octal(lexer->lookahead))
  );
  return emit_boundary(lexer, unicode ? UNICODE_DIGITS : OCTAL_DIGITS);
}

static bool scan_string(TSLexer *lexer, const bool *valid) {
  const bool single = valid[SINGLE_TEXT] || valid[UNCLOSED_SINGLE_TEXT];
  const bool unclosed =
    valid[UNCLOSED_SINGLE_TEXT] || valid[UNCLOSED_DOUBLE_TEXT];
  const int32_t delimiter = single ? '\'' : '"';
  if (lexer->lookahead == '\\') return scan_escape(lexer);
  const unsigned text = single
    ? (unclosed ? UNCLOSED_SINGLE_TEXT : SINGLE_TEXT)
    : (unclosed ? UNCLOSED_DOUBLE_TEXT : DOUBLE_TEXT);
  bool consumed = false;
  while (!lexer->eof(lexer)) {
    const int32_t c = lexer->lookahead;
    if (c == delimiter || c == '\\' || (unclosed && (c == '\r' || c == '\n')))
      break;
    if (!text_char(lexer, consumed, text)) return true;
    consumed = true;
  }
  if (consumed) return emit_boundary(lexer, text);
  return unclosed && emit_boundary(lexer, INCOMPLETE_MISSING_STRING_CLOSE);
}

static bool starts_value(int32_t c) {
  return !boundary(c) || quote(c) || c == '<' || c == '(' || c == '{';
}

static unsigned stray_delimiter(int32_t c, const bool *valid) {
  if (c == '>' && valid[STRAY_DATA_CLOSE]) return STRAY_DATA_CLOSE;
  if (c == '=' && valid[STRAY_EQUALS]) return STRAY_EQUALS;
  if ((c == ',' || c == ')') && valid[STRAY_ARRAY_DELIMITER])
    return STRAY_ARRAY_DELIMITER;
  if ((c == ';' || c == '}') && valid[STRAY_DICTIONARY_DELIMITER])
    return STRAY_DICTIONARY_DELIMITER;
  return TOKEN_COUNT;
}

typedef struct {
  TSLexer *lexer;
  int32_t delimiter;
  bool escaped;
} Lookahead;

static bool stopped(const Lookahead *probe) {
  TSLexer *lexer = probe->lexer;
  return lexer->eof(lexer) ||
    (probe->delimiter &&
      !probe->escaped &&
      lexer->lookahead == probe->delimiter);
}

static int32_t step(Lookahead *probe) {
  probe->escaped = !probe->escaped && probe->lexer->lookahead == '\\';
  return read_char(probe->lexer);
}

static unsigned bare_kind(Lookahead *probe) {
  unsigned kind = INVALID_ENCODING;
  while (!stopped(probe)) {
    const unsigned token = bare(probe->lexer->lookahead);
    if (token == WORD) return WORD;
    if (token == TOKEN_COUNT) break;
    if (step(probe) != -1) kind = INVALID_BARE;
  }
  return kind;
}

static unsigned comment_start(TSLexer *lexer) {
  advance(lexer);
  if (lexer->lookahead == '/') return LINE_START;
  if (lexer->lookahead == '*') return BLOCK_START;
  return WORD;
}

static void skip_comment(Lookahead *probe, unsigned kind) {
  step(probe);
  bool star = false;
  while (!stopped(probe)) {
    const int32_t c = probe->lexer->lookahead;
    step(probe);
    if (kind == LINE_START ? line_break(c) : (star && c == '/')) break;
    star = c == '*';
  }
}

static int32_t skip_spacing(Lookahead *probe, const bool *valid) {
  TSLexer *lexer = probe->lexer;
  while (!stopped(probe)) {
    const int32_t c = lexer->lookahead;
    if (layout(c) || stray_delimiter(c, valid) != TOKEN_COUNT) {
      step(probe);
    } else if (c == '/') {
      const unsigned kind = comment_start(lexer);
      if (kind == WORD) return '/';
      skip_comment(probe, kind);
    } else {
      break;
    }
  }
  return lexer->lookahead;
}

static bool follows_equals(Lookahead *probe, const bool *valid) {
  for (;;) {
    const int32_t c = skip_spacing(probe, valid);
    if (stopped(probe)) return false;
    if (c == '=') return true;
    if (c == '/' || boundary(c) || bare_kind(probe) == WORD) return false;
  }
}

static bool find_close(
  TSLexer *lexer,
  int32_t delimiter,
  const bool *valid,
  QuoteMask unclosed,
  bool *recovered_key
) {
  const bool known = (unclosed & quote_bit(delimiter)) != 0;
  if (known && !recovered_key) return false;
  Lookahead probe = {lexer, delimiter, false};
  while (!stopped(&probe)) {
    const int32_t c = lexer->lookahead;
    if (recovered_key && !probe.escaped && (c == '\r' || c == '\n')) {
      *recovered_key = follows_equals(&probe, valid);
      if (known) return false;
      recovered_key = NULL;
    } else {
      step(&probe);
    }
  }
  return !lexer->eof(lexer);
}

static bool match_key(
  TSLexer *lexer,
  int32_t first,
  const bool *valid,
  QuoteMask *unclosed
) {
  Lookahead probe = {lexer, 0, false};
  if (quote(first)) {
    advance(lexer);
    bool recovered_key = false;
    if (!find_close(lexer, first, valid, *unclosed, &recovered_key)) {
      if (recovered_key) *unclosed |= quote_bit(first);
      return recovered_key;
    }
    advance(lexer);
  } else {
    if (boundary(first) || (first != '/' && bare_kind(&probe) != WORD))
      return false;
    while (!lexer->eof(lexer) && bare(lexer->lookahead) != TOKEN_COUNT)
      advance(lexer);
  }
  return follows_equals(&probe, valid);
}

static bool root_follows(Lookahead *probe, const bool *valid) {
  for (;;) {
    const int32_t c = skip_spacing(probe, valid);
    if (c == '/') return true;
    if (stopped(probe)) return false;
    if (boundary(c) || bare_kind(probe) != INVALID_ENCODING) return true;
  }
}

static bool
gap_error(Lookahead *probe, const bool *valid, QuoteMask *unclosed) {
  TSLexer *lexer = probe->lexer;
  const int32_t next = skip_spacing(probe, valid);
  if (valid[EXTRA_SEMICOLON]) return next != '=';
  if (valid[LEADING_COMMA]) return next != ',';
  if (valid[EXTRA_EQUALS] && next == '=') return true;
  if (!valid[INCOMPLETE_MISSING_VALUE] && !valid[EXTRA_COMMA]) return true;
  if ((next != '/' && lexer->eof(lexer)) || !starts_value(next)) return false;
  return !valid[ENTRY_VALUE_START] || !match_key(lexer, next, valid, unclosed);
}

#define MISSING(part, incomplete) \
  ((incomplete) ? INCOMPLETE_MISSING_##part : INVALID_MISSING_##part)

static bool scan_structure(
  TSLexer *lexer,
  const bool *valid,
  int32_t c,
  QuoteMask *unclosed
) {
  const bool recovered = *unclosed != 0;
  const unsigned stray = stray_delimiter(c, valid);
  if (stray != TOKEN_COUNT) return take(lexer, stray);
  lexer->mark_end(lexer);
  if (c == '/') {
    const unsigned kind = comment_start(lexer);
    if (kind != WORD) return take(lexer, kind);
  }
  Lookahead probe = {lexer, 0, false};
  unsigned kind = bare(c);
  if (kind == INVALID_BARE || kind == INVALID_ENCODING)
    kind = bare_kind(&probe);
  const bool isolated = kind == INVALID_BARE || kind == INVALID_ENCODING;
  if (isolated && valid[GAP_ERROR_START]) {
    const bool root =
      valid[INCOMPLETE_MISSING_VALUE] && !valid[INVALID_MISSING_VALUE];
    if (
      root ? kind == INVALID_ENCODING || root_follows(&probe, valid)
           : gap_error(&probe, valid, unclosed)
    )
      return finish(lexer, GAP_ERROR_START);
  } else if (isolated && valid[INCOMPLETE_MISSING_ARRAY_CLOSE]) {
    // A reused subtree hid the gap that decides this run.
    return false;
  }
  if (valid[INVALID_MISSING_KEY_SEPARATOR]) {
    if (c == '=') return false;
    if (starts_value(c) && !match_key(lexer, c, valid, unclosed))
      return finish(lexer, MISSING(KEY_SEPARATOR, recovered));
  }
  if (valid[INVALID_MISSING_ENTRY_TERMINATOR])
    return c != ';' && finish(lexer, MISSING(ENTRY_TERMINATOR, recovered));
  if (c == '=' && valid[EXTRA_EQUALS]) return take(lexer, EXTRA_EQUALS);
  if (valid[ENTRY_VALUE_START] && starts_value(c)) {
    if (
      isolated ||
      !valid[INVALID_MISSING_VALUE] ||
      !match_key(lexer, c, valid, unclosed)
    )
      return finish(lexer, ENTRY_VALUE_START);
  }
  if (valid[INVALID_MISSING_VALUE])
    return finish(lexer, MISSING(VALUE, *unclosed));
  if (c == '=' && valid[EXTRA_SEMICOLON])
    return finish(lexer, MISSING(KEY, recovered));
  if (c == ';' && valid[EXTRA_SEMICOLON]) return take(lexer, EXTRA_SEMICOLON);
  if (c == ',' && valid[LEADING_COMMA]) return take(lexer, LEADING_COMMA);
  if (c == ',' && valid[EXTRA_COMMA]) return take(lexer, EXTRA_COMMA);
  if (valid[INVALID_MISSING_DICTIONARY_CLOSE] && (c == ')' || c == ','))
    return finish(lexer, MISSING(DICTIONARY_CLOSE, recovered));
  if (valid[INVALID_MISSING_ARRAY_CLOSE] && (c == '}' || c == ';'))
    return finish(lexer, MISSING(ARRAY_CLOSE, recovered));
  if (!starts_value(c)) return false;
  if (valid[INVALID_MISSING_VALUE_SEPARATOR])
    return finish(lexer, MISSING(VALUE_SEPARATOR, recovered));
  if (quote(c)) {
    const unsigned open = c == '\'' ? SINGLE_OPEN : DOUBLE_OPEN;
    const unsigned unclosed_open =
      c == '\'' ? UNCLOSED_SINGLE_OPEN : UNCLOSED_DOUBLE_OPEN;
    if (!valid[open] && !valid[unclosed_open]) return false;
    advance(lexer);
    lexer->mark_end(lexer);
    if (find_close(lexer, c, valid, *unclosed, NULL))
      return finish(lexer, open);
    *unclosed |= quote_bit(c);
    return finish(lexer, unclosed_open);
  }
  return !boundary(c) && valid[BARE_START] && finish(lexer, BARE_START);
}

static bool
data_boundary(TSLexer *lexer, const bool *valid, unsigned fallback) {
  // A comment belongs to the parent only if layout leads to the array close.
  lexer->mark_end(lexer);
  Lookahead probe = {lexer, 0, false};
  if (valid[DISCARD_END] && skip_spacing(&probe, valid) == ')')
    return finish(lexer, DISCARD_END);
  return finish(lexer, fallback);
}

static bool scan_token(TSLexer *lexer, const bool *valid, QuoteMask *unclosed) {
  const int32_t c = lexer->lookahead;
  const bool eof = lexer->eof(lexer);
  if (valid[BARE_END] && (eof || layout(c) || boundary(c)))
    return emit_boundary(lexer, BARE_END);
  if (valid[WORD] || valid[INVALID_BARE])
    return !eof && scan_run(lexer, valid, bare);
  if (valid[LINE_TEXT] || valid[BLOCK_TEXT])
    return scan_comment(lexer, valid[LINE_TEXT]);
  if (valid[ESCAPE_SEQUENCE]) return scan_string(lexer, valid);
  if (valid[OCTAL_DIGITS]) return octal(c) && scan_digits(lexer, false);
  if (valid[UNICODE_DIGITS]) {
    if (hex(c)) return scan_digits(lexer, true);
    if (eof) return emit_boundary(lexer, INCOMPLETE_MISSING_UNICODE_DIGITS);
    lexer->mark_end(lexer);
    if (read_char(lexer) == -1) return encoding_error(lexer);
    lexer->result_symbol = INVALID_MISSING_UNICODE_DIGITS;
    return true;
  }
  if (valid[INCOMPLETE_MISSING_ESCAPE_CHARACTER]) {
    if (eof) return emit_boundary(lexer, INCOMPLETE_MISSING_ESCAPE_CHARACTER);
    return read_char(lexer) == -1 && encoding_error(lexer);
  }
  if (valid[DISCARD_END] && c == ')') return emit_boundary(lexer, DISCARD_END);
  if (valid[INVALID_MISSING_HEX_DIGIT])
    return data_boundary(lexer, valid, MISSING(HEX_DIGIT, eof || *unclosed));
  if (valid[INVALID_DATA]) return !eof && scan_run(lexer, valid, data);
  if (valid[HEX_DIGITS]) {
    if (c == '>') return false;
    if (hex(c) && valid[PARTIAL_HEX_DIGITS]) {
      scan_run(lexer, valid, data);
      lexer->result_symbol = PARTIAL_HEX_DIGITS;
      return true;
    }
    if (eof || boundary(c))
      return emit_boundary(lexer, MISSING(DATA_CLOSE, eof || *unclosed));
    if (hex(c) || data_space(c)) return scan_run(lexer, valid, data);
    return data_boundary(lexer, valid, GAP_ERROR_START);
  }
  if (layout(c)) {
    do {
      advance(lexer);
    } while (layout(lexer->lookahead));
    return emit_boundary(lexer, LAYOUT);
  }
  if (eof) {
    static const unsigned endings[] = {
      INCOMPLETE_MISSING_VALUE,
      INCOMPLETE_MISSING_ENTRY_TERMINATOR,
      INCOMPLETE_MISSING_ARRAY_CLOSE,
      INCOMPLETE_MISSING_DICTIONARY_CLOSE,
    };
    for (unsigned i = 0; i < sizeof(endings) / sizeof(endings[0]); i++) {
      if (valid[endings[i]]) return emit_boundary(lexer, endings[i]);
    }
    return false;
  }
  return scan_structure(lexer, valid, c, unclosed);
}

void *tree_sitter_pbxproj_external_scanner_create(void) {
  return ts_calloc(1, sizeof(QuoteMask));
}
void tree_sitter_pbxproj_external_scanner_destroy(void *payload) {
  ts_free(payload);
}
unsigned
tree_sitter_pbxproj_external_scanner_serialize(void *payload, char *buffer) {
  const QuoteMask *unclosed = payload;
  if (!unclosed || !*unclosed) return 0;
  buffer[0] = (char)*unclosed;
  return 1;
}
void tree_sitter_pbxproj_external_scanner_deserialize(
  void *payload,
  const char *buffer,
  unsigned length
) {
  QuoteMask *unclosed = payload;
  if (unclosed) *unclosed = length == 1 ? (QuoteMask)buffer[0] : 0;
}
bool tree_sitter_pbxproj_external_scanner_scan(
  void *payload,
  TSLexer *lexer,
  const bool *valid_symbols
) {
  QuoteMask *unclosed = payload;
  if (!unclosed || valid_symbols[ERROR_SENTINEL]) return false;
  QuoteMask next = *unclosed;
  if (
    !scan_token(lexer, valid_symbols, &next) ||
    !valid_symbols[lexer->result_symbol]
  )
    return false;
  *unclosed = next;
  return true;
}
