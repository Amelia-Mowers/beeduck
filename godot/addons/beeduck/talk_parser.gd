extends RefCounted
## Reads BeeDuck Talk, the dialogue language. This is the game's half of one
## parser: the editor's half is shared/talk.ts in the BeeDuck source, and both
## are held to the same cases, so a file means the same thing in both places.
##
## [codeblock]
## ~ gate
## [k3f9x2] Guard: [#stern] Halt. You have {{player.gold}} gold.
## [b7d2rt] - A friend.
##     $> guard.trust += 1
##     => inside
## [x4t8vb] - Leave. => END
## [/codeblock]
##
## The key in front of a line is written by the server. A game holds its place
## in a conversation by key, so editing the lines above it moves nothing.

const KEY_LENGTH := 6
const LETTERS := "bcdfghjkmnpqrstvwxz"
const DIGITS := "23456789"

static var _name: RegEx = RegEx.create_from_string("^[A-Za-z_][A-Za-z0-9_]*$")
static var _jump: RegEx = RegEx.create_from_string("^=>(<?)\\s*(.*)$")
static var _condition: RegEx = RegEx.create_from_string("^(if|elif)(?:\\s+(.*))?$")
static var _var: RegEx = RegEx.create_from_string("^(?:var|temp)\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*=(?!=)\\s*(.*)$")
static var _data: RegEx = RegEx.create_from_string("^data\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*=(?!=)\\s*(.*)$")
static var _set: RegEx = RegEx.create_from_string("^set\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*(=(?!=)|[-+*/%]=)\\s*(.*)$")
static var _whole: RegEx = RegEx.create_from_string("^-?\\d+$")
static var _fraction: RegEx = RegEx.create_from_string("^-?\\d+\\.\\d+$")
static var _quoted: RegEx = RegEx.create_from_string("^\"(?:[^\"\\\\]|\\\\.)*\"$")
static var _mutation: RegEx = RegEx.create_from_string("^\\$>\\s*(.*)$")
static var _inline_jump: RegEx = RegEx.create_from_string("\\s=>(<?)\\s*(\\S*)\\s*$")
static var _inline_if: RegEx = RegEx.create_from_string("\\s*\\[(if|show_if)(?:\\s+([^\\]]*))?\\]\\s*$")
static var _speaker: RegEx = RegEx.create_from_string("^((?:[^:\\[\\]{}]|\\{\\{[^}]*\\}\\}){1,60}):(?:\\s+|$)")
static var _tags: RegEx = RegEx.create_from_string("^\\[#([^\\]]*)\\]\\s*")
static var _region: RegEx = RegEx.create_from_string("^@([^\\s\\[]*)\\s*(.*)$")
static var _region_end: RegEx = RegEx.create_from_string("^@end(?:\\s+(.*))?$")


## True for a key the server could have written: six characters, no vowels, a letter and a digit.
static func valid_key(key: String) -> bool:
	if key.length() != KEY_LENGTH:
		return false
	var letter := false
	var digit := false
	for c: String in key:
		if LETTERS.contains(c):
			letter = true
		elif DIGITS.contains(c):
			digit = true
		else:
			return false
	return letter and digit


## One line as written: its kind, its key, and the parts of it.
static var _chance: RegEx = RegEx.create_from_string("^%(\\d*)(?![^\\s\\[])\\s*(?:(\\[if(?:\\s+([^\\]]*))?\\])\\s*)?")
static func read_line(raw: String, number: int, problems: Array) -> Dictionary:
	var line: Dictionary = _read_whole(raw, number, problems)
	if line.has("random") and not line["kind"] in ["line", "jump", "random"]:
		problems.append({ "line": number, "message": "After % comes a line, a jump, or nothing, with what it stands for indented under it" })
	return line


