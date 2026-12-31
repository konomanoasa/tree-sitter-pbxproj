#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "../src/tree_sitter/parser.h"

#define COUNT(array) (sizeof(array) / sizeof((array)[0]))

struct MockLexer {
  TSLexer lexer;
  const int32_t *input;
  size_t length;
  size_t offset;
  size_t mark;
};

static void mock_advance(TSLexer *lexer, bool skip) {
  (void)skip;
  struct MockLexer *mock = (struct MockLexer *)lexer;
  if (mock->offset < mock->length) {
    mock->offset += 1;
  }
  lexer->lookahead =
    mock->offset < mock->length ? mock->input[mock->offset] : 0;
}

static void mock_mark_end(TSLexer *lexer) {
  struct MockLexer *mock = (struct MockLexer *)lexer;
  mock->mark = mock->offset;
}

static bool mock_eof(const TSLexer *lexer) {
  const struct MockLexer *mock = (const struct MockLexer *)lexer;
  return mock->offset == mock->length;
}

static void
init_mock_lexer(struct MockLexer *mock, const int32_t *input, size_t length) {
  *mock = (struct MockLexer){
    .lexer =
      {
        .lookahead = length == 0 ? 0 : input[0],
        .result_symbol = UINT16_MAX,
        .advance = mock_advance,
        .mark_end = mock_mark_end,
        .eof = mock_eof,
      },
    .input = input,
    .length = length,
    .mark = SIZE_MAX,
  };
}

#ifdef TREE_SITTER_REUSE_ALLOCATOR
#include <stdlib.h>
void *(*ts_current_calloc)(size_t, size_t) = calloc;
void (*ts_current_free)(void *) = free;
#endif

#include "../src/scanner.c"

static bool scan(TSLexer *lexer, const bool *valid) {
  State state = 0;
  return tree_sitter_pbxproj_external_scanner_scan(&state, lexer, valid);
}

static void test_restored_quote_state_avoids_repeated_searches_to_eof(void) {
  enum { SENTINEL_BYTE = 0x5a };
  const int32_t input[] =
    {'"', 'a', '\n', '\\', '"', 'b', '\n', '=', '\'', 'x', '\''};
  struct MockLexer mock;
  bool valid[TOKEN_COUNT] = {false};
  void *scanner = tree_sitter_pbxproj_external_scanner_create();
  assert(scanner != NULL);
  char buffer[TREE_SITTER_SERIALIZATION_BUFFER_SIZE];
  memset(buffer, SENTINEL_BYTE, sizeof(buffer));
  valid[BARE_START] = valid[DOUBLE_OPEN] = true;
  init_mock_lexer(&mock, input, COUNT(input));
  assert(
    !tree_sitter_pbxproj_external_scanner_scan(scanner, &mock.lexer, valid)
  );
  assert(tree_sitter_pbxproj_external_scanner_serialize(scanner, buffer) == 0);
  valid[UNCLOSED_DOUBLE_OPEN] = true;
  init_mock_lexer(&mock, input, COUNT(input));
  assert(
    tree_sitter_pbxproj_external_scanner_scan(scanner, &mock.lexer, valid)
  );
  assert(mock.lexer.result_symbol == UNCLOSED_DOUBLE_OPEN);
  assert(mock.mark == 1 && mock.offset == COUNT(input));
  assert(tree_sitter_pbxproj_external_scanner_serialize(scanner, buffer) == 1);
  for (size_t index = 1; index < sizeof(buffer); index += 1)
    assert(buffer[index] == SENTINEL_BYTE);
  tree_sitter_pbxproj_external_scanner_deserialize(scanner, NULL, 0);
  assert(tree_sitter_pbxproj_external_scanner_serialize(scanner, buffer) == 0);
  tree_sitter_pbxproj_external_scanner_deserialize(scanner, buffer, 1);

  bool entry[TOKEN_COUNT] = {false};
  entry[ENTRY_VALUE_START] = entry[INVALID_MISSING_VALUE] = true;
  entry[INCOMPLETE_MISSING_VALUE] = true;
  init_mock_lexer(&mock, input + 4, COUNT(input) - 4);
  assert(
    tree_sitter_pbxproj_external_scanner_scan(scanner, &mock.lexer, entry)
  );
  assert(mock.lexer.result_symbol == INCOMPLETE_MISSING_VALUE);
  assert(mock.mark == 0 && mock.offset == 4);

  init_mock_lexer(&mock, input + 4, COUNT(input) - 4);
  assert(
    tree_sitter_pbxproj_external_scanner_scan(scanner, &mock.lexer, valid)
  );
  assert(mock.lexer.result_symbol == UNCLOSED_DOUBLE_OPEN);
  assert(mock.mark == 1 && mock.offset == 2);
  valid[SINGLE_OPEN] = valid[UNCLOSED_SINGLE_OPEN] = true;
  init_mock_lexer(&mock, input + 8, COUNT(input) - 8);
  assert(
    tree_sitter_pbxproj_external_scanner_scan(scanner, &mock.lexer, valid)
  );
  assert(mock.lexer.result_symbol == SINGLE_OPEN);
  assert(mock.mark == 1 && mock.offset == 3);
  tree_sitter_pbxproj_external_scanner_destroy(scanner);
}

