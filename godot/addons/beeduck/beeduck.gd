extends Node
## The BeeDuck autoload: one place the game asks for content.
##
## Content comes from one of three sources:
##   local     the committed copy in res://<dir>/ (what "beeduck pull" wrote)
##   cloud     the project's current version, polled for changes
##   good      the project's current version, but each file at the last
##             version of it that passed a check (good-project: the last
##             project version that passed as a whole)
##   snapshot  a named snapshot, fetched once
##
## Exported builds always use local. In cloud and snapshot mode the last
## version fetched is cached on disk; if the server cannot be reached the game
## keeps that version and marks it stale. It never falls back to the local copy
## once a remote version has been fetched, so content does not flip as the
## connection comes and goes.
##
## Settings live in res://beeduck.json (shared with the command-line tool) and
## the token in res://.beeduck-token or the BEEDUCK_TOKEN environment variable.
## The source is picked by, in order: --beeduck-source=<value> after "--" on
## the command line, the BEEDUCK_SOURCE environment variable, the
## beeduck/source project setting, and otherwise cloud when a token is present.

## A file's content changed (or the file appeared or went away).
signal file_changed(path: String)
## Source, version, staleness or errors changed.
signal status_changed
## Someone asked, from the editor, for their game to go to a line of a dialogue
## file. Conversations in progress from that file have already gone there;
## connect to this to start one when none is running:
## [codeblock]
## BeeDuck.jump_requested.connect(func(path: String, key: String) -> void:
##     if not box.visible:
##         box.play(BeeDuck.open_dialogue(path).start_at(key, names)))
## [/codeblock]
## Only a game reading with a person's own token hears that person's requests.
signal jump_requested(path: String, key: String)

const CONFIG_PATH := "res://beeduck.json"
const TOKEN_PATH := "res://.beeduck-token"
## Where projects live unless beeduck.json or BEEDUCK_SERVER names another server.
const DEFAULT_SERVER := "https://beeduck.app"
const Credentials := preload("res://addons/beeduck/credentials.gd")
const Schema := preload("res://addons/beeduck/schema.gd")
## How long the game may wait at startup for the project before carrying on without it.
const FIRST_LOAD_MSEC := 4000
const LOCK_PATH := "res://beeduck.lock"
const PLUGIN_VERSION := "0.5.0"  # the same as plugin.cfg; a test holds them together
## What a file is comes from the project's file types: the server says, for
## each file, how its contents are stored ("json", "csv" or "") and whether it
## may update live. These lists are only the fallback for a file nothing has
## described: a local copy that was never pulled, or an older server.
const DEFAULT_LIVE: Array = ["json", "csv", "txt", "md", "yaml", "yml", "toml", "bdtalk"]
const DEFAULT_FORMATS: Dictionary = { "json": "json", "csv": "csv", "bdtalk": "talk" }
## Engine files are never taken live, whatever the server says about them.
const NEVER_LIVE: Array = ["cs", "gdshader", "gdshaderinc", "tscn", "scn", "tres", "res", "gdextension"]

## "local", "cloud" or "snapshot".
var source: String = "local"
## The snapshot name when source is "snapshot".
var snapshot: String = ""
## With the cloud source: "" takes the newest version, checks it, and tells
## the server how it went, so the editor can show it. "file" takes each file at
## the last version of it that passed a check; "project" takes the last project
## version that passed as a whole. The last two never run unchecked content.
var good: String = ""
## The project version in use. 0 while the local copy is in use.
var version: int = 0
## True when the remote content in use has not been confirmed with the server.
var stale: bool = false
## Why the last sync failed, or "".
var last_error: String = ""
## Files whose newest content did not validate: path -> message. The game keeps
## the last good version of each.
var errors: Dictionary = {}

var _server: String = ""
var _project: String = ""
var _dir: String = "content"
var _token: String = ""
var _live_override: Variant = null  # "live" in beeduck.json: extensions, replacing what the server says
var _meta: Dictionary = {}        # path -> { format, live } for the remote version in use
var _local_meta: Dictionary = {}  # the same for the local copy, from beeduck.lock
var _cache_dir: String = ""
var _files: Dictionary = {}      # path -> text of the remote version in use
var _hashes: Dictionary = {}     # path -> sha256 of that text
var _remote_ready: bool = false  # a remote version is in use
var _data: Dictionary = {}       # path -> last good parsed value, updated in place
var _relays: Dictionary = {}     # path -> BeeDuckData
var _talks: Dictionary = {}      # path -> BeeDuckTalk
var _jump_seen: int = 0          # the last jump request taken, so it is taken once
var _ask_seen: int = 0           # the last other request from the editor taken: go back a line, set a variable
var _talk_data: Dictionary = {}  # data file -> the copy dialogue reads, made when first asked for
var _declared: bool = false      # whether every dialogue file's variables have been read
var _last_run: WeakRef           # the conversation that last showed a line, for the editor's Back
var _place: Array = []           # [path, key] of the conversation line last told to the editor
var _place_told: Array = []      # what the server was last sent
var _translations: Dictionary = {}  # path of a translation table -> the Translations made from it
var _show_count: int = 0          # how many times the editor was asked to show the line the game is on
var _show_opened: int = 0
var _walk_said: String = ""      # why the last walk the editor asked for did not arrive, if it did not
var _place_busy: bool = false
var _place_timer: Timer          # says it again now and then, so the editor knows the game is still there
var _checks: Dictionary = {}     # path -> Array of Callable: the game's own rules
var _http: HTTPRequest
var _timer: Timer
var _busy: bool = false
var _waiter: HTTPRequest          # holds one request open until the server has a newer version
var _waiting: bool = false
var _poll_seconds: float = 3.0    # how often to ask when the server cannot tell us
## How often to ask anyway while the server is telling us of changes: a net under a lost answer.
const SAFETY_POLL_SECONDS := 30.0
var _token_refusal: String = ""   # why the saved token was not used, when the server is not the one it was approved for
var _setup_problem: String = ""   # why the game is on the local copy when it was not asked to be
var _said: Dictionary = {}        # problems already reported, so one mistake is one error and not one a frame
var _first: HTTPClient = null     # set only while the first load is running
var _first_deadline: int = 0
var _first_tried: bool = false
var _report_owed: Array = []      # files of the first load, reported once the game is running
var _scripts_trusted: bool = false  # a debug build with a token, on a computer that has not turned live scripts off
var _scripts: Dictionary = {}     # path -> GDScript handed to the game, swapped in place when the file changes
var _script_log: Logger = null    # hears the compiler while a project script is compiled
var _script_problems: Dictionary = {}  # path -> diagnostics of the newest text, when it did not compile
var _git: Dictionary = {}         # { commit, dirty } of the game's own repository, for reports
var _git_thread: Thread = null    # set while git is being asked


## Settings and the disk cache are read here, not in _ready(): scenes are
## instantiated before any _ready() runs, and their member initializers may
## already ask for content.
func _init() -> void:
	_load_config()
	_choose_source()
	if source != "local":
		_load_cache()


func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS
	# A dialogue file that imports another gets it from here.
	BeeDuckTalk.loader = _dialogue_to_import
	_load_before_first_frame()
	if source == "local":
		status_changed.emit()
		return
	_http = HTTPRequest.new()
	_http.timeout = 10.0
	# The token is for one server: never carry it along to wherever a redirect points.
	_http.max_redirects = 0
	add_child(_http)
	_timer = Timer.new()
	_poll_seconds = maxf(0.2, float(_setting("BEEDUCK_POLL_SECONDS", "beeduck/poll_seconds", 3.0)))
	_timer.wait_time = _poll_seconds
	_waiter = HTTPRequest.new()
	_waiter.timeout = 40.0  # longer than the server holds a waiting reader
	_waiter.max_redirects = 0
	add_child(_waiter)
	_timer.timeout.connect(_poll)
	add_child(_timer)
	_timer.start()
	status_changed.emit()
	_ask_git()
	if not _report_owed.is_empty():
		_report(version, _report_owed)
		_report_owed = []
	_poll()


# ---- reading content -------------------------------------------------------

## True if the file exists in the content in use.
func has_file(path: String) -> bool:
	if _uses_remote(path):
		return _files.has(path)
	return FileAccess.file_exists(_local_path(path))


## A file's text, or "" (with an error in debug builds) if it does not exist.
func get_text(path: String) -> String:
	if _uses_remote(path):
		if _files.has(path):
			return _files[path]
	elif FileAccess.file_exists(_local_path(path)):
		return FileAccess.get_file_as_string(_local_path(path))
	complain(explain(path))
	return ""


