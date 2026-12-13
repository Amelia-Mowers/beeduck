class_name BeeDuckData extends Resource
## A data file whose contents read as properties.
##
## Set [member path] to a JSON or CSV file in the project (in the inspector, or
## get one from [code]BeeDuck.open(path)[/code]) and read values with ordinary
## property syntax:
## [codeblock]
## @export var enemies: BeeDuckData      # path = "data/enemies.json"
##
## func _ready() -> void:
##     print(enemies.slime.health)       # reads the current value every time
##     enemies.changed.connect(rebuild)  # for anything derived from the data
## [/codeblock]
## Nested objects are Dictionaries and Arrays, which GDScript also reads with
## dots. They are updated in place, so [code]var slime = enemies.slime[/code]
## keeps showing current values. A CSV file reads as rows keyed by its first
## column: [code]items.sword.damage[/code].
##
## A top-level key that collides with one of this object's own names (path,
## data, changed, resource_name and the like) is read as [code]enemies.data["path"][/code].
##
## There is no autocomplete or type checking on these properties. Reading a
## key that does not exist is an error in debug builds and returns null.

## Path of the file inside the project, for example "data/enemies.json".
@export var path: String = "":
	set(value):
		path = value
		_connect()

var _connected: bool = false


## The whole file: a Dictionary, or an Array for a JSON file whose top level is a list.
var data: Variant:
	get:
		var hub: Node = _hub()
		return hub.get_data(path) if hub and path != "" else null


## True if the top level has this key (or, for a list, this index).
func has(key: Variant) -> bool:
	var root: Variant = data
	if root is Dictionary:
		return root.has(key)
	return root is Array and key is int and key >= 0 and key < root.size()


func _get(property: StringName) -> Variant:
	var key: String = String(property)
	var root: Variant = data
	if root is Dictionary and root.has(key):
		return root[key]
	# Signals and methods (enemies.changed, enemies.has) are looked up after this; let them through.
	if has_signal(property) or has_method(property):
		return null
	# The engine probes resources for some names of its own; only report keys a game would ask for.
	if OS.is_debug_build() and not Engine.is_editor_hint() and not key.begins_with("_") and not key.contains("/") and _hub() != null:
		var hub: Node = _hub()
		if path != "" and not hub.has_file(path):
			# Say why the whole file is missing; "has no slime" would send people looking in the wrong place.
			var why: String = hub.last_error if hub.last_error != "" else "the project has no file with that path"
			push_error("BeeDuck: %s is not loaded (%s), so it has no \"%s\"." % [path, why, key])
		else:
			push_error("BeeDuck: %s has no \"%s\"." % [path if path != "" else "(a BeeDuckData with no path)", key])
	return null


func _hub() -> Node:
	var loop: MainLoop = Engine.get_main_loop()
	return (loop as SceneTree).root.get_node_or_null("BeeDuck") if loop is SceneTree else null


func _connect() -> void:
	var hub: Node = _hub()
	if _connected or hub == null:
		return
	_connected = true
	hub.file_changed.connect(func(changed_path: String) -> void:
		if changed_path == path:
			emit_changed())
