extends CanvasLayer
## A small corner label showing where content comes from. Add it to a scene, or
## let the demo do it. Hidden in release builds and when beeduck/show_status is off.

var _label := Label.new()


func _ready() -> void:
	layer = 128
	visible = OS.is_debug_build() and bool(ProjectSettings.get_setting("beeduck/show_status", true))
	_label.position = Vector2(8, 6)
	_label.add_theme_font_size_override("font_size", 12)
	_label.add_theme_color_override("font_outline_color", Color.BLACK)
	_label.add_theme_constant_override("outline_size", 4)
	add_child(_label)
	BeeDuck.status_changed.connect(_refresh)
	_refresh()


func _refresh() -> void:
	var text: String = "BeeDuck: " + BeeDuck.describe()
	for path: String in BeeDuck.errors:
		text += "\n%s: %s" % [path, BeeDuck.errors[path]]
	_label.text = text
	_label.modulate = Color(1.0, 0.75, 0.4) if BeeDuck.stale or not BeeDuck.errors.is_empty() else Color(0.8, 1.0, 0.8)
