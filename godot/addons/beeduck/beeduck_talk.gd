class_name BeeDuckTalk extends RefCounted
## A dialogue file, written in BeeDuck Talk, that stays current while the game runs.
##
## [codeblock]
## var gate: BeeDuckTalk = BeeDuck.open_dialogue("dialogue/gate.bdtalk")
##
## func talk_to_guard() -> void:
##     run = gate.start("gate", { "guard": $Guard })  # a member variable: the run lasts as long as something holds it
##     run.line_shown.connect(show_line)      # a Dictionary: speaker, text, tags, choices
##     run.line_changed.connect(show_line)    # the line on screen was edited
##     run.ended.connect(hide_box)
##     run.begin()
## [/codeblock]
## Then call [method BeeDuckTalkRun.advance] or [method BeeDuckTalkRun.choose]
## as the player goes. When someone edits the file, a conversation in progress
## keeps its place: the game knows where it is by the line's key, not its number.
##
## If the newest text has a problem (a jump to a section that is not there,
## say), the last good version stays in use and [member problems] says why.

## Emitted when a new version of the file is in use.
signal changed
## A conversation from this file showed a line (its key), or ended ("").
signal run_moved(key: String)
## The file's own text changed. [signal changed] is also sent when a file it imports does.
signal text_changed

const Parser := preload("res://addons/beeduck/talk_parser.gd")

## Objects every conversation can name in its expressions. Use
## [code]BeeDuck.register_name()[/code]; autoloads need no registering.
static var registered: Dictionary = {}
## The project's variables: what dialogue files declare with [code]var[/code]. Use [code]BeeDuck.memory[/code].
static var memory: BeeDuckMemory = BeeDuckMemory.new()
## Gives the dialogue file at a path, for a file that imports it, or null if the project has none
## there. The BeeDuck autoload sets it; a game that makes its dialogue from text can set its own.
static var loader: Callable = Callable()
## What picks among [code]%[/code] lines: called for a number from 0 up to, not including, 1.
## Godot's [method @GlobalScope.randf] unless the game gives its own, as one with a seed would.
static var chance: Callable = Callable()

## Path of the file in the project, or "" for one made with [method from_text].
var path: String = ""
## The file as a tree: an Array of labels (the lines before the first are under one named ""), each
## [code]{ "name", "body" }[/code]; a body is an Array of lines, conditions,
## jumps and mutations, in the order written.
var labels: Array = []
## What is wrong with the newest text: [code]{ "line", "message" }[/code], the line counted from 0.
var problems: Array = []
## The variables this file declares: [code]{ "name", "value", "line" }[/code].
var vars: Array = []
## The data files this file names: [code]{ "name", "path", "line" }[/code].
var data: Array = []
## The dialogue files this file imports: [code]{ "name", "path", "line" }[/code].
## A jump into one is written [code]=> name/label[/code].
var imports: Array = []

var _program: Dictionary = { "nodes": [], "keys": {}, "returns": {}, "starts": {}, "order": [], "first": "", "imports": {}, "scope": {}, "temps": [] }
var _linked: Array = []   # WeakRef to each file this one's program is made with, besides itself: whoever loads them keeps them
var _missing: Array = []  # paths imported, here or further on, that the project has no file at
var _expressions: Dictionary = {}
var _source: String = ""  # what its variables are declared under: the path, or a name of its own
var _runs: Array = []  # WeakRef to each conversation begun and not yet over


## A dialogue from text the game has itself, not a file in the project.
static func from_text(text: String) -> BeeDuckTalk:
	var talk := BeeDuckTalk.new()
	talk.set_text(text)
	return talk


## Take new text. Returns false, keeping what was in use, if it has problems.
func set_text(text: String) -> bool:
	var parsed: Dictionary = Parser.parse(text)
	problems = parsed["problems"]
	if not problems.is_empty() and not _program["nodes"].is_empty():
		return false
	labels = parsed["sections"]
	vars = parsed["vars"]
	data = parsed["data"]
	imports = parsed["imports"]
	var starts: Dictionary = {}
	for found: Dictionary in vars:
		starts[found["name"]] = found["value"]
	_source = path if path != "" else "@%d" % get_instance_id()
	memory.declare(_source, starts)
	var named: Dictionary = {}
	for found: Dictionary in parsed["data"]:
		named[found["name"]] = found["path"]
	memory.declare_data(_source, named)
	memory.declare_watched(_source, parsed["watched"])
	_link()
	text_changed.emit()
	changed.emit()
	return problems.is_empty()


