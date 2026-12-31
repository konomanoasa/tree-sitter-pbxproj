const tokens = [
  "bare_string",
  "bare_start",
  "word",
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
  "blank_end",
  "root_entry_start",
  "ignored_start",
  "ignored_text",
  "unsettled",
];
const rules = {};

function defineIssue(name, kinds, reason) {
  for (const kind of kinds)
    rules[`_${kind}_${name}_reason`] = ($) => reason($, kind);
  rules[`_${name}_issue`] = ($) =>
    choice(
      ...kinds.map((kind) =>
        alias($[`_${kind}_${name}_reason`], $[`${kind}_syntax`]),
      ),
    );
}

const outcomes = ["invalid", "incomplete"];

function tokenIssue(name, reason, kinds = outcomes) {
  tokens.push(...kinds.map((kind) => `${kind}_${name}`));
  defineIssue(name, kinds, ($, kind) =>
    alias($[`_${kind}_${name}`], $[reason]),
  );
}

function separatorIssue(name, symbol) {
  for (const kind of outcomes) {
    tokens.push(`${kind}_${name}`);
    rules[`_${kind}_${name}_symbol`] = ($) =>
      alias($[`_${kind}_${name}`], symbol);
  }
  defineIssue(name, outcomes, ($, kind) =>
    alias($[`_${kind}_${name}_symbol`], $.unexpected_separator),
  );
}

function valueIssue(name, reason, source, kinds = outcomes) {
  rules[`_${name}_value`] = source;
  defineIssue(name, kinds, ($, kind) => {
    const node = alias($[`_${name}_value`], $[reason]);
    return kind === "invalid" ? node : seq($._unsettled, node);
  });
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
  tokenIssue(`missing_${part}`, `missing_${part}`);
}
for (const part of ["value", "dictionary_close", "array_close"]) {
  rules[`_missing_final_${part}_issue`] = ($) =>
    alias($[`_incomplete_missing_${part}_reason`], $.incomplete_syntax);
}
for (const name of ["missing_string_close", "missing_escape_character"]) {
  tokenIssue(name, name, ["incomplete"]);
}
separatorIssue("leading_comma", ",");
separatorIssue("extra_comma", ",");
separatorIssue("extra_equals", "=");
separatorIssue("extra_semicolon", ";");
for (const name of [
  "stray_data_close",
  "stray_array_delimiter",
  "stray_dictionary_delimiter",
  "stray_equals",
  "bare_character",
  "data_character",
]) {
  tokenIssue(name, "invalid_character");
}
tokenIssue("encoding", "invalid_encoding", ["invalid"]);
valueIssue("extra_value", "unexpected_value", ($) => value($, "root"));
valueIssue("root", "invalid_root", ($) => choice($.data, $.array), ["invalid"]);

const gaps = {};

function defineGap(name, issues, nodes = "_spacing") {
  gaps[name] = { issues, nodes };
  rules[`_${name}_gap_issue`] = ($) =>
    seq(gapIssue($, name), optional($[nodes]));
}

function gapIssue($, name) {
  return choice(
    issue($, "stray_data_close"),
    $._invalid_run,
    ...gaps[name].issues.map((id) => issue($, id)),
  );
}

function gap($, name) {
  return seq(optional($[gaps[name].nodes]), repeat($[`_${name}_gap_issue`]));
}

function close($, kind, nested) {
  return choice(
    kind === "array" ? ")" : "}",
    issue($, `missing_${nested ? "" : "final_"}${kind}_close`),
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
  return choice(";", issue($, "missing_entry_terminator"));
}

function entryRest($, nested, end, tail) {
  return seq(
    gap($, nested ? "nested_entry" : "entry"),
    choice(end, seq(choice("=", issue($, "missing_key_separator")), tail)),
  );
}

function entry($, nested, end, tail) {
  const invalidKey = issue($, nested ? "nested_entry_key" : "entry_key");
  return choice(
    seq(
      choice(field("key", $.string), invalidKey),
      entryRest($, nested, end, tail),
    ),
    seq(issue($, "missing_key"), "=", tail),
  );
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
  valueIssue(name("entry_key"), "invalid_key", ($) =>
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
        issue($, "missing_value"),
      ),
      entryEnd($),
    );
  rules[name("entry")] = ($) =>
    entry($, nested, entryEnd($), $[`_${name("entry_tail")}`]);
  rules[`_${name("dictionary_items")}`] = ($) =>
    repeat1(
      choice($._space, nested ? alias($.nested_entry, $.entry) : $.entry),
    );
  rules[name("dictionary")] = ($) =>
    seq("{", gap($, name("dictionary")), close($, "dictionary", nested));
  const element = `_${name("element")}`;
  rules[element] = ($) => value($, nested ? "both" : "array");
  const separator = `_${name("separator")}`;
  rules[separator] = ($) => seq(",", gap($, name("separator")));
  rules[`_${name("next_item")}`] = ($) =>
    seq(
      gap($, name("array")),
      choice($[separator], issue($, "missing_value_separator")),
      $[element],
    );
  const items = ($) =>
    seq($[element], repeat($[`_${name("next_item")}`]), gap($, name("array")));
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
        choice(issue($, "encoding"), $._incomplete_escape),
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
    seq(body("unclosed_"), issue($, "missing_string_close")),
  );
}

