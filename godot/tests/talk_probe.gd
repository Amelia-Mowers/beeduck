extends Node
## Used by test/talk-godot.test.ts: runs the shared dialogue cases through the
## game's parser, then plays scripted conversations and prints what happened.

const Parser := preload("res://addons/beeduck/talk_parser.gd")

var said: Array = []


class Guard extends RefCounted:
	var trust: int = 0
	var gold: int = 7
	var flags: Dictionary = { "met": false }
	var log: Array = []
	func greet(name: String) -> String:
		return "Hello, %s" % name
	func wave() -> void:
		log.append("wave")
	func pan() -> void:
		log.append("pan starts")
		await Engine.get_main_loop().create_timer(0.2).timeout
		log.append("pan ends")
	func slow_number() -> int:
		await Engine.get_main_loop().create_timer(0.05).timeout
		return 5


var choice_tags: Array = []


func _strip(value: Variant) -> Variant:
	if value is Array:
		return value.map(_strip)
	if value is Dictionary:
		var out: Dictionary = {}
		for key: String in value:
			if key != "line":
				out[key] = _strip(value[key])
		return out
	return value


func _ready() -> void:
	var cases: Array = JSON.parse_string(FileAccess.get_file_as_string(OS.get_environment("TALK_CASES")))
	var parsed: Array = []
	for case: Dictionary in cases:
		var result: Dictionary = Parser.parse(case["text"])
		parsed.append({ "imports": _strip(result["imports"]), "data": _strip(result["data"]), "vars": _strip(result["vars"]), "sections": _strip(result["sections"]), "problems": result["problems"].map(func(p: Dictionary) -> String: return p["message"]) })
	print("BD|", JSON.stringify({ "kind": "cases", "parsed": parsed }))

	# Expressions on variables alone, as Godot works them out: the editor's preview is held to the same answers.
	var expressions: Dictionary = JSON.parse_string(FileAccess.get_file_as_string(OS.get_environment("TALK_EXPRESSIONS")))
	var starts: Dictionary = {}
	for name: String in expressions["vars"]:
		var value: Variant = expressions["vars"][name]
		starts[name] = int(value) if value is float and value == floorf(value) else value
	BeeDuckTalk.memory = BeeDuckMemory.new()
	BeeDuckTalk.memory.declare("cases", starts)
	var lookup := BeeDuckTalkRun.Lookup.new()
	lookup.variables_only = true
	var answers: Array = []
	for case: Array in expressions["both"]:
		var expression := Expression.new()
		var value: Variant = expression.execute([], lookup, false) if expression.parse(case[0]) == OK else null
		answers.append(null if value == null or expression.has_execute_failed() else str(value))
	print("BD|", JSON.stringify({ "kind": "expressions", "answers": answers }))

	var plays: Array = JSON.parse_string(FileAccess.get_file_as_string(OS.get_environment("TALK_PLAYS")))
	for play: Dictionary in plays:
		await _play(play)
	get_tree().quit()


