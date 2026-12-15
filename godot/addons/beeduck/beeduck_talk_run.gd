class_name BeeDuckTalkRun extends RefCounted
## One conversation in progress. Made by [method BeeDuckTalk.start].
##
## The run shows one line at a time and waits: call [method advance], or
## [method choose] when the line has choices. It draws nothing; connect to its
## signals and show the line however the game shows dialogue.
##
## While someone edits the file, the run keeps its place. If the line on
## screen is edited, [signal line_changed] says so. If it is deleted, the run
## goes back to the line before it and shows that again.

## A line to show: [code]{ "key", "speaker", "text", "plain", "parts", "marks", "tags", "properties", "choices", "label", "sections", "repeated" }[/code].
## The words come in three forms (see [method BeeDuckTalk.read_text]): [code]text[/code] is BBCode for a
## RichTextLabel, [code]plain[/code] the words alone, and [code]parts[/code] each run of words with the
## properties written around it: [code][wavy]so[/code] gives [code]{ "text": "so", "properties": { "wavy": true } }[/code].
## A [code][#tag][/code] in the middle of the words is taken out and listed in [code]marks[/code] as
## [code]{ "at", "name", "value" }[/code], [code]at[/code] counting the letters of [code]plain[/code] before it.
## The line's own tags, written after the speaker, are in [code]tags[/code] as written and in
## [code]properties[/code] by name: [code][#mood=happy][/code] is [code]{ "mood": "happy" }[/code].
## Each choice is [code]{ "key", "text", "plain", "parts", "marks", "tags", "properties", "allowed" }[/code]. A choice whose [code][if][/code] is false
## is there with allowed false, to show greyed out; one whose [code][show_if][/code] is false is left out.
signal line_shown(line: Dictionary)
## The line on screen was edited, or its choices were: show it again.
signal line_changed(line: Dictionary)
## A [code]$>[/code] line started something that takes time (true), or it finished (false).
## While waiting, [method advance] and [method choose] do nothing.
signal waiting_changed(waiting: bool)
## The conversation is over. [param reason] is "" when it simply ended.
signal ended(reason: String)
## An expression failed. The conversation carries on: a condition counts as
## false, a value is left as written, a mutation is skipped.
signal problem(message: String)
## A walk along a route (see [method walk]) is over: it arrived, or [param why] says why not.
signal walked(arrived: bool, why: String)
signal _settled

var talk: BeeDuckTalk
## The line being shown; empty before [method begin] and after the end.
var line: Dictionary = {}
var waiting: bool = false
var finished: bool = false
## True while the conversation is being walked along a route: lines passed on the way are not shown.
var walking: bool = false
## How many steps of the route are still to take.
var walk_left: int = 0
## Where the conversation is, to keep in a save file and hand to
## [method BeeDuckTalk.start_at]: the key of the line on screen, after the
## keys of any jump-and-returns it is inside.
var position: Array:
	get:
		var keys: Array = _stack.duplicate()
		if not line.is_empty():
			keys.append(line["key"])
		return keys

var _names: Lookup
var _program: Dictionary
var _stack: Array = []
var _start_section: String
var _start_keys: Array
var _id: int = -1
var _choice_firsts: Array = []
var _choice_onces: Array = []
var _busy: bool = false
var _history: Array = []   # the lines shown, oldest first: { key, stack, mark }, mark being the point in memory's record
var _backing: bool = false
var _carried: String = ""  # the key of the line whose words stay up while choices that stand alone are offered
## True when [method back] has an earlier line to go to.
var can_go_back: bool:
	get:
		return not finished and _history.size() >= 2
var _stale: bool = false
var _begun: bool = false
var _start_values: Dictionary = {}
var _named_start: bool = false  # the game asked for a label or section by name, which may have to be marked [entry]
var _file: String = ""  # the file the step being run is written in
var _walk_picks: Array = []  # which of the % lines to say on the way to the next line, in order
var _walk_stop: bool = false


