extends CanvasLayer
## A plain dialogue box for a [BeeDuckTalkRun], to get a conversation on screen
## before the game has a box of its own. Copy it and change it, or write your
## own: a box only listens to the run's signals and calls advance() and choose().
##
## [codeblock]
## var box := preload("res://addons/beeduck/talk_box.gd").new()
## add_child(box)
## box.play(BeeDuck.open_dialogue("dialogue/gate.bdtalk").start("gate", { "guard": $Guard }))
## [/codeblock]
## Space, Enter or a click goes on to the next line; choices are buttons.
##
## The text appears letter by letter. Two tags in the middle of a line are the
## box's own: [code][#wait=0.5][/code] pauses there for that many seconds, and [code][#speed=0.5][/code]
## writes what follows at half speed ([code][#speed][/code] is back to normal). Every other
## mid-line tag is handed to the game with [signal mark_reached].
##
## Properties written around words are drawn as BBCode: [code][b][/code], [code][color=red][/code], [code][wave][/code].
## Give a property of your own a look with [member styles].

## Emitted when the conversation is over and the box has hidden itself.
signal finished
## The writing reached a tag in the middle of the line: [code]{ "at", "name", "value" }[/code].
signal mark_reached(mark: Dictionary)

var run: BeeDuckTalkRun
## How fast a line is written. 0 shows each line all at once.
var letters_per_second: float = 40.0
## How to draw a property of your own: its name, and the BBCode to open around the words.
## [code]box.styles["whisper"] = "[i][color=gray]"[/code] draws [code][whisper]psst[/whisper][/code] grey and slanted.
## A property that is neither here nor BBCode shows in the box as written, brackets and all.
var styles: Dictionary = {}
## Show a Back button, to step back through the lines while trying a conversation out.
## On in debug builds. Variables go back with it; what [code]$>[/code] lines did to the game does not.
var allow_back: bool = OS.is_debug_build()

var _panel: PanelContainer
var _speaker: Label
var _text: RichTextLabel
var _choices: VBoxContainer
var _hint: Label
var _back: Button
var _can_choose: bool = false
var _writing: bool = false
var _written: float = 0.0
var _speed: float = 1.0
var _pause: float = 0.0
var _stops: Array = []  # [letters before it, mark], in the order written


func _init() -> void:
	layer = 50
	visible = false
	_panel = PanelContainer.new()
	_panel.set_anchors_preset(Control.PRESET_BOTTOM_WIDE)
	_panel.grow_vertical = Control.GROW_DIRECTION_BEGIN
	_panel.offset_left = 24
	_panel.offset_right = -24
	_panel.offset_bottom = -24
	_panel.gui_input.connect(_on_panel_input)
	add_child(_panel)
	var margin := MarginContainer.new()
	for side: String in ["left", "right", "top", "bottom"]:
		margin.add_theme_constant_override("margin_" + side, 16)
	_panel.add_child(margin)
	var column := VBoxContainer.new()
	column.add_theme_constant_override("separation", 8)
	margin.add_child(column)
	_speaker = Label.new()
	_speaker.add_theme_font_size_override("font_size", 14)
	_speaker.modulate = Color(1, 1, 1, 0.7)
	column.add_child(_speaker)
	_text = RichTextLabel.new()
	_text.bbcode_enabled = true
	_text.fit_content = true
	_text.scroll_active = false
	_text.mouse_filter = Control.MOUSE_FILTER_IGNORE
	_text.custom_minimum_size = Vector2(0, 48)
	column.add_child(_text)
	_choices = VBoxContainer.new()
	column.add_child(_choices)
	var foot := HBoxContainer.new()
	column.add_child(foot)
	_back = Button.new()
	_back.text = "◀ Back"
	_back.flat = true
	_back.focus_mode = Control.FOCUS_NONE
	_back.modulate = Color(1, 1, 1, 0.6)
	_back.pressed.connect(func() -> void:
		if run != null:
			run.back())
	foot.add_child(_back)
	_hint = Label.new()
	_hint.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	_hint.horizontal_alignment = HORIZONTAL_ALIGNMENT_RIGHT
	_hint.modulate = Color(1, 1, 1, 0.5)
	foot.add_child(_hint)


## Show a conversation, from its first line to its end.
func play(conversation: BeeDuckTalkRun) -> void:
	if run != null and not run.finished:
		run.stop()
	run = conversation
	run.line_shown.connect(_show.bind(true))
	run.line_changed.connect(_show.bind(false))
	run.waiting_changed.connect(_on_waiting)
	run.ended.connect(_on_ended.bind(run))
	visible = true
	run.begin()


static var _opened: RegEx = RegEx.create_from_string("\\[([A-Za-z_][A-Za-z0-9_]*)")