## A file of the project arrived or changed. If this dialogue imports it and had not found it, it is taken in now.
func file_arrived(at: String) -> void:
	if _missing.has(at):
		_on_import_changed()


func _on_import_changed() -> void:
	_link()
	changed.emit()


## Where a label or section of a file is kept in the program.
static func place(file: String, name: String) -> String:
	return file + "\n" + name


## Make the program: this file and every file it imports, directly or through another, as one.
## Each file is in it once, however many import it, so two files may import each other.
func _link() -> void:
	var files: Array = [self]
	_missing = []
	var i: int = 0
	while i < files.size():
		for entry: Dictionary in files[i].imports:
			if files.any(func(seen: BeeDuckTalk) -> bool: return seen.path == entry["path"]) or _missing.has(entry["path"]):
				continue
			var other: Variant = loader.call(entry["path"]) if loader.is_valid() else null
			if other is BeeDuckTalk:
				files.append(other)
			else:
				_missing.append(entry["path"])
		i += 1
	files.pop_front()
	for ref: WeakRef in _linked:
		var before: Variant = ref.get_ref()
		if before != null and not files.has(before) and before.text_changed.is_connected(_on_import_changed):
			before.text_changed.disconnect(_on_import_changed)
	for other: BeeDuckTalk in files:
		if not other.text_changed.is_connected(_on_import_changed):
			other.text_changed.connect(_on_import_changed)
	_linked = files.map(func(other: BeeDuckTalk) -> WeakRef: return weakref(other))
	var program: Dictionary = { "nodes": [], "keys": {}, "returns": {}, "starts": {}, "order": [], "first": "", "regions": [], "imports": {}, "scope": {}, "temps": [] }
	var all: Array = [self] + files
	for file: BeeDuckTalk in all:
		for found: Dictionary in file.vars:
			if found.get("temp", false):
				program["temps"].append(found["name"])
	# What a file can name: the variables and data it declares, and those of the files it imports itself.
	var declares: Dictionary = {}
	for file: BeeDuckTalk in all:
		declares[file.path] = (file.vars + file.data).map(func(found: Dictionary) -> String: return found["name"])
	for file: BeeDuckTalk in all:
		var named: Dictionary = {}
		var scope: Dictionary = {}
		for name: String in declares[file.path]:
			scope[name] = true
		for entry: Dictionary in file.imports:
			named[entry["name"]] = entry["path"]
			for name: String in declares.get(entry["path"], []):
				scope[name] = true
		program["imports"][file.path] = named
		program["scope"][file.path] = scope
	# This file last, so that a key is its own line's before it is anyone else's.
	for n: int in range(all.size() - 1, -1, -1):
		_compile(program, all[n].labels, all[n].path, n == 0)
	if not labels.is_empty():
		program["first"] = labels[0]["name"]
	_expressions = {}
	_program = program


func _notification(what: int) -> void:
	# A dialogue made from text takes its variables with it when it goes.
	if what == NOTIFICATION_PREDELETE and _source.begins_with("@"):
		memory.declare(_source, {})
		memory.declare_data(_source, {})
		memory.declare_watched(_source, [])


## The names of the labels, in the order written. Lines before the first label are under one named "".
func label_names() -> PackedStringArray:
	var names: PackedStringArray = []
	for section: Dictionary in labels:
		names.append(section["name"])
	return names


## The labels and sections marked [code][entry][/code], in the order written: the places the
## game is meant to start conversations from. See the project setting [code]beeduck/talk_entries[/code].
func entry_names() -> PackedStringArray:
	var names: PackedStringArray = []
	for section: Dictionary in labels:
		if section.get("entry", false):
			names.append(section["name"])
		for node: Dictionary in section["body"]:
			if node["kind"] == "open" and node.get("entry", false):
				names.append(node["name"])
	return names


## The conversations from this file that are in progress.
func runs() -> Array:
	var live: Array = []
	for ref: WeakRef in _runs:
		var run: Variant = ref.get_ref()
		if run != null and not run.finished:
			live.append(run)
	_runs = live.map(func(run: BeeDuckTalkRun) -> WeakRef: return weakref(run))
	return live


