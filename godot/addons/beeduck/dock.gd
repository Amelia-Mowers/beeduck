@tool
extends VBoxContainer
## The BeeDuck settings form in the Godot editor (shown on the BeeDuck page beside 2D, 3D and Script): where content comes from, which
## project, and the read token. It writes the same files the game and the
## command-line tool read:
##   beeduck.json     server and project (committed)
##   .beeduck-token   the read token (never committed; added to .gitignore)
## The saved token is never shown again; paste a new one to replace it.
##
## Connect is the usual way in: it opens a page in the browser where the person,
## signed in, chooses a project and approves; the form then fills itself in and
## saves. Pasting a token by hand is still there, for a build machine or a
## computer with no browser.

const CONFIG_FILE := "beeduck.json"
const TOKEN_FILE := ".beeduck-token"
const Credentials := preload("res://addons/beeduck/credentials.gd")
## Where projects live unless someone runs their own server.
const DEFAULT_SERVER := "https://beeduck.app"
const SOURCES := [
	["Automatic (cloud when a token is saved)", ""],
	["Local copy", "local"],
	["Cloud, live", "cloud"],
	["Snapshot", "snapshot"],
	["Cloud, each file at its last version that passed", "good"],
	["Cloud, last project version that passed", "good-project"],
]

## Folder the files are written to. Tests point this somewhere else.
var root: String = "res://"

var server_edit := LineEdit.new()
var project_edit := LineEdit.new()
var token_edit := LineEdit.new()
var source_option := OptionButton.new()
var snapshot_edit := LineEdit.new()
var status_label := Label.new()

var _token_note := Label.new()
var _snapshot_row: Control
var _forget := Button.new()
var _unsaved_note := Label.new()
var _forget_armed: bool = false
var _http := HTTPRequest.new()
var _testing: bool = false

## Seconds between asking the server whether the browser has answered. Tests shorten it.
var connect_poll_seconds: float = 2.0
## Opens the page where the person answers. Tests replace it; the address is always shown as well.
var open_page: Callable = func(url: String) -> void: OS.shell_open(url)
var connect_button := Button.new()
var _connect_note := Label.new()
var _connect_code := Label.new()
var _connect_cancel := Button.new()
var _by_hand := CheckButton.new()
var _hand_rows: Array[Control] = []
var _link_http := HTTPRequest.new()
var _connecting: bool = false
var _connect_run: int = 0