## Resolves the names an expression uses: this conversation's own, then the
## project's variables, then the registered ones, then autoloads.
class Lookup extends RefCounted:
	var locals: Dictionary = {}
	## For a set line: variables and nothing else.
	var variables_only: bool = false
	var missing: Array = []
	## Names that were given, but for an object that has since been freed.
	var gone: Array = []
	## Data names whose file could not be read.
	var unread: Array = []
	## What the file being run can name of the project's variables and data, when [member scoped].
	var scope: Dictionary = {}
	var scoped: bool = false
	## Variables and data used that are declared in a file the one being run does not import.
	var hidden: Array = []

	## seen("k3f9x2") in an expression: whether that line was shown, or that choice taken.
	func seen(key: String) -> bool:
		return BeeDuckTalk.memory.was_seen(key)

	func _get(property: StringName) -> Variant:
		var name := String(property)
		# True in the editor's preview, false here: for a condition the preview cannot judge by itself.
		if name == "preview":
			return false
		if scoped and not scope.has(name) and (BeeDuckTalk.memory.has(name) or BeeDuckTalk.memory.data_path(name) != ""):
			hidden.append(name)
			return null
		if (variables_only or not locals.has(name)) and BeeDuckTalk.memory.has(name):
			return BeeDuckTalk.memory.value(name)
		# The project's data, by the name a dialogue file gave it: read, never changed.
		var data_path: String = BeeDuckTalk.memory.data_path(name)
		if data_path != "":
			var hub: Node = (Engine.get_main_loop() as SceneTree).root.get_node_or_null("BeeDuck") if Engine.get_main_loop() is SceneTree else null
			var value: Variant = hub.talk_data(data_path) if hub != null else null
			if value == null:
				unread.append([name, data_path, hub.explain(data_path) if hub != null else "the BeeDuck autoload is not there"])
			return value
		if variables_only:
			if name != "script":
				missing.append(name)
			return null
		for given: Dictionary in [locals, BeeDuckTalk.registered]:
			if given.has(name):
				if typeof(given[name]) == TYPE_OBJECT and not is_instance_valid(given[name]):
					gone.append(name)
					return null
				return given[name]
		if ProjectSettings.has_setting("autoload/" + name):
			var loop: MainLoop = Engine.get_main_loop()
			if loop is SceneTree:
				var node: Node = loop.root.get_node_or_null(name)
				if node:
					return node
		if name != "script":
			missing.append(name)
		return null


func _init(from: BeeDuckTalk, names: Dictionary, section: String, keys: Array) -> void:
	talk = from
	_program = talk._program
	_names = Lookup.new()
	_names.locals = names
	_file = talk.path
	_start_section = section
	_start_keys = keys
	talk.changed.connect(_on_changed)


## Show the first line. Call this after connecting to the signals.
func begin() -> void:
	if _begun:
		return
	_begun = true
	talk._runs.append(weakref(self))
	BeeDuckTalk.memory.changed.connect(_on_memory)
	if not _start_keys.is_empty():
		var keys: Array = _start_keys.duplicate()
		var key: String = keys.pop_back()
		_stack = keys
		if not _program["keys"].has(key):
			_end("The line this conversation was on is no longer in %s." % _where())
			return
		_show(_program["keys"][key], false)
		return
	# A new conversation: its temp variables start again, and then the game's own values for this one go in.
	BeeDuckTalk.memory.restart(_program["temps"])
	for name: String in _start_values:
		BeeDuckTalk.memory.set_value(name, _start_values[name])
	var start: Variant = _aim(talk.path, _start_section)
	if start is String:
		_end(start)
		return
	# Starting where the file does not say a conversation starts: nothing, a warning, or refused, as the project chooses.
	var entries: String = str(ProjectSettings.get_setting("beeduck/talk_entries", "off"))
	if _named_start and entries != "off" and not _start_section.contains("/") and not talk.entry_names().has(_start_section):
		var said: String = "%s is not marked as a place conversations start from in %s. Write [entry] after its name: %s%s [entry]" % [_start_section, _where(), "~ " if talk.label_names().has(_start_section) else "@", _start_section]
		if entries == "strict":
			push_error("BeeDuck Talk: " + said)
			_end(said)
			return
		push_warning("BeeDuck Talk: " + said)
	_go(start)


## Go on to what follows the line on screen. Returns false, and does nothing,
## if the line has a choice that can be taken, if the run is waiting, or if it
## is over. A line whose choices are all not allowed can be gone on from: the
## run has said so with [signal problem].
func advance() -> bool:
	if finished or waiting or _busy or line.is_empty() or line["choices"].any(func(choice: Dictionary) -> bool: return choice["allowed"]):
		return false
	_leave()
	_go(_program["nodes"][_id]["next"])
	return true