static void test_missing_value_leaves_terminator_for_entry(void) {
  const int32_t input[] = {';', 'b'};
  struct MockLexer mock;
  init_mock_lexer(&mock, input, COUNT(input));
  bool valid[TOKEN_COUNT] = {false};
  valid[INCOMPLETE_MISSING_VALUE] = true;
  assert(!scan(&mock.lexer, valid));
  assert(mock.offset == 0);
  valid[ENTRY_VALUE_START] = valid[INVALID_MISSING_VALUE] = true;
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == INVALID_MISSING_VALUE);
  assert(mock.mark == 0 && mock.offset == 1);
}

static void test_eof_emits_only_expected_missing_parts(void) {
  struct MockLexer mock;
  init_mock_lexer(&mock, NULL, 0);
  bool valid[TOKEN_COUNT] = {false};
  valid[INCOMPLETE_MISSING_VALUE] = true;
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == INCOMPLETE_MISSING_VALUE);
  assert(mock.mark == 0 && mock.offset == 0);
  valid[BLANK_END] = true;
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == BLANK_END);
  valid[INCOMPLETE_MISSING_VALUE] = valid[BLANK_END] = false;
  assert(!scan(&mock.lexer, valid));
  valid[INCOMPLETE_MISSING_DICTIONARY_CLOSE] = true;
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == INCOMPLETE_MISSING_DICTIONARY_CLOSE);
  valid[ERROR_SENTINEL] = true;
  assert(!scan(&mock.lexer, valid));
}

static void test_lookahead_excludes_the_next_quoted_key(void) {
  const int32_t input[] = {'"', 'x', '"', ' ', '=', '1'};
  struct MockLexer mock;
  bool valid[TOKEN_COUNT] = {false};
  valid[ENTRY_VALUE_START] = valid[INVALID_MISSING_VALUE] = true;
  init_mock_lexer(&mock, input, COUNT(input));
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == INVALID_MISSING_VALUE);
  assert(mock.mark == 0 && mock.offset == 5);
  init_mock_lexer(&mock, input, 3);
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == ENTRY_VALUE_START);
  assert(mock.mark == 0);
}

static void test_invalid_prefix_lookahead_leaves_the_run_for_its_owner(void) {
  const int32_t isolated[] = {-1, '#', ' ', 'x'};
  const int32_t attached[] = {-1, '#', 'x'};
  struct MockLexer mock;
  bool valid[TOKEN_COUNT] = {false};
  valid[GAP_ERROR_START] = valid[BARE_START] = true;
  valid[INVALID_EXTRA_SEMICOLON] = valid[INVALID_MISSING_KEY] = true;
  init_mock_lexer(&mock, isolated, COUNT(isolated));
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == GAP_ERROR_START);
  assert(mock.mark == 0 && mock.offset == COUNT(isolated));
  init_mock_lexer(&mock, attached, COUNT(attached));
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == BARE_START);
  assert(mock.mark == 0 && mock.offset == COUNT(attached));
}

static void test_only_a_key_continues_a_document_without_outer_braces(void) {
  const int32_t word[] = {'a', ';'};
  const int32_t attached[] = {'#', 'a', ';'};
  const int32_t closed[] = {'"', '#', '"', ';'};
  const int32_t undecodable[] = {')', '"', -1, 'b'};
  struct MockLexer mock;
  bool valid[TOKEN_COUNT] = {false};
  valid[ROOT_ENTRY_START] = valid[IGNORED_START] = true;
  init_mock_lexer(&mock, word, COUNT(word));
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == ROOT_ENTRY_START);
  assert(mock.mark == 0);
  init_mock_lexer(&mock, attached, COUNT(attached));
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == IGNORED_START);
  assert(mock.mark == 0 && mock.offset == 1);
  init_mock_lexer(&mock, closed, COUNT(closed));
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == ROOT_ENTRY_START);
  assert(mock.mark == 0);
  init_mock_lexer(&mock, closed, 2);
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == IGNORED_START);
  assert(mock.mark == 0 && mock.offset == 2);

  valid[ROOT_ENTRY_START] = false;
  init_mock_lexer(&mock, word, COUNT(word));
  assert(!scan(&mock.lexer, valid));

  bool rest[TOKEN_COUNT] = {false};
  rest[IGNORED_TEXT] = rest[INVALID_ENCODING] = true;
  init_mock_lexer(&mock, undecodable, COUNT(undecodable));
  assert(scan(&mock.lexer, rest));
  assert(mock.lexer.result_symbol == IGNORED_TEXT);
  assert(mock.mark == 2 && mock.offset == 3);
}

