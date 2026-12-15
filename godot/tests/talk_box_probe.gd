extends Node
## Used by hand and by test/talk-godot.test.ts: puts the example box on screen with a short conversation.

func _say(what: String, more: Dictionary = {}) -> void:
	more.merge({ "kind": "box", "what": what })
	print("BD|", JSON.stringify(more))


func _ready() -> void:
	var talk := BeeDuckTalk.from_text("~ gate\nGuard: Halt. You have [b]{{purse.gold}}[/b] gold.\n- A friend.\n    Guard: Then pass, friend.\n- Leave. => END\n")
	var box: CanvasLayer = preload("res://addons/beeduck/talk_box.gd").new()
	add_child(box)
	box.letters_per_second = 0
	box.play(talk.start("", { "purse": { "gold": 12 } }))
	await get_tree().process_frame
	await get_tree().process_frame
	var shot: String = OS.get_environment("BOX_SHOT")
	if shot != "":
		get_viewport().get_texture().get_image().save_png(shot)
	_say("first", { "text": box._text.get_parsed_text(), "speaker": box._speaker.text, "buttons": box._choices.get_children().map(func(b: Node) -> String: return b.text) })
	(box._choices.get_child(0) as Button).pressed.emit()
	await get_tree().process_frame
	_say("second", { "text": box._text.get_parsed_text(), "buttons": box._choices.get_child_count() })
	var press := InputEventAction.new()
	press.action = "ui_accept"
	press.pressed = true
	Input.parse_input_event(press)
	await box.finished
	_say("finished")

	# Letter by letter: a wait holds the writing, marks are told as they are reached, and pressing on shows the rest.
	var reached: Array = []
	box.mark_reached.connect(func(mark: Dictionary) -> void: reached.append(mark["name"]))
	box.letters_per_second = 200
	box.play(BeeDuckTalk.from_text("One [wave]two[/wave].[#wait=0.3, #ping] Three [#late]four.\n- Go on.\n").start())
	await get_tree().create_timer(0.15).timeout
	_say("held", { "shown": box._text.visible_characters, "reached": reached.duplicate(), "writing": box._writing, "buttons": box._choices.visible })
	await get_tree().create_timer(0.3).timeout
	Input.parse_input_event(press)
	await get_tree().process_frame
	await get_tree().process_frame
	_say("whole", { "text": box._text.get_parsed_text(), "shown": box._text.visible_characters, "reached": reached, "writing": box._writing, "buttons": box._choices.visible, "on": box.run.line["text"] })

	# A property of the game's own drawn with a style, and one left as written; where the conversation is, to save.
	box.letters_per_second = 0
	box.styles["whisper"] = "[i][color=gray]"
	box.play(BeeDuckTalk.from_text("[whisper]psst[/whisper] [b]x[/b] [nope]y[/nope] \\[z]\n- Go.\n").start())
	await get_tree().process_frame
	_say("styled", { "text": box._text.get_parsed_text(), "place": box.save_place().keys(), "resumed": box.resume({}), "button": (box._choices.get_child(0) as Button).text })

	# A name for an object that has since been freed says so.
	var main := Node.new()
	BeeDuck.register_name("main", main)
	main.free()
	var gone: Array = []
	var run: BeeDuckTalkRun = BeeDuckTalk.from_text("Score: {{main.name}}.\n").start()
	run.problem.connect(func(message: String) -> void: gone.append(message))
	run.begin()
	BeeDuck.unregister_name("main")
	_say("freed", { "problem": gone })

	# Variables: kept with the place for a save file, put back from one (a value for a variable not
	# declared yet waits for it), and the Back button takes a line and its changes back.
	box.allow_back = true
	var shop: BeeDuckTalk = BeeDuckTalk.from_text("var gold = 10\nOne {{gold}}.\nset gold -= 3\nTwo {{gold}}.\n")
	box.play(shop.start())
	await get_tree().process_frame
	var back_at_first: bool = box._back.visible
	box.run.advance()
	await get_tree().process_frame
	var kept: Dictionary = box.save_place()
	var back_at_second: bool = box._back.visible
	box._back.pressed.emit()
	await get_tree().process_frame
	var after_back: String = box._text.get_parsed_text()
	BeeDuck.memory.restore({ "gold": 4.0, "later": true, "list": [1] })
	await get_tree().process_frame
	var later: BeeDuckTalk = BeeDuckTalk.from_text("var later = false\n")
	_say("memory", { "back": [back_at_first, back_at_second], "kept": kept["memory"], "after_back": after_back, "restored": box._text.get_parsed_text(), "whole": BeeDuck.memory.gold is int, "later": BeeDuck.memory.later, "all": BeeDuck.memory.save() })
	later = null
	get_tree().quit()
