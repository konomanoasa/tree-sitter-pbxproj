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
  "partial_hex_digits",
  "discard_end",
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
  "key",
  "key_separator",
  "value_separator",
  "data_close",
  "dictionary_close",
  "array_close",
]) {
  for (const kind of ["invalid", "incomplete"]) {
    tokenIssue(`${kind}_missing_${part}`, `missing_${part}`, `${kind}_syntax`);
  }
}

for (const name of ["missing_string_close", "missing_escape_character"]) {
  tokenIssue(`incomplete_${name}`, name, "incomplete_syntax");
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
  choice($.string, $.data, $.array),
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

// Direct issues never share a repeat with nodes that own an `issue` field.
function gap($, name, nodes = "_spacing") {
  return seq(optional($[nodes]), repeat($[`_${name}_gap_issue`]));
}

function defineGap(name, issues, nodes = "_spacing") {
  rules[`_${name}_gap_issue`] = ($) =>
    seq(
      choice(
        issue($, "stray_data_close"),
        $._invalid_run,
        ...issues.map((id) => issue($, id)),
      ),
      optional($[nodes]),
    );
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
    return nested ? alias($[`nested_${kind}`], $[kind]) : $[kind];
  };
  return choice($.data, container("array"), container("dictionary"));
}

function value($, context) {
  return choice($.string, nonString($, context));
}

function entryEnd($) {
  return choice(";", missing($, "entry_terminator"));
}

function unfinishedValue($, role) {
  return choice(
    seq(field(role, alias($.discarded_data, $.data)), optional($._spacing)),
    field(role, alias($.discarded_dictionary, $.dictionary)),
  );
}

const documentIssues = [
  "stray_array_delimiter",
  "stray_dictionary_delimiter",
  "stray_equals",
];
defineGap("document", documentIssues);
defineGap("trailing", [...documentIssues, "extra_value"]);

for (const nested of [false, true]) {
  const name = (part) => (nested ? `nested_${part}` : part);
  const invalidKey = name("invalid_key");
  const dictionaryContext = nested ? "both" : "dictionary";
  const entryIssues = nested ? [] : ["stray_array_delimiter"];
  const arrayIssues = [
    "stray_equals",
    ...(nested ? [] : ["stray_dictionary_delimiter"]),
  ];
  defineGap(name("entry"), entryIssues);
  defineGap(name("entry_value"), [...entryIssues, "extra_equals"]);
  defineGap(
    name("dictionary"),
    [...entryIssues, "extra_semicolon"],
    `_${name("dictionary_items")}`,
  );
  defineGap(name("array"), arrayIssues);
  defineGap(name("array_open"), [...arrayIssues, "leading_comma"]);
  defineGap(name("separator"), [...arrayIssues, "extra_comma"]);
  defineIssue(invalidKey, "invalid_key", "invalid_syntax", ($) =>
    nonString($, dictionaryContext),
  );
  rules[`_${name("entry_tail")}`] = ($) =>
    seq(
      gap($, name("entry_value")),
      choice(
        seq(
          $._entry_value_start,
          field("value", value($, dictionaryContext)),
          gap($, name("entry")),
        ),
        missing($, "value"),
      ),
      entryEnd($),
    );
  rules[name("entry")] = ($) =>
    choice(
      seq(
        choice(field("key", $.string), issue($, invalidKey)),
        gap($, name("entry")),
        choice(
          entryEnd($),
          seq(
            choice("=", missing($, "key_separator")),
            $[`_${name("entry_tail")}`],
          ),
        ),
      ),
      seq(missing($, "key"), "=", $[`_${name("entry_tail")}`]),
    );
  rules[`_${name("dictionary_items")}`] = ($) =>
    repeat1(
      choice($._space, nested ? alias($.nested_entry, $.entry) : $.entry),
    );
  rules[name("dictionary")] = ($) =>
    seq(
      "{",
      gap($, name("dictionary"), `_${name("dictionary_items")}`),
      close($, "dictionary", nested),
    );
  const element = `_${name("element")}`;
  rules[element] = ($) => value($, nested ? "both" : "array");
  const item = ($) => seq($[element], gap($, name("array")));
  const separator = `_${name("separator")}`;
  rules[separator] = ($) => seq(",", gap($, name("separator")));
  rules[`_${name("next_item")}`] = ($) =>
    seq(choice($[separator], missing($, "value_separator")), item($));
  const items = ($) => seq(item($), repeat($[`_${name("next_item")}`]));
  rules[`_${name("array_start")}`] = ($) =>
    seq("(", gap($, name("array_open")));
  rules[name("array")] = ($) =>
    seq(
      $[`_${name("array_start")}`],
      choice(
        seq(
          optional(seq(items($), optional($[separator]))),
          close($, "array", nested),
        ),
        seq(
          optional(seq(items($), $[separator])),
          unfinishedValue($, "discarded"),
          ")",
        ),
      ),
    );
}