func _init() -> void:
	name = "BeeDuck"
	add_theme_constant_override("separation", 6)

	_connect_note.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	add_child(_connect_note)
	var connect_row := HBoxContainer.new()
	connect_button.pressed.connect(connect_in_browser)
	connect_row.add_child(connect_button)
	_connect_cancel.text = "Cancel"
	_connect_cancel.visible = false
	_connect_cancel.pressed.connect(cancel_connect)
	connect_row.add_child(_connect_cancel)
	add_child(connect_row)
	_connect_code.add_theme_font_size_override("font_size", 28)
	_connect_code.visible = false
	add_child(_connect_code)

	_by_hand.text = "Enter a token by hand"
	_by_hand.tooltip_text = "For a build machine, or a computer with no browser: paste a read token made in the project's Access panel."
	_by_hand.toggled.connect(func(_on: bool) -> void: _show_hand_rows())
	add_child(_by_hand)

	token_edit.secret = true
	token_edit.text_changed.connect(_token_typed)
	_hand_rows.append(_row("Read token", token_edit))
	_token_note.add_theme_font_size_override("font_size", 12)
	_token_note.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	_token_note.modulate.a = 0.7
	add_child(_token_note)
	_hand_rows.append(_token_note)


	project_edit.placeholder_text = "paste a token above"
	_hand_rows.append(_row("Project ID (filled in from the token)", project_edit))
	_show_hand_rows()


	for entry: Array in SOURCES:
		source_option.add_item(entry[0])
	source_option.item_selected.connect(func(_index: int) -> void: _show_snapshot_row())
	_row("Content source", source_option)
	snapshot_edit.placeholder_text = "snapshot name"
	_snapshot_row = _row("Snapshot", snapshot_edit)

	# Live scripts are the project's decision, not this panel's: say so where people look for a switch.
	var scripts_note := Label.new()
	scripts_note.text = "If the project marks its GDScript live, its scripts run live in debug builds: anyone who can edit the project can change code that runs here, as anyone who can push to your repository can. To turn that off on this computer, set BEEDUCK_SCRIPTS=off."
	scripts_note.add_theme_font_size_override("font_size", 12)
	scripts_note.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	scripts_note.modulate.a = 0.7
	add_child(scripts_note)

	server_edit.placeholder_text = DEFAULT_SERVER
	server_edit.tooltip_text = "Leave as it is to use beeduck.app. If you run your own BeeDuck server, enter its address."
	_row("Server (change only if you host your own)", server_edit)

	var buttons := HBoxContainer.new()
	var save_button := Button.new()
	save_button.text = "Save"
	save_button.pressed.connect(save)
	buttons.add_child(save_button)
	var test_button := Button.new()
	test_button.text = "Test connection"
	test_button.pressed.connect(test_connection)
	buttons.add_child(test_button)
	_forget.text = "Forget token"
	_forget.pressed.connect(_forget_pressed)
	buttons.add_child(_forget)
	add_child(buttons)

	_unsaved_note.text = "Not saved. The game uses these settings only after Save."
	_unsaved_note.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	_unsaved_note.modulate = Color(1.0, 0.8, 0.4)
	_unsaved_note.visible = false
	add_child(_unsaved_note)
	for field: LineEdit in [token_edit, project_edit, server_edit, snapshot_edit]:
		field.text_changed.connect(func(_text: String) -> void: _show_unsaved())
	source_option.item_selected.connect(func(_index: int) -> void: _show_unsaved())

	status_label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	add_child(status_label)

	_http.timeout = 8.0
	_http.max_redirects = 0
	add_child(_http)
	_link_http.timeout = 8.0
	_link_http.max_redirects = 0
	add_child(_link_http)


func _ready() -> void:
	load_form()


func _row(title: String, control: Control) -> Control:
	var box := VBoxContainer.new()
	box.add_theme_constant_override("separation", 2)
	var label := Label.new()
	label.text = title
	label.add_theme_font_size_override("font_size", 12)
	box.add_child(label)
	control.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	box.add_child(control)
	add_child(box)
	return box


# ---- reading and writing ---------------------------------------------------

func _path(file: String) -> String:
	return root.path_join(file)


func _config() -> Dictionary:
	if FileAccess.file_exists(_path(CONFIG_FILE)):
		var parsed: Variant = JSON.parse_string(FileAccess.get_file_as_string(_path(CONFIG_FILE)))
		if parsed is Dictionary:
			return parsed
	return {}


func _saved() -> Dictionary:
	if FileAccess.file_exists(_path(TOKEN_FILE)):
		return Credentials.parse(FileAccess.get_file_as_string(_path(TOKEN_FILE)))
	return { "token": "", "server": Credentials.DEFAULT_SERVER }


func _saved_token() -> String:
	return _saved()["token"]


## The server the token that would be used was approved for: the one in the
## form for a token just typed, the one named beside a token from the
## environment, the one recorded with a saved token.
func _approved_server() -> String:
	if token_edit.text.strip_edges() != "":
		return server_edit.text
	if OS.get_environment("BEEDUCK_TOKEN") != "":
		return OS.get_environment("BEEDUCK_SERVER") if OS.get_environment("BEEDUCK_SERVER") != "" else Credentials.DEFAULT_SERVER
	return _saved()["server"]