static func _read_whole(raw: String, number: int, problems: Array) -> Dictionary:
	var indent := 0
	var at := 0
	while at < raw.length() and (raw[at] == " " or raw[at] == "\t"):
		indent += 4 if raw[at] == "\t" else 1
		at += 1
	var rest: String = raw.substr(at)
	var key: Variant = null
	if rest.length() >= KEY_LENGTH + 2 and rest[0] == "[" and rest[KEY_LENGTH + 1] == "]" and valid_key(rest.substr(1, KEY_LENGTH)):
		key = rest.substr(1, KEY_LENGTH)
		rest = rest.substr(KEY_LENGTH + 2)
		if rest.begins_with(" "):
			rest = rest.substr(1)
	var body: String = rest.strip_edges(false, true)
	var line: Dictionary = { "number": number, "indent": indent, "kind": "blank", "key": key }
	var problem := func(message: String) -> void:
		problems.append({ "line": number, "message": message })
	# One of a group of which one is picked: %, %3 for three times the chance, and a condition for it to be among them.
	var chance: RegExMatch = _chance.search(body)
	if chance:
		var weight: int = 1 if chance.get_string(1) == "" else int(chance.get_string(1))
		var code: Variant = chance.get_string(3).strip_edges() if chance.get_string(2) != "" else null
		line["random"] = { "weight": weight, "code": code }
		if weight < 1:
			problem.call("The number after % is how many times the chance it has: 1 or more")
		if code is String and code == "":
			problem.call("This [if] has no condition in it")
		body = body.substr(chance.get_string(0).length())
		if body == "":
			line["kind"] = "random"
			return line
	if body == "":
		# A line emptied of its text is still that line while it has its key: someone is rewriting it.
		if key != null:
			line.merge({ "kind": "line", "speaker": "", "tags": [], "text": "" }, true)
		return line
	var found: RegExMatch
	if body.begins_with("#"):
		line["kind"] = "comment"
		return line
	if body.begins_with("~"):
		line["kind"] = "section"
		# [entry] after the name: a place the game starts conversations from.
		if body.ends_with("[entry]"):
			line["entry"] = true
			body = body.trim_suffix("[entry]")
		line["name"] = body.substr(1).strip_edges()
		if _name.search(line["name"]) == null:
			problem.call("A label needs a name after the ~" if line["name"] == "" else "A label name is letters, digits and _ only, and does not start with a digit")
		elif line["name"] == "END":
			problem.call("END is how a conversation ends, so a label cannot have that name")
		return line
	found = _region_end.search(body)
	if found:
		# The end of a section: closed by name, so a missing or misspelt one is found.
		line["kind"] = "region_end"
		line["name"] = found.get_string(1).strip_edges()
		if _name.search(line["name"]) == null:
			problem.call("Say which section ends here: @end and its name" if line["name"] == "" else "A section name is letters, digits and _ only, and does not start with a digit")
		return line
	found = _region.search(body)
	if found:
		# A section: a stretch of the file with properties every line in it gets, written like a line's tags.
		line["kind"] = "region"
		line["name"] = found.get_string(1)
		line["tags"] = []
		var after: String = found.get_string(2)
		var tagged: RegExMatch = _tags.search(after)
		while tagged or after.begins_with("[entry]"):
			if after.begins_with("[entry]"):
				line["entry"] = true
				after = after.substr(7).strip_edges(true, false)
			else:
				for tag: String in tagged.get_string(1).split(","):
					var named: String = tag.strip_edges().trim_prefix("#")
					if named != "":
						line["tags"].append(named)
				after = after.substr(tagged.get_string(0).length())
			tagged = _tags.search(after)
		if _name.search(line["name"]) == null:
			problem.call("A section needs a name after the @" if line["name"] == "" else "A section name is letters, digits and _ only, and does not start with a digit")
		elif line["name"] == "END" or line["name"] == "end":
			problem.call("%s is taken, so a section cannot have that name" % line["name"])
		elif after != "":
			problem.call("After a section's name come its properties and nothing else, as in: @cellar [#location=cellar, #dark]")
		return line
	found = _jump.search(body)
	if found:
		line["kind"] = "jump"
		_read_jump(line, found.get_string(2), found.get_string(1) == "<", problem)
		return line
	found = _condition.search(body)
	if found:
		line["kind"] = found.get_string(1)
		line["code"] = found.get_string(2).strip_edges()
		if line["code"] == "":
			problem.call("This %s has no condition after it" % line["kind"])
		return line
	if body == "once":
		# The lines indented under it are gone through once, and passed over after that.
		line["kind"] = "once"
		return line
	if body == "else":
		line["kind"] = "else"
		return line
	found = _mutation.search(body)
	if found:
		line["kind"] = "mutation"
		line["code"] = found.get_string(1)
		if line["code"] == "":
			problem.call("This $> has nothing after it to do")
		return line
	found = _var.search(body)
	if found:
		# A variable of the project, and the plain value it starts from.
		line["kind"] = "var"
		line["name"] = found.get_string(1)
		if body.begins_with("temp"):
			line["temp"] = true
		var value: Variant = literal(found.get_string(2))
		if line["name"] == "preview":
			problem.call("\"preview\" is taken: it is true in the editor's preview and false in the game")
		elif value == null:
			problem.call("A variable starts from a plain value: a number, true, false or \"text\"")
		else:
			line["value"] = value
		return line
	found = _import.search(body)
	if found:
		# Another dialogue file of the project, under a name: its labels are then jumped to as name/label.
		line["kind"] = "import"
		var file: Variant = literal(found.get_string(1))
		var called: String = found.get_string(3).strip_edges()
		if not file is String or file == "":
			problem.call("An import names a dialogue file of the project, in quotes: import \"market.bdtalk\" as market")
		elif _name.search(called) == null:
			problem.call(("Say what to call it: import \"%s\" as market" % file) if called == "" else "The name after \"as\" is letters, digits and _ only, and does not start with a digit")
		elif called == "END":
			problem.call("END is how a conversation ends, so a file cannot be imported under that name")
		else:
			line["path"] = file
			line["name"] = called
		return line
	found = _data.search(body)
	if found:
		# A name for one of the project's data files, which dialogue can then read and not change.
		line["kind"] = "data"
		line["name"] = found.get_string(1)
		var path: Variant = literal(found.get_string(2))
		if line["name"] == "preview":
			problem.call("\"preview\" is taken: it is true in the editor's preview and false in the game")
		elif not path is String or path == "":
			problem.call("A data name is given a JSON or CSV file of the project, in quotes: data items = \"data/items.csv\"")
		else:
			line["path"] = path
		return line
	found = _set.search(body)
	if found:
		# A change to a variable. Unlike $>, it can be undone, and the preview can do it too.
		line["kind"] = "set"
		line["name"] = found.get_string(1)
		line["op"] = found.get_string(2)
		line["code"] = found.get_string(3)
		if line["code"] == "":
			problem.call("This set has no value after it")
		return line
	if body == "-" or body.begins_with("- "):
		line["kind"] = "choice"
		var text: String = body.substr(1)
		# The line ends with a jump, conditions, or both, in either order.
		# [if ...] says when a choice may be taken; [show_if ...] says when it is there at all.
		while true:
			if text.strip_edges(false, true).ends_with("[once]"):
				# [once]: offered until it has been taken.
				line["once"] = true
				text = text.strip_edges(false, true).trim_suffix("[once]")
				continue
			found = _inline_if.search(text)
			if found:
				var code: String = found.get_string(2).strip_edges()
				line["code" if found.get_string(1) == "if" else "show"] = code
				if code == "":
					problem.call("This [%s] has no condition in it" % found.get_string(1))
			else:
				found = _inline_jump.search(text) if not line.has("target") else null
				if not found:
					break
				_read_jump(line, found.get_string(2), found.get_string(1) == "<", problem)
			text = text.substr(0, found.get_start())
		_check_values(text, problem)
		# Tags before the text are the choice's own: [#evil] Kill him.
		var own: Array = []
		text = text.strip_edges(true, false)
		found = _tags.search(text)
		while found:
			for tag: String in found.get_string(1).split(","):
				var name: String = tag.strip_edges().trim_prefix("#")
				if name != "":
					own.append(name)
			text = text.substr(found.get_end())
			found = _tags.search(text)
		line["tags"] = own
		line["text"] = text.strip_edges()
		if line["text"] == "":
			problem.call("A choice needs some text for the player to pick")
		return line
	line["kind"] = "line"
	# A backslash first lets a line begin with what would otherwise be read as something else:
	# \if only... And nothing after it is a speaker: \Remember: the gate closes at dusk.
	var plain: bool = body.begins_with("\\")
	# Unless what follows the backslash is one of the things a backslash makes plain anywhere: \[b] is those three characters.
	var said: String = body.substr(1) if plain and not (body.length() > 1 and "[]{}\\".contains(body[1])) else body
	line["speaker"] = ""
	found = null if plain else _speaker.search(said)
	if found:
		line["speaker"] = found.get_string(1).strip_edges()
		said = said.substr(found.get_end())
	var tags: Array = []
	found = _tags.search(said)
	while found:
		for tag: String in found.get_string(1).split(","):
			var name: String = tag.strip_edges().trim_prefix("#")
			if name != "":
				tags.append(name)
		said = said.substr(found.get_end())
		found = _tags.search(said)
	# [once] at the end: said the first time the conversation comes to it, and passed over after that.
	if said.strip_edges(false, true).ends_with("[once]"):
		line["once"] = true
		said = said.strip_edges(false, true).trim_suffix("[once]").strip_edges(false, true)
	line["tags"] = tags
	line["text"] = said
	_check_values(said, problem)
	return line