## True if this computer lets this project's scripts run in the game: see
## [method load_script].
func scripts_are_live() -> bool:
	return _scripts_trusted


## A GDScript file of the project, ready to use:
## [code]BeeDuck.load_script("scripts/abilities.gd").new()[/code].
##
## Where the project marks the script's type live (debug builds only, and
## not where BEEDUCK_SCRIPTS=off or beeduck/live_scripts is false), the
## script is the cloud's text, and when someone edits it
## the same script object takes the new code while the game runs: objects
## made from it keep their values and get the new functions. Text that does
## not compile is never swapped in; the last version that compiled stays.
## Everywhere else this is the committed copy, loaded as Godot loads any script.
##
## A live script can use anything in the game, but reaches another live
## script only through this method, not through preload() or its class_name.
func load_script(path: String) -> GDScript:
	if not _uses_remote(path) or path.get_extension() != "gd":
		if FileAccess.file_exists(_local_path(path)):
			return load(_local_path(path)) as GDScript
		complain(explain(path))
		return null
	if _scripts.has(path):
		return _scripts[path]
	if not _files.has(path):
		complain(explain(path))
		return null
	var compiled: Dictionary = _compile(_files[path])
	_script_problems[path] = compiled["diagnostics"]
	if compiled["script"] == null:
		_set_error(path, _first_problem(compiled["diagnostics"]))
		# Nothing from the cloud has compiled yet: the committed copy is the last version known to work.
		return load(_local_path(path)) as GDScript if FileAccess.file_exists(_local_path(path)) else null
	_scripts[path] = compiled["script"]
	return compiled["script"]


## Compile script text without touching any script in use. Returns
## { script, diagnostics }: the script is null when the text does not compile.
func _compile(text: String) -> Dictionary:
	if _script_log == null:
		_script_log = preload("res://addons/beeduck/script_log.gd").new()
	OS.add_logger(_script_log)
	_script_log.take()
	var script := GDScript.new()
	script.source_code = text
	var failed: bool = script.reload() != OK or not script.can_instantiate()
	OS.remove_logger(_script_log)
	var diagnostics: Array = []
	for problem: Dictionary in _script_log.take():
		diagnostics.append(_diagnostic(problem["line"], 0, 0, problem["message"]))
	if failed and diagnostics.is_empty():
		diagnostics.append(_diagnostic(0, 0, 0, "The script does not compile"))
	return { "script": null if failed else script, "diagnostics": diagnostics if failed else [] }


static func _first_problem(diagnostics: Array) -> String:
	if diagnostics.is_empty():
		return ""
	return "line %d: %s" % [int(diagnostics[0]["range"]["start"]["line"]) + 1, diagnostics[0]["message"]]


## A project script changed: check that the new text compiles, and only then
## give it to the script object the game holds.
func _refresh_script(path: String) -> void:
	if not _files.has(path) or not _uses_remote(path):
		_script_problems.erase(path)
		_set_error(path, "")
		return
	var compiled: Dictionary = _compile(_files[path])
	_script_problems[path] = compiled["diagnostics"]
	_set_error(path, _first_problem(compiled["diagnostics"]))
	if compiled["script"] == null or not _scripts.has(path):
		return
	var held: GDScript = _scripts[path]
	held.source_code = _files[path]
	held.reload(true)  # keep the values of objects already made from it


## A data file (JSON or CSV) as an object whose contents read as properties:
## [code]BeeDuck.open("data/enemies.json").slime.health[/code]. The same object
## is returned for the same path, and it emits [signal Resource.changed] when
## the file changes. See [BeeDuckData].
func open(path: String) -> BeeDuckData:
	if not _relays.has(path):
		var relay := BeeDuckData.new()
		relay.path = path
		_relays[path] = relay
	return _relays[path]


## The parsed contents of a data file: a Dictionary or an Array. JSON objects
## and arrays map directly. A CSV file becomes a Dictionary of rows keyed by the
## first column, each row a Dictionary of column name -> value.
##
## The containers are updated in place when the file changes, so a reference
## taken once keeps showing current values. If the newest text does not parse,
## the last good value stays and the problem is recorded in [member errors].
## Add a rule of the game's own for a data file: something only the game can
## know, such as "every line's next must name a line that exists".
##
## [param check] is called with the file's parsed contents each time they
## change, and returns an Array of problems, empty when all is well. A problem
## is a Dictionary: [code]{ "message": "...", "find": "text to mark" }[/code].
## [code]find[/code] is optional: the first place that text appears in the file
## is where the editor shows the message. [code]"line"[/code] (counted from 0)
## may be given instead.
##
## Content that breaks a rule is treated like content that does not parse: the
## game keeps the last good version, [member errors] says why, and the editor
## shows the message on the line.
func add_check(path: String, check: Callable) -> void:
	if not _checks.has(path):
		_checks[path] = []
	_checks[path].append(check)
	if _data.has(path) or errors.has(path):
		_refresh_data(path)
	if _remote_ready and _files.has(path):
		_report(version, [path])


func _dialogue_to_import(path: String) -> BeeDuckTalk:
	return open_dialogue(path) if has_file(path) else null


## A dialogue file written in BeeDuck Talk, as an object that stays current:
## see [BeeDuckTalk]. A conversation started from it keeps its place while the
## file is edited.
func open_dialogue(path: String) -> BeeDuckTalk:
	_declare_variables()
	if not _talks.has(path):
		var talk := BeeDuckTalk.new()
		talk.path = path
		_talks[path] = talk
		talk.run_moved.connect(_tell_position.bind(path))
		_refresh_talk(path)
	return _talks[path]


## The project's variables: what dialogue files declare with [code]var gold = 10[/code] and
## change with [code]set gold -= 3[/code]. Read and write them as properties, and hear of
## changes: [code]BeeDuck.memory.gold += 5[/code], [code]BeeDuck.memory.changed.connect(...)[/code].
## [code]save()[/code] gives them all for a save file and [code]restore()[/code] takes them back.
var memory: BeeDuckMemory:
	get:
		_declare_variables()
		return BeeDuckTalk.memory


## Read the variables every dialogue file declares, once: a variable belongs to the whole
## project, so one file can test what another declared, whether or not the game has opened it.
func _declare_variables() -> void:
	if _declared:
		return
	_declared = true
	_load_before_first_frame()
	BeeDuckTalk.memory.changed.connect(func(_name: String, _value: Variant) -> void: _tell_memory.call_deferred())
	# A data file dialogue reads was edited: the line on screen may read differently now.
	file_changed.connect(func(changed: String) -> void:
		if BeeDuckTalk.memory.data_names().values().has(changed):
			_talk_data.erase(changed)
			for talk: BeeDuckTalk in _talks.values():
				for run: BeeDuckTalkRun in talk.runs():
					run.refresh())
	var paths: Array = _files.keys() if _remote_ready else _local_files(_dir, "")
	for path: String in paths:
		_declare_from(path)
	_tell_memory()
	# The project's translation tables, and again whenever one is edited.
	for path: String in paths:
		_translate_from(path)
	file_changed.connect(_translate_from)


## Give Godot the translations in a table of the project (a file whose name ends in
## .translation.csv), in place of what the same file gave before. Dialogue lines are looked up
## by their key, so [code]TranslationServer.set_locale("fr")[/code] is all a game does.
## The language the dialogue is written in (the first one) is not given: its words are the dialogue's own.
func _translate_from(path: String) -> void:
	if not path.ends_with(".translation.csv"):
		return
	for old: Translation in _translations.get(path, []):
		TranslationServer.remove_translation(old)
	_translations.erase(path)
	if not has_file(path):
		return
	var rows: Array = BeeDuckTalk.read_csv(get_text(path))
	if rows.is_empty():
		return
	var made: Array = []
	var first: bool = true
	for column: int in range(1, rows[0].size()):
		var locale: String = rows[0][column]
		if locale == "" or locale.begins_with("_") or locale.begins_with("?"):
			continue
		if first:
			first = false
			continue
		var translation := Translation.new()
		translation.locale = locale
		for row: Array in rows.slice(1):
			if column < row.size() and row[0] != "" and row[column] != "":
				translation.add_message(row[0], row[column])
		TranslationServer.add_translation(translation)
		made.append(translation)
	_translations[path] = made
	for talk: BeeDuckTalk in _talks.values():
		for run: BeeDuckTalkRun in talk.runs():
			run.refresh()