## The project a token belongs to, or "" when it is not a BeeDuck read token.
static func token_project(token: String) -> String:
	var parts: PackedStringArray = token.split("_")
	if parts.size() != 3 or parts[0] != "bd" or parts[1] == "" or parts[2] == "":
		return ""
	for part: String in [parts[1], parts[2]]:
		for character: String in part:
			if not ((character >= "0" and character <= "9") or (character >= "a" and character <= "z") or (character >= "A" and character <= "Z")):
				return ""
	return parts[1]


## Fill the form from the files on disk.
func load_form() -> void:
	var config: Dictionary = _config()
	server_edit.text = str(config.get("server", ""))
	if server_edit.text.strip_edges() == "":
		server_edit.text = DEFAULT_SERVER
	project_edit.text = str(config.get("project", ""))
	token_edit.text = ""
	var wanted: String = str(ProjectSettings.get_setting("beeduck/source", ""))
	var index: int = 0
	snapshot_edit.text = ""
	if wanted.begins_with("snapshot:"):
		index = 3
		snapshot_edit.text = wanted.trim_prefix("snapshot:")
	elif wanted == "local":
		index = 1
	elif wanted == "cloud":
		index = 2
	elif wanted == "good":
		index = 4
	elif wanted == "good-project":
		index = 5
	source_option.select(index)
	_show_snapshot_row()
	_show_token_state()
	_show_unsaved()
	_say("")


func _show_snapshot_row() -> void:
	_snapshot_row.visible = source_option.selected == 3


func _show_hand_rows() -> void:
	for row: Control in _hand_rows:
		row.visible = _by_hand.button_pressed


func _show_token_state() -> void:
	var saved: bool = _saved_token() != ""
	var project: String = str(_config().get("project", ""))
	if not _connecting:
		connect_button.text = "Connect to another project" if saved else "Connect"
		_connect_note.text = ("This game is connected to project %s." % project) if saved and project != "" \
			else "Connect this game to a BeeDuck project. A page opens in your browser, where you choose the project."
	token_edit.placeholder_text = "saved; paste a new one to replace it" if saved else "paste a read token from the Access panel"
	_forget.visible = saved
	_forget.text = "Forget token"
	_forget_armed = false
	var note: String = "Kept in %s, which is listed in .gitignore. Not stored in project.godot." % TOKEN_FILE
	if OS.get_environment("BEEDUCK_TOKEN") != "":
		note = "BEEDUCK_TOKEN is set in the environment and is used instead of the saved token."
	_token_note.text = note


func _token_typed(text: String) -> void:
	var project: String = token_project(text.strip_edges())
	if project != "" and project_edit.text.strip_edges() == "":
		project_edit.text = project


func _say(message: String, problem: bool = false) -> void:
	status_label.text = message
	status_label.modulate = Color(1.0, 0.55, 0.45) if problem else Color.WHITE


## Checks the form. Returns "" when it can be used, or what is wrong.
func _problem(need_token: bool) -> String:
	# An emptied address means the default one.
	if server_edit.text.strip_edges() == "":
		server_edit.text = DEFAULT_SERVER
	var server: String = server_edit.text.strip_edges()
	var project: String = project_edit.text.strip_edges()
	var typed: String = token_edit.text.strip_edges()
	if Credentials.origin(server) == "":
		return "The server address should look like https://beeduck.app: https://, a name, and nothing after it."
	if not Credentials.is_private(server):
		return "Use an https:// address. Plain http is only for a server on this computer (127.0.0.1 or localhost), because the token would be sent unencrypted."
	if typed != "":
		var owner_project: String = token_project(typed)
		if owner_project == "":
			return "That does not look like a BeeDuck read token (bd_…)."
		if project != "" and project != owner_project:
			return "That token belongs to project %s, not %s." % [owner_project, project]
	if source_option.selected == 3 and snapshot_edit.text.strip_edges() == "":
		return "Give the snapshot a name, or pick another content source."
	if need_token:
		if server == "":
			return "Enter the server address."
		if project == "":
			return "Enter the project ID, or paste a token to fill it in."
		if _token_to_use() == "":
			return "Paste a read token first."
		# Testing sends the token: only to the server it was approved for.
		var refusal: String = Credentials.refusal(server, _approved_server())
		if refusal != "":
			return "%s Choose Save first if you trust this server, or paste the token again." % refusal
	return ""


