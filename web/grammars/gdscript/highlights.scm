; Highlighting for GDScript, for the tree-sitter-gdscript grammar.
; Later patterns win where two match the same node.

(identifier) @variable
(name) @variable

; Names in capitals are constants; names starting with a capital are types.
((identifier) @constant
  (#match? @constant "^[A-Z][A-Z0-9_]*$"))
((identifier) @type
  (#match? @type "^[A-Z][a-z0-9][A-Za-z0-9]*$"))

((identifier) @variable.builtin
  (#match? @variable.builtin "^(self|super)$"))

(attribute (identifier) @property .)
(attribute (attribute_subscript (identifier) @property))
(pair left: (identifier) @property)

(type) @type
(type (identifier) @type)
(class_definition name: (name) @type)
(class_name_statement name: (name) @type)
(enum_definition name: (name) @type)
(extends_statement (type (identifier) @type))

(const_statement name: (name) @constant)
(enumerator left: (identifier) @constant)
(signal_statement name: (name) @function)

(function_definition name: (name) @function)
(lambda name: (name) @function)
(call (identifier) @function)
(attribute_call (identifier) @function)
(base_call (identifier) @function)

(parameters (identifier) @variable.parameter)
(typed_parameter (identifier) @variable.parameter)
(default_parameter (identifier) @variable.parameter)
(typed_default_parameter (identifier) @variable.parameter)
(variadic_parameter (identifier) @variable.parameter)

(annotation "@" @attribute)
(annotation (identifier) @attribute)

(comment) @comment
(region_start) @comment
(region_end) @comment
(string) @string
(string_name) @string.special
(node_path) @string.special
(get_node) @string.special
(escape_sequence) @string.escape
(integer) @number
(float) @number
[(true) (false) (null)] @constant

[
  "and" "as" "await" "break" "class" "class_name" "const" "continue" "elif" "else"
  "enum" "extends" "for" "func" "get" "if" "in" "is" "match" "not" "or" "pass"
  "return" "set" "signal" "var" "when" "while"
] @keyword
(static_keyword) @keyword
(breakpoint_statement) @keyword
(constructor_definition "_init" @function)

[
  "+" "-" "*" "/" "%" "**" "=" ":=" "==" "!=" "<" ">" "<=" ">=" "!" "&&" "||"
  "&" "|" "^" "~" "<<" ">>" "+=" "-=" "*=" "/=" "%=" "**=" "&=" "|=" "^=" "<<=" ">>=" "->"
] @operator

["(" ")" "[" "]" "{" "}" "," "." ":" ";"] @punctuation