## The files of the local copy, as paths within it.
func _local_files(folder: String, within: String) -> Array:
	var found: Array = []
	var dir := DirAccess.open("res://" + folder)
	if dir == null:
		return found
	for name: String in dir.get_files():
		found.append(within + name)
	for name: String in dir.get_directories():
		found.append_array(_local_files(folder + "/" + name, within + name + "/"))
	return found


## Take the variables one dialogue file declares. A file the game has open does this itself.
func _declare_from(path: String) -> void:
	if path.get_extension() != "bdtalk" or _talks.has(path) or not _declared:
		return
	var starts: Dictionary = {}
	var named: Dictionary = {}
	var watched: Array = []
	if has_file(path):
		var parsed: Dictionary = BeeDuckTalk.Parser.parse(get_text(path))
		watched = parsed["watched"]
		for found: Dictionary in parsed["vars"]:
			starts[found["name"]] = found["value"]
		for found: Dictionary in parsed["data"]:
			named[found["name"]] = found["path"]
	BeeDuckTalk.memory.declare(path, starts)
	BeeDuckTalk.memory.declare_data(path, named)
	BeeDuckTalk.memory.declare_watched(path, watched)


## A data file as dialogue reads it: a copy that cannot be changed, in which a number with
## no fraction is a whole number (JSON has one kind of number, and {{items.sword.damage}} should say 7).
func talk_data(path: String) -> Variant:
	if not _talk_data.has(path):
		var data: Variant = get_data(path)
		if data == null:
			return null
		_talk_data[path] = _for_talk(data)
	return _talk_data[path]


static func _for_talk(value: Variant) -> Variant:
	if value is float:
		return int(value) if value == floorf(value) and absf(value) < 9007199254740992.0 else value
	if value is Dictionary:
		var table: Dictionary = {}
		for key: Variant in value:
			table[key] = _for_talk(value[key])
		table.make_read_only()
		return table
	if value is Array:
		var list: Array = []
		for item: Variant in value:
			list.append(_for_talk(item))
		list.make_read_only()
		return list
	return value


## A variable changed: the editor shows values beside where they are declared.
func _tell_memory() -> void:
	if source != "cloud" or good != "" or not _on("BEEDUCK_REPORT", "beeduck/report") or BeeDuckTalk.memory.names().is_empty():
		return
	if _place.is_empty():
		_place = ["", ""]
	_start_place_timer()
	_send_position()


## Let every conversation's expressions use [param object] by this name, as in
## [code]{{player.gold}}[/code] or [code]$> player.gold -= 5[/code]. Autoloads
## can be named without this. Call [method unregister_name] when the object goes.
func register_name(name: String, object: Variant) -> void:
	BeeDuckTalk.registered[name] = object


func unregister_name(name: String) -> void:
	BeeDuckTalk.registered.erase(name)


## A conversation showed a line or ended: tell the editor, so it can mark the
## line. Goes with the reports switch (BEEDUCK_REPORT / beeduck/report), and
## only from a game reading the newest version with a person's own token.
func _tell_position(key: String, path: String) -> void:
	if source != "cloud" or good != "" or not _on("BEEDUCK_REPORT", "beeduck/report"):
		return
	if key == "":
		# One conversation ended; another from the same file may still be on a line.
		var others: Array = (_talks[path] as BeeDuckTalk).runs().filter(func(run: BeeDuckTalkRun) -> bool: return not run.line.is_empty())
		if not others.is_empty():
			key = others[-1].line["key"]
	if key.begins_with("@"):
		return  # a line with no key of its own: nothing the editor could find
	_place = [path, key]
	if key != "":
		for run: BeeDuckTalkRun in (_talks[path] as BeeDuckTalk).runs():
			if not run.line.is_empty() and run.line["key"] == key:
				_last_run = weakref(run)
	_start_place_timer()
	_send_position()


## Say it again now and then, so the editor knows the game is still there.
func _start_place_timer() -> void:
	if _place_timer != null:
		return
	_place_timer = Timer.new()
	_place_timer.wait_time = 20.0
	_place_timer.timeout.connect(func() -> void:
		if not _place.is_empty() and (_place[1] != "" or not BeeDuckTalk.memory.names().is_empty()):
			_place_told = []
			_send_position())
	add_child(_place_timer)
	_place_timer.start()


## What the editor is told: the line, the variables, and whether the conversation can go back.
func _place_now() -> Array:
	var run: Variant = _last_run.get_ref() if _last_run != null else null
	return [_place[0], _place[1], JSON.stringify(BeeDuckTalk.memory.variables()), run != null and run.can_go_back, JSON.stringify(BeeDuckTalk.memory.seen_keys()), run.walk_left if run != null else 0, _walk_said, JSON.stringify(run._stack if run != null else []), _show_count]


func _send_position() -> void:
	if _place_busy or _place.is_empty() or _place_now() == _place_told:
		return
	_place_busy = true
	while _place_now() != _place_told:
		var sending: Array = _place_now()
		var request := HTTPRequest.new()
		request.max_redirects = 0
		request.timeout = 10.0
		add_child(request)
		var body: String = JSON.stringify({ "path": sending[0] if sending[1] != "" else "", "key": sending[1] if sending[1] != "" else null, "vars": JSON.parse_string(sending[2]), "seen": JSON.parse_string(sending[4]), "back": sending[3], "walk": { "left": sending[5], "said": sending[6] }, "stack": JSON.parse_string(sending[7]), "show": sending[8] })
		if request.request("%s/raw/%s/position" % [_server, _project.uri_encode()], ["Authorization: Bearer " + _token, "Content-Type: application/json"], HTTPClient.METHOD_POST, body) == OK:
			var answer: Array = await request.request_completed
			# Asked to show the line in the editor, and no editor of this person's is open: open one.
			if sending[8] > _show_opened:
				_show_opened = sending[8]
				var said: Variant = JSON.parse_string((answer[3] as PackedByteArray).get_string_from_utf8()) if answer[1] == 200 else null
				if said is Dictionary and int(said.get("editors", 0)) == 0:
					_open_editor(sending[0], sending[1])
		request.queue_free()
		_place_told = sending
	_place_busy = false


## Show the line the game is on in the BeeDuck editor: an editor this person has open goes to
## it, and if none is open the browser opens one there. In debug builds the key named by the
## project setting [code]beeduck/editor_key[/code] (F9) does this. It needs a read token marked as
## this person's own.
func show_in_editor() -> void:
	if _token == "" or _project == "":
		return
	_show_count += 1
	if _place.is_empty():
		_open_editor("", "")
	else:
		_send_position()


## Emitted when the browser is opened at a line (see [method show_in_editor]), with the address.
signal editor_opened(url: String)

func _open_editor(path: String, key: String) -> void:
	var url: String = "%s/app#/p/%s" % [_server, _project]
	if path != "":
		url += "/" + "/".join(Array(path.split("/")).map(func(part: String) -> String: return part.uri_encode()))
		if key != "":
			url += "?at=" + key.uri_encode()
	editor_opened.emit(url)
	if DisplayServer.get_name() != "headless":
		OS.shell_open(url)


func _unhandled_key_input(event: InputEvent) -> void:
	if not OS.is_debug_build() or not (event is InputEventKey) or not event.pressed or event.echo:
		return
	var wanted: String = str(ProjectSettings.get_setting("beeduck/editor_key", "F9"))
	if wanted != "" and OS.get_keycode_string(event.keycode) == wanted:
		show_in_editor()


## Take every conversation in progress from a dialogue file to one of its lines.
func _jump(path: String, key: String, newer_first: bool) -> void:
	if not _safe_path(path):
		return
	# The line may have been written a moment ago: have the newest text before looking for it.
	if newer_first:
		await _poll()
	if _talks.has(path):
		for run: BeeDuckTalkRun in (_talks[path] as BeeDuckTalk).runs():
			run.jump_to(key)
	jump_requested.emit(path, key)


## Walk a conversation along a route the editor found, and tell the editor how it went.
func _walk(asked: Dictionary) -> void:
	var from: Variant = asked.get("start")
	var run: Variant = _last_run.get_ref() if _last_run != null else null
	# Started over, it is a conversation from the file the editor has open; otherwise the one in progress.
	if from is Dictionary and asked.get("path") is String and _talks.has(asked["path"]):
		var open: Array = (_talks[asked["path"]] as BeeDuckTalk).runs()
		run = open[0] if not open.is_empty() else null
	_walk_said = ""
	if run == null or run.finished:
		_walk_said = "No conversation from that file is in progress in the game."
	elif run.walking:
		_walk_said = "The game is already walking a route."
	else:
		var said: Array = [""]
		var hear := func(_arrived: bool, why: String) -> void: said[0] = why
		run.walked.connect(hear, CONNECT_ONE_SHOT)
		if not await run.walk(asked["acts"], str(asked.get("target", "")), from if from is Dictionary else null):
			_walk_said = said[0] if said[0] != "" else "The game is in the middle of something, and could not start the walk."
		if run.walked.is_connected(hear):
			run.walked.disconnect(hear)
	_send_position()