## The BBCode for a line's parts: each run of words inside its properties.
func _bbcode(parts: Array) -> String:
	var out: String = ""
	for part: Dictionary in parts:
		var open: String = ""
		for name: String in part["properties"]:
			var value: Variant = part["properties"][name]
			open += styles[name] if styles.has(name) else ("[%s=%s]" % [name, value] if value is String else "[%s]" % name)
		var close: String = ""
		for found: RegExMatch in _opened.search_all(open):
			close = "[/%s]" % found.get_string(1) + close
		out += open + part["text"].replace("[", "[lb]") + close
	return out


## What to keep in a save file: the project's variables, and where the conversation is (the
## file and the place in it) when one is playing.
func save_place() -> Dictionary:
	var saved: Dictionary = { "memory": BeeDuckTalk.memory.save() }
	if run != null and not run.finished and not run.line.is_empty():
		saved.merge({ "path": run.talk.path, "position": run.position })
	return saved


## Pick a conversation up from what [method save_place] gave. [param names] as for [method BeeDuckTalk.start].
## The variables are put back first. False if no conversation was playing when it was saved,
## or it was a dialogue made from text and not a file.
func resume(saved: Dictionary, names: Dictionary = {}) -> bool:
	if saved.get("memory") is Dictionary:
		BeeDuckTalk.memory.restore(saved["memory"])
	if str(saved.get("path", "")) == "" or not saved.get("position") is Array or saved["position"].is_empty():
		return false
	play(BeeDuck.open_dialogue(saved["path"]).start_at(saved["position"], names))
	return true


## Show a line. A new line is written letter by letter; one edited while on screen is shown whole.
func _show(line: Dictionary, write: bool) -> void:
	_speaker.text = line["speaker"]
	_speaker.visible = line["speaker"] != ""
	_text.clear()
	_text.append_text(_bbcode(line["parts"]))
	_stops = line["marks"].map(func(mark: Dictionary) -> Array: return [mark["at"], mark])
	_text.visible = line["plain"] != ""
	_can_choose = line["choices"].any(func(choice: Dictionary) -> bool: return choice["allowed"])
	_speed = float(line["properties"]["speed"]) if line["properties"].get("speed") is String else 1.0
	_pause = 0.0
	_written = 0.0
	# Words that were on screen already, with choices now offered under them, are not written out again.
	_writing = write and letters_per_second > 0.0 and line["plain"] != "" and not line.get("repeated", false)
	_text.visible_characters = 0 if _writing else -1
	for old: Node in _choices.get_children():
		_choices.remove_child(old)
		old.queue_free()
	for choice: Dictionary in line["choices"]:
		var button := Button.new()
		button.text = choice["plain"]
		button.alignment = HORIZONTAL_ALIGNMENT_LEFT
		button.disabled = not choice["allowed"]
		button.pressed.connect(func() -> void: run.choose(choice["key"]))
		_choices.add_child(button)
	for button: Button in _choices.get_children():
		if not button.disabled:
			button.grab_focus.call_deferred()
			break
	_panel.visible = true
	_back.visible = allow_back and run.can_go_back
	if not _writing:
		_stops = [] if not write else _stops
		_finish()
	else:
		_choices.visible = false
		_hint.text = ""


func _process(delta: float) -> void:
	if not _writing or not _panel.visible:
		return
	if _pause > 0.0:
		_pause -= delta
		return
	_written += letters_per_second * _speed * delta
	while not _stops.is_empty() and _stops[0][0] <= int(_written):
		var stop: Array = _stops.pop_front()
		_written = stop[0]
		_reach(stop[1])
		if _pause > 0.0:
			break
	_text.visible_characters = int(_written)
	if _stops.is_empty() and int(_written) >= _text.get_total_character_count():
		_finish()


func _reach(mark: Dictionary) -> void:
	match mark["name"]:
		"wait":
			_pause = float(mark["value"]) if mark["value"] is String else 0.0
		"speed":
			_speed = maxf(float(mark["value"]), 0.01) if mark["value"] is String else 1.0
	mark_reached.emit(mark)


## The whole line is on screen: any marks not reached yet are reached now, without their waits.
func _finish() -> void:
	_writing = false
	for stop: Array in _stops:
		_reach(stop[1])
	_stops = []
	_pause = 0.0
	_text.visible_characters = -1
	_choices.visible = true
	_hint.text = "" if _can_choose else "▼"


## The player pressed on: a line still being written is shown whole first.
func _go_on() -> bool:
	if _writing:
		_finish()
		return true
	return run.advance()


## While a $> line is busy (a camera move, say), the box steps aside.
func _on_waiting(waiting: bool) -> void:
	_panel.visible = not waiting


func _on_ended(_reason: String, ended_run: BeeDuckTalkRun) -> void:
	if ended_run != run:
		return
	visible = false
	finished.emit()


func _on_panel_input(event: InputEvent) -> void:
	if event is InputEventMouseButton and event.pressed and event.button_index == MOUSE_BUTTON_LEFT and run != null and not run.finished:
		_go_on()


func _unhandled_input(event: InputEvent) -> void:
	if not visible or run == null or run.finished or not event.is_action_pressed("ui_accept"):
		return
	if _go_on():
		get_viewport().set_input_as_handled()