## Take one of the choices of the line on screen: its place in
## [code]line.choices[/code], its key, or the choice itself. A choice that is not allowed cannot be taken.
func choose(choice: Variant) -> bool:
	if finished or waiting or _busy or line.is_empty():
		return false
	var index: int = -1
	if choice is int:
		index = choice
	else:
		var key: Variant = choice.get("key") if choice is Dictionary else choice
		for i: int in line["choices"].size():
			if line["choices"][i]["key"] == key:
				index = i
	if index < 0 or index >= _choice_firsts.size() or not line["choices"][index]["allowed"]:
		return false
	_leave()
	BeeDuckTalk.memory.see(line["choices"][index]["key"], _choice_onces[index])
	_go(_choice_firsts[index])
	return true


## Go straight to a line, by its key (or the key of one of its choices), and
## show it. Any jump-and-returns the conversation was inside are forgotten.
## Nothing between here and there runs. Returns false if the line is not in
## the file, or a slow [code]$>[/code] is in the middle of running.
func jump_to(key: String) -> bool:
	if finished or _busy or not _program["keys"].has(key):
		return false
	_begun = true
	_leave()
	_carried = ""
	_stack.clear()
	_show(_program["keys"][key], false)
	return true


## Start the conversation again: where it started, or at [param section] (a label or section
## of its file; "" is the start of the file). Its temp variables start again, the values it
## was started with go back in, and the lines it showed are forgotten: there is no going back
## past this. False, and nothing happens, if it is over, a slow [code]$>[/code] is in the
## middle of running, or there is no such place.
func restart(section: Variant = null) -> bool:
	if finished or _busy:
		return false
	# No name is the start of the file.
	var from: String = _start_section if not (section is String) else section if section != "" else _program["first"]
	var start: Variant = _aim(talk.path, from)
	if start is String:
		problem.emit(start)
		return false
	if not _begun:
		_begun = true
		talk._runs.append(weakref(self))
		BeeDuckTalk.memory.changed.connect(_on_memory)
	_leave()
	_carried = ""
	_stack.clear()
	_history.clear()
	BeeDuckTalk.memory.restart(_program["temps"])
	for name: String in _start_values:
		BeeDuckTalk.memory.set_value(name, _start_values[name])
	_go(start)
	return true


## Walk a route the editor found (Path here): each step goes on from the line or takes a
## choice, as a player would, so every [code]set[/code] and [code]$>[/code] on the way is done
## and waited for. The lines passed are not shown: [signal line_shown] comes once, for the
## line arrived at. [param acts] are [code]{ "choose": key, "picks": [...] }[/code], without
## "choose" to go on; "picks" say which of the [code]%[/code] lines are said before the next line.
## [param from], if given, starts the conversation again first: [code]{ "section", "picks" }[/code].
## The walk stops, and says why with [signal walked], if the game does not offer what the
## route takes: a condition came out differently here than the editor could know.
func walk(acts: Array, target: String = "", from: Variant = null) -> bool:
	if finished or _busy or walking:
		return false
	walking = true
	_walk_stop = false
	walk_left = acts.size() + (1 if from is Dictionary else 0)
	var why: String = ""
	if from is Dictionary:
		_walk_picks = (from.get("picks", []) as Array).duplicate()
		if not restart(str(from.get("section", ""))):
			why = "The conversation could not be started again there."
		while why == "" and _busy and not finished:
			await _settled
	for at: int in acts.size():
		if why != "" or finished:
			break
		if _walk_stop:
			why = "Stopped."
			break
		walk_left = acts.size() - at
		var act: Dictionary = acts[at]
		_walk_picks = (act.get("picks", []) as Array).duplicate()
		var here: String = line.get("plain", "")
		if not (choose(str(act["choose"])) if act.has("choose") else advance()):
			why = "The game went another way at \"%s\": %s. A condition came out differently in the game." % [here, "the choice the route takes is not offered" if act.has("choose") else "there is a choice to take"]
			break
		while _busy and not finished:
			await _settled
	if why == "" and (finished or (target != "" and _program["keys"].get(target, -2) != _id)):
		why = "The conversation ended on the way." if finished else "The game went another way, and is on \"%s\"." % line.get("plain", "")
	walking = false
	walk_left = 0
	_walk_picks = []
	if not finished and not line.is_empty():
		line_shown.emit(line)
	walked.emit(why == "", why)
	return why == ""


