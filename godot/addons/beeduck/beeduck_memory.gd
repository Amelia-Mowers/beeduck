class_name BeeDuckMemory extends RefCounted
## The variables dialogue files declare, for the whole project.
##
## A dialogue file declares one with [code]var gold = 10[/code] and changes it
## with [code]set gold -= 3[/code]. The game reads and writes the same values
## here, as properties:
## [codeblock]
## BeeDuck.memory.gold += 5
## if BeeDuck.memory.met_guard: ...
## BeeDuck.memory.changed.connect(func(name: String, value: Variant) -> void: ...)
## [/codeblock]
## A variable holds a plain value: true or false, a number, or text. Every
## change is recorded, whoever makes it, so a conversation that goes back a
## line takes the changes made since back with it.

## A variable's value changed: a set line, the game, the editor, or going back.
signal changed(name: String, value: Variant)

var _sources: Dictionary = {}   # the file (or dialogue) declaring -> { name: starting value }
var _starts: Dictionary = {}    # name -> starting value, across all of them
var _values: Dictionary = {}
var _data_sources: Dictionary = {}  # the file declaring -> { name: path of a data file }
var _data: Dictionary = {}          # name -> path, across all of them
var _watch_sources: Dictionary = {}  # the file declaring -> the keys it asks about with seen("...")
var _watched: Dictionary = {}        # key -> true, across all of them
var _seen: Dictionary = {}           # key -> true: lines shown and choices taken, among those asked about
var _journal: Array = []        # [name, the value before], oldest first
var _dropped: int = 0           # how many old entries were let go
const JOURNAL_MAX := 4000


## The variables one file declares, replacing what it declared before. A new
## variable starts from its starting value at once, in conversations already
## going and in a game loaded from an older save. One still at its starting
## value follows that value when it is edited.
func declare(source: String, starts: Dictionary) -> void:
	if starts.is_empty():
		_sources.erase(source)
	else:
		_sources[source] = starts
	var before: Dictionary = _starts
	_starts = {}
	var sources: Array = _sources.keys()
	sources.sort()
	for from: String in sources:
		for name: String in _sources[from]:
			if not _starts.has(name):
				_starts[name] = _sources[from][name]
	for name: String in _starts:
		if not _values.has(name) or _kind(_values[name]) != _kind(_starts[name]) or (before.has(name) and _same(_values[name], before[name]) and not _same(before[name], _starts[name])):
			_values[name] = _starts[name]
			changed.emit(name, _starts[name])
		elif _starts[name] is int and _values[name] is float and _values[name] == floorf(_values[name]):
			_values[name] = int(_values[name])


## The data files one dialogue file names ([code]data items = "data/items.csv"[/code]),
## replacing what it named before. Dialogue reads them by these names and does not change them.
func declare_data(source: String, names: Dictionary) -> void:
	if names.is_empty():
		_data_sources.erase(source)
	else:
		_data_sources[source] = names
	_data = {}
	var sources: Array = _data_sources.keys()
	sources.sort()
	for from: String in sources:
		for name: String in _data_sources[from]:
			if not _data.has(name):
				_data[name] = _data_sources[from][name]


## The keys one dialogue file asks about with [code]seen("...")[/code], replacing what it asked
## about before. Only these, and [code][once][/code] choices, are kept track of.
func declare_watched(source: String, keys: Array) -> void:
	if keys.is_empty():
		_watch_sources.erase(source)
	else:
		_watch_sources[source] = keys
	_watched = {}
	for from: String in _watch_sources:
		for key: String in _watch_sources[from]:
			_watched[key] = true


## A line was shown or a choice taken. Kept only if some dialogue asks about it, or
## [param always] (a [code][once][/code] choice).
func see(key: String, always: bool = false) -> void:
	if _seen.has(key) or not (always or _watched.has(key)):
		return
	_seen[key] = true
	_journal.append(["@seen:" + key, null])


## Say that a line was seen, or was not, whatever happened: for the editor, and for a game
## that wants a [code][once][/code] line said again. Going back takes it back.
func set_seen(key: String, on: bool) -> void:
	if _seen.has(key) == on:
		return
	_journal.append(["@seen:" + key, not on])
	if on:
		_seen[key] = true
	else:
		_seen.erase(key)


## The keys of the lines seen, among those kept track of.
func seen_keys() -> Array:
	var keys: Array = _seen.keys()
	keys.sort()
	return keys


## Whether a line was shown or a choice taken, by its key: what [code]seen("...")[/code] in dialogue gives.
## False for a key no dialogue asks about, which is not kept track of.
func was_seen(key: String) -> bool:
	return _seen.has(key)


## The file that declares a variable or names a data file, or "" if none does.
func source_of(name: String) -> String:
	for sources: Dictionary in [_sources, _data_sources]:
		var from: Array = sources.keys()
		from.sort()
		for source: String in from:
			if sources[source].has(name):
				return source
	return ""


