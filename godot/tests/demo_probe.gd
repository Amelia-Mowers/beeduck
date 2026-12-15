extends Node
## Used by test/talk-godot.test.ts: plays the demo's talk scene from the local
## copy of the content with key presses, and prints each line reached.

var demo: Node


func _press(key: Key) -> void:
	var event := InputEventKey.new()
	event.keycode = key
	event.pressed = true
	demo._unhandled_input(event)
	await get_tree().process_frame


func _say(what: String) -> void:
	var line: Dictionary = demo.run.line
	print("BD|", JSON.stringify({ "kind": "demo", "what": what, "text": line.get("text", ""), "choices": line.get("choices", []).map(func(c: Dictionary) -> String: return c["text"]) }))


func _ready() -> void:
	demo = load("res://demo/main.tscn").instantiate()
	add_child(demo)
	await get_tree().process_frame
	_say("first")
	# Space writes the line out, then takes the choice that is marked: the first.
	await _press(KEY_SPACE)
	demo._tick_talk(0.0)
	var original := FileAccess.get_file_as_string("res://content/dialogue/intro.bdtalk")
	demo.dialogue.set_text(original.replace("closed.", "crawling with slimes."))
	var stable := true
	var animated := false
	for frame in 90:
		demo._tick_talk(1.0 / 60.0)
		animated = animated or demo.shown != demo.run.line["text"]
		stable = stable and demo.choice_labels[0].visible and demo.choice_labels[1].visible
	print("EDIT|", JSON.stringify([animated, stable, demo.shown]))
	demo.dialogue.set_text(original)
	await _press(KEY_SPACE)
	_say("asked")
	await _press(KEY_SPACE)
	await _press(KEY_SPACE)
	_say("back at the start, with the choice that asking opened")
	await _press(KEY_SPACE)
	await _press(KEY_DOWN)
	await _press(KEY_SPACE)
	_say("second choice")
	get_tree().quit()