## Stop a walk after the step it is on.
func stop_walk() -> void:
	_walk_stop = true


## The conversation is leaving the line on screen: going back to it puts the variables
## back as they are now, so what changed while it was showing is kept.
func _leave() -> void:
	if not _history.is_empty():
		_history.back()["mark"] = BeeDuckTalk.memory.mark()


## Go back to the line shown before this one, with the variables as they were when the
## conversation left it: every change made since is taken back, whoever made it. What
## [code]$>[/code] lines did to the game is not. False if there is no earlier line, or the run is waiting or over.
func back() -> bool:
	if finished or waiting or _busy or _history.size() < 2:
		return false
	_busy = true
	var here: Dictionary = _history.pop_back()
	# An earlier line that was deleted since is passed over.
	while _history.size() > 1 and not _program["keys"].has(_history.back()["key"]):
		_history.pop_back()
	var to: Dictionary = _history.back()
	if not _program["keys"].has(to["key"]):
		_history.append(here)
		_busy = false
		return false
	BeeDuckTalk.memory.undo_to(to["mark"])
	_stack = to["stack"].duplicate()
	_carried = to["carried"]
	_busy = false
	_backing = true
	_show(_program["keys"][to["key"]], false)
	_backing = false
	return true


## The variables this conversation's file can name, with what they hold now: its own and those of
## the files it imports. Changes are in [code]BeeDuck.memory[/code] as they happen; this is the
## part of it a game might want when the conversation is over.
func values() -> Dictionary:
	var out: Dictionary = {}
	for name: String in _program["scope"].get(talk.path, {}):
		if BeeDuckTalk.memory.has(name):
			out[name] = BeeDuckTalk.memory.value(name)
	return out


## End the conversation now.
func stop(reason: String = "") -> void:
	_end(reason)


func _where() -> String:
	return _file if _file != "" else "this dialogue"


## Where a jump written in a file goes: the step, or (a String) why there is none.
func _aim(file: String, target: String) -> Variant:
	var said: String = file if file != "" else "this dialogue"
	if not target.contains("/"):
		return _program["starts"].get(BeeDuckTalk.place(file, target), "There is no label or section named %s in %s." % [target, said])
	var name: String = target.get_slice("/", 0)
	var label: String = target.get_slice("/", 1)
	var other: Variant = _program["imports"].get(file, {}).get(name)
	if other == null:
		return "Nothing is imported as %s in %s." % [name, said]
	if not _program["imports"].has(other):
		return "%s imports %s, and the project has no dialogue file there." % [said, other]
	return _program["starts"].get(BeeDuckTalk.place(other, label), "There is no label or section named %s in %s." % [label, other])


## The step being run is in this file: what it says is wrong is said of that file, and it names what that file can.
func _enter(node: Dictionary) -> void:
	_file = node["file"]
	_names.scope = _program["scope"].get(_file, {})
	_names.scoped = _program["scope"].has(_file)


func _set_waiting(value: bool) -> void:
	if waiting != value:
		waiting = value
		waiting_changed.emit(value)


func _fail(message: String, at: int) -> void:
	var said: String = "%s line %d: %s" % [_where(), at + 1, message]
	push_error("BeeDuck Talk: " + said)
	problem.emit(said)


func _end(reason: String) -> void:
	if finished:
		return
	finished = true
	line = {}
	_id = -1
	_set_waiting(false)
	if talk.changed.is_connected(_on_changed):
		talk.changed.disconnect(_on_changed)
	if BeeDuckTalk.memory.changed.is_connected(_on_memory):
		BeeDuckTalk.memory.changed.disconnect(_on_memory)
	if _begun:
		talk.run_moved.emit("")
	ended.emit(reason)


