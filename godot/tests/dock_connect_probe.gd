extends Node
## Used by test/godot.test.ts: presses Connect on the editor panel three times,
## without the editor, writing into BEEDUCK_DOCK_ROOT. The test plays the person
## in the browser: it sees each page address printed here and answers it.


func _say(step: String, data: Dictionary) -> void:
	data["kind"] = "connect"
	data["step"] = step
	print("BD|", JSON.stringify(data))


func _ready() -> void:
	var dock: Control = preload("res://addons/beeduck/dock.gd").new()
	dock.root = OS.get_environment("BEEDUCK_DOCK_ROOT")
	add_child(dock)
	dock.server_edit.text = OS.get_environment("DOCK_SERVER")
	dock.connect_poll_seconds = 0.1
	dock.open_page = func(url: String) -> void: _say("page", { "url": url, "code": dock._connect_code.text, "shown": dock._connect_code.visible, "note": dock._connect_note.text })
	_say("start", { "button": dock.connect_button.text, "note": dock._connect_note.text, "by hand": dock.token_edit.get_parent().visible })

	for round: String in ["chosen", "refused", "new"]:
		var message: String = await dock.connect_in_browser()
		_say(round, {
			"message": message, "button": dock.connect_button.text, "note": dock._connect_note.text, "field": dock.token_edit.text,
			"project": dock.project_edit.text, "code shown": dock._connect_code.visible,
			"config": FileAccess.get_file_as_string(dock.root.path_join("beeduck.json")),
			"token": FileAccess.get_file_as_string(dock.root.path_join(".beeduck-token")),
		})

	# Cancelled while waiting: nothing changes, and the button works again.
	dock.open_page = func(_url: String) -> void: dock.cancel_connect.call_deferred()
	dock.connect_in_browser()
	await get_tree().create_timer(0.6).timeout
	_say("cancelled", { "message": dock.status_label.text, "disabled": dock.connect_button.disabled, "code shown": dock._connect_code.visible })

	dock.server_edit.text = "http://content.example"
	_say("plain http", { "message": await dock.connect_in_browser() })
	get_tree().quit()