## True if a line with this key is in the file.
func has_line(key: String) -> bool:
	return _program["keys"].has(key)


## A conversation from the start of [param section] (the first one, if not
## given). [param names] are objects this conversation's expressions can use
## by name, on top of the registered ones and the autoloads. Connect to the
## run's signals, then call [method BeeDuckTalkRun.begin].
## [param values] are variables to set as the conversation starts: [code]{ "gold": 12 }[/code].
## Each has to be declared in a dialogue file, and keeps its kind.
func start(section: String = "", names: Dictionary = {}, values: Dictionary = {}) -> BeeDuckTalkRun:
	var run := BeeDuckTalkRun.new(self, names, section if section != "" else _program["first"], [])
	run._named_start = section != ""
	run._start_values = values
	return run


## The words of a line or choice in the language the game is in: its translation, by its key,
## if a translation table of the project has one, and otherwise as written.
static func words(key: String, written: String) -> String:
	var said: String = TranslationServer.translate(key)
	return written if said == key or said == "" else said


## The rows of a CSV text, each an Array of its cells. Cells in double quotes may hold commas,
## line breaks, and quotes written twice.
static func read_csv(text: String) -> Array:
	var rows: Array = []
	var row: Array = []
	var cell: String = ""
	var quoted: bool = false
	var at: int = 0
	var size: int = text.length()
	while at < size:
		var c: String = text[at]
		if quoted:
			if c == "\"" and at + 1 < size and text[at + 1] == "\"":
				cell += "\""
				at += 1
			elif c == "\"":
				quoted = false
			else:
				cell += c
		elif c == "\"" and cell == "":
			quoted = true
		elif c == ",":
			row.append(cell)
			cell = ""
		elif c == "\n" or c == "\r":
			if c == "\r" and at + 1 < size and text[at + 1] == "\n":
				at += 1
			row.append(cell)
			cell = ""
			if row.size() > 1 or row[0] != "":
				rows.append(row)
			row = []
		else:
			cell += c
		at += 1
	if cell != "" or not row.is_empty():
		row.append(cell)
		rows.append(row)
	return rows


## A conversation picked up where another left off: [param position] is what
## [member BeeDuckTalkRun.position] gave, as kept in a save file.
func start_at(position: Variant, names: Dictionary = {}) -> BeeDuckTalkRun:
	var keys: Array = position if position is Array else [position]
	return BeeDuckTalkRun.new(self, names, "", keys)


## Expressions in this file that Godot cannot read: [code]{ "line", "message" }[/code].
func expression_problems() -> Array:
	var found: Array = []
	for node: Dictionary in _program["nodes"]:
		var codes: Array = []
		match node["kind"]:
			"line", "choices":
				codes.append_array(values_in(node.get("speaker", "")))
				codes.append_array(values_in(node.get("text", "")))
				for choice: Dictionary in node["choices"]:
					codes.append_array(values_in(choice["text"]))
					for condition: Variant in [choice["code"], choice["show"]]:
						if condition != null:
							codes.append(condition)
					_note(found, codes, choice["line"])
					codes = []
			"if":
				for branch: Dictionary in node["branches"]:
					if branch["code"] != null:
						_note(found, [branch["code"]], branch["line"])
			"random":
				for option: Dictionary in node["options"]:
					if option["code"] != null:
						_note(found, [option["code"]], option["line"])
			"set":
				codes.append(node["code"])
			"mutation":
				var parts: Dictionary = split_assignment(node["code"])
				if parts.is_empty():
					codes.append(node["code"])
				else:
					codes.append(parts["right"])
					var target: Dictionary = split_target(parts["left"])
					if target.has("owner"):
						codes.append(target["owner"])
					if target.has("index"):
						codes.append(target["index"])
		_note(found, codes, node["line"])
	found.sort_custom(func(a: Dictionary, b: Dictionary) -> bool: return a["line"] < b["line"])
	return found


func _note(found: Array, codes: Array, line: int) -> void:
	for code: String in codes:
		var expression := Expression.new()
		if expression.parse(code) != OK:
			found.append({ "line": line, "message": "Godot cannot read \"%s\": %s" % [code, expression.get_error_text()] })