static void test_word_and_comment_starts_preserve_the_first_slash(void) {
  const int32_t word[] = {'/', 'a', '/', '/'};
  const int32_t line[] = {'/', '/', 'x'};
  const int32_t block[] = {'/', '*', 'x'};
  struct MockLexer mock;
  bool valid[TOKEN_COUNT] = {false};
  valid[BARE_START] = valid[BARE_STRING] = true;
  valid[LINE_START] = valid[BLOCK_START] = true;
  init_mock_lexer(&mock, word, COUNT(word));
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == BARE_STRING);
  assert(mock.mark == COUNT(word));
  init_mock_lexer(&mock, line, COUNT(line));
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == LINE_START);
  assert(mock.mark == 2);
  init_mock_lexer(&mock, block, COUNT(block));
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == BLOCK_START);
  assert(mock.mark == 2);
}

static void test_only_a_run_without_invalid_characters_is_one_token(void) {
  const int32_t whole[] = {'a', 'b', ';'};
  const int32_t mixed[] = {'a', '#', 'b', ';'};
  struct MockLexer mock;
  bool valid[TOKEN_COUNT] = {false};
  valid[BARE_START] = valid[BARE_STRING] = true;
  init_mock_lexer(&mock, whole, COUNT(whole));
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == BARE_STRING);
  assert(mock.mark == 2 && mock.offset == 3);
  init_mock_lexer(&mock, mixed, COUNT(mixed));
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == BARE_START);
  assert(mock.mark == 0 && mock.offset == 2);
}

static void test_block_text_ends_before_the_first_closing_marker(void) {
  const int32_t input[] = {'*', 'x', 0, '*', '*', '/', 'y'};
  struct MockLexer mock;
  bool valid[TOKEN_COUNT] = {false};
  valid[BLOCK_TEXT] = valid[BLOCK_END] = true;
  init_mock_lexer(&mock, input, COUNT(input));
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == BLOCK_TEXT);
  assert(mock.mark == 4 && mock.offset == 6);
}

static void test_multiline_lookahead_skips_escaped_quotes(void) {
  const int32_t input[] = {'"', 'x', '\n', '\\', '"', 'y', '"', ';'};
  struct MockLexer mock;
  bool valid[TOKEN_COUNT] = {false};
  valid[BARE_START] = valid[DOUBLE_OPEN] = valid[UNCLOSED_DOUBLE_OPEN] = true;
  init_mock_lexer(&mock, input, COUNT(input));
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == DOUBLE_OPEN);
  assert(mock.mark == 1 && mock.offset == 7);
  init_mock_lexer(&mock, input, 6);
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == UNCLOSED_DOUBLE_OPEN);
  assert(mock.mark == 1 && mock.offset == 6);
  valid[UNCLOSED_DOUBLE_OPEN] = false;
  init_mock_lexer(&mock, input, 6);
  assert(!scan(&mock.lexer, valid));
}

static void test_quote_in_a_possible_comment_precedes_key_recovery(void) {
  const int32_t input[] = {'\'', 'x', '\n', '/', '*', '\'', '*', '/', '='};
  struct MockLexer mock;
  bool valid[TOKEN_COUNT] = {false};
  valid[ENTRY_VALUE_START] = valid[INVALID_MISSING_VALUE] = true;
  init_mock_lexer(&mock, input, COUNT(input));
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == ENTRY_VALUE_START);
  assert(mock.mark == 0 && mock.offset == 8);
}

static void test_odd_digit_runs_end_at_the_first_space(void) {
  const int32_t input[] = {'a', 'B', '0', 0x2029, '1'};
  struct MockLexer mock;
  bool valid[TOKEN_COUNT] = {false};
  valid[HEX_DIGITS] = valid[ODD_HEX_DIGITS] = true;
  init_mock_lexer(&mock, input, COUNT(input));
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == ODD_HEX_DIGITS);
  assert(mock.mark == 3 && mock.offset == 4);
}

