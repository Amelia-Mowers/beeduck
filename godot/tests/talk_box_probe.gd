extends Node
## Used by hand and by test/talk-godot.test.ts: puts the example box on screen with a short conversation.

func _ready() -> void:
	var talk := BeeDuckTalk.from_text("~ gate\nGuard: Halt. You have {{purse.gold}} gold.\n- A friend.\n    Guard: Then pass, friend.\n- Leave. => END\n")
	var box: CanvasLayer = preload("res://addons/beeduck/talk_box.gd").new()
	add_child(box)
	box.finished.connect(func() -> void: print("BD|", JSON.stringify({ "kind": "box", "what": "finished" })); get_tree().quit())
	box.play(talk.start("", { "purse": { "gold": 12 } }))
	await get_tree().process_frame
	await get_tree().process_frame
	var shot: String = OS.get_environment("BOX_SHOT")
	if shot != "":
		get_viewport().get_texture().get_image().save_png(shot)
	print("BD|", JSON.stringify({ "kind": "box", "what": "first", "text": box._text.text, "speaker": box._speaker.text, "buttons": box._choices.get_children().map(func(b: Node) -> String: return b.text) }))
	(box._choices.get_child(0) as Button).pressed.emit()
	await get_tree().process_frame
	print("BD|", JSON.stringify({ "kind": "box", "what": "second", "text": box._text.text, "buttons": box._choices.get_child_count() }))
	var press := InputEventAction.new()
	press.action = "ui_accept"
	press.pressed = true
	Input.parse_input_event(press)