## Something asked of this game from the editor, by the person whose token it reads with:
## go back a line, set a variable, take a line as seen or not, or start the conversation again.
func _asked(ask: Dictionary) -> void:
	if ask.get("back") == true:
		var run: Variant = _last_run.get_ref() if _last_run != null else null
		if run != null:
			run.back()
	elif ask.get("set") is Dictionary and ask["set"].get("name") is String:
		var name: String = ask["set"]["name"]
		var value: Variant = ask["set"].get("value")
		# JSON has one kind of number: a variable that holds whole numbers gets a whole one.
		if value is float and memory.value(name) is int and value == floorf(value):
			value = int(value)
		memory.set_value(name, value)
	elif ask.get("walk") is Dictionary and ask["walk"].get("acts") is Array:
		_walk(ask["walk"])
	elif ask.get("stop") == true:
		var walker: Variant = _last_run.get_ref() if _last_run != null else null
		if walker != null:
			walker.stop_walk()
	elif ask.get("restart") is Dictionary:
		# As the game started it, or at a place of the file the editor has open.
		var section: Variant = ask["restart"].get("section")
		var run: Variant = _last_run.get_ref() if _last_run != null else null
		if section is String and ask["restart"].get("path") is String and _talks.has(ask["restart"]["path"]):
			for open: BeeDuckTalkRun in (_talks[ask["restart"]["path"]] as BeeDuckTalk).runs():
				open.restart(section)
		elif section == null and run != null:
			run.restart()
	elif ask.get("seen") is Dictionary and ask["seen"].get("key") is String and ask["seen"].get("on") is bool:
		memory.set_seen(ask["seen"]["key"], ask["seen"]["on"])
		# The line on screen may read differently now: a choice marked once comes or goes.
		var run: Variant = _last_run.get_ref() if _last_run != null else null
		if run != null:
			run.refresh()
		_send_position()


## Give an open dialogue the file's current text. Text with a problem is not
## taken: the last good version stays in use and [member errors] says why.
func _refresh_talk(path: String) -> void:
	if not _talks.has(path) or not has_file(path):
		return
	var talk: BeeDuckTalk = _talks[path]
	talk.set_text(get_text(path))
	_set_error(path, "" if talk.problems.is_empty() else "line %d: %s" % [talk.problems[0]["line"] + 1, talk.problems[0]["message"]])


func get_data(path: String) -> Variant:
	if not _data.has(path):
		_refresh_data(path)
	return _data.get(path)


## One line for a status display, for example "cloud · version 12".
func describe() -> String:
	var text: String = "local copy" if _setup_problem == "" else "not connected to a project (see the BeeDuck tab in the editor) · local copy"
	if source != "local":
		var what: String = "snapshot %s" % snapshot if source == "snapshot" else "cloud"
		if good != "":
			what += ", last good"
		if not _remote_ready:
			text = "%s · not reached yet, using local copy" % what
		elif stale:
			text = "%s · offline, using cached version %d" % [what, version]
		else:
			text = "%s · version %d" % [what, version]
	if not errors.is_empty():
		text += " · %d file(s) held at last good" % errors.size()
	return text


# ---- saying what is wrong ---------------------------------------------------

## Why [param path] (or [param key] in it) cannot be read, in words someone can
## act on. Every way content can be missing is named here, in the order a
## person would have to fix them: not set up, not reachable, not in the
## project, not readable, and only then "no such key".
func explain(path: String, key: String = "") -> String:
	if path == "":
		return "A BeeDuckData has no path. Set its Path in the Inspector, or get one with BeeDuck.open(\"folder/file.json\")."
	if not has_file(path):
		return "BeeDuck cannot read %s. %s" % [path, _why_no_file(path)]
	if _format(path) == "":
		return "BeeDuck: %s is not a data file, so it has no properties. Properties work on files whose type is stored as JSON or CSV (set in the app's File types panel); read other files with BeeDuck.get_text()." % path
	if not _data.has(path):
		_refresh_data(path)
	if not _data.has(path):
		return "BeeDuck cannot use %s: %s. No earlier version of it worked, so it has no values. Fix the file in the BeeDuck app." % [path, errors.get(path, "it could not be read")]
	if key == "" or (_data[path] is Dictionary and (_data[path] as Dictionary).has(key)):
		return ""
	var keys: Array = []
	if _data[path] is Dictionary:
		keys = (_data[path] as Dictionary).keys()
	var has: String = "It is empty." if keys.is_empty() else "It has: %s%s." % [", ".join(PackedStringArray(keys.slice(0, 8))), " and %d more" % (keys.size() - 8) if keys.size() > 8 else ""]
	return "BeeDuck: %s has no \"%s\". %s" % [path, key, has]


func _why_no_file(path: String) -> String:
	var local: String = _local_path(path)
	if source == "local":
		if not OS.has_feature("editor"):
			return "Exported games read only the copy of the project shipped with them, and %s is not in it. Run \"beeduck pull\" before exporting." % local
		if _setup_problem != "":
			return "%s (There is no local copy at %s either.)" % [_setup_problem, local]
		return "The content source is the local copy, and %s does not exist. Run \"beeduck pull\" to fetch it, or choose a cloud source on the BeeDuck tab in the editor." % local
	if not _remote_ready:
		return "%s (There is no local copy at %s either.)" % [_why_not_reached(), local]
	if _meta.has(path):
		return "It is in the project, but it is not a file that loads live (engine files never do, and others only when their type says so), so the game reads the local copy, and %s does not exist. Run \"beeduck pull\"." % local
	var names: Array = _meta.keys()
	names.sort()
	var listed: String = "The project is empty." if names.is_empty() else "Its files: %s%s." % [", ".join(PackedStringArray(names.slice(0, 8))), " and %d more" % (names.size() - 8) if names.size() > 8 else ""]
	var where: String = "snapshot \"%s\" of project %s" % [snapshot, _project] if source == "snapshot" else "project %s" % _project
	return "There is no file with that path in %s. %s Paths are written with their folders, such as data/enemies.json." % [where, listed]


## Why nothing has been fetched from the server, from what the last try said.
func _why_not_reached() -> String:
	var tab: String = "the BeeDuck tab in the editor"
	if last_error == "":
		return "The project has not been fetched from %s yet." % _server
	if last_error.begins_with("could not"):
		return "BeeDuck could not reach %s, and nothing was fetched earlier to fall back on. Check the internet connection, and the Server on %s." % [_server, tab]
	if last_error.contains("refused the token"):
		return "%s refused the read token for project %s. The token may have been revoked or belong to another project. Choose Connect on %s to get a new one." % [_server, _project, tab]
	if last_error.contains("no snapshot named"):
		return "%s: check the snapshot's name on %s, or tag one in the app's Snapshots panel." % [last_error.substr(0, 1).to_upper() + last_error.substr(1), tab]
	return "Fetching project %s from %s failed: %s." % [_project, _server, last_error]


## Report a problem once. The same sentence is not repeated every frame; it
## is said again only after the content or its state has changed.
func complain(message: String) -> void:
	if message == "" or _said.has(message) or not OS.is_debug_build():
		return
	_said[message] = true
	push_error(message)


# ---- setup -----------------------------------------------------------------

func _setting(env: String, project_setting: String, fallback: Variant) -> Variant:
	if OS.has_environment(env) and OS.get_environment(env) != "":
		return OS.get_environment(env)
	return ProjectSettings.get_setting(project_setting, fallback)


## A setting that is on unless it was turned off. From the environment it is
## text, and "false", "0", "no" and "off" all mean off.
func _on(env: String, project_setting: String) -> bool:
	var value: Variant = _setting(env, project_setting, true)
	if value is String:
		return not ["false", "0", "no", "off"].has(value.strip_edges().to_lower())
	return bool(value)


