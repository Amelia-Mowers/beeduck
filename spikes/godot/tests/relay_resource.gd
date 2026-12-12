## Stand-in for the generic relay resource from the design notes: one Resource
## class with an exported path that relays property reads to live data.
class_name RelayResource extends Resource

static var live_data: Dictionary = {}

@export var path: String = ""


func _get(property: StringName) -> Variant:
	var node: Variant = live_data.get(path, {})
	if node is Dictionary and node.has(String(property)):
		return node[String(property)]
	return null
