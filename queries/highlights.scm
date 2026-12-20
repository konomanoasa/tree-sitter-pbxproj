[
  "{"
  "}"
  "("
  ")"
  "<"
  ">"
] @punctuation.bracket

[
  "="
  ";"
  ","
  "\""
  "'"
] @punctuation.delimiter

[
  "//"
  "/*"
  "*/"
  (comment_text)
] @comment

(data
  (hex_digits) @string.special)

(string_content) @string

(entry
  key: (string
    (string_content) @property))

[
  (escape_sequence)
  "\\"
  "\\U"
  (octal_digits)
] @string.escape

(unicode_escape
  (hex_digits) @string.escape)
