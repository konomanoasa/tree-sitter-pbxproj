const tokens = [
  "word",
  "bare_start",
  "gap_error_start",
  "bare_end",
  "entry_value_start",
  "layout",
  "line_start",
  "line_text",
  "line_end",
  "block_start",
  "block_text",
  "block_end",
  "block_eof",
  "escape_sequence",
  "octal_start",
  "octal_digits",
  "unicode_start",
  "unicode_digits",
  "backslash",
  "data_space",
  "hex_digits",
  "odd_hex_digits",
];
const rules = {};

function defineOutcome(name, reason, outcome, source) {
  rules[`_${name}_outcome`] = ($) => alias(source($), $[reason]);
  rules[`_${name}_issue`] = ($) => alias($[`_${name}_outcome`], $[outcome]);
}

function defineIssue(name, reason, outcome, source) {
  rules[`_${name}_source`] = source;
  defineOutcome(name, reason, outcome, ($) => $[`_${name}_source`]);
}

function tokenIssue(name, reason, outcome) {
  tokens.push(name);
  defineOutcome(name, reason, outcome, ($) => $[`_${name}`]);
}

function issue($, name) {
  return field("issue", alias($[`_${name}_issue`], $.syntax_issue));
}

for (const part of [
  "value",
  "hex_digit",
  "unicode_digits",
  "entry_terminator",
  "data_close",
  "dictionary_close",
  "array_close",
]) {
  for (const kind of ["invalid", "incomplete"]) {
    tokenIssue(`${kind}_missing_${part}`, `missing_${part}`, `${kind}_syntax`);
  }
}

tokenIssue(
  "invalid_missing_key_separator",
  "missing_key_separator",
  "invalid_syntax",
);
for (const name of ["missing_string_close", "missing_escape_character"]) {
  tokenIssue(`incomplete_${name}`, name, "incomplete_syntax");
}
for (const name of ["missing_key", "missing_value_separator"]) {
  tokenIssue(name, name, "invalid_syntax");
}
for (const [name, symbol] of [
  ["leading_comma", ","],
  ["extra_comma", ","],
  ["extra_equals", "="],
  ["extra_semicolon", ";"],
]) {
  tokens.push(name);
  defineIssue(name, "unexpected_separator", "invalid_syntax", ($) =>
    alias($[`_${name}`], symbol),
  );
}
for (const name of [
  "stray_data_close",
  "stray_array_delimiter",
  "stray_dictionary_delimiter",
  "stray_equals",
]) {
  tokenIssue(name, "invalid_character", "invalid_syntax");
}
defineIssue("extra_value", "unexpected_value", "invalid_syntax", ($) =>
  value($, "root"),
);
defineIssue("invalid_root", "invalid_root", "invalid_syntax", ($) =>
  choice($.string, $.data, alias($._array, $.array)),
);
for (const context of ["bare", "data"]) {
  tokenIssue(`invalid_${context}`, "invalid_character", "invalid_syntax");
}
tokenIssue("invalid_encoding", "invalid_encoding", "invalid_syntax");

function missing($, part) {
  return choice(
    issue($, `invalid_missing_${part}`),
    issue($, `incomplete_missing_${part}`),
  );
}

function spacing($, ...extras) {
  return choice($._spacing, ...extras.map((id) => issue($, id)));
}

function close($, kind, nested) {
  const part = `${kind}_close`;
  return choice(
    kind === "array" ? ")" : "}",
    nested ? missing($, part) : issue($, `incomplete_missing_${part}`),
  );
}

function nonString($, context) {
  const container = (kind) => {
    const nested = context !== "root" && kind !== context;
    return alias($[nested ? `_nested_${kind}` : `_${kind}`], $[kind]);
  };
  return choice($.data, container("array"), container("dictionary"));
}

function value($, context) {
  return choice($.string, nonString($, context));
}

function entryEnd($) {
  return choice(";", missing($, "entry_terminator"));
}