## Walk from one step to the next until there is a line to show or nothing left.
func _go(id: int) -> void:
	_busy = true
	while not finished:
		if id < 0:
			# The end of the file, or => END: back to whoever jumped here meaning to return, or the end.
			id = _return()
			if id < 0:
				_end("")
			continue
		var node: Dictionary = _program["nodes"][id]
		_enter(node)
		if node["kind"] == "line" and node["once"] and BeeDuckTalk.memory.was_seen(node["key"]):
			id = node["next"]  # said once already
			continue
		match node["kind"]:
			"once":
				# Gone through the first time, and passed over after that.
				if BeeDuckTalk.memory.was_seen(node["key"]):
					id = node["next"]
				else:
					BeeDuckTalk.memory.see(node["key"], true)
					id = node["first"]
			"line", "choices":
				# Choices that stand alone (something ran between them and the line before) are offered
				# under the words already on screen.
				if node["kind"] == "line":
					_carried = ""
				elif not line.is_empty() and not line["repeated"]:
					_carried = line["key"]
				# Not busy while the line is shown, so whoever hears of it can go straight on: advance() or choose().
				_busy = false
				if _show(id, false):
					break
				_busy = true
				id = node["next"]  # choices that are all hidden: nothing to stop for
			"open":
				id = node["next"]
			"close":
				# The end of a section that was jumped to with =>< : back to the line after that jump.
				var came: Variant = _program["returns"].get(_stack.back()) if not _stack.is_empty() else null
				if came != null and _aim(_program["nodes"][came]["file"], _program["nodes"][came]["target"]) is int and _aim(_program["nodes"][came]["file"], _program["nodes"][came]["target"]) == _program["starts"].get(BeeDuckTalk.place(node["file"], node["name"])):
					id = _return()
				else:
					id = node["next"]
			"mutation":
				await _mutate(node["code"], node["line"])
				id = node["next"]
			"set":
				_set_variable(node)
				id = node["next"]
			"random":
				# One of those whose condition holds, each with as much of the chance as its weight.
				var among: Array = node["options"].filter(func(option: Dictionary) -> bool: return not (option["spent"] != null and BeeDuckTalk.memory.was_seen(option["spent"])) and (option["code"] == null or _true(option["code"], option["line"])))
				var total: float = 0.0
				for option: Dictionary in among:
					total += option["weight"]
				var left: float = (float(BeeDuckTalk.chance.call()) if BeeDuckTalk.chance.is_valid() else randf()) * total
				id = node["next"] if among.is_empty() else among[-1]["first"]
				if walking and among.size() > 1:
					# On a route, the one the route says.
					var pick: int = int(_walk_picks.pop_front()) if not _walk_picks.is_empty() else 0
					id = among[clampi(pick, 0, among.size() - 1)]["first"]
				else:
					for option: Dictionary in among:
						left -= option["weight"]
						if left < 0:
							id = option["first"]
							break
			"if":
				var chosen: int = node["next"]
				for branch: Dictionary in node["branches"]:
					if branch["code"] == null or _true(branch["code"], branch["line"]):
						chosen = branch["first"]
						break
				id = chosen
			"jump":
				if node["target"] == "END":
					if node["all"]:
						_stack.clear()
					id = -1
				else:
					var to: Variant = _aim(node["file"], node["target"])
					if to is String:
						_end(to)
					else:
						if node["returns"]:
							_stack.append(node["key"])
						id = to
	_busy = false
	if _stale:
		_stale = false
		_adopt()
	_settled.emit()


## Where to carry on after a jump-and-return, or -1 if there is none to go back to.
func _return() -> int:
	while not _stack.is_empty():
		var key: String = _stack.pop_back()
		# A way back that was deleted while the player was away is dropped: one level further up.
		if _program["returns"].has(key):
			return _program["nodes"][_program["returns"][key]]["next"]
	return -1