## A plain value as written after [code]var name =[/code]: a number, true, false or "text". Null if it is anything else.
static func literal(text: String) -> Variant:
	var code: String = text.strip_edges()
	if code == "true" or code == "false":
		return code == "true"
	if _whole.search(code):
		return int(code)
	if _fraction.search(code):
		return float(code)
	if _quoted.search(code):
		var json := JSON.new()
		if json.parse(code) == OK and json.data is String:
			return json.data
	return null


static func _read_jump(line: Dictionary, target: String, returns: bool, problem: Callable) -> void:
	line["returns"] = returns
	line["all"] = target == "END!"
	line["target"] = "END" if line["all"] else target
	if target == "":
		problem.call("This jump does not say where to")
	elif line["target"] != "END" and _target.search(target) == null:
		problem.call("A jump goes to a label or a section by its name: letters, digits and _. Into an imported file it is name/label")
	elif returns and line["target"] == "END":
		problem.call("=>< comes back afterwards, so it cannot go to END")


static var _text_tag: RegEx = RegEx.create_from_string("^(/?)([A-Za-z_][A-Za-z0-9_]*)(?:[= ].*)?$")
const VOID_TAGS: Array = ["br", "lb", "rb", "hr", "char"]


## What is wrong with a line's or a choice's words: a value never closed, and a
## property opened and not closed, closed and not opened, or closed out of turn.
static func _check_values(text: String, problem: Callable) -> void:
	var open: Array = []
	var i: int = 0
	while i < text.length():
		var c: String = text[i]
		if c == "\\":
			i += 2
			continue
		if c == "{" and text.substr(i, 2) == "{{":
			var end: int = text.find("}}", i + 2)
			if end < 0:
				problem.call("This {{ is never closed with }}")
				return
			i = end + 2
			continue
		if c == "[":
			var close: int = text.find("]", i)
			var inner: String = text.substr(i + 1, close - i - 1) if close > 0 else ""
			var found: RegExMatch = _text_tag.search(inner) if close > 0 and not inner.contains("[") else null
			if found and not VOID_TAGS.has(found.get_string(2)):
				var name: String = found.get_string(2)
				if found.get_string(1) != "/":
					open.append(name)
				elif not open.has(name):
					problem.call("[/%s] closes nothing: there is no [%s] before it" % [name, name])
				elif open.back() != name:
					problem.call("[/%s] comes before [/%s]: close [%s] first" % [name, open.back(), open.back()])
					open.erase(name)
				else:
					open.pop_back()
			if found or inner.begins_with("#"):
				i = close + 1
				continue
		i += 1
	for name: String in open:
		problem.call("[%s] is never closed with [/%s]. For a real square bracket, write \\[%s]" % [name, name, name])


