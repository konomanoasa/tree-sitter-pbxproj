#include "tokens.h"
#include "tree_sitter/alloc.h"
#include "tree_sitter/parser.h"

typedef uint8_t State;

enum {
  SINGLE_QUOTE_UNCLOSED = 1,
  DOUBLE_QUOTE_UNCLOSED = 2,
  STRING_UNCLOSED = 4,
  DATA_UNFINISHED = 8,
};

enum { NO_TOKEN = TOKEN_COUNT };

static State quote_bit(int32_t delimiter) {
  return delimiter == '\'' ? SINGLE_QUOTE_UNCLOSED : DOUBLE_QUOTE_UNCLOSED;
}

static bool unsettled(State state) {
  return (state & (STRING_UNCLOSED | DATA_UNFINISHED)) != 0;
}

static unsigned outcome(unsigned invalid, bool incomplete) {
  return invalid + (incomplete ? 1 : 0);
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

static bool starts_string(int32_t c) {
  return !boundary(c) || quote(c);
}

static bool starts_value(int32_t c) {
  return starts_string(c) || c == '<' || c == '(' || c == '{';
}

static unsigned bare(int32_t c) {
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
  if (boundary(c) || layout(c)) return NO_TOKEN;
  return c == -1 ? INVALID_ENCODING : INVALID_BARE_CHARACTER;
}

static unsigned data_digits(int32_t c) {
  if (c < 0x10000) return hex(c & 0xFF);
  return hex((c - 0x10000) >> 10 & 0xFF) && hex(c & 0xFF) ? 2 : 0;
}

static unsigned data(int32_t c) {
  if (boundary(c)) return NO_TOKEN;
  if (c == -1) return INVALID_ENCODING;
  if (data_space(c)) return DATA_SPACE;
  return data_digits(c) ? HEX_DIGITS : INVALID_DATA_CHARACTER;
}

static unsigned failure(int32_t c) {
  return c == -1 ? INVALID_ENCODING : NO_TOKEN;
}

static bool end_run(
  TSLexer *lexer,
  unsigned (*classify)(int32_t),
  unsigned token,
  int32_t c
) {
  bool odd = false;
  for (;;) {
    if (token == HEX_DIGITS && data_digits(c) == 1) odd = !odd;
    lexer->mark_end(lexer);
    if (lexer->eof(lexer)) break;
    c = read_char(lexer);
    const unsigned next = classify(c);
    if (next != token) {
      odd = odd && next != INVALID_ENCODING;
      break;
    }
  }
  lexer->result_symbol = odd ? ODD_HEX_DIGITS : token;
  return true;
}

static bool scan_run(
  TSLexer *lexer,
  const bool *valid,
  unsigned (*classify)(int32_t),
  State state
) {
  if (lexer->eof(lexer)) return false;
  const int32_t c = read_char(lexer);
  const unsigned token = classify(c);
  if (token == NO_TOKEN || !valid[token]) return false;
  end_run(lexer, classify, token, c);
  if (token == INVALID_BARE_CHARACTER || token == INVALID_DATA_CHARACTER)
    lexer->result_symbol = outcome(token, unsettled(state));
  return true;
}

static bool encoding_error(TSLexer *lexer) {
  return end_run(lexer, failure, INVALID_ENCODING, -1);
}

static bool text_char(TSLexer *lexer, bool consumed, unsigned symbol) {
  const int32_t c = lexer->lookahead;
  if (c != -1 && !surrogate(c)) {
    advance(lexer);
    return true;
  }
  lexer->mark_end(lexer);
  if (read_char(lexer) != -1) return true;
  if (consumed) lexer->result_symbol = symbol;
  else encoding_error(lexer);
  return false;
}

static bool scan_comment(TSLexer *lexer, bool line) {
  const unsigned text = line ? LINE_TEXT : BLOCK_TEXT;
  bool consumed = false;
  while (!lexer->eof(lexer) && !(line && line_break(lexer->lookahead))) {
    if (!line && lexer->lookahead == '*') {
      lexer->mark_end(lexer);
      advance(lexer);
      if (lexer->lookahead == '/')
        return consumed ? finish(lexer, text) : take(lexer, BLOCK_END);
    } else if (!text_char(lexer, consumed, text)) {
      return true;
    }
    consumed = true;
  }
  return emit_boundary(lexer, consumed ? text : line ? LINE_END : BLOCK_EOF);
}

static bool scan_ignored(TSLexer *lexer) {
  bool consumed = false;
  while (!lexer->eof(lexer)) {
    if (!text_char(lexer, consumed, IGNORED_TEXT)) return true;
    consumed = true;
  }
  return consumed && emit_boundary(lexer, IGNORED_TEXT);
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

static bool scan_digits(
  TSLexer *lexer,
  bool (*digit)(int32_t),
  unsigned limit,
  unsigned symbol
) {
  if (!digit(lexer->lookahead)) return false;
  do {
    advance(lexer);
  } while (--limit && digit(lexer->lookahead));
  return emit_boundary(lexer, symbol);
}

static bool scan_unicode_digits(TSLexer *lexer) {
  if (scan_digits(lexer, hex, 4, UNICODE_DIGITS)) return true;
  if (lexer->eof(lexer))
    return emit_boundary(lexer, INCOMPLETE_MISSING_UNICODE_DIGITS);
  lexer->mark_end(lexer);
  if (read_char(lexer) == -1) return encoding_error(lexer);
  lexer->result_symbol = INVALID_MISSING_UNICODE_DIGITS;
  return true;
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

static unsigned stray_delimiter(int32_t c, const bool *valid) {
  if (c == '>' && valid[INVALID_STRAY_DATA_CLOSE])
    return INVALID_STRAY_DATA_CLOSE;
  if (c == '=' && valid[INVALID_STRAY_EQUALS]) return INVALID_STRAY_EQUALS;
  if ((c == ',' || c == ')') && valid[INVALID_STRAY_ARRAY_DELIMITER])
    return INVALID_STRAY_ARRAY_DELIMITER;
  if ((c == ';' || c == '}') && valid[INVALID_STRAY_DICTIONARY_DELIMITER])
    return INVALID_STRAY_DICTIONARY_DELIMITER;
  return NO_TOKEN;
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
  read_char(probe->lexer);
}

static bool find_word(Lookahead *probe) {
  while (!stopped(probe)) {
    const unsigned token = bare(probe->lexer->lookahead);
    if (token == WORD) return true;
    if (token == NO_TOKEN) return false;
    step(probe);
  }
  return false;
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
    if (layout(c) || stray_delimiter(c, valid) != NO_TOKEN) {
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
    if (c == '/' || boundary(c) || find_word(probe)) return false;
  }
}

static bool find_close(
  TSLexer *lexer,
  int32_t delimiter,
  const bool *valid,
  State state,
  bool *recovered_key
) {
  const bool known = (state & quote_bit(delimiter)) != 0;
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

static bool
match_key(TSLexer *lexer, int32_t first, const bool *valid, State *state) {
  Lookahead probe = {lexer, 0, false};
  if (quote(first)) {
    advance(lexer);
    bool recovered_key = false;
    if (!find_close(lexer, first, valid, *state, &recovered_key)) {
      *state |= quote_bit(first);
      return recovered_key;
    }
    advance(lexer);
  } else {
    if (boundary(first) || (first != '/' && !find_word(&probe))) return false;
    while (!lexer->eof(lexer) && bare(lexer->lookahead) != NO_TOKEN)
      advance(lexer);
  }
  return follows_equals(&probe, valid);
}

static bool
starts_next_key(TSLexer *lexer, int32_t c, const bool *valid, State state) {
  if (!quote(c)) return bare(c) == WORD;
  advance(lexer);
  return find_close(lexer, c, valid, state, NULL);
}

static bool gap_error(Lookahead *probe, const bool *valid, State *state) {
  if (valid[INVALID_EXTRA_SEMICOLON]) return skip_spacing(probe, valid) != '=';
  if (valid[INVALID_LEADING_COMMA]) return skip_spacing(probe, valid) != ',';
  const bool entry_value = valid[ENTRY_VALUE_START];
  if (!entry_value && !valid[INVALID_EXTRA_COMMA]) return true;
  TSLexer *lexer = probe->lexer;
  const int32_t next = skip_spacing(probe, valid);
  if (entry_value && next == '=') return true;
  if ((next != '/' && lexer->eof(lexer)) || !starts_value(next)) return false;
  return !entry_value || !match_key(lexer, next, valid, state);
}

static unsigned extra_separator(int32_t c, const bool *valid) {
  if (c == '=' && valid[INVALID_EXTRA_EQUALS]) return INVALID_EXTRA_EQUALS;
  if (c == ';' && valid[INVALID_EXTRA_SEMICOLON])
    return INVALID_EXTRA_SEMICOLON;
  if (c == ',' && valid[INVALID_LEADING_COMMA]) return INVALID_LEADING_COMMA;
  if (c == ',' && valid[INVALID_EXTRA_COMMA]) return INVALID_EXTRA_COMMA;
  return NO_TOKEN;
}

static unsigned
missing_part(TSLexer *lexer, const bool *valid, int32_t c, State *state) {
  if (valid[INVALID_MISSING_KEY_SEPARATOR]) {
    if (c == '=') return NO_TOKEN;
    if (starts_value(c) && !match_key(lexer, c, valid, state))
      return INVALID_MISSING_KEY_SEPARATOR;
  }
  if (valid[INVALID_MISSING_ENTRY_TERMINATOR])
    return c == ';' ? NO_TOKEN : INVALID_MISSING_ENTRY_TERMINATOR;
  if (valid[INVALID_MISSING_KEY] && c == '=') return INVALID_MISSING_KEY;
  if (valid[INVALID_MISSING_DICTIONARY_CLOSE] && (c == ')' || c == ','))
    return INVALID_MISSING_DICTIONARY_CLOSE;
  if (valid[INVALID_MISSING_ARRAY_CLOSE] && (c == '}' || c == ';'))
    return INVALID_MISSING_ARRAY_CLOSE;
  if (valid[INVALID_MISSING_VALUE_SEPARATOR] && starts_value(c))
    return INVALID_MISSING_VALUE_SEPARATOR;
  return NO_TOKEN;
}

static bool
open_string(TSLexer *lexer, const bool *valid, int32_t c, State *state) {
  if (quote(c)) {
    const bool single = c == '\'';
    advance(lexer);
    lexer->mark_end(lexer);
    if (find_close(lexer, c, valid, *state, NULL))
      return finish(lexer, single ? SINGLE_OPEN : DOUBLE_OPEN);
    *state |= quote_bit(c) | STRING_UNCLOSED;
    return finish(lexer, single ? UNCLOSED_SINGLE_OPEN : UNCLOSED_DOUBLE_OPEN);
  }
  if (bare(c) == WORD) {
    while (bare(lexer->lookahead) == WORD) advance(lexer);
    if (lexer->eof(lexer) || bare(lexer->lookahead) == NO_TOKEN)
      return emit_boundary(lexer, BARE_STRING);
  }
  return finish(lexer, BARE_START);
}

static bool scan_structure(TSLexer *lexer, const bool *valid, State *state) {
  const int32_t c = lexer->lookahead;
  unsigned misplaced = stray_delimiter(c, valid);
  if (misplaced == NO_TOKEN) misplaced = extra_separator(c, valid);
  if (misplaced != NO_TOKEN)
    return take(lexer, outcome(misplaced, unsettled(*state)));

  lexer->mark_end(lexer);
  bool comment_prefix = false;
  if (c == '/') {
    const unsigned kind = comment_start(lexer);
    if (kind != WORD) return take(lexer, kind);
    comment_prefix = lexer->eof(lexer);
  }
  if (valid[IGNORED_START] && !starts_next_key(lexer, c, valid, *state))
    return finish(lexer, IGNORED_START);

  const bool incomplete = *state != 0 || comment_prefix;
  Lookahead probe = {lexer, 0, false};
  const bool isolated = c != '/' && !boundary(c) && !find_word(&probe);
  if (isolated) {
    if (valid[GAP_ERROR_START]) {
      if (gap_error(&probe, valid, state))
        return finish(lexer, GAP_ERROR_START);
    } else if (valid[INCOMPLETE_MISSING_ARRAY_CLOSE]) {
      // A reused subtree hid the gap that decides this run.
      return false;
    }
  }

  if (valid[ENTRY_VALUE_START]) {
    if (starts_value(c) && (isolated || !match_key(lexer, c, valid, state)))
      return finish(lexer, ENTRY_VALUE_START);
    return finish(lexer, outcome(INVALID_MISSING_VALUE, *state != 0));
  }
  const unsigned missing = missing_part(lexer, valid, c, state);
  if (missing != NO_TOKEN) return finish(lexer, outcome(missing, incomplete));

  if (!starts_value(c)) return false;
  const bool string = starts_string(c);
  if (valid[ROOT_ENTRY_START] && string) return finish(lexer, ROOT_ENTRY_START);
  const bool key = valid[INVALID_MISSING_KEY] && string;
  if (valid[UNSETTLED] && !key && (unsettled(*state) || comment_prefix))
    return finish(lexer, UNSETTLED);
  return string && valid[BARE_START] && open_string(lexer, valid, c, state);
}

static bool
discarded(TSLexer *lexer, const bool *valid, unsigned start, State *state) {
  if (!valid[DISCARD_END]) return false;
  Lookahead probe = {lexer, 0, false};
  if (start == LINE_START || start == BLOCK_START) skip_comment(&probe, start);
  if (start != WORD && skip_spacing(&probe, valid) == ')') return true;
  if (lexer->eof(lexer)) *state |= DATA_UNFINISHED;
  return false;
}

static bool scan_data(TSLexer *lexer, const bool *valid, State *state) {
  const int32_t c = lexer->lookahead;
  const bool eof = lexer->eof(lexer);
  if (valid[INVALID_DATA_CHARACTER])
    return scan_run(lexer, valid, data, *state);
  lexer->mark_end(lexer);
  if (valid[INVALID_MISSING_HEX_DIGIT]) {
    if (discarded(lexer, valid, LAYOUT, state))
      return finish(lexer, DISCARD_END);
    return finish(
      lexer,
      outcome(INVALID_MISSING_HEX_DIGIT, eof || *state != 0)
    );
  }
  if (c == '>') return false;
  if (eof || boundary(c))
    return finish(
      lexer,
      outcome(INVALID_MISSING_DATA_CLOSE, eof || *state != 0)
    );
  if (c == '/' || (layout(c) && !data_space(c))) {
    const unsigned start = c == '/' ? comment_start(lexer) : LAYOUT;
    if (discarded(lexer, valid, start, state))
      return finish(lexer, DISCARD_END);
    if (start != WORD && (*state & DATA_UNFINISHED))
      return finish(lexer, INCOMPLETE_MISSING_DATA_CLOSE);
    return finish(lexer, GAP_ERROR_START);
  }
  const int32_t first = read_char(lexer);
  const unsigned token = data(first);
  if (token != HEX_DIGITS && token != DATA_SPACE) {
    lexer->result_symbol = GAP_ERROR_START;
    return true;
  }
  end_run(lexer, data, token, first);
  if (token == HEX_DIGITS && valid[PARTIAL_HEX_DIGITS])
    lexer->result_symbol = PARTIAL_HEX_DIGITS;
  return true;
}

static bool scan_eof(TSLexer *lexer, const bool *valid) {
  static const unsigned endings[] = {
    BLANK_END,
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

static bool scan_token(TSLexer *lexer, const bool *valid, State *state) {
  const int32_t c = lexer->lookahead;
  const bool eof = lexer->eof(lexer);
  if (valid[BARE_END] && (eof || layout(c) || boundary(c)))
    return emit_boundary(lexer, BARE_END);
  if (valid[INVALID_BARE_CHARACTER])
    return scan_run(lexer, valid, bare, *state);
  if (valid[LINE_TEXT] || valid[BLOCK_TEXT])
    return scan_comment(lexer, valid[LINE_TEXT]);
  if (valid[IGNORED_TEXT]) return scan_ignored(lexer);
  if (valid[ESCAPE_SEQUENCE]) return scan_string(lexer, valid);
  if (valid[OCTAL_DIGITS]) return scan_digits(lexer, octal, 3, OCTAL_DIGITS);
  if (valid[UNICODE_DIGITS]) return scan_unicode_digits(lexer);
  if (valid[INCOMPLETE_MISSING_ESCAPE_CHARACTER]) {
    if (eof) return emit_boundary(lexer, INCOMPLETE_MISSING_ESCAPE_CHARACTER);
    return read_char(lexer) == -1 && encoding_error(lexer);
  }
  if (valid[DISCARD_END] && c == ')') return emit_boundary(lexer, DISCARD_END);
  if (
    valid[ODD_HEX_DIGITS] ||
    valid[INVALID_MISSING_HEX_DIGIT] ||
    valid[INVALID_DATA_CHARACTER]
  )
    return scan_data(lexer, valid, state);
  if (layout(c)) {
    do {
      advance(lexer);
    } while (layout(lexer->lookahead));
    return emit_boundary(lexer, LAYOUT);
  }
  return eof ? scan_eof(lexer, valid) : scan_structure(lexer, valid, state);
}

void *tree_sitter_pbxproj_external_scanner_create(void) {
  return ts_calloc(1, sizeof(State));
}
void tree_sitter_pbxproj_external_scanner_destroy(void *payload) {
  ts_free(payload);
}
unsigned
tree_sitter_pbxproj_external_scanner_serialize(void *payload, char *buffer) {
  const State *state = payload;
  if (!state || !*state) return 0;
  buffer[0] = (char)*state;
  return 1;
}
void tree_sitter_pbxproj_external_scanner_deserialize(
  void *payload,
  const char *buffer,
  unsigned length
) {
  State *state = payload;
  if (state) *state = length == 1 ? (State)buffer[0] : 0;
}
bool tree_sitter_pbxproj_external_scanner_scan(
  void *payload,
  TSLexer *lexer,
  const bool *valid_symbols
) {
  State *state = payload;
  if (!state || valid_symbols[ERROR_SENTINEL]) return false;
  State next = *state;
  if (
    !scan_token(lexer, valid_symbols, &next) ||
    !valid_symbols[lexer->result_symbol]
  )
    return false;
  *state = next;
  return true;
}