const quotes = [
  ["single", "'"],
  ["double", '"'],
];
for (const [name] of quotes) {
  for (const prefix of ["", "unclosed_"]) {
    const kind = `${prefix}${name}`;
    tokens.push(`${kind}_open`, `${kind}_text`);
    rules[`_${kind}_parts`] = ($) =>
      repeat1(
        choice(
          alias($[`_${kind}_text`], $.string_content),
          alias($._escape_sequence, $.escape_sequence),
          $.octal_escape,
          $.unicode_escape,
        ),
      );
    rules[`_${kind}_issue_part`] = ($) =>
      seq(
        choice(issue($, "invalid_encoding"), $._incomplete_escape),
        optional($[`_${kind}_parts`]),
      );
  }
}

function quoted($, name, quote) {
  const body = (prefix) =>
    seq(
      alias($[`_${prefix}${name}_open`], quote),
      optional($[`_${prefix}${name}_parts`]),
      repeat($[`_${prefix}${name}_issue_part`]),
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
    property_list: ($) =>
      seq(
        gap($, "document"),
        choice(
          field("value", $.dictionary),
          issue($, "invalid_root"),
          issue($, "incomplete_missing_value"),
        ),
        gap($, "trailing"),
      ),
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
    _space: ($) => choice($._layout, $.line_comment, $.block_comment),
    _spacing: ($) => repeat1($._space),
    discarded_dictionary: ($) =>
      seq(
        "{",
        optional($._nested_dictionary_items),
        choice($._discard_end, alias($.discarded_entry, $.entry)),
      ),
    discarded_entry: ($) =>
      seq(
        field("key", $.string),
        optional($._spacing),
        choice(
          $._discard_end,
          seq("=", optional($._spacing), $._discarded_entry_value),
        ),
      ),
    _discarded_entry_value: ($) =>
      choice(
        $._discard_end,
        seq(
          $._entry_value_start,
          choice(
            unfinishedValue($, "value"),
            seq(
              field("value", value($, "both")),
              optional($._spacing),
              $._discard_end,
            ),
          ),
        ),
      ),
    _invalid_run: ($) =>
      seq($._gap_error_start, repeat1($._bare_error), $._bare_end),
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
    _incomplete_escape: ($) =>
      seq(
        alias($._backslash, "\\"),
        choice(
          issue($, "incomplete_missing_escape_character"),
          issue($, "invalid_encoding"),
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
    _data_bytes: ($) =>
      repeat1(choice(alias($._hex_digits, $.hex_digits), $._data_space)),
    _data_start: ($) => seq("<", optional($._data_bytes)),
    discarded_data: ($) =>
      seq(
        $._data_start,
        optional(alias($._odd_hex_digits, $.hex_digits)),
        $._discard_end,
      ),
    data: ($) =>
      seq(
        $._data_start,
        repeat(
          seq(
            choice(
              $._odd_digits,
              seq(
                $._gap_error_start,
                choice(issue($, "invalid_data"), $._partial_digits),
              ),
            ),
            optional($._data_bytes),
          ),
        ),
        choice(">", missing($, "data_close")),
      ),
    // A decoding failure leaves the digit count of its neighbors open.
    _partial_digits: ($) =>
      seq(
        issue($, "invalid_encoding"),
        optional(alias($._partial_hex_digits, $.hex_digits)),
      ),
    _odd_digits: ($) =>
      seq(alias($._odd_hex_digits, $.hex_digits), missing($, "hex_digit")),
    ...rules,
  },
});