func _load_config() -> void:
	var config: Variant = null
	if FileAccess.file_exists(CONFIG_PATH):
		config = JSON.parse_string(FileAccess.get_file_as_string(CONFIG_PATH))
		if not config is Dictionary:
			push_error("BeeDuck: %s is not valid JSON." % CONFIG_PATH)
	if config is Dictionary:
		_server = str(config.get("server", ""))
		_project = str(config.get("project", ""))
		_dir = str(config.get("dir", "content"))
		if config.get("live") is Array:
			_live_override = config["live"]
	if FileAccess.file_exists(LOCK_PATH):
		var lock: Variant = JSON.parse_string(FileAccess.get_file_as_string(LOCK_PATH))
		if lock is Dictionary and lock.get("types") is Dictionary:
			for path: Variant in lock["types"]:
				if lock["types"][path] is Dictionary:
					_local_meta[path] = _clean_meta(str(path), lock["types"][path])
	if OS.get_environment("BEEDUCK_SERVER") != "":
		_server = OS.get_environment("BEEDUCK_SERVER")
	if OS.get_environment("BEEDUCK_PROJECT") != "":
		_project = OS.get_environment("BEEDUCK_PROJECT")
	if _server.strip_edges() == "":
		_server = DEFAULT_SERVER
	_server = _server.trim_suffix("/")
	# A token from the environment is for the server named beside it, or else the public one.
	_token = OS.get_environment("BEEDUCK_TOKEN").strip_edges()
	var approved: String = OS.get_environment("BEEDUCK_SERVER") if OS.get_environment("BEEDUCK_SERVER") != "" else DEFAULT_SERVER
	if _token == "" and FileAccess.file_exists(TOKEN_PATH):
		var saved: Dictionary = Credentials.parse(FileAccess.get_file_as_string(TOKEN_PATH))
		_token = saved["token"]
		approved = saved["server"]
	# The token goes only to the server it was approved for on this computer.
	_token_refusal = ""
	if _token != "":
		_token_refusal = Credentials.refusal(_server, approved)
		if _token_refusal != "":
			_token = ""
	# A read token names its project (bd_<project>_<secret>), so a token alone is enough to connect.
	if _project == "":
		var parts: PackedStringArray = _token.split("_")
		if parts.size() == 3 and parts[0] == "bd":
			_project = parts[1]
	# The project decides whether its scripts are live, as a repository decides what code its
	# contributors can push: whoever can edit the project is trusted as a teammate is. Only in
	# a debug build, and a computer or a game can still say no (BEEDUCK_SCRIPTS=off, or the
	# beeduck/live_scripts project setting).
	_scripts_trusted = OS.is_debug_build() and _token != "" and _project != "" and _on("BEEDUCK_SCRIPTS", "beeduck/live_scripts")


func _choose_source() -> void:
	var wanted: String = ""
	for arg: String in OS.get_cmdline_user_args() + OS.get_cmdline_args():
		if arg.begins_with("--beeduck-source="):
			wanted = arg.trim_prefix("--beeduck-source=")
			break
	if wanted == "":
		wanted = str(_setting("BEEDUCK_SOURCE", "beeduck/source", ""))
	var asked: String = wanted
	if wanted == "":
		wanted = "cloud" if _token != "" else "local"

	if wanted.begins_with("snapshot:") and wanted.length() > 9:
		source = "snapshot"
		snapshot = wanted.trim_prefix("snapshot:")
	elif wanted == "cloud":
		source = "cloud"
	elif wanted == "good" or wanted == "good-project":
		source = "cloud"
		good = "file" if wanted == "good" else "project"
	elif wanted == "local":
		source = "local"
	else:
		push_error("BeeDuck: unknown source \"%s\". Use local, cloud, good, good-project or snapshot:<name>. Using local." % wanted)
		source = "local"

	if not OS.has_feature("editor"):
		# A release must never depend on the network.
		if source != "local":
			source = "local"
		return
	var tab: String = "In the Godot editor, open the BeeDuck tab (beside 2D, 3D and Script) and choose Connect."
	if _token_refusal != "":
		_setup_problem = "%s If you trust that server, open the BeeDuck tab in the Godot editor (beside 2D, 3D and Script) and choose Save." % _token_refusal
	elif _token == "" and _project == "":
		_setup_problem = "This game is not connected to a BeeDuck project yet. %s" % tab
	elif _token == "":
		_setup_problem = "This game is set to BeeDuck project %s, but no read token is saved on this computer. Tokens are not committed, so everyone connects their own copy. %s" % [_project, tab]
	elif _project == "":
		_setup_problem = "The saved read token does not look like a BeeDuck token (bd_<project>_<secret>), and no project ID is saved. In the Godot editor, open the BeeDuck tab and choose Connect."
	if source == "local":
		if asked == "local":
			_setup_problem = ""  # the local copy was asked for by name
		return
	if _setup_problem != "":
		push_warning("BeeDuck: %s Using the local copy until then." % _setup_problem)
		source = "local"
	if source != "local":
		var base: String = OS.get_environment("BEEDUCK_CACHE_DIR")
		if base == "":
			base = "user://beeduck"
		var slot: String = "snapshot-" + snapshot.validate_filename() if source == "snapshot" else "current" if good == "" else "good-" + good
		_cache_dir = "%s/%s/%s" % [base, _project.validate_filename(), slot]


## What the server (or the lock file) said about one file, checked.
func _clean_meta(path: String, entry: Dictionary) -> Dictionary:
	var extension: String = path.get_extension()
	var format: Variant = entry.get("format")
	if not format is String or not ["", "json", "csv", "talk"].has(format):
		format = DEFAULT_FORMATS.get(extension, "")
	var live: Variant = entry.get("live")
	if not live is bool:
		live = DEFAULT_LIVE.has(extension)
	# The schema is another file of the project, named by its path; only data is checked against one.
	var schema: Variant = entry.get("schema")
	if not schema is String or format == "" or format == "talk" or not _safe_path(schema):
		schema = ""
	return { "format": format, "live": live, "schema": schema }


func _live_in(meta: Dictionary, path: String) -> bool:
	var extension: String = path.get_extension()
	if NEVER_LIVE.has(extension):
		return false
	# A script is code: it comes from the cloud only when the project marks its type live AND this
	# computer has allowed this project's scripts. Nothing in the repository can turn that on.
	if extension == "gd":
		return _scripts_trusted and meta.has(path) and meta[path]["live"]
	if _live_override is Array:
		return _live_override.has(extension)
	if meta.has(path):
		return meta[path]["live"]
	return DEFAULT_LIVE.has(extension)


func _is_live(path: String) -> bool:
	return _live_in(_meta, path)


## How a file's contents are stored: "json", "csv", or "" when it is not data.
func _format(path: String) -> String:
	var meta: Dictionary = _meta if _uses_remote(path) else _local_meta
	if meta.has(path):
		return meta[path]["format"]
	return DEFAULT_FORMATS.get(path.get_extension(), "")


func _uses_remote(path: String) -> bool:
	_load_before_first_frame()  # the first question about content is what triggers the first load
	return _remote_ready and _is_live(path)


func _local_path(path: String) -> String:
	return "res://%s/%s" % [_dir, path]


## The server is not trusted to name files.
func _safe_path(path: Variant) -> bool:
	if not path is String or path == "" or path.length() > 200 or path.contains("\\") or path.contains(":"):
		return false
	for part: String in path.split("/"):
		if part == "" or part == "." or part == ".." or part.strip_edges() != part:
			return false
	return true


static func _sha256(bytes: PackedByteArray) -> String:
	var context := HashingContext.new()
	context.start(HashingContext.HASH_SHA256)
	if bytes.size() > 0:
		context.update(bytes)
	return context.finish().hex_encode()


# ---- cache -----------------------------------------------------------------

func _load_cache() -> void:
	var manifest_path: String = _cache_dir + "/manifest.json"
	if not FileAccess.file_exists(manifest_path):
		return
	var manifest: Variant = JSON.parse_string(FileAccess.get_file_as_string(manifest_path))
	if not manifest is Dictionary or not manifest.get("files") is Dictionary:
		return
	var files: Dictionary = {}
	for path: String in manifest["files"]:
		var bytes: PackedByteArray = FileAccess.get_file_as_bytes(_cache_dir + "/files/" + path)
		if not _safe_path(path) or _sha256(bytes) != manifest["files"][path]:
			return  # damaged cache: ignore it rather than serve half of it
		files[path] = bytes.get_string_from_utf8()
	_files = files
	_hashes = manifest["files"]
	if manifest.get("meta") is Dictionary:
		for path: String in manifest["meta"]:
			if manifest["meta"][path] is Dictionary:
				_meta[path] = _clean_meta(path, manifest["meta"][path])
	version = int(manifest.get("version", 0))
	_remote_ready = true
	stale = true  # until the server confirms it


