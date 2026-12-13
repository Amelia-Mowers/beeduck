extends RefCounted
## Schema checks in the game: is the data the right shape and range?
##
## A project's schema is a JSON Schema file, and a file type names the one its
## files are checked against. This is the same checker as the editor's
## (shared/schema.ts), keyword for keyword and sentence for sentence, so a
## value the editor marks is a value the game refuses. Both are run against
## the cases in test/schema-cases.json.

const LIMIT := 100
const MAX_DEPTH := 64
const WORDS: Dictionary = {
	"object": "an object", "array": "a list", "string": "text", "number": "a number",
	"integer": "a whole number", "boolean": "true or false", "null": "empty (null)",
}


## What is wrong with `value` by `schema`, as sentences; empty when it fits.
## `rows` says the top level is the rows of a table, so problems are named
## "Row 3, damage" and not "[2].damage".
static func problems(value: Variant, schema: Variant, rows: bool = false) -> PackedStringArray:
	var out: PackedStringArray = []
	_check(value, schema, [], out, 0, schema, rows)
	return out


## The JSON name for the kind of a value.
static func type_of(value: Variant) -> String:
	match typeof(value):
		TYPE_NIL: return "null"
		TYPE_BOOL: return "boolean"
		TYPE_INT, TYPE_FLOAT: return "number"
		TYPE_STRING, TYPE_STRING_NAME: return "string"
		TYPE_ARRAY: return "array"
		TYPE_DICTIONARY: return "object"
	return "unknown"


static func _is_number(value: Variant) -> bool:
	return value is int or value is float


static func _whole(value: Variant) -> bool:
	return value is int or (value is float and is_finite(value) and value == floorf(value))


## A number as it is written in a file: 3 and not 3.0.
static func _number(value: Variant) -> String:
	if _whole(value) and absf(float(value)) < 1e15:
		return str(int(value))
	return str(value)


## A value as it would be written in JSON, cut short when long.
static func _show(value: Variant) -> String:
	var text: String = _number(value) if _is_number(value) else JSON.stringify(_plain(value))
	return text.substr(0, 37) + "…" if text.length() > 40 else text


## Whole numbers as integers all the way down, so 3.0 is written 3.
static func _plain(value: Variant) -> Variant:
	if value is float and _whole(value) and absf(value) < 1e15:
		return int(value)
	if value is Array:
		var list: Array = []
		for item: Variant in value:
			list.append(_plain(item))
		return list
	if value is Dictionary:
		var object: Dictionary = {}
		for key: Variant in value:
			object[key] = _plain(value[key])
		return object
	return value


## Equal as JSON values: 1 and 1.0 are the same, 1 and true and "1" are not.
static func _same(a: Variant, b: Variant) -> bool:
	var kind: String = type_of(a)
	if kind != type_of(b):
		return false
	match kind:
		"null": return true
		"number": return float(a) == float(b)
		"array":
			if a.size() != b.size():
				return false
			for i: int in a.size():
				if not _same(a[i], b[i]):
					return false
			return true
		"object":
			if a.size() != b.size():
				return false
			for key: Variant in a:
				if not b.has(key) or not _same(a[key], b[key]):
					return false
			return true
	return a == b


static func _pattern(source: String) -> RegEx:
	var regex := RegEx.new()
	return regex if regex.compile(source, false) == OK else null


static func _name(path: Array, rows: bool) -> String:
	if path.is_empty():
		return "This file"
	var text: String = ""
	for depth: int in path.size():
		var piece: Variant = path[depth]
		if piece is int:
			text += "Row %d" % (piece + 1) if rows and depth == 0 else "[%d]" % piece
		elif text == "":
			text = piece
		elif rows and depth == 1:
			text += ", " + piece
		else:
			text += "." + piece
	return text


static func _problems_of(value: Variant, sub: Variant, path: Array, root: Variant, rows: bool) -> PackedStringArray:
	var found: PackedStringArray = []
	_check(value, sub, path, found, 0, root, rows)
	return found


static func _plural(count: Variant, one: String, many: String) -> String:
	return one if float(count) == 1.0 else many