func _token_to_use() -> String:
	var typed: String = token_edit.text.strip_edges()
	if typed != "":
		return typed
	if OS.get_environment("BEEDUCK_TOKEN") != "":
		return OS.get_environment("BEEDUCK_TOKEN").strip_edges()
	return _saved_token()


## True when the form differs from what is on disk, which is what the game reads.
func _unsaved() -> bool:
	var config: Dictionary = _config()
	var saved_server: String = str(config.get("server", ""))
	if saved_server == "":
		saved_server = DEFAULT_SERVER
	return token_edit.text.strip_edges() != "" \
		or server_edit.text.strip_edges().trim_suffix("/") != saved_server \
		or project_edit.text.strip_edges() != str(config.get("project", "")) \
		or _source_value() != str(ProjectSettings.get_setting("beeduck/source", ""))


## Keep the reminder beside the Save button in step with the form.
func _show_unsaved() -> void:
	var changed: String = _server_changed_note()
	_unsaved_note.text = changed if changed != "" else "Not saved. The game uses these settings only after Save."
	_unsaved_note.visible = _unsaved() or changed != ""


func _source_value() -> String:
	if source_option.selected == 3:
		return "snapshot:" + snapshot_edit.text.strip_edges()
	return SOURCES[source_option.selected][1]


## What to say when the saved token was approved for another server than the one in the form.
func _server_changed_note() -> String:
	if token_edit.text.strip_edges() != "" or _saved_token() == "" or OS.get_environment("BEEDUCK_TOKEN") != "":
		return ""
	var approved: String = Credentials.origin(_saved()["server"])
	var shown: String = Credentials.origin(server_edit.text)
	if shown == "" or shown == approved:
		return ""
	return "The saved token was approved for %s. Saving sends it to %s from now on: save only if you trust that server." % [approved, shown]


## Write the form to disk. Returns "" on success or what went wrong.
func save() -> String:
	var problem: String = _problem(false)
	if problem == "":
		problem = _write()
	if problem != "":
		_say(problem, true)
		return problem
	token_edit.text = ""
	_show_token_state()
	_show_unsaved()
	_say("Saved. The game uses these settings the next time it starts.")
	return ""


func _write() -> String:
	var config: Dictionary = _config()
	config["server"] = server_edit.text.strip_edges().trim_suffix("/")
	config["project"] = project_edit.text.strip_edges()
	if not config.has("dir"):
		config["dir"] = "content"
	if not _write_file(CONFIG_FILE, JSON.stringify(config, "  ", false) + "\n"):
		return "Could not write %s." % _path(CONFIG_FILE)

	var typed: String = token_edit.text.strip_edges()
	if typed != "":
		# The ignore entry goes in first, so the token never sits unignored.
		var ignore: String = FileAccess.get_file_as_string(_path(".gitignore")) if FileAccess.file_exists(_path(".gitignore")) else ""
		if not Array(ignore.split("\n")).has(TOKEN_FILE):
			if ignore != "" and not ignore.ends_with("\n"):
				ignore += "\n"
			if not _write_file(".gitignore", ignore + TOKEN_FILE + "\n"):
				return "Could not add %s to .gitignore, so the token was not saved." % TOKEN_FILE
	# Saving here is this computer's owner approving the server for the token.
	var token: String = typed if typed != "" else _saved_token()
	if token != "":
		if not _write_file(TOKEN_FILE, Credentials.compose(token, config["server"])):
			return "Could not write %s." % _path(TOKEN_FILE)
		FileAccess.set_unix_permissions(_path(TOKEN_FILE), FileAccess.UNIX_READ_OWNER | FileAccess.UNIX_WRITE_OWNER)

	ProjectSettings.set_setting("beeduck/source", _source_value())
	if Engine.is_editor_hint() and ProjectSettings.save() != OK:
		return "Could not save the content source to project.godot."
	return ""


