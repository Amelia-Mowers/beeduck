@tool
extends EditorPlugin

const SETTINGS := {
	"beeduck/source": "",
	"beeduck/show_status": true,
	"beeduck/report": true,
	"beeduck/poll_seconds": 3.0,
	"beeduck/push": true,
	"beeduck/live_scripts": true,
	"beeduck/talk_entries": "off",
	"beeduck/editor_key": "F9",
}


const MENU_ITEM := "Open BeeDuck settings"
const SCREEN_NAME := "BeeDuck"
## The mark shown on the tab, drawn here so it needs no imported file.
const MARK := """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><path d="M98 50 L124 64 L98 78 Z" fill="#e8742a"/><path d="M56 16 L98 40 L98 88 L56 112 L14 88 L14 40 Z" fill="#f2b632"/><path d="M30 26 h12 v76 h-12 z M52 16 h12 v96 h-12 z" fill="#3c3836"/><circle cx="80" cy="54" r="6" fill="#3c3836"/></svg>"""

var _screen: Control
var _icon: Texture2D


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
	# The settings are set once and rarely touched again, so they get a page of
	# their own beside 2D, 3D and Script and take no room from the docks.
	_screen = _build_screen()
	EditorInterface.get_editor_main_screen().add_child(_screen)
	_make_visible(false)
	add_tool_menu_item(MENU_ITEM, func() -> void: EditorInterface.set_main_screen_editor(SCREEN_NAME))


func _exit_tree() -> void:
	remove_tool_menu_item(MENU_ITEM)
	if _screen:
		_screen.queue_free()
		_screen = null


func _has_main_screen() -> bool:
	return true


func _get_plugin_name() -> String:
	return SCREEN_NAME


func _get_plugin_icon() -> Texture2D:
	if _icon == null:
		var image := Image.new()
		var size: float = 16.0 * EditorInterface.get_editor_scale()
		if image.load_svg_from_string(MARK, size / 128.0) == OK:
			_icon = ImageTexture.create_from_image(image)
	return _icon


func _make_visible(visible: bool) -> void:
	if _screen:
		_screen.visible = visible


## The page: a heading, a line on what this is, and the form in a readable column at the top left.
func _build_screen() -> Control:
	var page := MarginContainer.new()
	page.name = SCREEN_NAME
	page.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	page.size_flags_vertical = Control.SIZE_EXPAND_FILL
	for side: String in ["margin_left", "margin_top", "margin_right", "margin_bottom"]:
		page.add_theme_constant_override(side, 28)
	var scroll := ScrollContainer.new()
	scroll.horizontal_scroll_mode = ScrollContainer.SCROLL_MODE_DISABLED
	page.add_child(scroll)
	var column := VBoxContainer.new()
	column.custom_minimum_size.x = 460
	column.size_flags_horizontal = Control.SIZE_SHRINK_BEGIN
	column.add_theme_constant_override("separation", 10)
	scroll.add_child(column)
	var title := Label.new()
	title.text = "BeeDuck"
	title.add_theme_font_size_override("font_size", 22)
	column.add_child(title)
	var about := Label.new()
	about.text = "Where this game loads its dialogue and data from. Set once for the project; the game reads it every time it runs."
	about.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	about.modulate.a = 0.75
	column.add_child(about)
	column.add_child(HSeparator.new())
	column.add_child(preload("res://addons/beeduck/dock.gd").new())
	return page