## The parsed form of an expression, or null if Godot cannot read it.
func _expression(code: String) -> Expression:
	if not _expressions.has(code):
		var expression := Expression.new()
		_expressions[code] = expression if expression.parse(code) == OK else null
	return _expressions[code]


## The expressions inside each {{ }} of a text.
static func values_in(text: String) -> Array:
	var codes: Array = []
	var at: int = next_value(text, 0)
	while at >= 0:
		var end: int = text.find("}}", at + 2)
		if end < 0:
			break
		codes.append(text.substr(at + 2, end - at - 2).strip_edges())
		at = next_value(text, end + 2)
	return codes


## A tag as written, [code]mood=happy[/code] or [code]stern[/code], as its name and its value: the
## text after the =, or true when there is none.
static func split_tag(tag: String) -> Array:
	var equals: int = tag.find("=")
	if equals < 0:
		return [tag.strip_edges(), true]
	return [tag.substr(0, equals).strip_edges(), tag.substr(equals + 1).strip_edges()]


## Tags that stand alone, with nothing to close: a new line, the two square brackets, and BBCode's own.
const VOID_TAGS: Array = ["br", "lb", "rb", "hr", "char"]

static var _tag: RegEx = RegEx.create_from_string("^(/?)([A-Za-z_][A-Za-z0-9_]*)(?:[= ](.*))?$")


## Where the next {{ that starts a value is, from [param from] on: -1 for none. One written \{{ is text.
static func next_value(text: String, from: int) -> int:
	var at: int = text.find("{{", from)
	while at > 0 and text[at - 1] == "\\":
		at = text.find("{{", at + 2)
	return at


## Read a line's text, its values already filled in, into the four forms a game can use:
## [codeblock]
## { "text":  BBCode for a RichTextLabel, the tags as written,
##   "plain": the words alone,
##   "parts": [{ "text", "properties" }, ...]  each run of words with what applies to it,
##   "marks": [{ "at", "name", "value" }, ...] the [#tags], with their place in plain }
## [/codeblock]
## [code][wavy]...[/wavy][/code] gives its words the property wavy (true); [code][color=red][/code] gives color
## the value "red". What a property means is the game's business. A backslash makes the
## next character plain text: \[ \] \{ \} \\ and \n is a new line.
static func read_text(source: String) -> Dictionary:
	var marks: Array = []
	var parts: Array = []
	var open: Array = []  # [name, value] of each tag the words are inside, outermost first
	var bbcode: String = ""
	var plain: String = ""
	var run: Array = [""]  # in an Array so the function below can change it
	var end_run := func() -> void:
		if run[0] != "":
			var properties: Dictionary = {}
			for tag: Array in open:
				properties[tag[0]] = tag[1]
			parts.append({ "text": run[0], "properties": properties })
			run[0] = ""
	var i: int = 0
	while i < source.length():
		var c: String = source[i]
		var word: String = c
		if c == "\\" and i + 1 < source.length() and "[]{}\\n".contains(source[i + 1]):
			word = "\n" if source[i + 1] == "n" else source[i + 1]
			i += 1
		elif c == "[":
			var close: int = source.find("]", i)
			var inner: String = source.substr(i + 1, close - i - 1) if close > 0 else ""
			var found: RegExMatch = _tag.search(inner) if close > 0 and not inner.contains("[") else null
			if inner.begins_with("#"):
				for tag: String in inner.substr(1).split(","):
					var named: Array = split_tag(tag.strip_edges().trim_prefix("#"))
					if named[0] != "":
						marks.append({ "at": plain.length(), "name": named[0], "value": named[1] })
				i = close + 1
				# A mark with a space on both sides takes the one after it along, so the words keep one space between them.
				if plain.ends_with(" ") and i < source.length() and source[i] == " ":
					i += 1
				continue
			if found:
				var name: String = found.get_string(2)
				if found.get_string(1) == "/":
					for at: int in range(open.size() - 1, -1, -1):
						if open[at][0] == name:
							end_run.call()
							open.remove_at(at)
							bbcode += "[/%s]" % name
							break
					i = close + 1
					continue
				if not VOID_TAGS.has(name):
					end_run.call()
					open.append([name, found.get_string(3) if found.get_start(3) >= 0 else true])
					bbcode += "[%s]" % inner
					i = close + 1
					continue
				if name == "hr" or name == "char":
					bbcode += "[%s]" % inner
					i = close + 1
					continue
				word = { "br": "\n", "lb": "[", "rb": "]" }[name]
				i = close
		run[0] += word
		plain += word
		bbcode += "[lb]" if word == "[" else ("[rb]" if word == "]" else word)
		i += 1
	end_run.call()
	return { "text": bbcode, "plain": plain, "parts": parts, "marks": marks }


