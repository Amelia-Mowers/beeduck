extends Node
## Used by test/godot.test.ts: drives the editor panel's form without the
## editor, writing into BEEDUCK_DOCK_ROOT, and prints what happened.


func _say(step: String, data: Dictionary) -> void:
	data["kind"] = "dock"
	data["step"] = step
	print("BD|", JSON.stringify(data))


func _ready() -> void:
	var dock: Control = preload("res://addons/beeduck/dock.gd").new()
	dock.root = OS.get_environment("BEEDUCK_DOCK_ROOT")
	add_child(dock)
	var server: String = OS.get_environment("DOCK_SERVER")
	var token: String = OS.get_environment("DOCK_TOKEN")

	dock.server_edit.text = server
	_say("no token", { "message": await dock.test_connection() })

	dock.token_edit.text = "not-a-token"
	_say("bad shape", { "message": dock.save() })

	dock.token_edit.text = "bd_0000_ffff"
	dock.project_edit.text = "0000"
	_say("refused", { "message": await dock.test_connection() })

	dock.project_edit.text = ""
	dock.token_edit.text = token
	dock.token_edit.text_changed.emit(token)
	_say("filled", { "project": dock.project_edit.text })
	_say("unsaved", { "message": await dock.test_connection(), "note": dock._unsaved_note.visible })
	dock.source_option.select(2)
	_say("saved", { "message": dock.save(), "field": dock.token_edit.text, "source": ProjectSettings.get_setting("beeduck/source"), "note": dock._unsaved_note.visible })

	dock.load_form()
	_say("reloaded", { "server": dock.server_edit.text, "project": dock.project_edit.text, "field": dock.token_edit.text, "message": await dock.test_connection() })

	_say("token file", { "text": FileAccess.get_file_as_string(dock.root.path_join(".beeduck-token")) })

	# The committed settings now name another server, as a pulled commit could make them.
	var good: String = FileAccess.get_file_as_string(dock.root.path_join("beeduck.json"))
	var other: String = OS.get_environment("DOCK_OTHER")
	var changed := FileAccess.open(dock.root.path_join("beeduck.json"), FileAccess.WRITE)
	changed.store_string(JSON.stringify({ "server": other, "project": dock.project_edit.text, "dir": "data", "live": ["json"] }))
	changed.close()
	dock.load_form()
	_say("moved", { "message": await dock.test_connection(), "note": dock._unsaved_note.visible, "warning": dock._unsaved_note.text })
	dock.server_edit.text = "http://content.example"
	_say("plain http", { "message": dock.save() })
	dock.server_edit.text = "https://user:secret@content.example"
	_say("not an address", { "message": dock.save() })
	var restored := FileAccess.open(dock.root.path_join("beeduck.json"), FileAccess.WRITE)
	restored.store_string(good)
	restored.close()
	dock.load_form()
	_say("moved back", { "message": await dock.test_connection(), "note": dock._unsaved_note.visible })

	dock.server_edit.text = "https://example.invalid"
	dock.server_edit.text_changed.emit(dock.server_edit.text)
	_say("edited", { "note": dock._unsaved_note.visible })
	dock.load_form()

	# Scripts: off until this computer's owner turns them on, and the choice is kept with the token.
	_say("scripts off", { "checked": dock.scripts_check.button_pressed, "note": dock._unsaved_note.visible })
	dock.scripts_check.button_pressed = true
	_say("scripts ticked", { "note": dock._unsaved_note.visible })
	_say("scripts saved", { "message": dock.save(), "text": FileAccess.get_file_as_string(dock.root.path_join(".beeduck-token")) })
	dock.load_form()
	_say("scripts reloaded", { "checked": dock.scripts_check.button_pressed, "note": dock._unsaved_note.visible })
	dock.scripts_check.button_pressed = false
	_say("scripts cleared", { "message": dock.save(), "text": FileAccess.get_file_as_string(dock.root.path_join(".beeduck-token")) })

	dock.forget_token()
	dock.scripts_check.button_pressed = true
	_say("scripts without a token", { "message": dock.save() })
	dock.scripts_check.button_pressed = false
	_say("forgotten", { "message": await dock.test_connection() })
	get_tree().quit()
