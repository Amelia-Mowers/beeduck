@tool
extends EditorPlugin

const SETTINGS := {
	"beeduck/source": "",
	"beeduck/show_status": true,
	"beeduck/report": true,
	"beeduck/poll_seconds": 3.0,
}


const MENU_ITEM := "Show the BeeDuck panel"

var _dock: Control


func _enable_plugin() -> void:
	add_autoload_singleton("BeeDuck", "res://addons/beeduck/beeduck.gd")


func _disable_plugin() -> void:
	remove_autoload_singleton("BeeDuck")


func _enter_tree() -> void:
	for key: String in SETTINGS:
		if not ProjectSettings.has_setting(key):
			ProjectSettings.set_setting(key, SETTINGS[key])
		ProjectSettings.set_initial_value(key, SETTINGS[key])
	ProjectSettings.add_property_info({
		"name": "beeduck/source",
		"type": TYPE_STRING,
		"hint": PROPERTY_HINT_PLACEHOLDER_TEXT,
		"hint_string": "empty = cloud when a token is present; or local, cloud, good, good-project, snapshot:<name>",
	})
	_dock = preload("res://addons/beeduck/dock.gd").new()
	add_control_to_dock(DOCK_SLOT_RIGHT_BL, _dock)
	# The panel can end up behind another tab or in a hidden corner of a saved layout; this brings it forward.
	add_tool_menu_item(MENU_ITEM, _show_dock)


func _exit_tree() -> void:
	remove_tool_menu_item(MENU_ITEM)
	if _dock:
		remove_control_from_docks(_dock)
		_dock.queue_free()
		_dock = null


## Project > Tools > Show the BeeDuck panel: select the panel's tab and make every container above it visible.
func _show_dock() -> void:
	if not _dock:
		return
	var node: Node = _dock
	while node and node.get_parent():
		var parent: Node = node.get_parent()
		if parent is TabContainer:
			var tab: int = parent.get_tab_idx_from_control(node)
			if tab >= 0:
				parent.current_tab = tab
		if parent is CanvasItem:
			parent.visible = true
		node = parent
	_dock.server_edit.grab_focus()
