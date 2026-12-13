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

	dock.server_edit.text = "https://example.invalid"
	dock.server_edit.text_changed.emit(dock.server_edit.text)
	_say("edited", { "note": dock._unsaved_note.visible })
	dock.load_form()

	dock.forget_token()
	_say("forgotten", { "message": await dock.test_connection() })
	get_tree().quit()