for (const nested of [false, true]) {
  const prefix = nested ? "_nested" : "";
  const name = (kind) => `${prefix}_${kind}`;
  const invalidKey = nested ? "nested_invalid_key" : "invalid_key";
  const dictionaryContext = nested ? "both" : "dictionary";
  const entrySpacing = ($, ...extras) =>
    spacing($, ...(nested ? [] : ["stray_array_delimiter"]), ...extras);
  defineIssue(invalidKey, "invalid_key", "invalid_syntax", ($) =>
    nonString($, dictionaryContext),
  );
  rules[name("entry_tail")] = ($) =>
    seq(
      repeat(entrySpacing($, "extra_equals")),
      choice(
        seq(
          $._entry_value_start,
          field("value", value($, dictionaryContext)),
          repeat(entrySpacing($)),
          entryEnd($),
        ),
        seq(issue($, "invalid_missing_value"), entryEnd($)),
        seq(
          issue($, "incomplete_missing_value"),
          issue($, "incomplete_missing_entry_terminator"),
        ),
      ),
    );
  rules[name("entry")] = ($) =>
    choice(
      seq(
        choice(field("key", $.string), issue($, invalidKey)),
        repeat(entrySpacing($)),
        choice(
          entryEnd($),
          seq(
            choice("=", issue($, "invalid_missing_key_separator")),
            $[name("entry_tail")],
          ),
        ),
      ),
      seq(issue($, "missing_key"), "=", $[name("entry_tail")]),
    );
  rules[name("dictionary")] = ($) =>
    seq(
      "{",
      repeat(
        choice(
          entrySpacing($, "extra_semicolon"),
          alias($[name("entry")], $.entry),
        ),
      ),
      close($, "dictionary", nested),
    );
  rules[name("array")] = ($) => {
    const element = value($, nested ? "both" : "array");
    const between = spacing(
      $,
      "stray_equals",
      ...(nested ? [] : ["stray_dictionary_delimiter"]),
    );
    const item = seq(element, repeat(between));
    const separator = seq(
      ",",
      repeat(choice(between, issue($, "extra_comma"))),
    );
    return seq(
      "(",
      repeat(choice(between, issue($, "leading_comma"))),
      optional(
        seq(
          item,
          repeat(
            seq(choice(separator, issue($, "missing_value_separator")), item),
          ),
          optional(separator),
        ),
      ),
      close($, "array", nested),
    );
  };
}

const quotes = [
  ["single", "'"],
  ["double", '"'],
];
for (const [name] of quotes) {
  for (const prefix of ["", "unclosed_"]) {
    tokens.push(`${prefix}${name}_open`, `${prefix}${name}_text`);
  }
}

function quoted($, name, quote) {
  const body = (prefix) =>
    seq(
      alias($[`_${prefix}${name}_open`], quote),
      repeat(
        choice(
          alias($[`_${prefix}${name}_text`], $.string_content),
          $._escape,
          issue($, "invalid_encoding"),
        ),
      ),
    );
  return choice(
    seq(body(""), quote),
    seq(body("unclosed_"), issue($, "incomplete_missing_string_close")),
  );
}

export default grammar({
  name: "pbxproj",
  extras: () => [],
  externals: ($) => [...tokens.map((name) => $[`_${name}`]), $._error_sentinel],
  rules: {
    property_list: ($) => {
      const gap = repeat(
        spacing(
          $,
          "stray_array_delimiter",
          "stray_dictionary_delimiter",
          "stray_equals",
        ),
      );
      return seq(
        gap,
        choice(
          field("value", alias($._dictionary, $.dictionary)),
          issue($, "invalid_root"),
          issue($, "incomplete_missing_value"),
        ),
        gap,
        repeat(seq(issue($, "extra_value"), gap)),
      );
    },
    line_comment: ($) =>
      seq(
        alias($._line_start, "//"),
        repeat(
          choice(
            alias($._line_text, $.comment_text),
            issue($, "invalid_encoding"),
          ),
        ),
        $._line_end,
      ),
    block_comment: ($) =>
      seq(
        alias($._block_start, "/*"),
        repeat(
          choice(
            alias($._block_text, $.comment_text),
            issue($, "invalid_encoding"),
          ),
        ),
        choice(alias($._block_end, "*/"), $._block_eof),
      ),
    _spacing: ($) =>
      choice(
        $._layout,
        $.line_comment,
        $.block_comment,
        issue($, "stray_data_close"),
        seq($._gap_error_start, repeat1($._bare_error), $._bare_end),
      ),
    _bare_error: ($) =>
      choice(issue($, "invalid_bare"), issue($, "invalid_encoding")),
    string: ($) =>
      choice(
        seq(
          $._bare_start,
          repeat1(choice(alias($._word, $.string_content), $._bare_error)),
          $._bare_end,
        ),
        ...quotes.map(([name, quote]) => quoted($, name, quote)),
      ),
    _escape: ($) =>
      choice(
        alias($._escape_sequence, $.escape_sequence),
        $.octal_escape,
        $.unicode_escape,
        seq(
          alias($._backslash, "\\"),
          choice(
            issue($, "incomplete_missing_escape_character"),
            issue($, "invalid_encoding"),
          ),
        ),
      ),
    octal_escape: ($) =>
      seq(alias($._octal_start, "\\"), alias($._octal_digits, $.octal_digits)),
    unicode_escape: ($) =>
      seq(
        alias($._unicode_start, "\\U"),
        choice(
          alias($._unicode_digits, $.hex_digits),
          missing($, "unicode_digits"),
          issue($, "invalid_encoding"),
        ),
      ),
    data: ($) =>
      seq(
        "<",
        repeat(
          choice(
            alias($._hex_digits, $.hex_digits),
            seq(
              alias($._odd_hex_digits, $.hex_digits),
              missing($, "hex_digit"),
            ),
            $._data_space,
            issue($, "invalid_data"),
            issue($, "invalid_encoding"),
          ),
        ),
        choice(">", missing($, "data_close")),
      ),
    ...rules,
  },
});
