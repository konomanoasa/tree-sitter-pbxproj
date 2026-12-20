#include "tokens.h"
#include "tree_sitter/parser.h"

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
  bool odd = true;
  for (;;) {
    lexer->mark_end(lexer);
    if (lexer->eof(lexer) || classify(read_char(lexer)) != token) break;
    odd = !odd;
  }
  lexer->result_symbol = token == HEX_DIGITS && odd ? ODD_HEX_DIGITS : token;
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

static void step(Lookahead *probe) {
  probe->escaped = !probe->escaped && probe->lexer->lookahead == '\\';
  advance(probe->lexer);
}

static bool isolated_errors(Lookahead *probe) {
  while (!stopped(probe)) {
    const unsigned token = bare(probe->lexer->lookahead);
    if (token == WORD) return false;
    if (token == TOKEN_COUNT) break;
    step(probe);
  }
  return true;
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
    if (c == '/' || boundary(c) || !isolated_errors(probe)) return false;
  }
}

static bool find_close(
  TSLexer *lexer,
  int32_t delimiter,
  const bool *valid,
  bool *recovered_key
) {
  Lookahead probe = {lexer, delimiter, false};
  while (!stopped(&probe)) {
    const int32_t c = lexer->lookahead;
    if (recovered_key && !probe.escaped && (c == '\r' || c == '\n')) {
      *recovered_key = follows_equals(&probe, valid);
      recovered_key = NULL;
    } else {
      step(&probe);
    }
  }
  return !lexer->eof(lexer);
}

enum KeyMatch { NO_KEY, CONFIRMED_KEY, RECOVERED_KEY };

static enum KeyMatch
match_key(TSLexer *lexer, int32_t first, const bool *valid) {
  Lookahead probe = {lexer, 0, false};
  if (quote(first)) {
    advance(lexer);
    bool recovered_key = false;
    if (!find_close(lexer, first, valid, &recovered_key))
      return recovered_key ? RECOVERED_KEY : NO_KEY;
    advance(lexer);
  } else {
    if (boundary(first) || (first != '/' && isolated_errors(&probe)))
      return NO_KEY;
    while (!lexer->eof(lexer) && bare(lexer->lookahead) != TOKEN_COUNT)
      advance(lexer);
  }
  return follows_equals(&probe, valid) ? CONFIRMED_KEY : NO_KEY;
}

static bool gap_error(Lookahead *probe, const bool *valid) {
  TSLexer *lexer = probe->lexer;
  const int32_t next = skip_spacing(probe, valid);
  if (valid[MISSING_KEY]) return next != '=';
  if (valid[LEADING_COMMA]) return next != ',';
  if (valid[EXTRA_EQUALS] && next == '=') return true;
  if (!valid[INCOMPLETE_MISSING_VALUE] && !valid[EXTRA_COMMA]) return true;
  if ((next != '/' && lexer->eof(lexer)) || !starts_value(next)) return false;
  return !valid[ENTRY_VALUE_START] || match_key(lexer, next, valid) == NO_KEY;
}