static void test_each_surrogate_unit_of_a_data_character_is_one_digit(void) {
  const int32_t digits[] = {'0', 0xD841, 0xDC41, '>'};
  const int32_t half_digit[] = {0xD841, 0xDC47, '>'};
  struct MockLexer mock;
  bool valid[TOKEN_COUNT] = {false};
  valid[HEX_DIGITS] = valid[ODD_HEX_DIGITS] = valid[GAP_ERROR_START] = true;
  init_mock_lexer(&mock, digits, COUNT(digits));
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == ODD_HEX_DIGITS);
  assert(mock.mark == 3 && mock.offset == 4);
  init_mock_lexer(&mock, digits + 1, COUNT(digits) - 1);
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == HEX_DIGITS);
  assert(mock.mark == 2 && mock.offset == 3);
  init_mock_lexer(&mock, half_digit, COUNT(half_digit));
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == GAP_ERROR_START);
  assert(mock.mark == 0 && mock.offset == 2);
}

static void test_data_tail_lookahead_leaves_layout_for_the_parent(void) {
  const int32_t tail[] = {' ', '/', '*', ')', '*', '/', '\v', ')', ';'};
  const int32_t continued[] = {' ', '/', '*', ')', '*', '/', '0', ')'};
  struct MockLexer mock;
  bool valid[TOKEN_COUNT] = {false};
  valid[INVALID_MISSING_HEX_DIGIT] = valid[DISCARD_END] = true;
  init_mock_lexer(&mock, tail, COUNT(tail));
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == DISCARD_END);
  assert(mock.mark == 0 && mock.offset == 8);
  init_mock_lexer(&mock, continued, COUNT(continued));
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == INVALID_MISSING_HEX_DIGIT);
  assert(mock.mark == 0 && mock.offset == 7);
}

static void
test_surrogate_units_pair_into_one_character_or_fail_decoding(void) {
  const int32_t escaped_pair[] = {'\\', 0xD83D, 0xDE00, '"'};
  const int32_t lone_text[] = {'a', 0xDC00, 0xD800, 'b'};
  const int32_t bare_pair[] = {0xD83D, 0xDE00, 'b'};
  struct MockLexer mock;
  bool valid[TOKEN_COUNT] = {false};
  valid[ESCAPE_SEQUENCE] = valid[OCTAL_START] = valid[UNICODE_START] = true;
  valid[BACKSLASH] = valid[INVALID_ENCODING] = valid[DOUBLE_TEXT] = true;
  init_mock_lexer(&mock, escaped_pair, COUNT(escaped_pair));
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == ESCAPE_SEQUENCE);
  assert(mock.mark == 3);
  init_mock_lexer(&mock, lone_text, COUNT(lone_text));
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == DOUBLE_TEXT);
  assert(mock.mark == 1 && mock.offset == 2);
  init_mock_lexer(&mock, lone_text + 1, COUNT(lone_text) - 1);
  assert(scan(&mock.lexer, valid));
  assert(mock.lexer.result_symbol == INVALID_ENCODING);
  assert(mock.mark == 2 && mock.offset == 3);
  bool bare[TOKEN_COUNT] = {false};
  bare[WORD] = bare[BARE_END] = bare[INVALID_BARE_CHARACTER] = true;
  bare[INVALID_ENCODING] = true;
  init_mock_lexer(&mock, bare_pair, COUNT(bare_pair));
  assert(scan(&mock.lexer, bare));
  assert(mock.lexer.result_symbol == INVALID_BARE_CHARACTER);
  assert(mock.mark == 2 && mock.offset == 3);
}

int main(void) {
  test_restored_quote_state_avoids_repeated_searches_to_eof();
  test_missing_value_leaves_terminator_for_entry();
  test_eof_emits_only_expected_missing_parts();
  test_lookahead_excludes_the_next_quoted_key();
  test_invalid_prefix_lookahead_leaves_the_run_for_its_owner();
  test_only_a_key_continues_a_document_without_outer_braces();
  test_word_and_comment_starts_preserve_the_first_slash();
  test_only_a_run_without_invalid_characters_is_one_token();
  test_block_text_ends_before_the_first_closing_marker();
  test_multiline_lookahead_skips_escaped_quotes();
  test_quote_in_a_possible_comment_precedes_key_recovery();
  test_odd_digit_runs_end_at_the_first_space();
  test_each_surrogate_unit_of_a_data_character_is_one_digit();
  test_data_tail_lookahead_leaves_layout_for_the_parent();
  test_surrogate_units_pair_into_one_character_or_fail_decoding();
  return 0;
}