## Split [code]a.b += c[/code] into what is set, how, and the value. Empty if
## the code sets nothing (a call, say). Godot's expressions cannot assign, so
## this is done here.
static func split_assignment(code: String) -> Dictionary:
	var depth := 0
	var quote := ""
	var i := 0
	while i < code.length():
		var c: String = code[i]
		if quote != "":
			if c == "\\":
				i += 1
			elif c == quote:
				quote = ""
		elif c == "\"" or c == "'":
			quote = c
		elif c == "(" or c == "[" or c == "{":
			depth += 1
		elif c == ")" or c == "]" or c == "}":
			depth -= 1
		elif c == "=" and depth == 0:
			var next: String = code[i + 1] if i + 1 < code.length() else ""
			var prev: String = code[i - 1] if i > 0 else ""
			if next == "=":
				i += 2
				continue
			if prev != "!" and prev != "<" and prev != ">":
				var compound: bool = prev == "+" or prev == "-" or prev == "*" or prev == "/" or prev == "%"
				return {
					"left": code.substr(0, i - 1 if compound else i).strip_edges(),
					"op": prev + "=" if compound else "=",
					"right": code.substr(i + 1).strip_edges(),
				}
		i += 1
	return {}


## Split what is being set into its owner and the name or index in it:
## [code]guard.trust[/code] is trust in guard, [code]flags["met"][/code] is "met" in flags.
static func split_target(left: String) -> Dictionary:
	if left.ends_with("]"):
		var depth := 0
		for i: int in range(left.length() - 1, -1, -1):
			if left[i] == "]":
				depth += 1
			elif left[i] == "[":
				depth -= 1
				if depth == 0:
					return { "owner": left.substr(0, i).strip_edges(), "index": left.substr(i + 1, left.length() - i - 2) }
		return { "name": left }
	var dot: int = left.rfind(".")
	if dot > 0:
		return { "owner": left.substr(0, dot).strip_edges(), "name": left.substr(dot + 1).strip_edges() }
	return { "name": left }


## A line with no key yet is known by where it is, which only says which line within its own file.
static func _key_of(node: Dictionary, file: String = "") -> String:
	return node["key"] if node.get("key") != null else "%s@%d" % [file, node["line"]]


## Turn the tree into steps that each know what comes after them, so a
## conversation is a walk from one step to the next.
func _compile(program: Dictionary, tree: Array, file: String, root: bool) -> void:
	program["regions"] = []
	program["within"] = []  # the keys of the once blocks the step being made is inside
	program["file"] = file
	program["prefix"] = "" if root else file
	# Sections: each from the line that opens it to the line that closes it, outer ones first.
	var unclosed: Array = []
	for label: Dictionary in tree:
		for from: Dictionary in label["body"]:
			if from["kind"] == "open":
				var region: Dictionary = { "name": from["name"], "tags": from["tags"], "from": from["line"], "to": 1 << 30 }
				program["regions"].append(region)
				unclosed.append(region)
			elif from["kind"] == "close":
				for i: int in range(unclosed.size() - 1, -1, -1):
					if unclosed[i]["name"] == from["name"]:
						unclosed[i]["to"] = from["line"]
						unclosed.remove_at(i)
						break
	# A section is a marker, not a room: a conversation that reaches the end of one walks on
	# into the next. So the last is compiled first, and each is told where the next begins.
	var after: int = -1
	for i: int in range(tree.size() - 1, -1, -1):
		var section: Dictionary = tree[i]
		after = _compile_body(program, section["body"], after, section["name"])
		program["starts"][place(file, section["name"])] = after
	for section: Dictionary in tree:
		_note_order(program, section["body"], place(file, section["name"]))