## The data file a name stands for, or "" if it is not a data name.
func data_path(name: String) -> String:
	return _data.get(name, "")


## The data files dialogue names: name -> path.
func data_names() -> Dictionary:
	return _data.duplicate()


static func _same(a: Variant, b: Variant) -> bool:
	return typeof(a) == typeof(b) and a == b


## The names declared, in alphabetical order.
func names() -> Array:
	var all: Array = _starts.keys()
	all.sort()
	return all


func has(name: String) -> bool:
	return _starts.has(name)


## A variable's value, or null if there is none by that name.
func value(name: String) -> Variant:
	return _values.get(name) if _starts.has(name) else null


## Put variables back to the values they start from: the [code]temp[/code] ones, when a conversation starts.
func restart(names: Array) -> void:
	for name: String in names:
		if _starts.has(name):
			set_value(name, _starts[name])


## Why a value cannot go into a variable, or "" if it can: it has to be declared,
## and stay the kind of thing it started as.
func refusal(name: String, value: Variant) -> String:
	if not _starts.has(name):
		return "There is no variable named \"%s\". Declare it in a dialogue file with: var %s = 0" % [name, name]
	var kind: String = _kind(_starts[name])
	if _kind(value) != kind:
		return "\"%s\" holds %s, and %s is not that." % [name, kind, str(value) if _kind(value) != "" else "a %s" % type_string(typeof(value))]
	return ""


static func _kind(value: Variant) -> String:
	match typeof(value):
		TYPE_BOOL: return "true or false"
		TYPE_INT, TYPE_FLOAT: return "a number"
		TYPE_STRING, TYPE_STRING_NAME: return "text"
	return ""


## Change a variable. False, with an error, if it is not declared or the value is the wrong kind.
func set_value(name: String, value: Variant) -> bool:
	var why: String = refusal(name, value)
	if why != "":
		push_error("BeeDuck: " + why)
		return false
	if value is StringName:
		value = String(value)
	if _same(_values[name], value):
		return true
	_journal.append([name, _values[name]])
	if _journal.size() > JOURNAL_MAX:
		_journal = _journal.slice(JOURNAL_MAX / 2)
		_dropped += JOURNAL_MAX / 2
	_values[name] = value
	changed.emit(name, value)
	return true


## A point in the record of changes, to go back to with [method undo_to].
func mark() -> int:
	return _dropped + _journal.size()


## Take back every change made since [param point], newest first.
func undo_to(point: int) -> void:
	while _dropped + _journal.size() > point and not _journal.is_empty():
		var entry: Array = _journal.pop_back()
		if entry[0].begins_with("@seen:"):
			if entry[1] == true:
				_seen[entry[0].substr(6)] = true
			else:
				_seen.erase(entry[0].substr(6))
			continue
		if _starts.has(entry[0]) and not _same(_values[entry[0]], entry[1]):
			_values[entry[0]] = entry[1]
			changed.emit(entry[0], entry[1])


## Every variable and its value.
func variables() -> Dictionary:
	var out: Dictionary = {}
	for name: String in _starts:
		out[name] = _values[name]
	return out


## Everything to keep in a save file: every variable and its value, and under "@seen" the keys
## of the lines seen that dialogue asks about, when there are any.
func save() -> Dictionary:
	var out: Dictionary = variables()
	if not _seen.is_empty():
		out["@seen"] = _seen.keys()
	return out


## Take the values from a save file. A variable the save does not have goes
## back to its starting value; one the project no longer declares is left out.
## Numbers that were whole when declared come back whole (JSON has one kind of number).
func restore(saved: Dictionary) -> void:
	_journal = []
	_dropped = 0
	_seen = {}
	if saved.get("@seen") is Array:
		for key: Variant in saved["@seen"]:
			_seen[str(key)] = true
	for name: String in _starts:
		var value: Variant = saved.get(name, _starts[name])
		if _kind(value) != _kind(_starts[name]):
			value = _starts[name]
		if _starts[name] is int and value is float and value == floorf(value):
			value = int(value)
		if not _same(_values[name], value):
			_values[name] = value
			changed.emit(name, value)
	# A value for a variable not declared yet is kept for when it is: the save may be read
	# before the project's files have all arrived.
	for name: Variant in saved:
		if name is String and not _starts.has(name) and _kind(saved[name]) != "":
			_values[name] = saved[name]


## Every variable back to its starting value.
func reset() -> void:
	for name: String in _values.keys():
		if not _starts.has(name):
			_values.erase(name)
	restore({})


func _get(property: StringName) -> Variant:
	return _values[String(property)] if _starts.has(String(property)) else null


func _set(property: StringName, value: Variant) -> bool:
	if not _starts.has(String(property)):
		return false
	set_value(String(property), value)
	return true