export default grammar({
  name: "pbxproj",
  extras: () => [],
  externals: ($) => [...tokens.map((name) => $[`_${name}`]), $._error_sentinel],
  rules: {
    property_list: ($) =>
      choice(
        seq($._spacing, $._blank_end),
        seq(
          gap($, "document"),
          choice(
            seq(
              choice(
                field("value", $.dictionary),
                issue($, "root"),
                issue($, "missing_final_value"),
              ),
              gap($, "trailing"),
            ),
            seq(
              alias($.root_entry, $.entry),
              repeat(choice($._space, alias($.root_entry, $.entry))),
              optional($.ignored_suffix),
            ),
          ),
        ),
      ),
    root_entry: ($) =>
      seq(
        $._root_entry_start,
        field("key", $.string),
        entryRest($, false, entryEnd($), $._entry_tail),
      ),
    ignored_suffix: ($) =>
      seq(
        $._ignored_start,
        repeat1(
          choice(alias($._ignored_text, $.ignored_text), issue($, "encoding")),
        ),
      ),
    line_comment: ($) =>
      seq(
        alias($._line_start, "//"),
        repeat(
          choice(alias($._line_text, $.comment_text), issue($, "encoding")),
        ),
        $._line_end,
      ),
    block_comment: ($) =>
      seq(
        alias($._block_start, "/*"),
        repeat(
          choice(alias($._block_text, $.comment_text), issue($, "encoding")),
        ),
        choice(alias($._block_end, "*/"), $._block_eof),
      ),
    _space: ($) => choice($._layout, $.line_comment, $.block_comment),
    _spacing: ($) => repeat1($._space),
    discarded_dictionary: ($) =>
      seq(
        "{",
        optional(
          seq(gap($, "nested_dictionary"), gapIssue($, "nested_dictionary")),
        ),
        optional($._nested_dictionary_items),
        choice($._discard_end, alias($.discarded_entry, $.entry)),
      ),
    discarded_entry: ($) =>
      entry($, true, $._discard_end, $._discarded_entry_tail),
    _discarded_entry_tail: ($) =>
      seq(
        gap($, "nested_entry_value"),
        choice(
          $._discard_end,
          seq(
            $._entry_value_start,
            choice(
              unfinishedValue($, "value"),
              seq(
                field("value", value($, "both")),
                gap($, "nested_entry"),
                $._discard_end,
              ),
            ),
          ),
        ),
      ),
    _invalid_run: ($) =>
      seq($._gap_error_start, repeat1($._bare_error), $._bare_end),
    _bare_error: ($) =>
      choice(issue($, "bare_character"), issue($, "encoding")),
    string: ($) =>
      choice(
        alias($._bare_string, $.string_content),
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
        choice(issue($, "missing_escape_character"), issue($, "encoding")),
      ),
    octal_escape: ($) =>
      seq(alias($._octal_start, "\\"), alias($._octal_digits, $.octal_digits)),
    unicode_escape: ($) =>
      seq(
        alias($._unicode_start, "\\U"),
        choice(
          alias($._unicode_digits, $.hex_digits),
          issue($, "missing_unicode_digits"),
          issue($, "encoding"),
        ),
      ),
    _data_bytes: ($) =>
      repeat1(choice(alias($._hex_digits, $.hex_digits), $._data_space)),
    _data_start: ($) => seq("<", optional($._data_bytes)),
    _data_issue_part: ($) =>
      seq(
        choice(
          $._odd_digits,
          seq(
            $._gap_error_start,
            choice(issue($, "data_character"), $._partial_digits),
          ),
        ),
        optional($._data_bytes),
      ),
    data: ($) =>
      seq(
        $._data_start,
        repeat($._data_issue_part),
        choice(">", issue($, "missing_data_close")),
      ),
    discarded_data: ($) =>
      seq(
        $._data_start,
        optional(alias($._odd_hex_digits, $.hex_digits)),
        $._discard_end,
      ),
    _partial_digits: ($) =>
      seq(
        issue($, "encoding"),
        optional(alias($._partial_hex_digits, $.hex_digits)),
      ),
    _odd_digits: ($) =>
      seq(
        alias($._odd_hex_digits, $.hex_digits),
        issue($, "missing_hex_digit"),
      ),
    ...rules,
  },
});