static func _check(value: Variant, sub: Variant, path: Array, into: PackedStringArray, depth: int, root: Variant, rows: bool) -> void:
	if into.size() >= LIMIT or (sub is bool and sub) or depth > MAX_DEPTH:
		return
	var name: String = _name(path, rows)
	if sub is bool:
		into.append("%s is not allowed here" % name)
		return
	if not sub is Dictionary:
		return

	if sub.get("$ref") is String:
		var ref: String = sub["$ref"]
		if ref == "#":
			_check(value, root, path, into, depth + 1, root, rows)
		elif root is Dictionary:
			for holder: String in ["$defs", "definitions"]:
				var prefix: String = "#/%s/" % holder
				if ref.begins_with(prefix) and not ref.substr(prefix.length()).contains("/") and root.get(holder) is Dictionary:
					var target: String = ref.substr(prefix.length()).uri_decode()
					if root[holder].has(target):
						_check(value, root[holder][target], path, into, depth + 1, root, rows)

	var kind: String = type_of(value)
	if sub.has("type"):
		var wanted: Array = []
		for entry: Variant in (sub["type"] if sub["type"] is Array else [sub["type"]]):
			if entry is String:
				wanted.append(entry)
		var fits: bool = false
		for want: String in wanted:
			if want == kind or (want == "integer" and kind == "number" and _whole(value)):
				fits = true
		if not wanted.is_empty() and not fits:
			var words: PackedStringArray = []
			for want: String in wanted:
				words.append(WORDS.get(want, want))
			_say(into, "%s must be %s, but it is %s" % [name, " or ".join(words), "not whole" if kind == "number" and wanted.has("integer") else WORDS.get(kind, kind)])
			return

	if sub.get("enum") is Array:
		var allowed: Array = sub["enum"]
		var listed: bool = false
		for option: Variant in allowed:
			if _same(option, value):
				listed = true
		if not listed:
			var shown: PackedStringArray = []
			for option: Variant in allowed.slice(0, 12):
				shown.append(_show(option))
			_say(into, "%s must be one of %s%s, but it is %s" % [name, ", ".join(shown), ", …" if allowed.size() > 12 else "", _show(value)])
	if sub.has("const") and not _same(sub["const"], value):
		_say(into, "%s must be %s" % [name, _show(sub["const"])])

	if kind == "number":
		var n: float = float(value)
		if _is_number(sub.get("minimum")) and n < sub["minimum"]:
			_say(into, "%s must be at least %s, but it is %s" % [name, _number(sub["minimum"]), _number(value)])
		if _is_number(sub.get("maximum")) and n > sub["maximum"]:
			_say(into, "%s must be at most %s, but it is %s" % [name, _number(sub["maximum"]), _number(value)])
		if _is_number(sub.get("exclusiveMinimum")) and n <= sub["exclusiveMinimum"]:
			_say(into, "%s must be more than %s, but it is %s" % [name, _number(sub["exclusiveMinimum"]), _number(value)])
		if _is_number(sub.get("exclusiveMaximum")) and n >= sub["exclusiveMaximum"]:
			_say(into, "%s must be less than %s, but it is %s" % [name, _number(sub["exclusiveMaximum"]), _number(value)])
		if _is_number(sub.get("multipleOf")) and sub["multipleOf"] > 0:
			var times: float = n / float(sub["multipleOf"])
			if absf(times - roundf(times)) > 1e-9:
				_say(into, "%s must be a multiple of %s, but it is %s" % [name, _number(sub["multipleOf"]), _number(value)])

	if kind == "string":
		var length: int = (value as String).length()
		if _is_number(sub.get("minLength")) and length < sub["minLength"]:
			_say(into, "%s must not be empty" % name if float(sub["minLength"]) == 1.0 else "%s must be at least %s characters long" % [name, _number(sub["minLength"])])
		if _is_number(sub.get("maxLength")) and length > sub["maxLength"]:
			_say(into, "%s must be at most %s characters long, but it is %d" % [name, _number(sub["maxLength"]), length])
		if sub.get("pattern") is String:
			var regex: RegEx = _pattern(sub["pattern"])
			if regex != null and regex.search(value) == null:
				_say(into, "%s does not match the pattern %s" % [name, sub["pattern"]])

	if kind == "array":
		var items: Array = value
		if _is_number(sub.get("minItems")) and items.size() < sub["minItems"]:
			_say(into, "%s must have at least %s %s, but it has %d" % [name, _number(sub["minItems"]), _plural(sub["minItems"], "entry", "entries"), items.size()])
		if _is_number(sub.get("maxItems")) and items.size() > sub["maxItems"]:
			_say(into, "%s must have at most %s %s, but it has %d" % [name, _number(sub["maxItems"]), _plural(sub["maxItems"], "entry", "entries"), items.size()])
		if sub.get("uniqueItems") is bool and sub["uniqueItems"]:
			for index: int in items.size():
				for earlier: int in index:
					if _same(items[earlier], items[index]):
						_say(into, "%s is the same as an earlier entry; entries must all differ" % _name(path + [index], rows))
						break
		if sub.has("items"):
			for index: int in items.size():
				_check(items[index], sub["items"], path + [index], into, depth + 1, root, rows)

	if kind == "object":
		var object: Dictionary = value
		var properties: Dictionary = sub["properties"] if sub.get("properties") is Dictionary else {}
		var patterns: Array = []
		if sub.get("patternProperties") is Dictionary:
			for source: Variant in sub["patternProperties"]:
				patterns.append([_pattern(str(source)), sub["patternProperties"][source]])
		if sub.get("required") is Array:
			for key: Variant in sub["required"]:
				if key is String and not object.has(key):
					_say(into, "%s has no %s, which is required" % [name, _show(key)])
		if _is_number(sub.get("minProperties")) and object.size() < sub["minProperties"]:
			_say(into, "%s must have at least %s propert%s" % [name, _number(sub["minProperties"]), _plural(sub["minProperties"], "y", "ies")])
		if _is_number(sub.get("maxProperties")) and object.size() > sub["maxProperties"]:
			_say(into, "%s must have at most %s propert%s" % [name, _number(sub["maxProperties"]), _plural(sub["maxProperties"], "y", "ies")])
		for key: Variant in object:
			var known: bool = false
			if properties.has(key):
				known = true
				_check(object[key], properties[key], path + [str(key)], into, depth + 1, root, rows)
			for pair: Array in patterns:
				if pair[0] != null and (pair[0] as RegEx).search(str(key)) != null:
					known = true
					_check(object[key], pair[1], path + [str(key)], into, depth + 1, root, rows)
			if not known and sub.has("additionalProperties"):
				if sub["additionalProperties"] is bool and not sub["additionalProperties"]:
					_say(into, "%s has %s, which the schema does not list" % [name, _show(str(key))])
				else:
					_check(object[key], sub["additionalProperties"], path + [str(key)], into, depth + 1, root, rows)

	if sub.get("allOf") is Array:
		for part: Variant in sub["allOf"]:
			_check(value, part, path, into, depth + 1, root, rows)
	if sub.get("anyOf") is Array and not sub["anyOf"].is_empty():
		var nearest: PackedStringArray = []
		var fitted: bool = false
		var first: bool = true
		for part: Variant in sub["anyOf"]:
			var found: PackedStringArray = _problems_of(value, part, path, root, rows)
			if found.is_empty():
				fitted = true
			if first or found.size() < nearest.size():
				nearest = found
			first = false
		if not fitted:
			_say(into, nearest[0] if sub["anyOf"].size() == 1 else "%s fits none of the %d forms the schema allows (nearest: %s)" % [name, sub["anyOf"].size(), nearest[0]])
	if sub.get("oneOf") is Array and not sub["oneOf"].is_empty():
		var fitting: int = 0
		for part: Variant in sub["oneOf"]:
			if _problems_of(value, part, path, root, rows).is_empty():
				fitting += 1
		if fitting == 0:
			_say(into, "%s fits none of the %d forms the schema allows" % [name, sub["oneOf"].size()])
		if fitting > 1:
			_say(into, "%s fits %d of the forms the schema allows, and must fit exactly one" % [name, fitting])
	if sub.has("not") and _problems_of(value, sub["not"], path, root, rows).is_empty():
		_say(into, "%s is a value the schema rules out" % name)


static func _say(into: PackedStringArray, message: String) -> void:
	if into.size() < LIMIT:
		into.append(message)