func _write_file(file: String, text: String) -> bool:
	var handle: FileAccess = FileAccess.open(_path(file), FileAccess.WRITE)
	if handle == null:
		return false
	handle.store_string(text)
	handle.close()
	return true


func _forget_pressed() -> void:
	if not _forget_armed:
		_forget_armed = true
		_forget.text = "Click again to forget"
		return
	forget_token()


## Delete the saved token from this machine. The token itself stays valid on
## the server until it is revoked in the Access panel.
func forget_token() -> void:
	if FileAccess.file_exists(_path(TOKEN_FILE)):
		DirAccess.remove_absolute(ProjectSettings.globalize_path(_path(TOKEN_FILE)))
	_show_token_state()
	_say("Token removed from this machine. Revoke it in the Access panel if it should stop working.")


# ---- connecting through the browser -----------------------------------------

func _post(url: String, body: Dictionary) -> Array:
	if _link_http.request(url, ["Content-Type: application/json"], HTTPClient.METHOD_POST, JSON.stringify(body)) != OK:
		return [HTTPRequest.RESULT_CANT_CONNECT, 0, null]
	var result: Array = await _link_http.request_completed
	return [result[0], result[1], JSON.parse_string((result[3] as PackedByteArray).get_string_from_utf8())]


func _connect_done(message: String, problem: bool) -> String:
	_connecting = false
	_connect_code.visible = false
	_connect_cancel.visible = false
	connect_button.disabled = false
	_show_token_state()
	_say(message, problem)
	return message


## Stop waiting for the browser. Nothing was saved, and the code can no longer be used from here.
func cancel_connect() -> void:
	if not _connecting:
		return
	_connect_run += 1
	_link_http.cancel_request()
	_connect_done("Cancelled. Nothing was changed.", false)