func _save_cache(written: Array, removed: Array) -> void:
	for path: String in written:
		var target: String = _cache_dir + "/files/" + path
		DirAccess.make_dir_recursive_absolute(target.get_base_dir())
		var file := FileAccess.open(target, FileAccess.WRITE)
		if file == null:
			push_warning("BeeDuck: could not write the cache at %s." % target)
			return
		file.store_buffer((_files[path] as String).to_utf8_buffer())
		file.close()
	for path: String in removed:
		DirAccess.remove_absolute(_cache_dir + "/files/" + path)
	DirAccess.make_dir_recursive_absolute(_cache_dir)
	var manifest := FileAccess.open(_cache_dir + "/manifest.json", FileAccess.WRITE)
	if manifest != null:
		manifest.store_string(JSON.stringify({ "version": version, "files": _hashes, "meta": _meta }))
		manifest.close()


# ---- syncing ---------------------------------------------------------------

func _poll() -> void:
	if _busy:
		return
	_busy = true
	var problem: String = await _sync()
	_busy = false
	if problem == "" and source == "snapshot":
		_timer.stop()  # a snapshot never changes
	if problem != last_error or (problem != "") != stale:
		last_error = problem
		stale = problem != "" and _remote_ready
		status_changed.emit()
	if problem == "":
		_wait_for_change()


## Leave one request open that the server answers the moment the project has
## a newer version, so an edit reaches the game at once and the game need not
## keep asking. Only for a game on the newest version: a snapshot never
## changes, and "last good" moves with reports as well as edits. If the server
## cannot do this (an older one, or too many waiting), the regular asking
## carries on as before.
func _wait_for_change() -> void:
	if _waiting or source != "cloud" or good != "" or not _on("BEEDUCK_PUSH", "beeduck/push"):
		return
	_waiting = true
	var asked_at: int = version
	var url: String = "%s/raw/%s/wait?after=%d&jump=%d&ask=%d" % [_server, _project.uri_encode(), asked_at, _jump_seen, _ask_seen]
	var heard: bool = false
	if _waiter.request(url, ["Authorization: Bearer " + _token]) == OK:
		var result: Array = await _waiter.request_completed
		if result[0] == HTTPRequest.RESULT_SUCCESS and result[1] == 200:
			var answer: Variant = JSON.parse_string((result[3] as PackedByteArray).get_string_from_utf8())
			if answer is Dictionary and (answer.get("version") is float or answer.get("version") is int):
				heard = true
				var jump: Variant = answer.get("jump")
				if jump is Dictionary and jump.get("path") is String and jump.get("key") is String and (jump.get("seq") is float or jump.get("seq") is int):
					_jump_seen = int(jump["seq"])
					_jump(jump["path"], jump["key"], int(answer["version"]) > version)
				if answer.get("asks") is Array:
					for ask: Variant in answer["asks"]:
						if ask is Dictionary and (ask.get("seq") is float or ask.get("seq") is int):
							_ask_seen = maxi(_ask_seen, int(ask["seq"]))
							_asked(ask)
				if int(answer["version"]) > version:
					await _poll()
					if version == asked_at:
						await get_tree().create_timer(0.3).timeout  # another sync was under way: do not ask in a tight loop
	_waiting = false
	# While the server tells us of changes, asking is only a safety net.
	var wanted: float = maxf(_poll_seconds, SAFETY_POLL_SECONDS) if heard else _poll_seconds
	if not is_equal_approx(_timer.wait_time, wanted):
		_timer.wait_time = wanted
		_timer.start()
	if heard:
		_wait_for_change()


## Fetch the project once, waiting for it, before any scene runs. Without
## this the first frames of a game would see no content at all: scripts that
## read a value where they use it would fail until the first poll came back.
## It runs the first time content is asked for (or when the game starts, if
## nothing asked earlier): the engine cannot make secure connections any sooner.
## It gives up after a few seconds and leaves the game on whatever the disk
## cache holds; the regular polling then carries on as usual.
func _load_before_first_frame() -> void:
	if _first_tried or source == "local":
		return
	_first_tried = true
	var address: RegExMatch = RegEx.create_from_string("^(https?)://([^/:]+)(?::(\\d+))?$").search(_server)
	if address == null:
		return
	_first = HTTPClient.new()
	_first_deadline = Time.get_ticks_msec() + FIRST_LOAD_MSEC
	var secure: bool = address.get_string(1) == "https"
	var port: int = int(address.get_string(3)) if address.get_string(3) != "" else -1
	if _first.connect_to_host(address.get_string(2), port, TLSOptions.client() if secure else null) == OK:
		# _sync() only waits on _fetch(), which answers at once while _first is set, so this runs to the end here.
		last_error = await _sync()
		stale = last_error != "" and _remote_ready
	_first.close()
	_first = null


## One request made and waited for on the spot, for the first load only.
func _fetch_now(path_and_query: String) -> Dictionary:
	var unreachable: Dictionary = { "error": "could not reach %s" % _server }
	while _first.get_status() == HTTPClient.STATUS_RESOLVING or _first.get_status() == HTTPClient.STATUS_CONNECTING:
		_first.poll()
		OS.delay_msec(2)
		if Time.get_ticks_msec() > _first_deadline:
			return unreachable
	if _first.get_status() != HTTPClient.STATUS_CONNECTED:
		return unreachable
	if _first.request(HTTPClient.METHOD_GET, "/raw/%s%s" % [_project.uri_encode(), path_and_query], ["Authorization: Bearer " + _token]) != OK:
		return unreachable
	while _first.get_status() == HTTPClient.STATUS_REQUESTING:
		_first.poll()
		OS.delay_msec(2)
		if Time.get_ticks_msec() > _first_deadline:
			return unreachable
	if _first.get_status() != HTTPClient.STATUS_BODY and _first.get_status() != HTTPClient.STATUS_CONNECTED:
		return unreachable
	var code: int = _first.get_response_code()
	var body := PackedByteArray()
	while _first.get_status() == HTTPClient.STATUS_BODY:
		_first.poll()
		var chunk: PackedByteArray = _first.read_response_body_chunk()
		if chunk.is_empty():
			OS.delay_msec(2)
		else:
			body.append_array(chunk)
		if Time.get_ticks_msec() > _first_deadline:
			return unreachable
	return _answer(code, body, path_and_query)


func _answer(code: int, body: PackedByteArray, path_and_query: String) -> Dictionary:
	if code == 401:
		return { "error": "the server refused the token" }
	if code == 429:
		return { "error": "the server asked this game to slow down (too many requests in a minute)" }
	if code == 404 and source == "snapshot":
		return { "error": "the project has no snapshot named \"%s\"" % snapshot }
	if code != 200:
		return { "error": "the server answered %d for %s" % [code, path_and_query] }
	return { "body": body }


func _fetch(path_and_query: String) -> Dictionary:
	if _first != null:
		return _fetch_now(path_and_query)
	var url: String = "%s/raw/%s%s" % [_server, _project.uri_encode(), path_and_query]
	if _http.request(url, ["Authorization: Bearer " + _token]) != OK:
		return { "error": "could not start a request to %s" % _server }
	var result: Array = await _http.request_completed
	if result[0] != HTTPRequest.RESULT_SUCCESS:
		return { "error": "could not reach %s" % _server }
	return _answer(result[1], result[3], path_and_query)