## One scripted conversation: a text, then steps that advance, choose, edit the text or wait.
func _play(play: Dictionary) -> void:
	said = []
	choice_tags = []
	var guard := Guard.new()
	BeeDuckTalk.memory = BeeDuckMemory.new()
	# The other files of the play's project, for the one played to import: each made when first asked for.
	var others: Dictionary = {}
	BeeDuckTalk.loader = func(path: String) -> BeeDuckTalk:
		if not play.get("files", {}).has(path):
			return null
		if not others.has(path):
			others[path] = BeeDuckTalk.new()
			others[path].path = path
			others[path].set_text(play["files"][path])
		return others[path]
	ProjectSettings.set_setting("beeduck/talk_entries", play.get("entries", "off"))
	var chance: Array = [play.get("chance", 0.0)]
	BeeDuckTalk.chance = func() -> float: return chance[0]
	var talk := BeeDuckTalk.from_text(play["text"])
	BeeDuckTalk.registered = { "world": guard } if play.get("register", false) else {}
	var names: Dictionary = { "guard": guard, "seen": 0 } if play.get("names", true) else {}
	for name: String in play.get("before", {}):
		BeeDuckTalk.memory.set_value(name, int(play["before"][name]) if play["before"][name] is float else play["before"][name])
	var given: Dictionary = {}
	for name: String in play.get("values", {}):
		given[name] = int(play["values"][name]) if play["values"][name] is float else play["values"][name]
	var run: BeeDuckTalkRun = talk.start_at(play["at"], names) if play.has("at") else talk.start(play.get("section", ""), names, given)
	run.line_shown.connect(func(line: Dictionary) -> void:
		var shown: Array = ["shown", line["speaker"], line["text"], line["choices"].map(func(c: Dictionary) -> String: return c["text"] if c["allowed"] else "(%s)" % c["text"]), line["tags"]]
		# Values of tags and tags in the middle of the text, when a line has any.
		if not line["marks"].is_empty() or line["properties"].values().any(func(v: Variant) -> bool: return v is String):
			shown.append({ "properties": line["properties"], "marks": line["marks"] })
		if line["plain"] != line["text"]:
			shown.append({ "plain": line["plain"], "parts": line["parts"] })
		if not line["sections"].is_empty():
			shown.append({ "sections": line["sections"], "label": line["label"], "all": line["properties"] })
		said.append(shown)
		if not line["choices"].is_empty():
			choice_tags = [line["choices"][0]["tags"], line["choices"][0]["properties"]]
		# A game that goes straight on from a line, inside the handler that was told of it.
		if play.get("auto", false) and line["text"] == "(skip)":
			said.append(["auto", run.advance()]))
	run.line_changed.connect(func(line: Dictionary) -> void:
		var changed: Array = ["changed", line["speaker"], line["text"], line["choices"].map(func(c: Dictionary) -> String: return c["text"])]
		if not line["sections"].is_empty():
			changed.append({ "sections": line["sections"], "label": line["label"], "all": line["properties"] })
		said.append(changed))
	run.waiting_changed.connect(func(waiting: bool) -> void: said.append(["waiting", waiting]))
	run.ended.connect(func(reason: String) -> void: said.append(["ended", reason]))
	run.problem.connect(func(message: String) -> void: said.append(["problem", message]))
	run.begin()
	for step: Variant in play.get("steps", []):
		if step is String and step == "advance":
			said.append(["advance", run.advance()])
		elif step is String and step == "back":
			said.append(["back", run.back()])
		elif step is Dictionary and step.has("memory"):
			# The game changes a variable itself.
			for name: String in step["memory"]:
				BeeDuckTalk.memory.set(name, int(step["memory"][name]) if step["memory"][name] is float else step["memory"][name])
		elif step is String and step == "position":
			said.append(["position", run.position])
		elif step is String and step == "settle":
			while run.waiting:
				await get_tree().process_frame
		elif step is Dictionary and step.has("walk"):
			said.append(["walk", await run.walk(step["walk"]["acts"], step["walk"].get("target", ""), step["walk"].get("start"))])
		elif step is Dictionary and step.has("choose"):
			said.append(["choose", run.choose(int(step["choose"]) if step["choose"] is float else step["choose"])])
		elif step is Dictionary and step.has("edit"):
			said.append(["edit", talk.set_text(step["edit"])])
		elif step is Dictionary and step.has("chance"):
			chance[0] = step["chance"]
		elif step is Dictionary and step.has("edit_file"):
			said.append(["edit", (BeeDuckTalk.loader.call(step["edit_file"][0]) as BeeDuckTalk).set_text(step["edit_file"][1])])
		elif step is Dictionary and step.has("wait"):
			await get_tree().create_timer(step["wait"]).timeout
	BeeDuckTalk.loader = Callable()
	BeeDuckTalk.chance = Callable()
	print("BD|", JSON.stringify({ "kind": "play", "name": play["name"], "said": said, "values": run.values(), "trust": guard.trust, "gold": guard.gold, "flags": guard.flags, "log": guard.log, "seen": names.get("seen"), "choice_tags": choice_tags, "memory": BeeDuckTalk.memory.save(), "expression_problems": talk.expression_problems() }))