## Connect without copying anything: show a code, open the page where the person,
## signed in, sees the same code, chooses a project and approves, then collect
## the project and a read token of theirs and save both. Returns the message shown.
func connect_in_browser() -> String:
	if _connecting:
		return ""
	if server_edit.text.strip_edges() == "":
		server_edit.text = DEFAULT_SERVER
	var server: String = server_edit.text.strip_edges().trim_suffix("/")
	if Credentials.origin(server) == "":
		return _connect_done("The server address should look like https://beeduck.app: https://, a name, and nothing after it.", true)
	if not Credentials.is_private(server):
		return _connect_done("Use an https:// address. Plain http is only for a server on this computer (127.0.0.1 or localhost), because the token would be sent unencrypted.", true)
	_connecting = true
	_connect_run += 1
	var run: int = _connect_run
	connect_button.disabled = true
	_connect_cancel.visible = true
	_say("Connecting…")

	var started: Array = await _post(server + "/api/connect-start", {})
	if run != _connect_run:
		return ""
	if started[0] != HTTPRequest.RESULT_SUCCESS:
		return _connect_done("Could not reach %s." % server, true)
	var start: Variant = started[2]
	if started[1] == 404:
		return _connect_done("%s is too old to connect this way. Turn on \"Enter a token by hand\" and paste a read token from the project's Access panel." % server, true)
	if started[1] != 201 or not (start is Dictionary) or not (start.get("code") is String) or not (start.get("secret") is String) or (start["code"] as String).length() != 8:
		return _connect_done(str(start["error"]) if start is Dictionary and start.has("error") else "The server answered %d. Check the address." % started[1], true)
	var code: String = start["code"]
	var page: String = "%s/app#/link/%s" % [server, code]
	_connect_code.text = "%s-%s" % [code.substr(0, 4), code.substr(4)]
	_connect_code.visible = true
	_connect_note.text = "A page has opened in your browser. Check that it shows this code, choose your project there, and approve. If no page opened, go to %s" % page
	_say("Waiting for your answer in the browser…")
	open_page.call(page)

	var deadline: int = Time.get_ticks_msec() + int(float(start.get("expiresIn", 600)) * 1000.0)
	while Time.get_ticks_msec() < deadline:
		await get_tree().create_timer(connect_poll_seconds).timeout
		if run != _connect_run or not is_inside_tree():
			return ""
		var claimed: Array = await _post(server + "/api/connect-claim", { "code": code, "secret": start["secret"] })
		if run != _connect_run:
			return ""
		var answer: Variant = claimed[2]
		if claimed[0] != HTTPRequest.RESULT_SUCCESS or claimed[1] == 202 or claimed[1] == 429:
			continue
		if claimed[1] == 403:
			return _connect_done("The request was refused in the browser. Nothing was changed.", true)
		if claimed[1] == 410:
			break
		if claimed[1] != 200 or not (answer is Dictionary) or not (answer.get("token") is String) or not (answer.get("project") is Dictionary):
			return _connect_done("The server answered %d while waiting." % claimed[1], true)
		var token: String = answer["token"]
		var project: String = str(answer["project"].get("id", ""))
		if token_project(token) == "" or token_project(token) != project:
			return _connect_done("The server sent a token this addon does not understand. Nothing was saved.", true)
		# Choosing Connect and approving in the browser is this computer's owner approving the server for the token.
		project_edit.text = project
		token_edit.text = token
		var problem: String = save()
		if problem != "":
			token_edit.text = ""
			return _connect_done(problem, true)
		return _connect_done("Connected to %s. The game reads it the next time it starts." % str(answer["project"].get("name", project)), false)
	return _connect_done("Nobody answered in time. Choose Connect again when you are ready.", true)


## Ask the server for the project's file list with the values in the form,
## saved or not. Returns the message shown.
func test_connection() -> String:
	if _testing:
		return ""
	var problem: String = _problem(true)
	if problem != "":
		_say(problem, true)
		return problem
	var query: String = ""
	if source_option.selected == 3:
		query = "?snapshot=" + snapshot_edit.text.strip_edges().uri_encode()
	var server: String = server_edit.text.strip_edges().trim_suffix("/")
	var url: String = "%s/raw/%s/manifest%s" % [server, project_edit.text.strip_edges().uri_encode(), query]
	_testing = true
	_say("Connecting…")
	var message: String = ""
	var failed: bool = true
	if _http.request(url, ["Authorization: Bearer " + _token_to_use()]) != OK:
		message = "Could not start a request to %s." % server
	else:
		var result: Array = await _http.request_completed
		var body: Variant = JSON.parse_string((result[3] as PackedByteArray).get_string_from_utf8())
		if result[0] != HTTPRequest.RESULT_SUCCESS:
			message = "Could not reach %s." % server
		elif result[1] == 200 and body is Dictionary and body.get("files") is Array:
			failed = false
			message = "Connected. Version %d, %d file(s)." % [int(body.get("version", 0)), (body["files"] as Array).size()]
			if source_option.selected == 3:
				message = "Connected. Snapshot \"%s\" has %d file(s)." % [snapshot_edit.text.strip_edges(), (body["files"] as Array).size()]
		elif result[1] == 401 or result[1] == 403:
			message = "The server refused the token. It may be revoked or for another project."
		elif body is Dictionary and body.has("error"):
			message = "The server answered %d: %s" % [result[1], str(body["error"])]
		else:
			message = "The server answered %d. Check the address." % result[1]
	_testing = false
	if not failed:
		if _unsaved():
			message += " Not saved yet: choose Save, or the game will not use these settings."
	_say(message, failed)
	return message