## Read a whole file. Returns [code]{ "sections": [...], "problems": [...] }[/code]:
## the sections as a tree (the same shape the editor's parser gives), and what
## is wrong, each problem a [code]{ "line", "message" }[/code] with the line counted from 0.
static var _seen: RegEx = RegEx.create_from_string("\\bseen\\(\\s*\"([^\"]*)\"\\s*\\)")
static var _import: RegEx = RegEx.create_from_string("^import\\s+(\"(?:[^\"\\\\]|\\\\.)*\"?|\\S+(?=\\s+as\\s))\\s*(?:(as)\\b\\s*(.*))?$")
## What a jump can name: a label or section of this file, or one of an imported file as name/label.
static var _target: RegEx = RegEx.create_from_string("^[A-Za-z_][A-Za-z0-9_]*(?:/[A-Za-z_][A-Za-z0-9_]*)?$")
static func parse(text: String) -> Dictionary:
	var problems: Array = []
	var lines: Array = []
	var watched: Array = []  # the keys asked about with seen("...")
	var number := 0
	for raw: String in text.split("\n"):
		lines.append(read_line(raw.trim_suffix("\r"), number, problems))
		if lines[-1]["kind"] != "comment":
			for asked: RegExMatch in _seen.search_all(raw):
				if not watched.has(asked.get_string(1)):
					watched.append(asked.get_string(1))
		number += 1

	var sections: Array = []
	var section: Variant = null
	var open: Array = []        # the blocks the current line is inside: { indent, body }
	var awaiting: Variant = null  # the body of a choice or condition just read
	var inline_jumps: Array = []
	var say := func(line: Dictionary, message: String) -> void:
		problems.append({ "line": line["number"], "message": message })

	var vars: Array = []
	var data: Array = []
	var imports: Array = []
	var regions: Dictionary = {}  # every section opened: name -> its line
	var unclosed: Array = []      # the ones not closed yet, outermost first
	var gap: bool = false  # whether an empty line came just before this one: it ends a group of % lines
	for line: Dictionary in lines:
		var kind: String = line["kind"]
		if kind == "blank":
			gap = true
		if kind == "blank" or kind == "comment":
			continue
		var after_gap: bool = gap
		gap = false
		if kind == "var":
			# Wherever it is written, a variable is declared for the whole project: it is not a step of the conversation.
			if vars.any(func(other: Dictionary) -> bool: return other["name"] == line["name"]):
				say.call(line, "There is already a variable named %s" % line["name"])
			elif data.any(func(other: Dictionary) -> bool: return other["name"] == line["name"]):
				say.call(line, "%s already names a data file" % line["name"])
			elif line.has("value"):
				vars.append({ "name": line["name"], "value": line["value"], "line": line["number"] })
				if line.has("temp"):
					vars[-1]["temp"] = true
			continue
		if kind == "import":
			# Not a step of the conversation either: it says which other files this one may jump into and whose variables it reads.
			if not line.has("path"):
				continue
			if imports.any(func(other: Dictionary) -> bool: return other["name"] == line["name"]):
				say.call(line, "Something is already imported as %s" % line["name"])
			elif imports.any(func(other: Dictionary) -> bool: return other["path"] == line["path"]):
				say.call(line, "%s is already imported" % line["path"])
			else:
				imports.append({ "name": line["name"], "path": line["path"], "line": line["number"] })
			continue
		if kind == "data":
			# Like a variable, declared for the whole project wherever it is written.
			if data.any(func(other: Dictionary) -> bool: return other["name"] == line["name"]):
				say.call(line, "%s already names a data file" % line["name"])
			elif vars.any(func(other: Dictionary) -> bool: return other["name"] == line["name"]):
				say.call(line, "There is already a variable named %s" % line["name"])
			elif line.has("path"):
				data.append({ "name": line["name"], "path": line["path"], "line": line["number"] })
			continue
		if kind == "section":
			if line["indent"] > 0:
				say.call(line, "A label starts at the left edge, with no indentation")
			section = { "name": line["name"], "line": line["number"], "body": [] }
			if line.has("entry"):
				section["entry"] = true
			sections.append(section)
			open = [{ "indent": 0, "body": section["body"] }]
			awaiting = null
			continue
		if section == null:
			# Lines before the first section are the start of the conversation: a section with no name.
			section = { "name": "", "line": line["number"], "body": [] }
			sections.append(section)
			open = [{ "indent": line["indent"], "body": section["body"] }]
		if kind == "region" or kind == "region_end":
			# Sections are marked at the left edge, like labels, so one never cuts a choice or a condition in two.
			var name: String = line["name"]
			if line["indent"] > 0:
				say.call(line, "A section opens and closes at the left edge, with no indentation")
				continue
			if _name.search(name) == null or name == "END" or name == "end":
				continue
			open = [open[0]]
			awaiting = null
			if kind == "region":
				if regions.has(name):
					say.call(line, "There is already a section named %s" % name)
					continue
				regions[name] = line["number"]
				unclosed.append(name)
				section["body"].append({ "kind": "open", "name": name, "tags": line["tags"], "line": line["number"] })
				if line.has("entry"):
					section["body"][-1]["entry"] = true
			elif not unclosed.has(name):
				say.call(line, "@end %s closes nothing: there is no @%s open above it" % [name, name])
			else:
				if unclosed[-1] != name:
					say.call(line, "@end %s comes before @end %s: close %s first" % [name, unclosed[-1], unclosed[-1]])
				unclosed.remove_at(unclosed.rfind(name))
				section["body"].append({ "kind": "close", "name": name, "line": line["number"] })
			continue
		var top: Dictionary = open[-1]
		if line["indent"] > top["indent"]:
			if awaiting != null:
				top = { "indent": line["indent"], "body": awaiting }
				open.append(top)
			else:
				say.call(line, "This line is indented, but the line above it is not a choice or a condition, so nothing can go under it")
		else:
			while open.size() > 1 and line["indent"] < top["indent"]:
				open.pop_back()
				top = open[-1]
			if line["indent"] != top["indent"]:
				say.call(line, "This line does not line up with any line above it")
		awaiting = null
		var body: Array = top["body"]
		var last: Variant = body[-1] if not body.is_empty() else null
		if line.has("random"):
			# % lines one after another are one group; an empty line starts another.
			var group: Dictionary
			if last != null and last["kind"] == "random" and not after_gap:
				group = last
			else:
				group = { "kind": "random", "options": [], "line": line["number"] }
				body.append(group)
			var option: Dictionary = { "weight": maxi(line["random"]["weight"], 1), "code": line["random"]["code"], "body": [], "line": line["number"] }
			group["options"].append(option)
			if kind == "random":
				awaiting = option["body"]
				continue
			if kind != "line" and kind != "jump":
				continue
			body = option["body"]
		match kind:
			"line":
				body.append({ "kind": "line", "key": line["key"], "speaker": line["speaker"], "text": line["text"], "tags": line["tags"], "choices": [], "line": line["number"] })
				if line.has("once"):
					body[-1]["once"] = true
			"once":
				var block: Dictionary = { "kind": "once", "key": line["key"], "body": [], "line": line["number"] }
				body.append(block)
				awaiting = block["body"]
			"choice":
				var choice: Dictionary = { "key": line["key"], "text": line["text"], "tags": line["tags"], "code": line.get("code"), "show": line.get("show"), "body": [], "line": line["number"] }
				if line.has("once"):
					choice["once"] = true
				# Choices belong to the line before them. With no line there, they stand on their own.
				if last != null and (last["kind"] == "line" or last["kind"] == "choices"):
					last["choices"].append(choice)
				else:
					body.append({ "kind": "choices", "choices": [choice], "line": line["number"] })
				awaiting = choice["body"]
				# A jump written on the choice's own line happens after anything indented under it.
				if line.has("target"):
					inline_jumps.append([choice, { "kind": "jump", "target": line["target"], "returns": line["returns"], "all": line["all"], "key": line["key"] if line["returns"] else null, "line": line["number"] }])
			"jump":
				body.append({ "kind": "jump", "target": line["target"], "returns": line["returns"], "all": line["all"], "key": line["key"] if line["returns"] else null, "line": line["number"] })
			"mutation":
				body.append({ "kind": "mutation", "code": line["code"], "line": line["number"] })
			"set":
				body.append({ "kind": "set", "name": line["name"], "op": line["op"], "code": line["code"], "line": line["number"] })
			"if":
				var branch: Dictionary = { "code": line["code"], "body": [], "line": line["number"] }
				body.append({ "kind": "if", "branches": [branch], "line": line["number"] })
				awaiting = branch["body"]
			"elif", "else":
				if last == null or last["kind"] != "if" or last["branches"][-1]["code"] == null:
					say.call(line, "This %s has no if before it at the same indentation" % kind)
				else:
					var next: Dictionary = { "code": null if kind == "else" else line["code"], "body": [], "line": line["number"] }
					last["branches"].append(next)
					awaiting = next["body"]
	for pair: Array in inline_jumps:
		pair[0]["body"].append(pair[1])

	for name: String in unclosed:
		problems.append({ "line": regions[name], "message": "@%s is never closed: write @end %s where the section ends" % [name, name] })
	var names: Dictionary = {}
	for found: Dictionary in sections:
		if found["name"] != "" and names.has(found["name"]):
			problems.append({ "line": found["line"], "message": "There is already a label named %s" % found["name"] })
		names[found["name"]] = true
	# Labels and sections are jumped to by name, so they share their names.
	for name: String in regions:
		if names.has(name):
			problems.append({ "line": regions[name], "message": "There is already a label named %s, and a jump could not tell the two apart" % name })
		names[name] = true
	for line: Dictionary in lines:
		var target: String = line.get("target", "")
		if target == "" or target == "END" or _target.search(target) == null or names.has(target):
			continue
		# Into another file: the file must be imported here. Whether it has the label is known once that file is read.
		if target.contains("/"):
			var file: String = target.get_slice("/", 0)
			if not imports.any(func(other: Dictionary) -> bool: return other["name"] == file):
				problems.append({ "line": line["number"], "message": "Nothing is imported as %s. At the top of the file: import \"%s.bdtalk\" as %s" % [file, file, file] })
			continue
		problems.append({ "line": line["number"], "message": "There is no label or section named %s in this file" % target })
	problems.sort_custom(func(a: Dictionary, b: Dictionary) -> bool: return a["line"] < b["line"])
	return { "sections": sections, "vars": vars, "data": data, "imports": imports, "watched": watched, "problems": problems }