## Steps for one body. [param after] is the step that follows the whole body, -1 for none.
func _compile_body(program: Dictionary, body: Array, after: int, section: String) -> int:
	var nodes: Array = program["nodes"]
	var next: int = after
	for i: int in range(body.size() - 1, -1, -1):
		var from: Dictionary = body[i]
		var id: int = nodes.size()
		var node: Dictionary = { "kind": from["kind"], "line": from["line"], "next": next, "section": section, "file": program["file"], "within": program["within"].duplicate(), "sections": [], "inherited": [] }
		for region: Dictionary in program["regions"]:
			if region["from"] < from["line"] and from["line"] < region["to"]:
				node["sections"].append(region["name"])
				node["inherited"].append_array(region["tags"])
		nodes.append(node)
		match from["kind"]:
			"open":
				# A section can be jumped to by name: the conversation starts at its first line.
				node["name"] = from["name"]
				program["starts"][place(program["file"], from["name"])] = id
			"close":
				node["name"] = from["name"]
			"line", "choices":
				node["speaker"] = from.get("speaker", "")
				node["text"] = from.get("text", "")
				node["tags"] = from.get("tags", [])
				node["once"] = from.get("once", false)
				var choices: Array = []
				for choice: Dictionary in from["choices"]:
					var key: String = _key_of(choice, program["prefix"])
					choices.append({ "key": key, "once": choice.get("once", false), "text": choice["text"], "tags": choice.get("tags", []), "code": choice["code"], "show": choice["show"], "line": choice["line"], "first": _compile_body(program, choice["body"], next, section) })
					program["keys"][key] = id
				node["choices"] = choices
				node["key"] = _key_of(from, program["prefix"]) if from["kind"] == "line" else choices[0]["key"]
				program["keys"][node["key"]] = id
				# A line that ends a branch of a condition, with choices straight after the condition:
				# the choices are this line's too, as they would be had it been written just above them.
				if from["kind"] == "line" and choices.is_empty() and next >= 0 and nodes[next]["kind"] == "choices":
					node["choices"] = nodes[next]["choices"]
					node["next"] = nodes[next]["next"]
			"if":
				var branches: Array = []
				for branch: Dictionary in from["branches"]:
					branches.append({ "code": branch["code"], "line": branch["line"], "first": _compile_body(program, branch["body"], next, section) })
				node["branches"] = branches
			"once":
				node["key"] = _key_of(from, program["prefix"])
				program["within"].append(node["key"])
				node["first"] = _compile_body(program, from["body"], next, section)
				program["within"].pop_back()
			"random":
				var options: Array = []
				for option: Dictionary in from["options"]:
					# A % line marked [once] leaves the group when it has been said.
					var spent: Variant = null
					if option["body"].size() == 1 and (option["body"][0]["kind"] == "once" or (option["body"][0]["kind"] == "line" and option["body"][0].get("once", false))):
						spent = _key_of(option["body"][0], program["prefix"])
					options.append({ "weight": option["weight"], "code": option["code"], "line": option["line"], "spent": spent, "first": _compile_body(program, option["body"], next, section) })
				node["options"] = options
			"mutation":
				node["code"] = from["code"]
			"set":
				node["name"] = from["name"]
				node["op"] = from["op"]
				node["code"] = from["code"]
			"jump":
				node["target"] = from["target"]
				node["returns"] = from["returns"]
				node["all"] = from["all"]
				node["key"] = _key_of(from, program["prefix"])
				if from["returns"]:
					program["returns"][node["key"]] = id
		next = id
	return next


## The lines a conversation can stop on, in the order written, for finding the one before a deleted line.
func _note_order(program: Dictionary, body: Array, section: String) -> void:
	for from: Dictionary in body:
		match from["kind"]:
			"line", "choices":
				program["order"].append({ "key": _key_of(from, program["prefix"]) if from["kind"] == "line" else _key_of(from["choices"][0], program["prefix"]), "section": section })
				for choice: Dictionary in from["choices"]:
					_note_order(program, choice["body"], section)
			"if":
				for branch: Dictionary in from["branches"]:
					_note_order(program, branch["body"], section)
			"random":
				for option: Dictionary in from["options"]:
					_note_order(program, option["body"], section)
			"once":
				_note_order(program, from["body"], section)