## Fetch the manifest and anything that changed, then apply it in one step.
## Returns "" on success or a message. On failure nothing is applied.
func _sync() -> String:
	var query: String = "?snapshot=" + snapshot.uri_encode() if source == "snapshot" else ""
	if good != "":
		query = "?good=" + good
	var response: Dictionary = await _fetch("/manifest" + query)
	if response.has("error"):
		return response["error"]
	var manifest: Variant = JSON.parse_string((response["body"] as PackedByteArray).get_string_from_utf8())
	if not manifest is Dictionary or not manifest.get("files") is Array:
		return "the server sent a manifest this plugin does not understand"
	var remote_version: int = int(manifest.get("version", 0))

	var hashes: Dictionary = {}
	var meta: Dictionary = {}
	var versions: Dictionary = {}
	for entry: Variant in manifest["files"]:
		if not entry is Dictionary or not _safe_path(entry.get("path")) or not entry.get("sha256") is String:
			return "the server sent an unsafe file path"
		meta[entry["path"]] = _clean_meta(entry["path"], entry)
		if _live_in(meta, entry["path"]):
			hashes[entry["path"]] = entry["sha256"]
			# Each file names the version its text is from; last-good files come from older ones.
			var file_version: Variant = entry.get("version")
			versions[entry["path"]] = int(file_version) if file_version is float or file_version is int else remote_version

	var fetched: Dictionary = {}
	for path: String in hashes:
		if _remote_ready and _hashes.get(path) == hashes[path]:
			continue
		var encoded: PackedStringArray = []
		for part: String in path.split("/"):
			encoded.append(part.uri_encode())
		var file: Dictionary = await _fetch("/files/%s?version=%d" % ["/".join(encoded), versions[path]])
		if file.has("error"):
			return file["error"]
		if _sha256(file["body"]) != hashes[path]:
			return "%s did not match its checksum" % path
		fetched[path] = (file["body"] as PackedByteArray).get_string_from_utf8()

	var removed: Array = []
	if _remote_ready:
		for path: String in _files:
			if not hashes.has(path):
				removed.append(path)
	var first: bool = not _remote_ready
	var new_files: Dictionary = {}
	for path: String in hashes:
		new_files[path] = fetched[path] if fetched.has(path) else _files[path]
	# A file whose contents are the same but is now read differently (its type
	# changed from text to JSON, say) counts as changed too.
	var retyped: Array = []
	for path: String in hashes:
		if not fetched.has(path) and _meta.has(path) and _meta[path]["format"] != meta[path]["format"]:
			retyped.append(path)
	var old_meta: Dictionary = _meta
	_files = new_files
	_hashes = hashes
	_meta = meta
	_remote_ready = true
	var changed_version: bool = version != remote_version
	version = remote_version
	if not fetched.is_empty() or not removed.is_empty() or changed_version or first:
		_save_cache(fetched.keys(), removed)

	if not fetched.is_empty() or not removed.is_empty() or first:
		_said.clear()  # the content changed: a problem worth reporting again may be a different one now
	# A schema that changed is a reason to look again at every file checked against it.
	var rechecked: Array = []
	for path: String in meta:
		var schema_path: String = meta[path]["schema"]
		var moved: bool = old_meta.has(path) and old_meta[path]["schema"] != schema_path
		if schema_path != "" and not fetched.has(path) and not retyped.has(path) and (fetched.has(schema_path) or removed.has(schema_path) or moved):
			rechecked.append(path)
	for path: String in fetched.keys() + removed + retyped + rechecked:
		if path.get_extension() == "gd":
			_refresh_script(path)
		elif _data.has(path):
			_refresh_data(path)
		elif _talks.has(path):
			_refresh_talk(path)
		else:
			_declare_from(path)
		for talk: BeeDuckTalk in _talks.values():
			talk.file_arrived(path)
		file_changed.emit(path)
	if changed_version or first:
		status_changed.emit()
	_report(remote_version, fetched.keys() + retyped + rechecked)
	return ""


# ---- reporting: tell the server how this version went ----------------------

## Which commit of the game this is, and whether it has uncommitted changes,
## so a report says what game code the content was checked by. Asked of git
## once, off the main thread, and only when run from the Godot editor: an
## exported game has no repository. Nothing but the short commit id and a
## yes or no leaves this computer, and only as part of a report.
func _ask_git() -> void:
	if source != "cloud" or not OS.has_feature("editor") or not _on("BEEDUCK_REPORT", "beeduck/report"):
		return
	# A build machine can say which commit it checked out, noted before the
	# engine's import touched any file, so its reports are not marked as modified.
	var stated: String = OS.get_environment("BEEDUCK_COMMIT").strip_edges()
	if stated != "":
		if stated.is_valid_hex_number() and stated.length() <= 40:
			_git = { "commit": stated.substr(0, 12), "dirty": OS.get_environment("BEEDUCK_DIRTY").to_lower() == "true" }
		return
	var folder: String = ProjectSettings.globalize_path("res://")
	_git_thread = Thread.new()
	_git_thread.start(func() -> void:
		var commit: Array = []
		if OS.execute("git", ["-C", folder, "rev-parse", "--short=12", "HEAD"], commit) != 0 or commit.is_empty():
			return  # no git, or not a repository
		var id: String = str(commit[0]).strip_edges()
		if not id.is_valid_hex_number() or id.length() > 40:
			return
		var found: Dictionary = { "commit": id }
		var changes: Array = []
		if OS.execute("git", ["-C", folder, "status", "--porcelain", "--untracked-files=no"], changes) == 0 and not changes.is_empty():
			found["dirty"] = str(changes[0]).strip_edges() != ""
		_git = found)


func _exit_tree() -> void:
	if _git_thread != null:
		_git_thread.wait_to_finish()
		_git_thread = null


## The game's own rules for a file, applied to freshly parsed contents.
## Returns the problems as { message, find?, line? }.
func _broken_rules(path: String, parsed: Variant) -> Array:
	var problems: Array = []
	for check: Callable in _checks.get(path, []):
		if not check.is_valid():
			continue
		var found: Variant = check.call(parsed)
		if found is Array:
			for problem: Variant in found:
				if problem is Dictionary and problem.get("message") is String and problem["message"] != "":
					problems.append(problem)
	return problems


## The schema a data file is checked against, as { path, schema }, or {} when
## its type names none or the schema cannot be read. A schema that is missing
## or broken checks nothing: the editor says so on the file, and one bad
## schema must not take every file of its type away from the game.
func _schema_of(path: String) -> Dictionary:
	var meta: Dictionary = _meta if _uses_remote(path) else _local_meta
	var schema_path: String = meta.get(path, {}).get("schema", "")
	if schema_path == "" or schema_path == path or not has_file(schema_path):
		return {}
	var schema: Variant = JSON.parse_string(get_text(schema_path))
	if not schema is Dictionary and not schema is bool:
		return {}
	return { "path": schema_path, "schema": schema }


## What the project's schema says is wrong with a data file's text, as
## sentences; empty when it fits or has no schema.
func _schema_problems(path: String, text: String, format: String) -> PackedStringArray:
	var found: Dictionary = _schema_of(path)
	if found.is_empty() or text.strip_edges() == "":
		return PackedStringArray()
	if format == "csv":
		return Schema.problems(_csv_rows(text), found["schema"], true)
	return Schema.problems(JSON.parse_string(text), found["schema"])


## Check a data file the way the game reads it: does it parse, and does it
## keep the game's own rules. Returns diagnostics in the shape the server takes.
func _diagnose(path: String) -> Array:
	var text: String = _files[path]
	var format: String = _meta[path]["format"]
	if format == "talk":
		# What the parser says, then any expression Godot itself cannot read.
		var talk := BeeDuckTalk.new()
		talk.set_text(text)
		var found: Array = talk.problems + talk.expression_problems()
		return found.map(func(problem: Dictionary) -> Dictionary: return _diagnostic(problem["line"], 0, 0, problem["message"]))
	var parsed: Variant
	if format == "json":
		var parser := JSON.new()
		if parser.parse(text) != OK:
			return [_diagnostic(parser.get_error_line(), 0, 0, parser.get_error_message())]
		if not parser.data is Dictionary and not parser.data is Array:
			return [_diagnostic(0, 0, 0, "The top level must be an object or an array")]
		parsed = parser.data
	else:
		parsed = _parse_csv(text)  # CSV is read leniently; only the game's rules can reject it
	var diagnostics: Array = []
	for message: String in _schema_problems(path, text, format):
		diagnostics.append(_diagnostic(0, 0, 0, message))
	for problem: Dictionary in _broken_rules(path, parsed):
		var line: int = int(problem.get("line", 0))
		var character: int = 0
		var length: int = 0
		var wanted: Variant = problem.get("find")
		if wanted is String and wanted != "":
			var at: int = text.find(wanted)
			if at >= 0:
				var before: String = text.substr(0, at)
				line = before.count("\n")
				character = at - (before.rfind("\n") + 1)
				length = wanted.length()
		diagnostics.append(_diagnostic(line, character, length, problem["message"]))
	return diagnostics


static func _diagnostic(line: int, character: int, length: int, message: String) -> Dictionary:
	return {
		"range": { "start": { "line": line, "character": character }, "end": { "line": line, "character": character + length } },
		"severity": 1, "message": message, "source": "godot",
	}


