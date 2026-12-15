extends Node
## Used by test/godot.test.ts: prints one JSON line per event so the test can
## follow what the game sees.

var enemies: BeeDuckData = BeeDuck.open("data/enemies.json")
var items: BeeDuckData = BeeDuck.open("data/items.csv")
## Taken once and never re-read: must keep showing current values.
var slime: Dictionary = enemies.slime
var enemies_changed: int = 0
## The first object made from a project script, kept to see it take new code.
var first_made: Object = null


func _ready() -> void:
	BeeDuck.file_changed.connect(_report)
	# A rule only the game knows: content that breaks it is held back like content that does not parse.
	BeeDuck.add_check("data/enemies.json", func(data: Variant) -> Array:
		if data is Dictionary and data.has("slime") and data["slime"].get("health", 1) <= 0:
			return [{ "message": "A slime needs health above zero", "find": "\"health\"" }]
		return [])
	BeeDuck.status_changed.connect(_status)
	enemies.changed.connect(func() -> void: enemies_changed += 1)
	_status()
	for path: String in ["data/enemies.json", "data/items.csv", "dialogue/intro.txt"]:
		_report(path)
	if OS.get_environment("PROBE_LOCALE") != "":
		TranslationServer.set_locale(OS.get_environment("PROBE_LOCALE"))
	if OS.get_environment("PROBE_TALK") != "":
		_converse(OS.get_environment("PROBE_TALK"))
	if OS.get_environment("PROBE_SCRIPT") != "":
		_report(OS.get_environment("PROBE_SCRIPT"))


## A conversation left on its first line, to see what edits to the file do to it.
var talk_run: BeeDuckTalkRun

func _converse(path: String) -> void:
	BeeDuck.register_name("purse", { "gold": 12 })
	var talk: BeeDuckTalk = BeeDuck.open_dialogue(path)
	talk_run = talk.start()
	var tell := func(what: String, line: Dictionary) -> void:
		_say("talk", { "what": what, "key": line.get("key"), "speaker": line.get("speaker"), "text": line.get("text"), "choices": line.get("choices", []).map(func(c: Dictionary) -> String: return c["text"]), "position": talk_run.position, "error": BeeDuck.errors.get(path, "") })
	talk_run.line_shown.connect(func(line: Dictionary) -> void: tell.call("shown", line))
	talk_run.line_changed.connect(func(line: Dictionary) -> void: tell.call("changed", line))
	talk_run.ended.connect(func(reason: String) -> void: _say("talk", { "what": "ended", "reason": reason }))
	talk_run.begin()
	if OS.get_environment("PROBE_SHOW") != "":
		BeeDuck.editor_opened.connect(func(url: String) -> void: _say("editor", { "url": url }))
		BeeDuck.show_in_editor()
	BeeDuck.jump_requested.connect(func(jumped: String, key: String) -> void: _say("talk", { "what": "jump", "path": jumped, "key": key }))


func _say(kind: String, data: Dictionary) -> void:
	data["kind"] = kind
	print("BD|", JSON.stringify(data))


func _status() -> void:
	_say("status", {
		"source": BeeDuck.source, "version": BeeDuck.version, "stale": BeeDuck.stale,
		"errors": BeeDuck.errors, "describe": BeeDuck.describe(),
	})


func _report(path: String) -> void:
	if path == "data/enemies.json":
		var typed: BeeDuckData = enemies
		_say("enemies", {
			"health": typed.slime.health,            # property syntax through the relay
			"held_reference": slime.health,          # a Dictionary taken before the change
			"same_object": BeeDuck.open(path) == enemies,
			"has_bat": enemies.has("bat"),
			"changed_signals": enemies_changed,
			"error": BeeDuck.errors.get(path, ""),
		})
	elif path == "data/items.csv":
		_say("items", {
			"ids": items.data.keys(),
			"sword_damage": items.sword.damage if items.has("sword") else null,
			"maul": items.maul if items.has("maul") else null,
		})
	elif path.ends_with(".enemy"):
		# A custom file type: JSON underneath, whatever the file is called.
		var boss: BeeDuckData = BeeDuck.open(path)
		_say("boss", { "exists": BeeDuck.has_file(path), "health": boss.health if BeeDuck.has_file(path) and boss.data != null else null })
	elif path.ends_with(".gd"):
		# A script of the project: what an object made from it answers, and whether an older object got the new code.
		var script: GDScript = BeeDuck.load_script(path) if BeeDuck.has_file(path) else null
		if script != null and first_made == null:
			first_made = script.new()
			first_made.set("kept", 7)
		_say("script", {
			"path": path, "live": BeeDuck.scripts_are_live(), "loaded": script != null,
			"answer": script.new().call("answer") if script != null else null,
			"older_object": first_made.call("answer") if first_made != null else null,
			"older_kept": first_made.get("kept") if first_made != null else null,
			"error": BeeDuck.errors.get(path, ""),
		})
	else:
		_say("file", { "path": path, "exists": BeeDuck.has_file(path), "text": BeeDuck.get_text(path) if BeeDuck.has_file(path) else "" })