## Show a step. False if there was nothing to show (choices with none on offer).
func _show(id: int, again: bool) -> bool:
	var node: Dictionary = _program["nodes"][id]
	_enter(node)
	var shown: Dictionary = _render(node)
	# Choices were written here and the player can take none of them: say so. The conversation is not
	# left stuck: with nothing else to show it goes on by itself, and otherwise advance() goes on.
	if not node["choices"].is_empty() and not shown["choices"].any(func(choice: Dictionary) -> bool: return choice["allowed"]):
		_fail("None of the choices here can be taken, so the conversation goes on to the line after them. Leave one choice that is always there, or write what should happen when none is.", node["choices"][0]["line"])
	if node["kind"] == "choices" and shown["choices"].is_empty():
		return false
	_id = id
	_choice_firsts = shown["_firsts"]
	_choice_onces = shown["_onces"]
	shown.erase("_firsts")
	shown.erase("_onces")
	# Being inside a once block, however the conversation got there, is having gone through it.
	for key: String in node["within"]:
		BeeDuckTalk.memory.see(key, true)
	var same: bool = again and shown == line
	line = shown
	if again:
		if not same:
			line_changed.emit(line)
	else:
		if not _backing:
			if node["kind"] == "line":
				BeeDuckTalk.memory.see(node["key"], node["once"])
			_history.append({ "key": line["key"], "stack": _stack.duplicate(), "mark": BeeDuckTalk.memory.mark(), "carried": _carried })
			if _history.size() > 500:
				_history.pop_front()
		if not walking:
			line_shown.emit(line)
		talk.run_moved.emit(line["key"])
	return true


func _render(node: Dictionary) -> Dictionary:
	var choices: Array = []
	var firsts: Array = []
	var onces: Array = []
	for choice: Dictionary in node["choices"]:
		if choice["once"] and BeeDuckTalk.memory.was_seen(choice["key"]):
			continue
		if choice["show"] != null and not _true(choice["show"], choice["line"]):
			continue
		var offered: Dictionary = BeeDuckTalk.read_text(_fill(BeeDuckTalk.words(choice["key"], choice["text"]), choice["line"]))
		offered.merge({
			"key": choice["key"], "tags": choice["tags"].duplicate(), "properties": _properties(choice["tags"]),
			"allowed": choice["code"] == null or _true(choice["code"], choice["line"]),
		})
		choices.append(offered)
		firsts.append(choice["first"])
		onces.append(choice["once"])
	# Choices standing alone have no words of their own: they show those of the line before, if it is still there.
	var words: Dictionary = node
	var repeated: bool = node["kind"] == "choices" and _carried != "" and _program["keys"].has(_carried) and _program["nodes"][_program["keys"][_carried]]["kind"] == "line"
	if repeated:
		words = _program["nodes"][_program["keys"][_carried]]
	var shown: Dictionary = BeeDuckTalk.read_text(_fill(BeeDuckTalk.words(words["key"], words["text"]), words["line"]))
	shown.merge({
		"key": node["key"], "speaker": BeeDuckTalk.read_text(_fill(BeeDuckTalk.words("speaker/" + words["speaker"], words["speaker"]) if words["speaker"] != "" else "", words["line"]))["plain"],
		# A line has the properties of the sections it is in, the innermost winning, and then its own.
		"tags": words["tags"].duplicate(), "properties": _properties(words["inherited"] + words["tags"]), "repeated": repeated,
		"choices": choices, "label": node["section"], "sections": node["sections"].duplicate(), "_firsts": firsts, "_onces": onces,
	})
	return shown


## Tags by name: the value of each, or true for one with none.
func _properties(tags: Array) -> Dictionary:
	var properties: Dictionary = {}
	for tag: String in tags:
		var named: Array = BeeDuckTalk.split_tag(tag)
		properties[named[0]] = named[1]
	return properties


## A text with each {{ }} replaced by its value.
func _fill(text: String, at: int) -> String:
	var out: String = ""
	var from: int = 0
	var open: int = BeeDuckTalk.next_value(text, 0)
	while open >= 0:
		var close: int = text.find("}}", open + 2)
		if close < 0:
			break
		var result: Array = _eval(text.substr(open + 2, close - open - 2).strip_edges(), at)
		out += text.substr(from, open - from) + (str(result[1]) if result[0] else text.substr(open, close + 2 - open))
		from = close + 2
		open = BeeDuckTalk.next_value(text, from)
	return out + text.substr(from)


func _true(code: String, at: int) -> bool:
	var result: Array = _eval(code, at)
	return result[0] and bool(result[1])