static bool scan_structure(TSLexer *lexer, const bool *valid, int32_t c) {
  const unsigned stray = stray_delimiter(c, valid);
  if (stray != TOKEN_COUNT) return take(lexer, stray);
  lexer->mark_end(lexer);
  if (c == '/' && (valid[LINE_START] || valid[BLOCK_START])) {
    const unsigned kind = comment_start(lexer);
    if (kind != WORD) return take(lexer, kind);
  }
  Lookahead probe = {lexer, 0, false};
  const bool isolated =
    bare(c) != WORD && !boundary(c) && isolated_errors(&probe);
  if (isolated && valid[GAP_ERROR_START] && gap_error(&probe, valid))
    return finish(lexer, GAP_ERROR_START);
  if (valid[INVALID_MISSING_KEY_SEPARATOR]) {
    if (c == '=') return false;
    if (starts_value(c) && match_key(lexer, c, valid) == NO_KEY)
      return finish(lexer, INVALID_MISSING_KEY_SEPARATOR);
  }
  if (valid[INVALID_MISSING_ENTRY_TERMINATOR])
    return c != ';' && finish(lexer, INVALID_MISSING_ENTRY_TERMINATOR);
  if (valid[INCOMPLETE_MISSING_ENTRY_TERMINATOR])
    return finish(lexer, INCOMPLETE_MISSING_ENTRY_TERMINATOR);
  if (c == '=' && valid[EXTRA_EQUALS]) return take(lexer, EXTRA_EQUALS);
  if (valid[INVALID_MISSING_VALUE] && !starts_value(c))
    return finish(lexer, INVALID_MISSING_VALUE);
  if (valid[ENTRY_VALUE_START] && starts_value(c)) {
    if (!isolated && valid[INVALID_MISSING_VALUE]) {
      const enum KeyMatch key = match_key(lexer, c, valid);
      if (key == RECOVERED_KEY) return finish(lexer, INCOMPLETE_MISSING_VALUE);
      if (key == CONFIRMED_KEY) return finish(lexer, INVALID_MISSING_VALUE);
    }
    return finish(lexer, ENTRY_VALUE_START);
  }
  if (c == '=' && valid[MISSING_KEY]) return finish(lexer, MISSING_KEY);
  if (c == ';' && valid[EXTRA_SEMICOLON]) return take(lexer, EXTRA_SEMICOLON);
  if (c == ',' && valid[LEADING_COMMA]) return take(lexer, LEADING_COMMA);
  if (c == ',' && valid[EXTRA_COMMA]) return take(lexer, EXTRA_COMMA);
  if (valid[INVALID_MISSING_DICTIONARY_CLOSE] && (c == ')' || c == ','))
    return finish(lexer, INVALID_MISSING_DICTIONARY_CLOSE);
  if (valid[INVALID_MISSING_ARRAY_CLOSE] && (c == '}' || c == ';'))
    return finish(lexer, INVALID_MISSING_ARRAY_CLOSE);
  if (!starts_value(c)) return false;
  if (valid[MISSING_VALUE_SEPARATOR])
    return finish(lexer, MISSING_VALUE_SEPARATOR);
  if (quote(c)) {
    const unsigned open = c == '\'' ? SINGLE_OPEN : DOUBLE_OPEN;
    const unsigned unclosed =
      c == '\'' ? UNCLOSED_SINGLE_OPEN : UNCLOSED_DOUBLE_OPEN;
    if (!valid[open] && !valid[unclosed]) return false;
    advance(lexer);
    lexer->mark_end(lexer);
    const bool closed = find_close(lexer, c, valid, NULL);
    return finish(lexer, closed ? open : unclosed);
  }
  return !boundary(c) && valid[BARE_START] && finish(lexer, BARE_START);
}

static bool scan_token(TSLexer *lexer, const bool *valid) {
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
  if (valid[INVALID_MISSING_HEX_DIGIT])
    return emit_boundary(
      lexer,
      eof ? INCOMPLETE_MISSING_HEX_DIGIT : INVALID_MISSING_HEX_DIGIT
    );
  if (valid[HEX_DIGITS]) {
    if (c == '>') return false;
    if (!eof && !boundary(c)) return scan_run(lexer, valid, data);
    return emit_boundary(
      lexer,
      eof ? INCOMPLETE_MISSING_DATA_CLOSE : INVALID_MISSING_DATA_CLOSE
    );
  }
  if (layout(c) && valid[LAYOUT]) {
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
  return scan_structure(lexer, valid, c);
}

static bool scan(TSLexer *lexer, const bool *valid) {
  return !valid[ERROR_SENTINEL] &&
    scan_token(lexer, valid) &&
    valid[lexer->result_symbol];
}

void *tree_sitter_pbxproj_external_scanner_create(void) {
  return NULL;
}
void tree_sitter_pbxproj_external_scanner_destroy(void *payload) {
  (void)payload;
}
unsigned
tree_sitter_pbxproj_external_scanner_serialize(void *payload, char *buffer) {
  (void)payload;
  (void)buffer;
  return 0;
}
void tree_sitter_pbxproj_external_scanner_deserialize(
  void *payload,
  const char *buffer,
  unsigned length
) {
  (void)payload;
  (void)buffer;
  (void)length;
}
bool tree_sitter_pbxproj_external_scanner_scan(
  void *payload,
  TSLexer *lexer,
  const bool *valid_symbols
) {
  (void)payload;
  return scan(lexer, valid_symbols);
}