## Post a compile report for the data files that just changed. Reports only
## describe; the server never changes content because of one. Sent when this
## game takes the newest version, so not for snapshots or last-good readers.
func _report(remote_version: int, paths: Array) -> void:
	if source != "cloud" or good != "" or not _on("BEEDUCK_REPORT", "beeduck/report"):
		return
	if _first != null:
		_report_owed = paths  # the first load runs before the game can send anything; _ready() sends this
		return
	var files: Array = _file_reports(paths)
	if files.is_empty():
		return
	_post_report(remote_version, files)


## What a report says about each of these files: whether it is good, and what is wrong if not.
func _file_reports(paths: Array) -> Array:
	var files: Array = []
	for path: String in paths:
		if not _files.has(path):
			continue
		var diagnostics: Array
		if path.get_extension() == "gd":
			# Compiled when it arrived; the first load has not compiled anything yet.
			if not _script_problems.has(path):
				_script_problems[path] = _compile(_files[path])["diagnostics"]
			diagnostics = _script_problems[path]
		elif _meta[path]["format"] == "":
			continue
		else:
			diagnostics = _diagnose(path)
		files.append({ "path": path, "ok": diagnostics.is_empty(), "diagnostics": diagnostics })
	return files


## Send a report and wait for the server's answer. True if it was recorded.
func _post_report(remote_version: int, files: Array) -> bool:
	while _git_thread != null and _git_thread.is_alive():
		await get_tree().process_frame
	if _git_thread != null:
		_git_thread.wait_to_finish()
		_git_thread = null
	var engine: Dictionary = Engine.get_version_info()
	var labels: Dictionary = { "engine": "Godot %s" % engine.get("string", ""), "plugin": PLUGIN_VERSION, "source": source }
	labels.merge(_git)
	var body: String = JSON.stringify({ "version": remote_version, "labels": labels, "files": files })
	var request := HTTPRequest.new()
	request.max_redirects = 0
	request.timeout = 10.0
	add_child(request)
	var url: String = "%s/raw/%s/reports" % [_server, _project.uri_encode()]
	if request.request(url, ["Authorization: Bearer " + _token, "Content-Type: application/json"], HTTPClient.METHOD_POST, body) != OK:
		request.queue_free()
		return false
	var answer: Array = await request.request_completed
	request.queue_free()
	return answer[0] == HTTPRequest.RESULT_SUCCESS and answer[1] == 200


## Check every file of the newest version once, report the result, and say
## what was found. For a build machine: run `res://addons/beeduck/check.tscn`
## headless, or call this from a scene of your own after your game has added
## its rules with add_check().
##
## Returns { error, version, files, reported }. `error` is set when no check
## could be made (no token, server not reached). `files` holds, for each file
## that is checked, { path, ok, diagnostics }. Files of types the engine does
## not read (plain text) are not listed.
func check_all() -> Dictionary:
	var result: Dictionary = { "error": "", "version": 0, "files": [], "reported": false }
	if source != "cloud" or good != "":
		result["error"] = _setup_problem if _setup_problem != "" else "a check reads the newest version from the server, and this game's content source is \"%s\"" % source
		return result
	while _busy:
		await get_tree().process_frame
	_busy = true
	var problem: String = await _sync()
	_busy = false
	if problem != "":
		result["error"] = problem
		return result
	var paths: Array = _files.keys()
	paths.sort()
	result["version"] = version
	result["files"] = _file_reports(paths)
	if not (result["files"] as Array).is_empty() and _on("BEEDUCK_REPORT", "beeduck/report"):
		result["reported"] = await _post_report(version, result["files"])
	return result


# ---- validation: only content that parses reaches the game -----------------

func _set_error(path: String, message: String) -> void:
	if errors.get(path, "") == message:
		return
	if message == "":
		errors.erase(path)
	else:
		errors[path] = message
		push_warning("BeeDuck: %s: %s. %s" % [path, message, "Keeping the last good version." if _data.has(path) or _scripts.has(path) else "There is no earlier version that worked, so the file has no values yet."])
	_said.clear()
	status_changed.emit()


func _refresh_data(path: String) -> void:
	_talk_data.erase(path)
	if not has_file(path):
		_data.erase(path)
		_set_error(path, "")
		return
	var format: String = _format(path)
	if format == "talk":
		_data.erase(path)
		push_error("BeeDuck: %s is a dialogue file. Use BeeDuck.open_dialogue(\"%s\") for it." % [path, path])
		return
	if format == "":
		_data.erase(path)
		push_error("BeeDuck: %s is not a data file. Properties work on files whose type is stored as JSON or CSV (set in the editor's File types panel); use get_text() for the rest." % path)
		return
	var parsed: Variant
	if format == "csv":
		parsed = _parse_csv(get_text(path))
	else:
		var parser := JSON.new()
		if parser.parse(get_text(path)) != OK:
			_set_error(path, "line %d: %s" % [parser.get_error_line() + 1, parser.get_error_message()])
			return
		parsed = parser.data
		if not parsed is Dictionary and not parsed is Array:
			_set_error(path, "the top level must be an object or an array")
			return
	# The project's schema first, then the game's own rules: either keeps the last good version in use.
	var problems: Array = []
	for message: String in _schema_problems(path, get_text(path), format):
		problems.append({ "message": message })
	problems.append_array(_broken_rules(path, parsed))
	if not problems.is_empty() and _data.has(path):
		_set_error(path, problems[0]["message"])
		return  # keep the last good version
	_data[path] = _merge(_data.get(path), parsed)
	# With nothing good to fall back on, the content is used and the problem still shown.
	_set_error(path, "" if problems.is_empty() else problems[0]["message"])


## Copy `new` into `old` without replacing containers, so references held by
## the game see the new values.
static func _merge(old: Variant, new: Variant) -> Variant:
	if old is Dictionary and new is Dictionary:
		for key: Variant in old.keys():
			if not new.has(key):
				old.erase(key)
		for key: Variant in new:
			old[key] = _merge(old.get(key), new[key])
		return old
	if old is Array and new is Array:
		old.resize(new.size())
		for i: int in new.size():
			old[i] = _merge(old[i], new[i])
		return old
	return new


## Rows keyed by the first column. Cells that look like numbers or booleans
## become numbers or booleans.
## The cells of a CSV file, row by row, as text.
static func _csv_cells(text: String) -> Array:
	var rows: Array = []
	var row: Array = []
	var cell: String = ""
	var quoted: bool = false
	var i: int = 0
	text = text.replace("\r\n", "\n")
	while i < text.length():
		var c: String = text[i]
		if quoted:
			if c == '"' and i + 1 < text.length() and text[i + 1] == '"':
				cell += '"'
				i += 1
			elif c == '"':
				quoted = false
			else:
				cell += c
		elif c == '"' and cell == "":
			quoted = true
		elif c == ",":
			row.append(cell)
			cell = ""
		elif c == "\n":
			row.append(cell)
			rows.append(row)
			row = []
			cell = ""
		else:
			cell += c
		i += 1
	if cell != "" or not row.is_empty():
		row.append(cell)
		rows.append(row)

	return rows


## A CSV file as the game reads it: each row a Dictionary named by the header
## row, under the value of its first cell.
static func _parse_csv(text: String) -> Dictionary:
	var rows: Array = _csv_cells(text)
	var table: Dictionary = {}
	if rows.is_empty():
		return table
	var header: Array = rows[0]
	for r: int in range(1, rows.size()):
		var cells: Array = rows[r]
		if cells.size() == 1 and cells[0] == "":
			continue  # blank line
		var record: Dictionary = {}
		for column: int in header.size():
			record[str(header[column]).strip_edges()] = _csv_value(cells[column] if column < cells.size() else "")
		table[str(cells[0])] = record
	return table


## A CSV file as a schema sees it: every row in order, each a Dictionary named
## by the header row and holding only the cells the row has. Two rows with the
## same first cell are both here, which they are not in what the game reads.
static func _csv_rows(text: String) -> Array:
	var rows: Array = _csv_cells(text)
	var records: Array = []
	if rows.is_empty():
		return records
	var header: Array = rows[0]
	for r: int in range(1, rows.size()):
		var cells: Array = rows[r]
		var record: Dictionary = {}
		for column: int in mini(header.size(), cells.size()):
			record[str(header[column])] = _csv_value(cells[column])
		records.append(record)
	return records


static func _csv_value(cell: String) -> Variant:
	var trimmed: String = cell.strip_edges()
	if trimmed.is_valid_int():
		return trimmed.to_int()
	if trimmed.is_valid_float():
		return trimmed.to_float()
	if trimmed == "true" or trimmed == "false":
		return trimmed == "true"
	return cell