## The value of an expression: [ok, value].
func _eval(code: String, at: int) -> Array:
	var expression: Expression = talk._expression(code)
	if expression == null:
		_fail("Godot cannot read \"%s\"." % code, at)
		return [false, null]
	_names.missing.clear()
	_names.gone.clear()
	_names.unread.clear()
	_names.hidden.clear()
	var value: Variant = expression.execute([], _names, false)
	if not _names.hidden.is_empty():
		_fail(_not_imported(_names.hidden[0]), at)
		return [false, null]
	if not _names.unread.is_empty():
		_fail("\"%s\" is %s, which could not be read. %s" % _names.unread[0], at)
		return [false, null]
	if expression.has_execute_failed():
		if not _names.gone.is_empty():
			_fail("\"%s\" was given to this conversation, but the object has since been freed. Register it again when it is made, or call BeeDuck.unregister_name(\"%s\")." % [_names.gone[0], _names.gone[0]], at)
		elif not _names.missing.is_empty():
			if _names.variables_only:
				_fail("A set line works with variables and data only, and \"%s\" is neither. To change the game, use $>." % _names.missing[0], at)
			else:
				_fail("\"%s\" is not a name this conversation knows. Declare it as a variable (var %s = 0), pass it to start(), register it with BeeDuck.register_name(\"%s\", ...), or make it an autoload." % [_names.missing[0], _names.missing[0], _names.missing[0]], at)
		else:
			_fail("\"%s\" failed: %s" % [code, expression.get_error_text()], at)
		return [false, null]
	return [true, value]


func _not_imported(name: String) -> String:
	var from: String = BeeDuckTalk.memory.source_of(name)
	if from.begins_with("@"):
		return "\"%s\" is declared in a dialogue made from text, which is not a file %s can import." % [name, _where()]
	return "\"%s\" is declared in %s, which %s does not import. At the top of the file: import \"%s\" as %s" % [name, from, _where(), from, from.get_file().get_basename().validate_node_name()]


## Carry out a set line: a change to one of the project's variables, worked out from variables alone.
func _set_variable(node: Dictionary) -> void:
	var memory: BeeDuckMemory = BeeDuckTalk.memory
	var name: String = node["name"]
	if _names.scoped and not _names.scope.has(name) and (memory.has(name) or memory.data_path(name) != ""):
		_fail(_not_imported(name), node["line"])
		return
	if memory.data_path(name) != "":
		_fail("\"%s\" is the project's data, which dialogue reads and does not change. Edit %s to change it." % [name, memory.data_path(name)], node["line"])
		return
	if not memory.has(name):
		_fail(memory.refusal(name, null), node["line"])
		return
	_names.variables_only = true
	var result: Array = _eval(node["code"], node["line"])
	_names.variables_only = false
	if not result[0]:
		return
	if not _names.missing.is_empty():
		_fail("A set line works with variables and data only, and \"%s\" is neither. To change the game, use $>." % _names.missing[0], node["line"])
		return
	var value: Variant = result[1]
	if node["op"] != "=":
		var old: Variant = memory.value(name)
		if not ((old is String and value is String and node["op"] == "+=") or ((old is int or old is float) and (value is int or value is float))):
			_fail("%s does not work between %s and %s." % [node["op"], str(old), str(value)], node["line"])
			return
		if (node["op"] == "/=" or node["op"] == "%=") and value is int and old is int and value == 0:
			_fail("Division by zero.", node["line"])
			return
		match node["op"]:
			"+=": value = old + value
			"-=": value = old - value
			"*=": value = old * value
			"/=": value = old / value
			"%=": value = old % value
	var why: String = memory.refusal(name, value)
	if why != "":
		_fail(why, node["line"])
		return
	memory.set_value(name, value)


## Show the line on screen again if it now reads differently: after a change to something it shows.
func refresh() -> void:
	_on_memory("", null)


## A variable changed, by the game or the editor: what is on screen may read differently now.
func _on_memory(_name: String, _value: Variant) -> void:
	if finished or _busy or line.is_empty() or _id < 0:
		return
	_show(_id, true)


## Wait for a value that is a function still running, holding the conversation meanwhile.
func _settle(value: Variant) -> Variant:
	if value is Object and is_instance_valid(value) and value.get_class() == "GDScriptFunctionState":
		_set_waiting(true)
		value = await value.completed
		_set_waiting(false)
	return value


## Carry out a $> line: a call, or setting something.
func _mutate(code: String, at: int) -> void:
	var parts: Dictionary = BeeDuckTalk.split_assignment(code)
	if not parts.is_empty():
		var root: String = parts["left"].strip_edges().get_slice(".", 0).get_slice("[", 0).strip_edges()
		if BeeDuckTalk.memory.data_path(root) != "":
			_fail("\"%s\" is the project's data, which dialogue reads and does not change. Edit %s to change it." % [root, BeeDuckTalk.memory.data_path(root)], at)
			return
	if parts.is_empty():
		var called: Array = _eval(code, at)
		if called[0]:
			await _settle(called[1])
		return
	var result: Array = _eval(parts["right"], at)
	if not result[0]:
		return
	var value: Variant = await _settle(result[1])
	var target: Dictionary = BeeDuckTalk.split_target(parts["left"])
	var owner: Variant = _names.locals
	var key: Variant = target.get("name")
	if target.has("owner"):
		var found: Array = _eval(target["owner"], at)
		if not found[0]:
			return
		owner = found[1]
		if target.has("index"):
			var index: Array = _eval(target["index"], at)
			if not index[0]:
				return
			key = index[1]
	elif not _names.locals.has(key):
		if BeeDuckTalk.memory.has(key):
			_fail("\"%s\" is a variable: change it with \"set %s\", so the change can be undone." % [key, code], at)
		else:
			_fail("\"%s\" cannot be set here. Declare it as a variable (var %s = 0) and change it with set, set something inside an object, as in guard.trust = 1, or pass \"%s\" to start()." % [key, key, key], at)
		return
	if owner == null or (owner is Object and not is_instance_valid(owner)):
		_fail("\"%s\" is nothing, so nothing in it can be set." % target.get("owner", ""), at)
		return
	# A Vector2, a Color and the like are values: what the expression gave is a copy, and setting part of it changes nothing.
	if not (owner is Object or owner is Dictionary or owner is Array):
		_fail("\"%s\" is a %s, which is a value and not an object, so part of it cannot be set. Set the whole of it, as in %s = %s(...)." % [target["owner"], type_string(typeof(owner)), target["owner"], type_string(typeof(owner))], at)
		return
	if owner is Object and not ((key is String or key is StringName) and key in owner):
		_fail("\"%s\" has no \"%s\" to set." % [target["owner"], key], at)
		return
	if owner is Dictionary and parts["op"] != "=" and not owner.has(key):
		_fail("\"%s\" has no \"%s\" yet, so %s has nothing to work on." % [target.get("owner", "this conversation"), key, parts["op"]], at)
		return
	match parts["op"]:
		"=": owner[key] = value
		"+=": owner[key] = owner[key] + value
		"-=": owner[key] = owner[key] - value
		"*=": owner[key] = owner[key] * value
		"/=": owner[key] = owner[key] / value
		"%=": owner[key] = owner[key] % value


func _on_changed() -> void:
	if finished:
		return
	# In the middle of a slow $> the steps being walked are the old ones; take the new at the next line.
	if _busy:
		_stale = true
	else:
		_adopt()


## Take the file's new version, keeping the conversation's place.
func _adopt() -> void:
	var old: Dictionary = _program
	_program = talk._program
	if finished or line.is_empty():
		return
	var key: String = line["key"]
	if _program["keys"].has(key):
		_show(_program["keys"][key], true)
		return
	# The line on screen was deleted. If the line shown before it is still there, go back to that,
	# taking back the changes to variables made since: they happen again on the way forward.
	if _history.size() >= 2 and _program["keys"].has(_history[-2]["key"]) and back():
		return
	# Otherwise the nearest line before it in the file that is still there, or the next one if it was the first of its section.
	var order: Array = old["order"]
	var at: int = -1
	for i: int in order.size():
		if order[i]["key"] == key:
			at = i
	if at >= 0:
		var section: String = order[at]["section"]
		for i: int in range(at - 1, -1, -1):
			if order[i]["section"] == section and _program["keys"].has(order[i]["key"]):
				_show(_program["keys"][order[i]["key"]], false)
				return
		for i: int in range(at + 1, order.size()):
			if order[i]["section"] == section and _program["keys"].has(order[i]["key"]):
				_show(_program["keys"][order[i]["key"]], false)
				return
	_end("The part of %s this conversation was in was deleted." % _where())
